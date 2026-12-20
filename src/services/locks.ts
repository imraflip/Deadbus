import { randomUUID } from 'node:crypto';
import {
  findDeviceById,
  findSiteByProjectId,
  insertLock,
  listDevicesBySite,
  listGroundsByJob,
  listLocksByJob,
  markLockRemoved,
} from '../db/queries';
import { activeGrounds, activeLocks } from '../shared/readiness';
import { err, ok, type Result } from '../shared/result';
import {
  LOCK_REASON_MAX_LENGTH,
  type IssueCallerContext,
  type JobRecord,
  type JobSnapshot,
} from '../shared/types';
import {
  commitJobChange,
  CONFLICT_MESSAGE,
  openJobWrite,
  readId,
  type JobServiceDeps,
} from './jobs';

const REFUSED =
  'Only people who can edit this work item can join the crew or change locks. Ask a project administrator for Edit issues permission.';

const isMember = (job: JobRecord, accountId: string) =>
  job.crew.some((member) => member.accountId === accountId);

const withoutMember = (job: JobRecord, accountId: string) =>
  job.crew.filter((member) => member.accountId !== accountId);

export async function joinCrew(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  payload: unknown,
): Promise<Result<JobSnapshot>> {
  const opened = await openJobWrite(deps, caller, payload, REFUSED);
  if (!opened.ok) {
    return opened;
  }
  const write = opened.data;
  const { job } = write;
  if (job.version !== write.version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  if (isMember(job, caller.accountId)) {
    return err('VALIDATION_ERROR', 'You are already in the crew. Lock every cut point next.');
  }
  return commitJobChange(write, {
    crew: [...job.crew, { accountId: caller.accountId, joinedAt: write.now }],
    kind: 'crew_joined',
    payload: {},
  });
}

export async function leaveCrew(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  payload: unknown,
): Promise<Result<JobSnapshot>> {
  const opened = await openJobWrite(deps, caller, payload, REFUSED);
  if (!opened.ok) {
    return opened;
  }
  const write = opened.data;
  const { job } = write;
  if (job.version !== write.version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  if (!isMember(job, caller.accountId)) {
    return err('VALIDATION_ERROR', 'You are not in the crew. Reload the work order.');
  }
  const ownLocks = activeLocks(await listLocksByJob(deps.db, job.id)).filter(
    (lock) => lock.accountId === caller.accountId,
  );
  if (ownLocks.length > 0) {
    return err(
      'VALIDATION_ERROR',
      `You still have a lock on ${ownLocks
        .map((lock) => lock.deviceId)
        .join(', ')}. Remove your locks before leaving the crew.`,
    );
  }
  return commitJobChange(write, {
    crew: withoutMember(job, caller.accountId),
    kind: 'crew_left',
    payload: {},
  });
}

/** Puts the caller's own lock on an open cut point. The first lock also joins the crew. */
export async function applyLock(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  payload: unknown,
): Promise<Result<JobSnapshot>> {
  const opened = await openJobWrite(deps, caller, payload, REFUSED);
  if (!opened.ok) {
    return opened;
  }
  const write = opened.data;
  const { site, job } = write;
  const deviceId = readId(payload, 'deviceId');
  if (!deviceId) {
    return err('VALIDATION_ERROR', 'No cut point was chosen. Choose the cut point to lock.');
  }
  if (job.version !== write.version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  if (!job.plan) {
    return err(
      'VALIDATION_ERROR',
      'There is no isolation plan yet. A Planner must set the work zone first.',
    );
  }
  if (!job.plan.cutPoints.some((point) => point.deviceId === deviceId)) {
    return err(
      'VALIDATION_ERROR',
      `${deviceId} is not a cut point in this plan. Lock the cut points the plan lists.`,
    );
  }

  const [devices, locks] = await Promise.all([
    listDevicesBySite(deps.db, site.id),
    listLocksByJob(deps.db, job.id),
  ]);
  const device = devices.find((item) => item.id === deviceId);
  if (!device) {
    return err(
      'VALIDATION_ERROR',
      `${deviceId} is no longer in the network. A Planner must save the work zone again.`,
    );
  }
  if (device.state !== 'open') {
    return err(
      'VALIDATION_ERROR',
      write.role === 'Planner'
        ? `Open ${deviceId} before locking it.`
        : `Open ${deviceId} before locking it. Only a Planner can open it.`,
    );
  }
  if (
    activeLocks(locks).some(
      (lock) => lock.deviceId === deviceId && lock.accountId === caller.accountId,
    )
  ) {
    return err('VALIDATION_ERROR', `You already have a lock on ${deviceId}.`);
  }

  const joinedCrew = !isMember(job, caller.accountId);
  const lockId = deps.generateId ? deps.generateId() : randomUUID();
  return commitJobChange(write, {
    crew: joinedCrew
      ? [...job.crew, { accountId: caller.accountId, joinedAt: write.now }]
      : job.crew,
    write: async () => {
      // A network save or switch change since the device was read could have
      // closed or replaced it. Read it again before the lock goes on.
      const [current, currentDevice] = await Promise.all([
        findSiteByProjectId(deps.db, caller.projectId),
        findDeviceById(deps.db, site.id, deviceId),
      ]);
      if (current?.version !== site.version || currentDevice?.state !== 'open') {
        return false;
      }
      await insertLock(deps.db, {
        id: lockId,
        jobId: job.id,
        deviceId,
        accountId: caller.accountId,
        appliedAt: write.now,
      });
      return true;
    },
    kind: 'lock_applied',
    payload: { lockId, deviceId, joinedCrew },
  });
}

function parseReason(payload: unknown): Result<string> {
  const raw = ((payload ?? {}) as { reason?: unknown }).reason;
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (reason.length === 0) {
    return err('VALIDATION_ERROR', 'Enter a reason before removing this lock.');
  }
  if (reason.length > LOCK_REASON_MAX_LENGTH) {
    return err(
      'VALIDATION_ERROR',
      `The reason is too long. Shorten it to ${LOCK_REASON_MAX_LENGTH} characters or fewer.`,
    );
  }
  return ok(reason);
}

/**
 * Takes a lock off. People remove their own; a Planner can remove someone
 * else's only with a written reason.
 */
export async function removeLock(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  payload: unknown,
): Promise<Result<JobSnapshot>> {
  const opened = await openJobWrite(deps, caller, payload, REFUSED);
  if (!opened.ok) {
    return opened;
  }
  const write = opened.data;
  const { job, role } = write;
  const lockId = readId(payload, 'lockId');
  const locks = await listLocksByJob(deps.db, job.id);
  const lock = locks.find((item) => item.id === lockId);
  if (!lock) {
    return err(
      'NOT_FOUND',
      'That lock is not on this work order. Reload the work order and try again.',
    );
  }

  const isOwn = lock.accountId === caller.accountId;
  if (!isOwn && role !== 'Planner') {
    return err(
      'FORBIDDEN',
      "You can remove only your own lock. Ask the lock's owner, or a Planner, who must give a written reason.",
    );
  }
  let reason: string | null = null;
  if (!isOwn) {
    const parsed = parseReason(payload);
    if (!parsed.ok) {
      return parsed;
    }
    reason = parsed.data;
  }
  if (job.version !== write.version || lock.removedAt !== null) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  const groundsOn = activeGrounds(await listGroundsByJob(deps.db, job.id));
  if (groundsOn.length > 0) {
    const devices = await listDevicesBySite(deps.db, write.site.id);
    const names = [...new Set(groundsOn.map((ground) => ground.location))].map(
      (id) => devices.find((device) => device.id === id)?.name ?? id,
    );
    return err(
      'VALIDATION_ERROR',
      `Remove the grounds first. Grounds are still on at ${names.join(', ')}. The restore order takes every ground off before any lock comes off.`,
    );
  }

  // Someone whose last lock a Planner removes has left the job. Keeping them in
  // the crew would block the work order with locks nobody is there to apply.
  const leftCrew =
    !isOwn &&
    isMember(job, lock.accountId) &&
    !activeLocks(locks).some(
      (item) => item.id !== lock.id && item.accountId === lock.accountId,
    );
  return commitJobChange(write, {
    crew: leftCrew ? withoutMember(job, lock.accountId) : job.crew,
    write: async () =>
      (await markLockRemoved(deps.db, lock.id, write.now, caller.accountId, reason)) > 0,
    kind: 'lock_removed',
    payload: {
      lockId: lock.id,
      deviceId: lock.deviceId,
      lockOwner: lock.accountId,
      ...(reason === null ? {} : { reason }),
      leftCrew,
    },
  });
}
