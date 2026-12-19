import { asApp, asUser, route } from '@forge/api';
import type { SqlExecutor } from '../db/client';
import {
  compareIds,
  isSwitchDeviceType,
  type IsolationPlan,
  type PeerJob,
} from '../engine';
import type {
  CrewMember,
  GroundRecord,
  JobRecord,
  JobZone,
  LockRecord,
  SiteDevice,
  SiteDeviceJob,
  SiteDeviceLock,
} from '../shared/types';

const SQL_BATCH_SIZE = 50;
const ISSUE_LOOKUP_BATCH = 100;
const JSON_POST_HEADERS = {
  Accept: 'application/json',
  'Content-Type': 'application/json',
};

export interface JiraIssueMeta {
  issueId: string;
  key: string | null;
  summary: string | null;
  status: string | null;
  statusCategoryKey: string | null;
  /** True only when Jira confirms the work item does not exist (HTTP 404). */
  orphaned: boolean;
}

export type IssueMetaLookup = (
  issueIds: readonly string[],
) => Promise<Record<string, JiraIssueMeta>>;

interface JobRow extends Record<string, unknown> {
  id: string;
  site_id: string;
  issue_id: string;
  zone_json: string | null;
  crew_json: string | null;
  plan_json: string | null;
  plan_hash: string | null;
  version: number | string;
}

interface LockRow extends Record<string, unknown> {
  id: string;
  job_id: string;
  device_id: string;
  account_id: string;
  applied_at: string;
  removed_at: string | null;
  removed_by: string | null;
  removal_reason: string | null;
}

interface GroundRow extends Record<string, unknown> {
  id: string;
  job_id: string;
  location: string;
  applied_by: string;
  applied_at: string;
  removed_by: string | null;
  removed_at: string | null;
}

interface JiraIssueMetaBody {
  id?: unknown;
  key?: unknown;
  fields?: {
    summary?: unknown;
    status?: {
      name?: unknown;
      statusCategory?: {
        key?: unknown;
      };
    };
  };
}

interface JiraBulkFetchBody {
  issues?: JiraIssueMetaBody[];
}

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function trimmedTextOrNull(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function jsonOrNull<T>(value: unknown): T | null {
  const text = textOrNull(value);
  return text === null ? null : (JSON.parse(text) as T);
}

function mapJobRow(row: JobRow): JobRecord {
  return {
    id: String(row.id),
    siteId: String(row.site_id),
    issueId: String(row.issue_id),
    zone: jsonOrNull<JobZone>(row.zone_json),
    crew: jsonOrNull<CrewMember[]>(row.crew_json) ?? [],
    plan: jsonOrNull<IsolationPlan>(row.plan_json),
    planHash: textOrNull(row.plan_hash),
    version: Number(row.version),
  };
}

function mapLockRow(row: LockRow): LockRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    deviceId: String(row.device_id),
    accountId: String(row.account_id),
    appliedAt: String(row.applied_at),
    removedAt: textOrNull(row.removed_at),
    removedBy: textOrNull(row.removed_by),
    removalReason: textOrNull(row.removal_reason),
  };
}

function mapGroundRow(row: GroundRow): GroundRecord {
  return {
    id: String(row.id),
    jobId: String(row.job_id),
    location: String(row.location),
    appliedBy: String(row.applied_by),
    appliedAt: String(row.applied_at),
    removedBy: textOrNull(row.removed_by),
    removedAt: textOrNull(row.removed_at),
  };
}

function jobIdFilter(jobIds: readonly string[]): string {
  if (jobIds.length === 1) {
    return 'job_id = ?';
  }
  return `job_id IN (${jobIds.map(() => '?').join(', ')})`;
}

/** Lists every work order stored for a site. */
export async function listJobsBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<JobRecord[]> {
  const rows = await db.query<JobRow>(
    'SELECT id, site_id, issue_id, zone_json, crew_json, plan_json, plan_hash, version FROM jobs WHERE site_id = ? ORDER BY id ASC',
    [siteId],
  );
  return rows.map(mapJobRow);
}

/** Fallback lookup by Jira issue id alone (handles moved work items). */
export async function findJobByIssueId(
  db: SqlExecutor,
  issueId: string,
): Promise<JobRecord | null> {
  const rows = await db.query<JobRow>(
    'SELECT id, site_id, issue_id, zone_json, crew_json, plan_json, plan_hash, version FROM jobs WHERE issue_id = ? ORDER BY id ASC',
    [issueId],
  );
  const first = rows[0];
  return first ? mapJobRow(first) : null;
}

/** Loads all locks (active and historical) across the given jobs. */
export async function listLocksForJobs(
  db: SqlExecutor,
  jobIds: readonly string[],
): Promise<LockRecord[]> {
  const unique = [...new Set(jobIds)].sort(compareIds);
  if (unique.length === 0) {
    return [];
  }
  const results: LockRecord[] = [];
  for (let i = 0; i < unique.length; i += SQL_BATCH_SIZE) {
    const batch = unique.slice(i, i + SQL_BATCH_SIZE);
    const rows = await db.query<LockRow>(
      `SELECT id, job_id, device_id, account_id, applied_at, removed_at, removed_by, removal_reason FROM locks WHERE ${jobIdFilter(batch)} ORDER BY applied_at ASC, id ASC`,
      batch,
    );
    results.push(...rows.map(mapLockRow));
  }
  return results.sort((a, b) => {
    const timeDelta = compareIds(a.appliedAt, b.appliedAt);
    return timeDelta !== 0 ? timeDelta : compareIds(a.id, b.id);
  });
}

/** Loads only currently active locks across the given jobs. */
export async function listActiveLocksForJobs(
  db: SqlExecutor,
  jobIds: readonly string[],
): Promise<LockRecord[]> {
  const unique = [...new Set(jobIds)].sort(compareIds);
  if (unique.length === 0) {
    return [];
  }
  const results: LockRecord[] = [];
  for (let i = 0; i < unique.length; i += SQL_BATCH_SIZE) {
    const batch = unique.slice(i, i + SQL_BATCH_SIZE);
    const rows = await db.query<LockRow>(
      `SELECT id, job_id, device_id, account_id, applied_at, removed_at, removed_by, removal_reason FROM locks WHERE ${jobIdFilter(batch)} AND removed_at IS NULL ORDER BY applied_at ASC, id ASC`,
      batch,
    );
    results.push(...rows.map(mapLockRow));
  }
  return results.sort((a, b) => {
    const timeDelta = compareIds(a.appliedAt, b.appliedAt);
    return timeDelta !== 0 ? timeDelta : compareIds(a.id, b.id);
  });
}

/** Loads only currently active grounds across the given jobs. */
export async function listActiveGroundsForJobs(
  db: SqlExecutor,
  jobIds: readonly string[],
): Promise<GroundRecord[]> {
  const unique = [...new Set(jobIds)].sort(compareIds);
  if (unique.length === 0) {
    return [];
  }
  const results: GroundRecord[] = [];
  for (let i = 0; i < unique.length; i += SQL_BATCH_SIZE) {
    const batch = unique.slice(i, i + SQL_BATCH_SIZE);
    const rows = await db.query<GroundRow>(
      `SELECT id, job_id, location, applied_by, applied_at, removed_by, removed_at FROM grounds WHERE ${jobIdFilter(batch)} AND removed_at IS NULL ORDER BY applied_at ASC, id ASC`,
      batch,
    );
    results.push(...rows.map(mapGroundRow));
  }
  return results.sort((a, b) => {
    const timeDelta = compareIds(a.appliedAt, b.appliedAt);
    return timeDelta !== 0 ? timeDelta : compareIds(a.id, b.id);
  });
}

function unknownIssueMeta(issueId: string, orphaned = false): JiraIssueMeta {
  return {
    issueId,
    key: null,
    summary: null,
    status: null,
    statusCategoryKey: null,
    orphaned,
  };
}

function parseIssueMetaBody(
  issueId: string,
  body: JiraIssueMetaBody,
  includeSummary: boolean,
): JiraIssueMeta {
  return {
    issueId,
    key: trimmedTextOrNull(body.key),
    summary: includeSummary ? trimmedTextOrNull(body.fields?.summary) : null,
    status: trimmedTextOrNull(body.fields?.status?.name),
    statusCategoryKey: trimmedTextOrNull(body.fields?.status?.statusCategory?.key),
    orphaned: false,
  };
}

async function bulkFetchBatch(
  requester: typeof asUser | typeof asApp,
  batch: readonly string[],
): Promise<Map<string, JiraIssueMetaBody> | null> {
  try {
    const response = await requester().requestJira(
      route`/rest/api/3/issue/bulkfetch`,
      {
        method: 'POST',
        headers: JSON_POST_HEADERS,
        body: JSON.stringify({
          issueIdsOrKeys: batch,
          fields: ['summary', 'status'],
        }),
      },
    );
    if (!response.ok) {
      return null;
    }
    const body = (await response.json()) as JiraBulkFetchBody;
    const found = new Map<string, JiraIssueMetaBody>();
    for (const issue of body.issues ?? []) {
      const id = trimmedTextOrNull(issue.id);
      if (id) {
        found.set(id, issue);
      }
    }
    return found;
  } catch {
    return null;
  }
}

/**
 * Resolves metadata for Jira work items in bulk using the calling user first.
 * For IDs omitted from the user's response, confirms via `asApp()` whether each
 * work item was deleted (absent from `asApp()` bulkfetch -> orphaned) or merely
 * restricted to the caller (present in `asApp()` -> summary hidden, not orphaned).
 */
export const fetchIssueMetaForUser: IssueMetaLookup = async (issueIds) => {
  const unique = [...new Set(issueIds)].filter((id) => id.length > 0);
  const result: Record<string, JiraIssueMeta> = {};
  const missingForUser: string[] = [];

  for (let i = 0; i < unique.length; i += ISSUE_LOOKUP_BATCH) {
    const batch = unique.slice(i, i + ISSUE_LOOKUP_BATCH);
    const userIssues = await bulkFetchBatch(asUser, batch);
    if (userIssues === null) {
      for (const issueId of batch) {
        result[issueId] = unknownIssueMeta(issueId, false);
      }
      continue;
    }
    for (const issueId of batch) {
      const issue = userIssues.get(issueId);
      if (issue) {
        result[issueId] = parseIssueMetaBody(issueId, issue, true);
      } else {
        missingForUser.push(issueId);
      }
    }
  }

  for (let i = 0; i < missingForUser.length; i += ISSUE_LOOKUP_BATCH) {
    const batch = missingForUser.slice(i, i + ISSUE_LOOKUP_BATCH);
    const appIssues = await bulkFetchBatch(asApp, batch);
    if (appIssues === null) {
      for (const issueId of batch) {
        result[issueId] = unknownIssueMeta(issueId, false);
      }
      continue;
    }
    for (const issueId of batch) {
      const issue = appIssues.get(issueId);
      result[issueId] = issue
        ? parseIssueMetaBody(issueId, issue, false)
        : unknownIssueMeta(issueId, true);
    }
  }

  return result;
};

/** Resolves metadata for Jira work items in bulk as the app (for validator contexts). */
export const fetchIssueMetaAsApp: IssueMetaLookup = async (issueIds) => {
  const unique = [...new Set(issueIds)].filter((id) => id.length > 0);
  const result: Record<string, JiraIssueMeta> = {};

  for (let i = 0; i < unique.length; i += ISSUE_LOOKUP_BATCH) {
    const batch = unique.slice(i, i + ISSUE_LOOKUP_BATCH);
    const appIssues = await bulkFetchBatch(asApp, batch);
    if (appIssues === null) {
      for (const issueId of batch) {
        result[issueId] = unknownIssueMeta(issueId, false);
      }
      continue;
    }
    for (const issueId of batch) {
      const issue = appIssues.get(issueId);
      result[issueId] = issue
        ? parseIssueMetaBody(issueId, issue, true)
        : unknownIssueMeta(issueId, true);
    }
  }

  return result;
};

export async function resolveIssueMeta(
  issueIds: readonly string[],
  lookup: IssueMetaLookup = fetchIssueMetaForUser,
): Promise<Record<string, JiraIssueMeta>> {
  const unique = [...new Set(issueIds)].filter((id) => id.length > 0);
  if (unique.length === 0) {
    return {};
  }
  try {
    const fetched = await lookup(unique);
    return Object.fromEntries(
      unique.map((issueId) => [
        issueId,
        fetched[issueId] ?? unknownIssueMeta(issueId, false),
      ]),
    );
  } catch {
    return Object.fromEntries(
      unique.map((issueId) => [issueId, unknownIssueMeta(issueId, false)]),
    );
  }
}

/** Attaches job and Jira issue metadata to active lock rows. */
export function buildSiteDeviceLocks(
  jobs: readonly JobRecord[],
  activeLockRows: readonly LockRecord[],
  issueMeta: Readonly<Record<string, JiraIssueMeta>>,
): SiteDeviceLock[] {
  const jobById = new Map(jobs.map((job) => [job.id, job]));
  const result: SiteDeviceLock[] = [];
  for (const lock of activeLockRows) {
    if (lock.removedAt !== null) {
      continue;
    }
    const job = jobById.get(lock.jobId);
    if (!job) {
      continue;
    }
    const meta = issueMeta[job.issueId];
    result.push({
      lockId: lock.id,
      jobId: job.id,
      jobVersion: job.version,
      issueId: job.issueId,
      issueKey: meta?.key ?? null,
      issueSummary: meta?.summary ?? null,
      deviceId: lock.deviceId,
      accountId: lock.accountId,
      appliedAt: lock.appliedAt,
      orphaned: meta?.orphaned ?? false,
    });
  }
  return result;
}

/** Lists work orders referencing each device on the site (zone, plan, or active locks). */
export function buildSiteDeviceJobs(
  jobs: readonly JobRecord[],
  activeLockRows: readonly LockRecord[],
  issueMeta: Readonly<Record<string, JiraIssueMeta>>,
): SiteDeviceJob[] {
  const lockedByJob = new Map<string, string[]>();
  for (const lock of activeLockRows) {
    if (lock.removedAt !== null) {
      continue;
    }
    const list = lockedByJob.get(lock.jobId) ?? [];
    list.push(lock.deviceId);
    lockedByJob.set(lock.jobId, list);
  }

  const entries: SiteDeviceJob[] = [];
  for (const job of jobs) {
    const activeForJob = lockedByJob.get(job.id) ?? [];
    const meta = issueMeta[job.issueId];
    const orphaned = meta?.orphaned ?? false;
    // Deleted work items with no active locks no longer affect the site.
    if (orphaned && activeForJob.length === 0) {
      continue;
    }
    const deviceSet = new Set<string>([
      ...(job.zone?.deviceIds ?? []),
      ...(job.plan?.cutPoints.map((point) => point.deviceId) ?? []),
      ...activeForJob,
    ]);
    if (deviceSet.size === 0) {
      continue;
    }
    entries.push({
      jobId: job.id,
      issueId: job.issueId,
      issueKey: meta?.key ?? null,
      issueSummary: meta?.summary ?? null,
      deviceIds: [...deviceSet].sort(compareIds),
      orphaned,
    });
  }

  return entries.sort((a, b) =>
    compareIds(a.issueKey ?? a.issueId, b.issueKey ?? b.issueId),
  );
}

/**
 * Returns the switch IDs that are currently open and actively locked by the
 * given lock rows, for passing as `preferredCutIds` to `planIsolation`.
 */
export function openLockedSwitchIds(
  devices: readonly Pick<SiteDevice, 'id' | 'type' | 'state'>[],
  activeLockRows: readonly Pick<LockRecord, 'deviceId' | 'removedAt'>[],
): string[] {
  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const ids = new Set<string>();
  for (const lock of activeLockRows) {
    if (lock.removedAt !== null) {
      continue;
    }
    const device = deviceById.get(lock.deviceId);
    if (device && isSwitchDeviceType(device.type) && device.state === 'open') {
      ids.add(device.id);
    }
  }
  return [...ids].sort(compareIds);
}

/**
 * Returns all switch IDs that currently hold at least one active lock
 * (regardless of open/closed state), for passing as `lockedDeviceIds` to `walkNetwork`.
 */
export function lockedSwitchIdsForWalk(
  devices: readonly Pick<SiteDevice, 'id' | 'type'>[],
  activeLockRows: readonly Pick<LockRecord, 'deviceId' | 'removedAt'>[],
): string[] {
  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const ids = new Set<string>();
  for (const lock of activeLockRows) {
    if (lock.removedAt !== null) {
      continue;
    }
    const device = deviceById.get(lock.deviceId);
    if (device && isSwitchDeviceType(device.type)) {
      ids.add(device.id);
    }
  }
  return [...ids].sort(compareIds);
}

const ACTIVE_PEER_STATUSES: ReadonlySet<string> = new Set([
  'isolating',
  'ready to work',
  'in progress',
  'work complete',
  're-energize',
]);

/**
 * True when a peer work order's Jira status indicates active work in progress.
 * Untouched `Planned` jobs and completed `Done` jobs return false unless they
 * still hold active locks or active grounds.
 */
export function isActivePeerJiraStatus(
  meta:
    | Pick<JiraIssueMeta, 'status' | 'statusCategoryKey' | 'orphaned'>
    | undefined,
): boolean {
  if (!meta || meta.orphaned) {
    return false;
  }
  const status = meta.status?.trim().toLowerCase() ?? '';
  if (status === 'done' || status === 'planned') {
    return false;
  }
  if (ACTIVE_PEER_STATUSES.has(status)) {
    return true;
  }
  return meta.statusCategoryKey?.trim().toLowerCase() === 'indeterminate';
}

export function peerJobLabel(
  job: Pick<JobRecord, 'issueId'>,
  meta: Pick<JiraIssueMeta, 'key' | 'orphaned'> | undefined,
): string {
  if (meta?.orphaned) {
    return 'a deleted work item (orphaned)';
  }
  if (meta?.key) {
    return meta.key;
  }
  return `work item ${job.issueId}`;
}

/**
 * Collects the Jira issue IDs of other jobs on the site that have active locks,
 * active grounds, or a saved work zone, so their metadata can be fetched once.
 */
export function collectPeerIssueIds(
  otherJobs: readonly JobRecord[],
  otherActiveLocks: readonly Pick<LockRecord, 'jobId' | 'removedAt'>[],
  otherActiveGrounds: readonly Pick<GroundRecord, 'jobId' | 'removedAt'>[],
): string[] {
  const activeJobIds = new Set<string>();
  for (const lock of otherActiveLocks) {
    if (lock.removedAt === null) {
      activeJobIds.add(lock.jobId);
    }
  }
  for (const ground of otherActiveGrounds) {
    if (ground.removedAt === null) {
      activeJobIds.add(ground.jobId);
    }
  }
  return [
    ...new Set(
      otherJobs
        .filter((job) => activeJobIds.has(job.id) || job.zone !== null)
        .map((job) => job.issueId),
    ),
  ];
}

/**
 * Builds the active peer jobs that must be protected during another work
 * order's restore sequence.
 */
export function buildActivePeerJobs(
  otherJobs: readonly JobRecord[],
  otherActiveLocks: readonly LockRecord[],
  otherActiveGrounds: readonly GroundRecord[],
  issueMeta: Readonly<Record<string, JiraIssueMeta>>,
): PeerJob[] {
  const locksByJob = new Map<string, string[]>();
  for (const lock of otherActiveLocks) {
    if (lock.removedAt !== null) {
      continue;
    }
    const list = locksByJob.get(lock.jobId) ?? [];
    list.push(lock.deviceId);
    locksByJob.set(lock.jobId, list);
  }

  const groundsByJob = new Map<string, string[]>();
  for (const ground of otherActiveGrounds) {
    if (ground.removedAt !== null) {
      continue;
    }
    const list = groundsByJob.get(ground.jobId) ?? [];
    list.push(ground.location);
    groundsByJob.set(ground.jobId, list);
  }

  const peers: PeerJob[] = [];
  for (const job of otherJobs) {
    const lockedDeviceIds = [...new Set(locksByJob.get(job.id) ?? [])].sort(
      compareIds,
    );
    const groundedDeviceIds = [...new Set(groundsByJob.get(job.id) ?? [])].sort(
      compareIds,
    );
    const meta = issueMeta[job.issueId];
    const orphaned = meta?.orphaned ?? false;
    const hasLocks = lockedDeviceIds.length > 0;
    const hasGrounds = !orphaned && groundedDeviceIds.length > 0;
    const hasActiveZone = job.zone !== null && isActivePeerJiraStatus(meta);

    if (!hasLocks && !hasGrounds && !hasActiveZone) {
      continue;
    }

    const orphanedLockOnly = orphaned && !hasGrounds;
    peers.push({
      jobId: job.id,
      label: peerJobLabel(job, meta),
      zone:
        !orphanedLockOnly && job.zone
          ? {
              deviceIds: [...job.zone.deviceIds],
              linkIds: [...job.zone.linkIds],
            }
          : null,
      cutPointIds: orphanedLockOnly
        ? []
        : [...new Set(job.plan?.cutPoints.map((point) => point.deviceId) ?? [])].sort(
            compareIds,
          ),
      lockedDeviceIds,
      groundedDeviceIds,
    });
  }

  return peers.sort(
    (a, b) => compareIds(a.label, b.label) || compareIds(a.jobId, b.jobId),
  );
}
