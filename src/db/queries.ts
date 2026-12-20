import type { DeviceType, IsolationPlan, LinkKind, SwitchState } from '../engine/types';
import type {
  CrewMember,
  DeadTestRecord,
  DeadTestResult,
  EventRecord,
  GroundRecord,
  JobRecord,
  JobZone,
  LockRecord,
  SiteDevice,
  SiteLink,
  SiteRecord,
} from '../shared/types';
import type { SqlExecutor } from './client';

interface SiteRow extends Record<string, unknown> {
  id: string;
  project_id: string;
  name: string;
  version: number | string;
  updated_at: string;
  updated_by: string;
}

interface DeviceRow extends Record<string, unknown> {
  site_id: string;
  id: string;
  type: string;
  name: string;
  x: number | string;
  y: number | string;
  normal_state: string;
  state: string;
  can_self_close: number | string | boolean;
  version: number | string;
}

interface LinkRow extends Record<string, unknown> {
  site_id: string;
  id: string;
  from_device: string;
  to_device: string;
  kind: string;
}

interface EventRow extends Record<string, unknown> {
  id: string;
  site_id: string;
  job_id: string | null;
  kind: string;
  actor: string;
  at: string;
  payload_json: string;
}

function mapSiteRow(row: SiteRow): SiteRecord {
  return {
    id: String(row.id),
    projectId: String(row.project_id),
    name: String(row.name),
    version: Number(row.version),
    updatedAt: String(row.updated_at),
    updatedBy: String(row.updated_by),
  };
}

function mapDeviceRow(row: DeviceRow): SiteDevice {
  return {
    id: String(row.id),
    type: String(row.type) as DeviceType,
    name: String(row.name),
    x: Number(row.x),
    y: Number(row.y),
    normalState: String(row.normal_state) as SwitchState,
    state: String(row.state) as SwitchState,
    canSelfClose: Boolean(Number(row.can_self_close)),
    version: Number(row.version),
  };
}

function mapLinkRow(row: LinkRow): SiteLink {
  return {
    id: String(row.id),
    from: String(row.from_device),
    to: String(row.to_device),
    kind: String(row.kind) as LinkKind,
  };
}

function mapEventRow(row: EventRow): EventRecord {
  let payload: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(String(row.payload_json));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      payload = parsed as Record<string, unknown>;
    }
  } catch {
    payload = {};
  }
  return {
    id: String(row.id),
    siteId: String(row.site_id),
    jobId: row.job_id === null || row.job_id === undefined ? null : String(row.job_id),
    kind: String(row.kind),
    actor: String(row.actor),
    at: String(row.at),
    payload,
  };
}

export async function findSiteByProjectId(
  db: SqlExecutor,
  projectId: string,
): Promise<SiteRecord | null> {
  const rows = await db.query<SiteRow>(
    'SELECT id, project_id, name, version, updated_at, updated_by FROM sites WHERE project_id = ?',
    [projectId],
  );
  const first = rows[0];
  return first ? mapSiteRow(first) : null;
}

export async function insertSiteIgnore(
  db: SqlExecutor,
  site: SiteRecord,
): Promise<number> {
  const res = await db.execute(
    'INSERT IGNORE INTO sites (id, project_id, name, version, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
    [
      site.id,
      site.projectId,
      site.name,
      site.version,
      site.updatedAt,
      site.updatedBy,
    ],
  );
  return res.affectedRows;
}

export async function updateSiteWithVersion(
  db: SqlExecutor,
  siteId: string,
  name: string,
  updatedAt: string,
  updatedBy: string,
  expectedVersion: number,
): Promise<number> {
  const res = await db.execute(
    'UPDATE sites SET name = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND version = ?',
    [name, updatedAt, updatedBy, siteId, expectedVersion],
  );
  return res.affectedRows;
}

export async function touchSiteVersion(
  db: SqlExecutor,
  siteId: string,
  updatedAt: string,
  updatedBy: string,
  expectedVersion: number,
): Promise<number> {
  const res = await db.execute(
    'UPDATE sites SET version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND version = ?',
    [updatedAt, updatedBy, siteId, expectedVersion],
  );
  return res.affectedRows;
}

/** Undoes a version bump whose write did not finish, unless someone has saved since. */
export async function restoreSiteVersion(
  db: SqlExecutor,
  siteId: string,
  bumpedVersion: number,
  previousVersion: number,
): Promise<number> {
  const res = await db.execute(
    'UPDATE sites SET version = ? WHERE id = ? AND version = ?',
    [previousVersion, siteId, bumpedVersion],
  );
  return res.affectedRows;
}

export async function listDevicesBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<SiteDevice[]> {
  const rows = await db.query<DeviceRow>(
    'SELECT site_id, id, type, name, x, y, normal_state, state, can_self_close, version FROM devices WHERE site_id = ? ORDER BY id ASC',
    [siteId],
  );
  return rows.map(mapDeviceRow);
}

export async function findDeviceById(
  db: SqlExecutor,
  siteId: string,
  deviceId: string,
): Promise<SiteDevice | null> {
  const rows = await db.query<DeviceRow>(
    'SELECT site_id, id, type, name, x, y, normal_state, state, can_self_close, version FROM devices WHERE site_id = ? AND id = ?',
    [siteId, deviceId],
  );
  const first = rows[0];
  return first ? mapDeviceRow(first) : null;
}

export async function insertDevicesIgnore(
  db: SqlExecutor,
  siteId: string,
  devices: readonly SiteDevice[],
): Promise<number> {
  if (devices.length === 0) {
    return 0;
  }
  const placeholders = devices
    .map(() => '(?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    .join(', ');
  const params: (string | number)[] = [];
  for (const device of devices) {
    params.push(
      siteId,
      device.id,
      device.type,
      device.name,
      device.x,
      device.y,
      device.normalState,
      device.state,
      device.canSelfClose ? 1 : 0,
      device.version,
    );
  }
  const res = await db.execute(
    `INSERT IGNORE INTO devices (site_id, id, type, name, x, y, normal_state, state, can_self_close, version) VALUES ${placeholders}`,
    params,
  );
  return res.affectedRows;
}

export async function updateDeviceStateWithVersion(
  db: SqlExecutor,
  siteId: string,
  deviceId: string,
  nextState: SwitchState,
  expectedVersion: number,
): Promise<number> {
  const res = await db.execute(
    'UPDATE devices SET state = ?, version = version + 1 WHERE site_id = ? AND id = ? AND version = ?',
    [nextState, siteId, deviceId, expectedVersion],
  );
  return res.affectedRows;
}

export async function deleteDevicesBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<number> {
  const res = await db.execute('DELETE FROM devices WHERE site_id = ?', [
    siteId,
  ]);
  return res.affectedRows;
}

export async function listLinksBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<SiteLink[]> {
  const rows = await db.query<LinkRow>(
    'SELECT site_id, id, from_device, to_device, kind FROM links WHERE site_id = ? ORDER BY id ASC',
    [siteId],
  );
  return rows.map(mapLinkRow);
}

export async function insertLinksIgnore(
  db: SqlExecutor,
  siteId: string,
  links: readonly SiteLink[],
): Promise<number> {
  if (links.length === 0) {
    return 0;
  }
  const placeholders = links.map(() => '(?, ?, ?, ?, ?)').join(', ');
  const params: string[] = [];
  for (const link of links) {
    params.push(siteId, link.id, link.from, link.to, link.kind);
  }
  const res = await db.execute(
    `INSERT IGNORE INTO links (site_id, id, from_device, to_device, kind) VALUES ${placeholders}`,
    params,
  );
  return res.affectedRows;
}

export async function deleteLinksBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<number> {
  const res = await db.execute('DELETE FROM links WHERE site_id = ?', [siteId]);
  return res.affectedRows;
}

export async function insertEvent(
  db: SqlExecutor,
  event: EventRecord,
): Promise<void> {
  await db.execute(
    'INSERT INTO events (id, site_id, job_id, kind, actor, at, payload_json) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [
      event.id,
      event.siteId,
      event.jobId,
      event.kind,
      event.actor,
      event.at,
      JSON.stringify(event.payload),
    ],
  );
}

export const DEMO_RESET_EVENT = 'demo_reset';

export interface ResetMarker {
  id: string;
  at: string;
}

/** The newest reset of a site, or null when it was never reset. */
export async function findLatestResetEvent(
  db: SqlExecutor,
  siteId: string,
): Promise<ResetMarker | null> {
  const rows = await db.query<{ id: string; at: string }>(
    'SELECT id, at FROM events WHERE site_id = ? AND kind = ? ORDER BY at ASC, id ASC',
    [siteId, DEMO_RESET_EVENT],
  );
  const last = rows.at(-1);
  return last ? { id: String(last.id), at: String(last.at) } : null;
}

/** True for an event written after the reset, which is never shown itself. */
function isAfterReset(event: EventRecord, reset: ResetMarker): boolean {
  return event.at > reset.at || (event.at === reset.at && event.id > reset.id);
}

/**
 * Events stay in the table for good. After a reset, a site reads only what
 * was written since, so the restored demo starts with a clean log.
 */
async function readEventsSince(
  db: SqlExecutor,
  siteId: string,
  since: string | null,
  extra: { column: 'job_id' | 'kind'; value: string } | null,
): Promise<EventRecord[]> {
  const reset = await findLatestResetEvent(db, siteId);
  let effectiveSince = since;
  if (reset && (effectiveSince === null || reset.at > effectiveSince)) {
    effectiveSince = reset.at;
  }
  const conditions = ['site_id = ?'];
  const params: string[] = [siteId];
  if (extra) {
    conditions.push(`${extra.column} = ?`);
    params.push(extra.value);
  }
  if (effectiveSince !== null) {
    conditions.push('at >= ?');
    params.push(effectiveSince);
  }
  const rows = await db.query<EventRow>(
    `SELECT id, site_id, job_id, kind, actor, at, payload_json FROM events WHERE ${conditions.join(' AND ')} ORDER BY at ASC, id ASC`,
    params,
  );
  const events = rows.map(mapEventRow);
  return reset ? events.filter((event) => isAfterReset(event, reset)) : events;
}

export async function listEventsBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<EventRecord[]> {
  return readEventsSince(db, siteId, null, null);
}

/** Events on a site from a moment on, that moment included. */
export async function listSiteEventsSince(
  db: SqlExecutor,
  siteId: string,
  since: string,
): Promise<EventRecord[]> {
  return readEventsSince(db, siteId, since, null);
}

/** Every event of one work order. */
export async function listEventsByJob(
  db: SqlExecutor,
  siteId: string,
  jobId: string,
): Promise<EventRecord[]> {
  return readEventsSince(db, siteId, null, { column: 'job_id', value: jobId });
}

/** Switch changes on a site from a moment on, that moment included. */
export async function listSwitchEventsSince(
  db: SqlExecutor,
  siteId: string,
  since: string,
): Promise<EventRecord[]> {
  return readEventsSince(db, siteId, since, {
    column: 'kind',
    value: 'device_toggled',
  });
}

const DELETE_BATCH_SIZE = 50;

async function deleteByJobIds(
  db: SqlExecutor,
  table: 'locks' | 'tests' | 'grounds',
  jobIds: readonly string[],
): Promise<number> {
  const unique = [...new Set(jobIds)];
  let removed = 0;
  for (let i = 0; i < unique.length; i += DELETE_BATCH_SIZE) {
    const batch = unique.slice(i, i + DELETE_BATCH_SIZE);
    const res = await db.execute(
      `DELETE FROM ${table} WHERE job_id IN (${batch.map(() => '?').join(', ')})`,
      batch,
    );
    removed += res.affectedRows;
  }
  return removed;
}

export async function deleteLocksByJobs(
  db: SqlExecutor,
  jobIds: readonly string[],
): Promise<number> {
  return deleteByJobIds(db, 'locks', jobIds);
}

export async function deleteTestsByJobs(
  db: SqlExecutor,
  jobIds: readonly string[],
): Promise<number> {
  return deleteByJobIds(db, 'tests', jobIds);
}

export async function deleteGroundsByJobs(
  db: SqlExecutor,
  jobIds: readonly string[],
): Promise<number> {
  return deleteByJobIds(db, 'grounds', jobIds);
}

export async function deleteJobsBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<number> {
  const res = await db.execute('DELETE FROM jobs WHERE site_id = ?', [siteId]);
  return res.affectedRows;
}

/** Renames the site and moves its version on, so an open tab cannot save over a reset. */
export async function resetSiteRecord(
  db: SqlExecutor,
  siteId: string,
  name: string,
  updatedAt: string,
  updatedBy: string,
): Promise<number> {
  const res = await db.execute(
    'UPDATE sites SET name = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?',
    [name, updatedAt, updatedBy, siteId],
  );
  return res.affectedRows;
}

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

interface TestRow extends Record<string, unknown> {
  id: string;
  job_id: string;
  account_id: string;
  location: string;
  result: string;
  recorded_at: string;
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

function textOrNull(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

/** Throws on malformed JSON: a damaged zone or plan must never read as "not set". */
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

export async function findJobByIssue(
  db: SqlExecutor,
  siteId: string,
  issueId: string,
): Promise<JobRecord | null> {
  const rows = await db.query<JobRow>(
    'SELECT id, site_id, issue_id, zone_json, crew_json, plan_json, plan_hash, version FROM jobs WHERE site_id = ? AND issue_id = ?',
    [siteId, issueId],
  );
  const first = rows[0];
  return first ? mapJobRow(first) : null;
}

/** Creates an empty job. Does nothing when the work item already has one. */
export async function insertJobIgnore(
  db: SqlExecutor,
  jobId: string,
  siteId: string,
  issueId: string,
): Promise<number> {
  const res = await db.execute(
    'INSERT IGNORE INTO jobs (id, site_id, issue_id, version) VALUES (?, ?, ?, ?)',
    [jobId, siteId, issueId, 1],
  );
  return res.affectedRows;
}

/** Saves the work zone with its plan. Returns 0 when someone else changed the job first. */
export async function updateJobZoneWithVersion(
  db: SqlExecutor,
  jobId: string,
  zone: JobZone,
  plan: IsolationPlan,
  planHash: string,
  expectedVersion: number,
): Promise<number> {
  const res = await db.execute(
    'UPDATE jobs SET zone_json = ?, plan_json = ?, plan_hash = ?, version = version + 1 WHERE id = ? AND version = ?',
    [
      JSON.stringify(zone),
      JSON.stringify(plan),
      planHash,
      jobId,
      expectedVersion,
    ],
  );
  return res.affectedRows;
}

/** Saves who is in the crew. Returns 0 when someone else changed the job first. */
export async function updateJobCrewWithVersion(
  db: SqlExecutor,
  jobId: string,
  crew: readonly CrewMember[],
  expectedVersion: number,
): Promise<number> {
  const res = await db.execute(
    'UPDATE jobs SET crew_json = ?, version = version + 1 WHERE id = ? AND version = ?',
    [JSON.stringify(crew), jobId, expectedVersion],
  );
  return res.affectedRows;
}

/** Undoes a job version bump whose outside write failed, unless someone has acted since. */
export async function restoreJobVersion(
  db: SqlExecutor,
  jobId: string,
  bumpedVersion: number,
  previousVersion: number,
): Promise<number> {
  const res = await db.execute(
    'UPDATE jobs SET version = ? WHERE id = ? AND version = ?',
    [previousVersion, jobId, bumpedVersion],
  );
  return res.affectedRows;
}

export async function insertLock(
  db: SqlExecutor,
  lock: Pick<LockRecord, 'id' | 'jobId' | 'deviceId' | 'accountId' | 'appliedAt'>,
): Promise<void> {
  await db.execute(
    'INSERT INTO locks (id, job_id, device_id, account_id, applied_at) VALUES (?, ?, ?, ?, ?)',
    [lock.id, lock.jobId, lock.deviceId, lock.accountId, lock.appliedAt],
  );
}

/** Marks a lock as removed. Returns 0 when it was already off. */
export async function markLockRemoved(
  db: SqlExecutor,
  lockId: string,
  removedAt: string,
  removedBy: string,
  reason: string | null,
): Promise<number> {
  const res = await db.execute(
    'UPDATE locks SET removed_at = ?, removed_by = ?, removal_reason = ? WHERE id = ? AND removed_at IS NULL',
    [removedAt, removedBy, reason, lockId],
  );
  return res.affectedRows;
}

export async function listLocksByJob(
  db: SqlExecutor,
  jobId: string,
): Promise<LockRecord[]> {
  const rows = await db.query<LockRow>(
    'SELECT id, job_id, device_id, account_id, applied_at, removed_at, removed_by, removal_reason FROM locks WHERE job_id = ? ORDER BY applied_at ASC, id ASC',
    [jobId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    jobId: String(row.job_id),
    deviceId: String(row.device_id),
    accountId: String(row.account_id),
    appliedAt: String(row.applied_at),
    removedAt: textOrNull(row.removed_at),
    removedBy: textOrNull(row.removed_by),
    removalReason: textOrNull(row.removal_reason),
  }));
}

export async function insertDeadTest(
  db: SqlExecutor,
  test: DeadTestRecord,
): Promise<void> {
  await db.execute(
    'INSERT INTO tests (id, job_id, account_id, location, result, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
    [test.id, test.jobId, test.accountId, test.location, test.result, test.recordedAt],
  );
}

export async function insertGround(
  db: SqlExecutor,
  ground: Pick<GroundRecord, 'id' | 'jobId' | 'location' | 'appliedBy' | 'appliedAt'>,
): Promise<void> {
  await db.execute(
    'INSERT INTO grounds (id, job_id, location, applied_by, applied_at) VALUES (?, ?, ?, ?, ?)',
    [ground.id, ground.jobId, ground.location, ground.appliedBy, ground.appliedAt],
  );
}

/** Marks a ground as removed. Returns 0 when it was already off. */
export async function markGroundRemoved(
  db: SqlExecutor,
  groundId: string,
  removedAt: string,
  removedBy: string,
): Promise<number> {
  const res = await db.execute(
    'UPDATE grounds SET removed_at = ?, removed_by = ? WHERE id = ? AND removed_at IS NULL',
    [removedAt, removedBy, groundId],
  );
  return res.affectedRows;
}

export async function listTestsByJob(
  db: SqlExecutor,
  jobId: string,
): Promise<DeadTestRecord[]> {
  const rows = await db.query<TestRow>(
    'SELECT id, job_id, account_id, location, result, recorded_at FROM tests WHERE job_id = ? ORDER BY recorded_at ASC, id ASC',
    [jobId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    jobId: String(row.job_id),
    accountId: String(row.account_id),
    location: String(row.location),
    result: String(row.result) as DeadTestResult,
    recordedAt: String(row.recorded_at),
  }));
}

export async function listGroundsByJob(
  db: SqlExecutor,
  jobId: string,
): Promise<GroundRecord[]> {
  const rows = await db.query<GroundRow>(
    'SELECT id, job_id, location, applied_by, applied_at, removed_by, removed_at FROM grounds WHERE job_id = ? ORDER BY applied_at ASC, id ASC',
    [jobId],
  );
  return rows.map((row) => ({
    id: String(row.id),
    jobId: String(row.job_id),
    location: String(row.location),
    appliedBy: String(row.applied_by),
    appliedAt: String(row.applied_at),
    removedBy: textOrNull(row.removed_by),
    removedAt: textOrNull(row.removed_at),
  }));
}
