import { createHash, randomUUID } from 'node:crypto';
import { asApp, asUser, route } from '@forge/api';
import type { SqlExecutor } from '../db/client';
import {
  findJobByIssue,
  findSiteByProjectId,
  insertJobIgnore,
  listDevicesBySite,
  listGroundsByJob,
  listLinksBySite,
  listLocksByJob,
  listSiteEventsSince,
  listTestsByJob,
  updateJobCrewWithVersion,
  updateJobZoneWithVersion,
} from '../db/queries';
import {
  findLivePathsToZone,
  isServiceableSourceType,
  isSwitchDeviceType,
  planIsolation,
  walkNetwork,
  type LivePath,
  type Network,
  type PeerJob,
} from '../engine';
import {
  activeGrounds,
  activeLocks,
  evaluateJob,
  planFingerprint,
  type JobStatus,
  type LiveReason,
} from '../shared/readiness';
import { err, errWithDetail, ok, type Result } from '../shared/result';
import {
  JOB_LOG_LIMIT,
  type CallerContext,
  type CrewMember,
  type CrossJobLock,
  type DeadTestRecord,
  type EventRecord,
  type GroundRecord,
  type IssueCallerContext,
  type JobEventLog,
  type JobRecord,
  type JobSnapshot,
  type JobZone,
  type LockRecord,
  type SetZoneInput,
  type SiteDevice,
  type SiteLink,
  type SiteRecord,
  type UserRole,
} from '../shared/types';
import {
  resolveCallerRole,
  type JiraPermissions,
  type PermissionChecker,
} from './auth';
import { listJobHistory, recordInternalError, recordJobEvent } from './events';
import {
  buildActivePeerJobs,
  buildSiteDeviceLocks,
  collectPeerIssueIds,
  listActiveGroundsForJobs,
  listActiveLocksForJobs,
  listJobsBySite,
  listLocksForJobs,
  lockedSwitchIdsForWalk,
  openLockedSwitchIds,
  resolveIssueMeta,
  type IssueMetaLookup,
} from './siteLocks';

/** Returns display names by account id. Accounts Jira does not know are left out. */
export type NameLookup = (
  accountIds: readonly string[],
) => Promise<Record<string, string>>;

export type IssuePermissionFetcher = (
  issueId: string,
  accountId: string,
) => Promise<JiraPermissions>;

export interface JobServiceDeps {
  db: SqlExecutor;
  fetchIssuePermissions?: IssuePermissionFetcher;
  lookupNames?: NameLookup;
  lookupIssues?: IssueMetaLookup;
  generateId?: () => string;
  now?: () => string;
}

export const CONFLICT_MESSAGE =
  'Someone else saved this a moment ago. Reload to see their changes.';
export const FORMER_USER_NAME = 'Former user';
const USER_LOOKUP_BATCH = 50;
/** The most devices one work zone may name. */
const MAX_ZONE_DEVICES = 200;

interface RawIssueContext {
  extension?: { issue?: { id?: unknown; key?: unknown } };
}

interface MyPermissionsBody {
  permissions?: Record<string, { havePermission?: boolean } | undefined>;
}

interface UserBulkBody {
  values?: { accountId?: string; displayName?: string }[];
}

function readText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

/** Adds the work item from the Forge context. The payload is never consulted. */
export function extractIssueCaller(
  rawContext: unknown,
  caller: CallerContext,
): Result<IssueCallerContext> {
  const issue = ((rawContext ?? {}) as RawIssueContext).extension?.issue;
  const issueId = readText(issue?.id);
  if (!issueId) {
    return err(
      'FORBIDDEN',
      'Deadbus could not tell which work item this is. Open the Deadbus panel on a work item.',
    );
  }
  return ok({ ...caller, issueId, issueKey: readText(issue?.key) });
}

/** Checks the caller's permissions on the work item itself, as that user. */
export async function fetchIssuePermissionsAsUser(
  issueId: string,
): Promise<JiraPermissions> {
  const response = await asUser().requestJira(
    route`/rest/api/3/mypermissions?issueId=${issueId}&permissions=ADMINISTER_PROJECTS,EDIT_ISSUES,BROWSE_PROJECTS`,
    { headers: { Accept: 'application/json' } },
  );
  if ([401, 403, 404].includes(response.status)) {
    return {
      administerProjects: false,
      editIssues: false,
      browseProjects: false,
    };
  }
  if (!response.ok) {
    throw new Error(
      `Jira work item permission check failed with status ${response.status}`,
    );
  }
  const permissions =
    ((await response.json()) as MyPermissionsBody).permissions ?? {};
  return {
    administerProjects: Boolean(permissions.ADMINISTER_PROJECTS?.havePermission),
    editIssues: Boolean(permissions.EDIT_ISSUES?.havePermission),
    browseProjects: Boolean(permissions.BROWSE_PROJECTS?.havePermission),
  };
}

export async function resolveIssueRole(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
): Promise<Result<UserRole>> {
  const fetchPermissions =
    deps.fetchIssuePermissions ?? fetchIssuePermissionsAsUser;
  const checker: PermissionChecker = (_projectId, accountId) =>
    fetchPermissions(caller.issueId, accountId);
  return resolveCallerRole(caller, checker);
}

async function fetchNameBatch(
  accountIds: readonly string[],
): Promise<Record<string, string>> {
  const query = new URLSearchParams({ maxResults: String(accountIds.length) });
  for (const accountId of accountIds) {
    query.append('accountId', accountId);
  }
  const path = route`/rest/api/3/user/bulk?${query}`;
  const options = { headers: { Accept: 'application/json' } };

  let response = await asUser().requestJira(path, options);
  if (!response.ok) {
    response = await asApp().requestJira(path, options);
  }
  if (!response.ok) {
    throw new Error(`Jira user lookup failed with status ${response.status}`);
  }

  const names: Record<string, string> = {};
  for (const user of ((await response.json()) as UserBulkBody).values ?? []) {
    const name = readText(user.displayName);
    if (user.accountId && name) {
      names[user.accountId] = name;
    }
  }
  return names;
}

export const fetchUserNames: NameLookup = async (accountIds) => {
  const names: Record<string, string> = {};
  for (let i = 0; i < accountIds.length; i += USER_LOOKUP_BATCH) {
    Object.assign(
      names,
      await fetchNameBatch(accountIds.slice(i, i + USER_LOOKUP_BATCH)),
    );
  }
  return names;
};

/**
 * Names every given account. An account Jira does not know becomes "Former
 * user". When the lookup itself fails, a short account ending stands in, so
 * people stay distinguishable and the panel still works.
 */
export async function resolvePeople(
  accountIds: readonly string[],
  lookupNames: NameLookup = fetchUserNames,
): Promise<Record<string, string>> {
  const unique = [...new Set(accountIds)];
  try {
    const names = await lookupNames(unique);
    return Object.fromEntries(
      unique.map((id) => [id, names[id] ?? FORMER_USER_NAME]),
    );
  } catch {
    return Object.fromEntries(
      unique.map((id) => [id, `User ending ${id.slice(-4)}`]),
    );
  }
}

function collectAccountIds(
  caller: IssueCallerContext,
  job: JobRecord | null,
  locks: readonly LockRecord[],
  otherJobLocks: readonly CrossJobLock[],
  tests: readonly DeadTestRecord[],
  grounds: readonly GroundRecord[],
): string[] {
  const ids: (string | null)[] = [
    caller.accountId,
    job?.zone?.savedBy ?? null,
    ...(job?.crew.map((member) => member.accountId) ?? []),
    ...locks.flatMap((lock) => [lock.accountId, lock.removedBy]),
    ...otherJobLocks.map((lock) => lock.accountId),
    ...tests.map((test) => test.accountId),
    ...grounds.flatMap((ground) => [ground.appliedBy, ground.removedBy]),
  ];
  return ids.filter((id): id is string => id !== null && id.length > 0);
}

/**
 * Loads the work order behind a work item. The first Planner or Crew visit
 * creates its empty row; a Viewer's visit never writes.
 */
export async function getJob(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
): Promise<Result<JobSnapshot>> {
  const roleRes = await resolveIssueRole(deps, caller);
  if (!roleRes.ok) {
    return roleRes;
  }
  const role = roleRes.data;

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  let job: JobRecord | null = null;
  if (site) {
    job = await findJobByIssue(deps.db, site.id, caller.issueId);
    if (!job && role !== 'Viewer') {
      const jobId = deps.generateId ? deps.generateId() : randomUUID();
      await insertJobIgnore(deps.db, jobId, site.id, caller.issueId);
      // Read back: someone else may have created the row first.
      job = await findJobByIssue(deps.db, site.id, caller.issueId);
      if (!job) {
        throw new Error('The work order row is missing after it was created.');
      }
    }
  }

  return ok(await buildJobSnapshot(deps, caller, role, site, job));
}

/**
 * Loads the work order behind a work item without creating a row on first visit.
 * Used by read-only callers such as GET actions.
 */
export async function getJobReadOnly(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
): Promise<Result<JobSnapshot>> {
  const roleRes = await resolveIssueRole(deps, caller);
  if (!roleRes.ok) {
    return roleRes;
  }
  const site = await findSiteByProjectId(deps.db, caller.projectId);
  const job = site ? await findJobByIssue(deps.db, site.id, caller.issueId) : null;
  return ok(await buildJobSnapshot(deps, caller, roleRes.data, site, job));
}

/**
 * Lists the primary live or could-become-live path for each live device in a
 * work order's zone, using the same precedence and zone-switch rules as
 * `evaluateJob`. The first entry matches `snapshot.readiness.live`.
 */
export function findLivePathsForJob(
  snapshot: Pick<JobSnapshot, 'devices' | 'links' | 'job' | 'locks'> & {
    otherJobLocks?: readonly Pick<CrossJobLock, 'deviceId'>[];
  },
): LiveReason[] {
  const zone = snapshot.job?.zone;
  const plan = snapshot.job?.plan;
  if (!zone || !plan || snapshot.devices.length === 0) {
    return [];
  }

  const { devices, links } = snapshot;
  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const zoneIds = new Set(zone.deviceIds);
  const cutPointIds = plan.cutPoints.map((point) => point.deviceId);

  const locks = activeLocks(snapshot.locks);
  const lockedIds = [
    ...new Set([
      ...locks.map((lock) => lock.deviceId),
      ...(snapshot.otherJobLocks ?? []).map((lock) => lock.deviceId),
    ]),
  ].filter((id) => {
    const device = deviceById.get(id);
    return device !== undefined && isSwitchDeviceType(device.type);
  });
  const isLockedOpen = (id: string) =>
    deviceById.get(id)?.state === 'open' && lockedIds.includes(id);
  const allLocked = cutPointIds.every(isLockedOpen);

  const settled: Network = allLocked
    ? {
        links,
        devices: devices.map((device) =>
          zoneIds.has(device.id) && isServiceableSourceType(device.type)
            ? { ...device, type: 'bus' as const }
            : device,
        ),
      }
    : { devices, links };

  const evalNetwork: Network = {
    links,
    devices: settled.devices.map((device) =>
      zoneIds.has(device.id) && isSwitchDeviceType(device.type)
        ? { ...device, state: 'closed' as const }
        : device,
    ),
  };

  const effectiveLockedIds = lockedIds.filter((id) => !zoneIds.has(id));
  const openSwitchIds = evalNetwork.devices
    .filter((device) => isSwitchDeviceType(device.type) && device.state === 'open')
    .map((device) => device.id);

  // Within each tier a feed from outside comes before a device's own stored
  // energy, as in the panel's own verdict.
  const fedNetwork: Network = {
    links,
    devices: evalNetwork.devices.map((device) =>
      zoneIds.has(device.id) && isServiceableSourceType(device.type)
        ? { ...device, type: 'bus' as const }
        : device,
    ),
  };
  const tier = (options: Parameters<typeof walkNetwork>[1]): LivePath[] => [
    ...findLivePathsToZone(fedNetwork, walkNetwork(fedNetwork, options), zone.deviceIds),
    ...findLivePathsToZone(evalNetwork, walkNetwork(evalNetwork, options), zone.deviceIds),
  ];
  const tiers: readonly LivePath[][] = [
    tier({ lockedDeviceIds: [...effectiveLockedIds, ...openSwitchIds] }),
    tier({ lockedDeviceIds: effectiveLockedIds }),
    tier({ lockedDeviceIds: effectiveLockedIds, treatUnlockedTieAsLive: true }),
  ];

  const nameOf = (id: string) => deviceById.get(id)?.name ?? id;
  const seenTargets = new Set<string>();
  const reasons: LiveReason[] = [];

  for (const tier of tiers) {
    for (const path of tier) {
      if (seenTargets.has(path.targetId)) {
        continue;
      }
      seenTargets.add(path.targetId);

      const target = nameOf(path.targetId);
      const source = nameOf(path.sourceId);
      const cutPointId = path.deviceIds.find((id) => cutPointIds.includes(id)) ?? null;

      if (path.deviceIds.length === 1) {
        reasons.push({
          kind: 'stored',
          path,
          cutPointId,
          text: `${target} holds its own stored energy.`,
        });
        continue;
      }

      const openId = path.deviceIds.find((id) => openSwitchIds.includes(id));
      if (openId !== undefined) {
        reasons.push({
          kind: 'could_close',
          path,
          cutPointId,
          text: `${target} could become live from ${source}. ${nameOf(openId)} is open but not locked, so it could close.`,
        });
        continue;
      }

      const targetType = evalNetwork.devices.find((item) => item.id === path.targetId)?.type;
      reasons.push({
        kind: 'live',
        path,
        cutPointId,
        text: `${target} is still live from ${source}.${
          targetType !== undefined && isServiceableSourceType(targetType)
            ? ' It also holds its own stored energy.'
            : ''
        }`,
      });
    }
  }

  return reasons;
}

/** The history of the open work order. Everyone who can see the work item can read it. */
export async function getJobEvents(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
): Promise<Result<JobEventLog>> {
  const roleRes = await resolveIssueRole(deps, caller);
  if (!roleRes.ok) {
    return roleRes;
  }
  const site = await findSiteByProjectId(deps.db, caller.projectId);
  const job = site ? await findJobByIssue(deps.db, site.id, caller.issueId) : null;
  if (!job) {
    return ok({ events: [], total: 0, people: {} });
  }

  const history = await listJobHistory(deps.db, job);
  const events = history.slice(0, JOB_LOG_LIMIT);
  const named = events.flatMap((event) => [
    event.actor,
    readId(event.payload, 'lockOwner'),
    readId(event.payload, 'appliedBy'),
  ]);
  const accountIds = named.filter((id): id is string => id !== null);
  return ok({
    events,
    total: history.length,
    people:
      accountIds.length > 0 ? await resolvePeople(accountIds, deps.lookupNames) : {},
  });
}

export function hashPlanInputs(
  zoneDeviceIds: readonly string[],
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
): string {
  return createHash('sha256')
    .update(planFingerprint(zoneDeviceIds, devices, links))
    .digest('hex');
}

interface StoredState {
  devices: SiteDevice[];
  links: SiteLink[];
  locks: LockRecord[];
  /** All locks across every work order on the site (for physical energy state). */
  siteLocks: LockRecord[];
  /** Other jobs on this site (used to enrich active cross-job locks and partial restore). */
  otherJobs: JobRecord[];
  /** Active locks held by other jobs on this site. */
  otherActiveLocks: LockRecord[];
  /** Active grounds held by other jobs on this site. */
  otherActiveGrounds: GroundRecord[];
  tests: DeadTestRecord[];
  grounds: GroundRecord[];
  /** Site events since the work zone was saved. */
  siteEvents: EventRecord[];
}

async function loadStoredState(
  db: SqlExecutor,
  site: SiteRecord | null,
  job: JobRecord | null,
): Promise<StoredState> {
  const [devices, links, siteJobs] = site
    ? await Promise.all([
        listDevicesBySite(db, site.id),
        listLinksBySite(db, site.id),
        listJobsBySite(db, site.id),
      ])
    : [[], [], []];
  const [locks, tests, grounds] = job
    ? await Promise.all([
        listLocksByJob(db, job.id),
        listTestsByJob(db, job.id),
        listGroundsByJob(db, job.id),
      ])
    : [[], [], []];
  const otherJobs = job
    ? siteJobs.filter((item) => item.id !== job.id)
    : siteJobs;
  const otherJobIds = otherJobs.map((item) => item.id);
  const [otherLocks, otherActiveGrounds] =
    otherJobIds.length > 0
      ? await Promise.all([
          listLocksForJobs(db, otherJobIds),
          listActiveGroundsForJobs(db, otherJobIds),
        ])
      : [[], []];
  const otherActiveLocks = activeLocks(otherLocks);
  const siteLocks = otherLocks.length > 0 ? [...locks, ...otherLocks] : locks;
  // Site events only decide whether a recorded test still counts.
  const siteEvents =
    site && job?.zone && tests.length > 0
      ? await listSiteEventsSince(db, site.id, job.zone.savedAt)
      : [];
  return {
    devices,
    links,
    locks,
    siteLocks,
    otherJobs,
    otherActiveLocks,
    otherActiveGrounds,
    tests,
    grounds,
    siteEvents,
  };
}

/** Null until the work order has a work zone and a plan. */
function evaluateStoredJob(
  job: JobRecord | null,
  state: StoredState,
  people: Readonly<Record<string, string>>,
  peerJobs: readonly PeerJob[] = [],
): JobStatus | null {
  if (!job?.zone || !job.plan) {
    return null;
  }
  return evaluateJob({
    ...state,
    zone: job.zone,
    plan: job.plan,
    planCurrent:
      job.planHash === hashPlanInputs(job.zone.deviceIds, state.devices, state.links),
    crew: job.crew,
    people,
    peerJobs,
  });
}

/** The stored records of a work order and the verdict on them, for checks before a write. */
export async function readJobStatus(
  db: SqlExecutor,
  site: SiteRecord,
  job: JobRecord,
): Promise<{ state: StoredState; status: JobStatus | null }> {
  const state = await loadStoredState(db, site, job);
  return { state, status: evaluateStoredJob(job, state, {}) };
}

async function buildJobSnapshot(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  role: UserRole,
  site: SiteRecord | null,
  job: JobRecord | null,
): Promise<JobSnapshot> {
  const state = await loadStoredState(deps.db, site, job);
  const {
    devices,
    links,
    locks,
    tests,
    grounds,
    otherJobs,
    otherActiveLocks,
    otherActiveGrounds,
  } = state;
  const otherIssueIds = collectPeerIssueIds(
    otherJobs,
    otherActiveLocks,
    otherActiveGrounds,
  );
  const otherIssueMeta =
    otherIssueIds.length > 0
      ? await resolveIssueMeta(otherIssueIds, deps.lookupIssues)
      : {};
  const otherJobLocks = buildSiteDeviceLocks(
    otherJobs,
    otherActiveLocks,
    otherIssueMeta,
  );
  const peerJobs = buildActivePeerJobs(
    otherJobs,
    otherActiveLocks,
    otherActiveGrounds,
    otherIssueMeta,
  );

  const people = await resolvePeople(
    collectAccountIds(caller, job, locks, otherJobLocks, tests, grounds),
    deps.lookupNames,
  );

  const status = evaluateStoredJob(job, state, people, peerJobs);
  const fallbackLockedIds = lockedSwitchIdsForWalk(
    devices,
    activeLocks(state.siteLocks),
  );

  return {
    site,
    devices,
    links,
    job,
    locks,
    otherJobLocks,
    tests,
    grounds,
    walk:
      status?.walk ??
      (site
        ? walkNetwork({ devices, links }, { lockedDeviceIds: fallbackLockedIds })
        : null),
    readiness: status?.readiness ?? null,
    people,
    role,
    accountId: caller.accountId,
    issueId: caller.issueId,
    issueKey: caller.issueKey,
  };
}

/** Reads the work order back after a write. */
export async function reloadJobSnapshot(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  role: UserRole,
  site: SiteRecord,
): Promise<JobSnapshot> {
  const job = await findJobByIssue(deps.db, site.id, caller.issueId);
  return buildJobSnapshot(deps, caller, role, site, job);
}

export function parseJobVersion(payload: unknown): Result<number> {
  const version = ((payload ?? {}) as { version?: unknown }).version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return err(
      'VALIDATION_ERROR',
      'The work order version is missing. Reload the work order and try again.',
    );
  }
  return ok(version);
}

/** Finds the work order a write is for. Only the Forge context decides which one. */
export async function findJobForWrite(
  db: SqlExecutor,
  caller: IssueCallerContext,
): Promise<Result<{ site: SiteRecord; job: JobRecord }>> {
  const site = await findSiteByProjectId(db, caller.projectId);
  const job = site ? await findJobByIssue(db, site.id, caller.issueId) : null;
  if (!site || !job) {
    return err(
      'NOT_FOUND',
      'This work order is not set up in Deadbus yet. Reload the work order and try again.',
    );
  }
  return ok({ site, job });
}

export interface JobWrite {
  deps: JobServiceDeps;
  caller: IssueCallerContext;
  role: UserRole;
  site: SiteRecord;
  job: JobRecord;
  /** The job version the caller last saw. */
  version: number;
  now: string;
}

/** Everything a crew action needs. Viewers are refused before the job is read. */
export async function openJobWrite(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  payload: unknown,
  refusal: string,
): Promise<Result<JobWrite>> {
  const roleRes = await resolveIssueRole(deps, caller);
  if (!roleRes.ok) {
    return roleRes;
  }
  if (roleRes.data === 'Viewer') {
    return err('FORBIDDEN', refusal);
  }
  const version = parseJobVersion(payload);
  if (!version.ok) {
    return version;
  }
  const target = await findJobForWrite(deps.db, caller);
  if (!target.ok) {
    return target;
  }
  return ok({
    deps,
    caller,
    role: roleRes.data,
    ...target.data,
    version: version.data,
    now: deps.now ? deps.now() : new Date().toISOString(),
  });
}

export interface JobChange {
  /** Only given when the action changes who is in the crew. */
  crew?: readonly CrewMember[];
  /** Writes the row this action is about. Returns false when someone else got there first. */
  write?: () => Promise<boolean>;
  kind: string;
  payload: Record<string, unknown>;
}

/**
 * The version bump comes first, so of two people acting on the same version
 * only one gets through. A failure after it leaves a gap in the version
 * numbers, never a lost change.
 */
export async function commitJobChange(
  write: JobWrite,
  change: JobChange,
): Promise<Result<JobSnapshot>> {
  const { deps, caller, role, site, job, version } = write;
  const updated = await updateJobCrewWithVersion(
    deps.db,
    job.id,
    change.crew ?? job.crew,
    version,
  );
  if (updated === 0 || (change.write && !(await change.write()))) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  const logErr = await recordJobEvent(deps.db, {
    siteId: site.id,
    jobId: job.id,
    kind: change.kind,
    actor: caller.accountId,
    at: write.now,
    payload: { ...change.payload, jobVersion: version + 1 },
  });
  return logErr ?? ok(await reloadJobSnapshot(deps, caller, role, site));
}

/** A text field of the payload, or null when it is missing or empty. */
export function readId(payload: unknown, field: string): string | null {
  const value = ((payload ?? {}) as Record<string, unknown>)[field];
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseSetZone(payload: unknown): Result<SetZoneInput> {
  const { deviceIds } = (payload ?? {}) as { deviceIds?: unknown };
  if (
    !Array.isArray(deviceIds) ||
    deviceIds.length === 0 ||
    !deviceIds.every((id): id is string => typeof id === 'string' && id.length > 0)
  ) {
    return err(
      'VALIDATION_ERROR',
      'The work zone is empty. Choose the equipment to work on.',
    );
  }
  if (deviceIds.length > MAX_ZONE_DEVICES || deviceIds.some((id) => id.length > 64)) {
    return err(
      'VALIDATION_ERROR',
      `A work zone can hold at most ${MAX_ZONE_DEVICES} devices, each with an ID of 64 characters or fewer. Choose a smaller work zone.`,
    );
  }
  const version = parseJobVersion(payload);
  return version.ok
    ? ok({ deviceIds: [...new Set(deviceIds)], version: version.data })
    : version;
}

/**
 * Saves the work zone and the isolation plan made for it. The plan ignores
 * locks on purpose: it is the fixed list the crew works through, so it must not
 * shrink as cut points are locked.
 */
export async function setZone(
  deps: JobServiceDeps,
  caller: IssueCallerContext,
  payload: unknown,
): Promise<Result<JobSnapshot>> {
  const roleRes = await resolveIssueRole(deps, caller);
  if (!roleRes.ok) {
    return roleRes;
  }
  if (roleRes.data !== 'Planner') {
    return err(
      'FORBIDDEN',
      'Only a Planner (project administrator) can set the work zone. Contact a project administrator if you need Planner access.',
    );
  }
  const input = parseSetZone(payload);
  if (!input.ok) {
    return input;
  }

  const target = await findJobForWrite(deps.db, caller);
  if (!target.ok) {
    return target;
  }
  const { site, job } = target.data;
  if (job.version !== input.data.version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const [locks, grounds, devices, links, siteJobs] = await Promise.all([
    listLocksByJob(deps.db, job.id),
    listGroundsByJob(deps.db, job.id),
    listDevicesBySite(deps.db, site.id),
    listLinksBySite(deps.db, site.id),
    listJobsBySite(deps.db, site.id),
  ]);
  if (activeLocks(locks).length > 0 || activeGrounds(grounds).length > 0) {
    return err(
      'VALIDATION_ERROR',
      'The work zone cannot change while locks or grounds are on. Remove them first.',
    );
  }

  const otherJobIds = siteJobs
    .filter((item) => item.id !== job.id)
    .map((item) => item.id);
  const otherActiveLocks =
    otherJobIds.length > 0
      ? await listActiveLocksForJobs(deps.db, otherJobIds)
      : [];
  const preferredCutIds = openLockedSwitchIds(devices, otherActiveLocks);

  const plan = planIsolation(
    { devices, links },
    { deviceIds: input.data.deviceIds, linkIds: [] },
    { lockedDeviceIds: [], preferredCutIds },
  );
  if (!plan.ok) {
    switch (plan.reason) {
      case 'CONTINUOUS_SOURCE_IN_ZONE':
      case 'NO_VALID_CUT':
        return errWithDetail('INFEASIBLE', plan.message, {
          reason: plan.reason,
          deviceId: plan.deviceId,
          ...(plan.path ? { path: plan.path } : {}),
        });
      case 'SELF_CHECK_FAILED':
        return recordInternalError(deps.db, {
          siteId: site.id,
          jobId: job.id,
          actor: caller.accountId,
          action: 'setZone',
          message: plan.message,
        });
      default:
        return err('VALIDATION_ERROR', plan.message);
    }
  }

  const savedAt = deps.now ? deps.now() : new Date().toISOString();
  const zone: JobZone = { ...plan.zone, savedAt, savedBy: caller.accountId };
  const updated = await updateJobZoneWithVersion(
    deps.db,
    job.id,
    zone,
    plan,
    hashPlanInputs(zone.deviceIds, devices, links),
    job.version,
  );
  if (updated === 0) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  const logErr = await recordJobEvent(deps.db, {
    siteId: site.id,
    jobId: job.id,
    kind: 'zone_set',
    actor: caller.accountId,
    at: savedAt,
    payload: {
      deviceIds: zone.deviceIds,
      cutPointIds: plan.cutPoints.map((point) => point.deviceId),
      jobVersion: job.version + 1,
    },
  });
  if (logErr) {
    return logErr;
  }

  return ok(await reloadJobSnapshot(deps, caller, roleRes.data, site));
}
