import type { DeviceType, LinkKind, SwitchState } from '../engine/types';
import type { EventRecord, SiteDevice, SiteLink, SiteRecord } from '../shared/types';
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
): Promise<number> {
  const res = await db.execute(
    'UPDATE sites SET version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?',
    [updatedAt, updatedBy, siteId],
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

export async function listEventsBySite(
  db: SqlExecutor,
  siteId: string,
): Promise<EventRecord[]> {
  const rows = await db.query<EventRow>(
    'SELECT id, site_id, job_id, kind, actor, at, payload_json FROM events WHERE site_id = ? ORDER BY at ASC, id ASC',
    [siteId],
  );
  return rows.map(mapEventRow);
}
