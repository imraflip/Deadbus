import { randomUUID } from 'node:crypto';
import {
  insertDeadTest,
  insertGround,
  listGroundsByJob,
  markGroundRemoved,
} from '../db/queries';
import { activeGrounds, groundBlocker, testBlocker } from '../shared/readiness';
import { err, type Result } from '../shared/result';
import type { IssueCallerContext, JobSnapshot } from '../shared/types';
import {
  commitJobChange,
  CONFLICT_MESSAGE,
  openJobWrite,
  readId,
  readJobStatus,
  type JobServiceDeps,
} from './jobs';

const REFUSED =
  'Only people who can edit this work item can record tests or change grounds. Ask a project administrator for Edit issues permission.';
const NO_PLAN =
  'There is no isolation plan yet. A Planner must set the work zone first.';

/**
 * Records one test for dead at a device in the work zone. Every cut point must
 * be open and locked first, or the result would prove nothing.
 */
export async function recordTest(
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
  const location = readId(payload, 'location');
  const result = readId(payload, 'result');
  if (!location) {
    return err('VALIDATION_ERROR', 'No test location was chosen. Choose where you tested.');
  }
  if (result !== 'dead' && result !== 'not_dead') {
    return err('VALIDATION_ERROR', 'The test result is missing. Record DEAD or NOT DEAD.');
  }
  if (job.version !== write.version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  const { state, status } = await readJobStatus(deps.db, site, job);
  if (!status) {
    return err('VALIDATION_ERROR', NO_PLAN);
  }
  if (!status.readiness.testPoints.some((point) => point.deviceId === location)) {
    return err(
      'VALIDATION_ERROR',
      `${location} is not in the work zone. Test the equipment the work zone lists.`,
    );
  }
  const blocker = testBlocker(status.readiness, activeGrounds(state.grounds).length);
  if (blocker) {
    return err('VALIDATION_ERROR', blocker);
  }

  const testId = deps.generateId ? deps.generateId() : randomUUID();
  return commitJobChange(write, {
    write: async () => {
      await insertDeadTest(deps.db, {
        id: testId,
        jobId: job.id,
        accountId: caller.accountId,
        location,
        result,
        recordedAt: write.now,
      });
      return true;
    },
    kind: 'test_recorded',
    payload: { testId, location, result },
  });
}

/** Applies a ground at one of the plan's locations, once the whole zone is proven dead. */
export async function applyGround(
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
  const location = readId(payload, 'location');
  if (!location) {
    return err('VALIDATION_ERROR', 'No ground location was chosen. Choose where to ground.');
  }
  if (job.version !== write.version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  const { state, status } = await readJobStatus(deps.db, site, job);
  if (!status || !job.plan) {
    return err('VALIDATION_ERROR', NO_PLAN);
  }
  if (!job.plan.groundLocations.includes(location)) {
    return err(
      'VALIDATION_ERROR',
      `${location} is not a ground location in this plan. Ground the places the plan lists.`,
    );
  }
  const blocker = groundBlocker(status.readiness);
  if (blocker) {
    return err('VALIDATION_ERROR', blocker);
  }
  if (activeGrounds(state.grounds).some((ground) => ground.location === location)) {
    return err('VALIDATION_ERROR', `A ground is already on at ${location}.`);
  }

  const groundId = deps.generateId ? deps.generateId() : randomUUID();
  return commitJobChange(write, {
    write: async () => {
      await insertGround(deps.db, {
        id: groundId,
        jobId: job.id,
        location,
        appliedBy: caller.accountId,
        appliedAt: write.now,
      });
      return true;
    },
    kind: 'ground_applied',
    payload: { groundId, location },
  });
}

/** Takes a ground off. Grounds belong to the crew, so any crew member can remove one. */
export async function removeGround(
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
  const groundId = readId(payload, 'groundId');
  const ground = (await listGroundsByJob(deps.db, job.id)).find(
    (item) => item.id === groundId,
  );
  if (!ground) {
    return err(
      'NOT_FOUND',
      'That ground is not on this work order. Reload the work order and try again.',
    );
  }
  if (job.version !== write.version || ground.removedAt !== null) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  return commitJobChange(write, {
    write: async () =>
      (await markGroundRemoved(deps.db, ground.id, write.now, caller.accountId)) > 0,
    kind: 'ground_removed',
    payload: {
      groundId: ground.id,
      location: ground.location,
      appliedBy: ground.appliedBy,
    },
  });
}
