import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { SqlExecuteResult, SqlExecutor, SqlParam } from '../../src/db/client';
import { SCHEMA_MIGRATIONS } from '../../src/db/migrations';
import {
  extractCallerContext,
  type JiraPermissions,
  type PermissionChecker,
} from '../../src/services/auth';
import { getSiteEvents } from '../../src/services/events';
import { buildHospitalSeedData } from '../../src/services/seed';
import {
  createBlankSite,
  getSite,
  saveSite,
  seedDemo,
  toggleDevice,
} from '../../src/services/sites';
import type { CallerContext } from '../../src/shared/types';
import hospitalGolden from './golden/hospital-substation.json';

interface RecordedStatement {
  statement: string;
  params: readonly SqlParam[];
}

interface FakeSiteRow {
  id: string;
  project_id: string;
  name: string;
  version: number;
  updated_at: string;
  updated_by: string;
}

interface FakeDeviceRow {
  site_id: string;
  id: string;
  type: string;
  name: string;
  x: number;
  y: number;
  normal_state: string;
  state: string;
  can_self_close: number;
  version: number;
}

interface FakeLinkRow {
  site_id: string;
  id: string;
  from_device: string;
  to_device: string;
  kind: string;
}

interface FakeEventRow {
  id: string;
  site_id: string;
  job_id: string | null;
  kind: string;
  actor: string;
  at: string;
  payload_json: string;
}

class InMemorySqlExecutor implements SqlExecutor {
  readonly sites = new Map<string, FakeSiteRow>();
  readonly devices = new Map<string, FakeDeviceRow>();
  readonly links = new Map<string, FakeLinkRow>();
  readonly events: FakeEventRow[] = [];
  readonly history: RecordedStatement[] = [];
  readonly ddls: string[] = [];

  private record(statement: string, params: readonly SqlParam[]): void {
    const normalized = statement.replace(/\s+/g, ' ').trim();
    const placeholderCount = (normalized.match(/\?/g) ?? []).length;
    if (placeholderCount !== params.length) {
      throw new Error(
        `Placeholder mismatch: expected ${placeholderCount} params, got ${params.length} for: ${normalized}`,
      );
    }
    if (/^\s*(UPDATE|DELETE)\s+.*?\bevents\b/i.test(normalized)) {
      throw new Error(`Append-only violation on events table: ${normalized}`);
    }
    this.history.push({ statement: normalized, params: [...params] });
  }

  async executeDDL(statement: string): Promise<void> {
    this.ddls.push(statement);
  }

  async query<Row extends Record<string, unknown>>(
    statement: string,
    params: readonly SqlParam[] = [],
  ): Promise<Row[]> {
    this.record(statement, params);
    const sql = statement.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('SELECT id, project_id, name, version, updated_at, updated_by FROM sites WHERE project_id = ?')) {
      const projectId = String(params[0]);
      const match = [...this.sites.values()].find((s) => s.project_id === projectId);
      return match ? ([{ ...match }] as unknown as Row[]) : [];
    }

    if (sql.startsWith('SELECT site_id, id, type, name, x, y, normal_state, state, can_self_close, version FROM devices WHERE site_id = ? AND id = ?')) {
      const key = `${String(params[0])}::${String(params[1])}`;
      const match = this.devices.get(key);
      return match ? ([{ ...match }] as unknown as Row[]) : [];
    }

    if (sql.startsWith('SELECT site_id, id, type, name, x, y, normal_state, state, can_self_close, version FROM devices WHERE site_id = ? ORDER BY id ASC')) {
      const siteId = String(params[0]);
      const rows = [...this.devices.values()]
        .filter((d) => d.site_id === siteId)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((d) => ({ ...d }));
      return rows as unknown as Row[];
    }

    if (sql.startsWith('SELECT site_id, id, from_device, to_device, kind FROM links WHERE site_id = ? ORDER BY id ASC')) {
      const siteId = String(params[0]);
      const rows = [...this.links.values()]
        .filter((l) => l.site_id === siteId)
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .map((l) => ({ ...l }));
      return rows as unknown as Row[];
    }

    if (sql.startsWith('SELECT id, at FROM events WHERE site_id = ? AND kind = ?')) {
      const [siteId, kind] = params.map(String);
      const rows = this.events
        .filter((e) => e.site_id === siteId && e.kind === kind)
        .map((e) => ({ id: e.id, at: e.at }));
      return rows as unknown as Row[];
    }

    if (sql.startsWith('SELECT id, site_id, job_id, kind, actor, at, payload_json FROM events WHERE site_id = ? ORDER BY at ASC, id ASC')) {
      const siteId = String(params[0]);
      const rows = this.events
        .filter((e) => e.site_id === siteId)
        .sort((a, b) => {
          if (a.at !== b.at) return a.at < b.at ? -1 : 1;
          return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
        })
        .map((e) => ({ ...e }));
      return rows as unknown as Row[];
    }

    if (sql.includes('FROM jobs WHERE site_id = ?')) {
      return [] as unknown as Row[];
    }

    if (sql.includes('FROM locks WHERE job_id')) {
      return [] as unknown as Row[];
    }

    throw new Error(`Unsupported query in fake SQL: ${sql}`);
  }

  async execute(
    statement: string,
    params: readonly SqlParam[] = [],
  ): Promise<SqlExecuteResult> {
    this.record(statement, params);
    const sql = statement.replace(/\s+/g, ' ').trim();

    if (sql.startsWith('INSERT IGNORE INTO sites')) {
      const id = String(params[0]);
      const projectId = String(params[1]);
      const exists =
        this.sites.has(id) ||
        [...this.sites.values()].some((s) => s.project_id === projectId);
      if (exists) {
        return { affectedRows: 0 };
      }
      this.sites.set(id, {
        id,
        project_id: projectId,
        name: String(params[2]),
        version: Number(params[3]),
        updated_at: String(params[4]),
        updated_by: String(params[5]),
      });
      return { affectedRows: 1 };
    }

    if (sql.startsWith('UPDATE sites SET name = ?, version = version + 1, updated_at = ?, updated_by = ? WHERE id = ? AND version = ?')) {
      const site = this.sites.get(String(params[3]));
      const expectedVersion = Number(params[4]);
      if (!site || site.version !== expectedVersion) {
        return { affectedRows: 0 };
      }
      site.name = String(params[0]);
      site.version += 1;
      site.updated_at = String(params[1]);
      site.updated_by = String(params[2]);
      return { affectedRows: 1 };
    }

    if (sql.startsWith('DELETE FROM devices WHERE site_id = ?')) {
      const siteId = String(params[0]);
      let removed = 0;
      for (const [key, row] of this.devices.entries()) {
        if (row.site_id === siteId) {
          this.devices.delete(key);
          removed += 1;
        }
      }
      return { affectedRows: removed };
    }

    if (sql.startsWith('DELETE FROM links WHERE site_id = ?')) {
      const siteId = String(params[0]);
      let removed = 0;
      for (const [key, row] of this.links.entries()) {
        if (row.site_id === siteId) {
          this.links.delete(key);
          removed += 1;
        }
      }
      return { affectedRows: removed };
    }

    if (sql.startsWith('UPDATE sites SET version = version + 1, updated_at = ?, updated_by = ? WHERE id = ?')) {
      const site = this.sites.get(String(params[2]));
      if (!site) return { affectedRows: 0 };
      site.version += 1;
      site.updated_at = String(params[0]);
      site.updated_by = String(params[1]);
      return { affectedRows: 1 };
    }

    if (sql.startsWith('INSERT IGNORE INTO devices')) {
      let affected = 0;
      for (let i = 0; i < params.length; i += 10) {
        const siteId = String(params[i]);
        const id = String(params[i + 1]);
        const key = `${siteId}::${id}`;
        if (this.devices.has(key)) {
          continue;
        }
        this.devices.set(key, {
          site_id: siteId,
          id,
          type: String(params[i + 2]),
          name: String(params[i + 3]),
          x: Number(params[i + 4]),
          y: Number(params[i + 5]),
          normal_state: String(params[i + 6]),
          state: String(params[i + 7]),
          can_self_close: Number(params[i + 8]),
          version: Number(params[i + 9]),
        });
        affected += 1;
      }
      return { affectedRows: affected };
    }

    if (sql.startsWith('UPDATE devices SET state = ?, version = version + 1 WHERE site_id = ? AND id = ? AND version = ?')) {
      const nextState = String(params[0]);
      const siteId = String(params[1]);
      const deviceId = String(params[2]);
      const expectedVersion = Number(params[3]);
      const key = `${siteId}::${deviceId}`;
      const device = this.devices.get(key);
      if (!device || device.version !== expectedVersion) {
        return { affectedRows: 0 };
      }
      device.state = nextState;
      device.version += 1;
      return { affectedRows: 1 };
    }

    if (sql.startsWith('INSERT IGNORE INTO links')) {
      let affected = 0;
      for (let i = 0; i < params.length; i += 5) {
        const siteId = String(params[i]);
        const id = String(params[i + 1]);
        const key = `${siteId}::${id}`;
        if (this.links.has(key)) {
          continue;
        }
        this.links.set(key, {
          site_id: siteId,
          id,
          from_device: String(params[i + 2]),
          to_device: String(params[i + 3]),
          kind: String(params[i + 4]),
        });
        affected += 1;
      }
      return { affectedRows: affected };
    }

    if (sql.startsWith('INSERT INTO events')) {
      this.events.push({
        id: String(params[0]),
        site_id: String(params[1]),
        job_id: params[2] === null ? null : String(params[2]),
        kind: String(params[3]),
        actor: String(params[4]),
        at: String(params[5]),
        payload_json: String(params[6]),
      });
      return { affectedRows: 1 };
    }

    throw new Error(`Unsupported execute in fake SQL: ${sql}`);
  }
}

const PLANNER_PERMS: JiraPermissions = {
  administerProjects: true,
  editIssues: true,
  browseProjects: true,
};

const CREW_PERMS: JiraPermissions = {
  administerProjects: false,
  editIssues: true,
  browseProjects: true,
};

const VIEWER_PERMS: JiraPermissions = {
  administerProjects: false,
  editIssues: false,
  browseProjects: true,
};

const NO_ACCESS_PERMS: JiraPermissions = {
  administerProjects: false,
  editIssues: false,
  browseProjects: false,
};

function makePermissionChecker(
  byAccount: Record<string, JiraPermissions>,
): PermissionChecker {
  return async (_projectId, accountId) =>
    byAccount[accountId] ?? NO_ACCESS_PERMS;
}

const plannerCaller: CallerContext = {
  accountId: 'acc-planner',
  projectId: '10001',
  projectKey: 'PLAT',
};

const crewCaller: CallerContext = {
  accountId: 'acc-crew',
  projectId: '10001',
  projectKey: 'PLAT',
};

const viewerCaller: CallerContext = {
  accountId: 'acc-viewer',
  projectId: '10001',
  projectKey: 'PLAT',
};

const outsiderCaller: CallerContext = {
  accountId: 'acc-outsider',
  projectId: '10001',
  projectKey: 'PLAT',
};

const perms = makePermissionChecker({
  'acc-planner': PLANNER_PERMS,
  'acc-crew': CREW_PERMS,
  'acc-viewer': VIEWER_PERMS,
  'acc-outsider': NO_ACCESS_PERMS,
});

function makeClock(): () => string {
  let tick = 0;
  return () => {
    tick += 1;
    return `2026-12-14T00:00:${String(tick).padStart(2, '0')}.000Z`;
  };
}

function makeIds(): () => string {
  let seq = 0;
  return () => {
    seq += 1;
    return `id-${String(seq).padStart(4, '0')}`;
  };
}

describe('auth context extraction', () => {
  it('extracts accountId and projectId strictly from Forge context', () => {
    const res = extractCallerContext({
      accountId: 'acc-123',
      extension: { project: { id: '10042', key: 'DEMO' } },
    });
    expect(res).toEqual({
      ok: true,
      data: { accountId: 'acc-123', projectId: '10042', projectKey: 'DEMO' },
    });
  });

  it('rejects missing accountId or projectId with FORBIDDEN', () => {
    expect(extractCallerContext({ extension: { project: { id: '10042' } } }).ok).toBe(
      false,
    );
    expect(extractCallerContext({ accountId: 'acc-123' }).ok).toBe(false);
    expect(extractCallerContext(undefined).ok).toBe(false);
  });
});

describe('hospital substation seed topology', () => {
  it('matches the canonical hospital-substation golden fixture on every device and link', () => {
    const seed = buildHospitalSeedData();
    expect(seed.devices).toHaveLength(25);
    expect(seed.links).toHaveLength(24);

    for (const d of seed.devices) {
      expect(d.x % 16).toBe(0);
      expect(d.y % 16).toBe(0);
    }

    const expectedDevices = hospitalGolden.network.devices.map((d) => ({
      ...d,
      version: 1,
    }));
    expect(seed.devices).toEqual(expectedDevices);
    expect(seed.links).toEqual(hospitalGolden.network.links);
  });
});

describe('site services: permissions, seeding, toggling, conflicts, and isolation', () => {
  it('returns null site on first open and assigns roles accurately', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const plannerRes = await getSite(deps, plannerCaller);
    expect(plannerRes.ok).toBe(true);
    if (plannerRes.ok) {
      expect(plannerRes.data.site).toBeNull();
      expect(plannerRes.data.role).toBe('Planner');
    }

    const crewRes = await getSite(deps, crewCaller);
    expect(crewRes.ok).toBe(true);
    if (crewRes.ok) {
      expect(crewRes.data.role).toBe('Crew');
    }

    const viewerRes = await getSite(deps, viewerCaller);
    expect(viewerRes.ok).toBe(true);
    if (viewerRes.ok) {
      expect(viewerRes.data.role).toBe('Viewer');
    }

    const outsiderRes = await getSite(deps, outsiderCaller);
    expect(outsiderRes.ok).toBe(false);
    if (!outsiderRes.ok) {
      expect(outsiderRes.code).toBe('FORBIDDEN');
    }
  });

  it('refuses seedDemo, createBlankSite, and toggleDevice for Crew and Viewer', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    for (const nonAdmin of [crewCaller, viewerCaller, outsiderCaller]) {
      const seedRes = await seedDemo(deps, nonAdmin);
      expect(seedRes.ok).toBe(false);
      if (!seedRes.ok) expect(seedRes.code).toBe('FORBIDDEN');

      const blankRes = await createBlankSite(deps, nonAdmin);
      expect(blankRes.ok).toBe(false);
      if (!blankRes.ok) expect(blankRes.code).toBe('FORBIDDEN');

      const toggleRes = await toggleDevice(deps, nonAdmin, {
        deviceId: 'CB-CAP',
        nextState: 'open',
        version: 1,
      });
      expect(toggleRes.ok).toBe(false);
      if (!toggleRes.ok) expect(toggleRes.code).toBe('FORBIDDEN');
    }

    expect(db.sites.size).toBe(0);
    expect(db.events).toHaveLength(0);
  });

  it('seeds the hospital substation idempotently and computes live energy states', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const first = await seedDemo(deps, plannerCaller);
    expect(first.ok).toBe(true);
    if (!first.ok) return;

    expect(first.data.site?.name).toBe('Hospital Substation');
    expect(first.data.devices).toHaveLength(25);
    expect(first.data.links).toHaveLength(24);
    expect(first.data.walk?.deviceStates['CB-MAIN']).toBe('OPEN');
    expect(first.data.walk?.deviceStates['BUS-A']).toBe('LIVE');
    expect(first.data.walk?.deviceStates['BAY-3']).toBe('LIVE');
    expect(db.events).toHaveLength(1);
    expect(db.events[0]?.kind).toBe('site_seeded');

    // Second call is idempotent: no duplicate rows or duplicate events
    const second = await seedDemo(deps, plannerCaller);
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.site?.id).toBe(first.data.site?.id);
    expect(second.data.devices).toHaveLength(25);
    expect(second.data.links).toHaveLength(24);
    expect(db.devices.size).toBe(25);
    expect(db.links.size).toBe(24);
    expect(db.events).toHaveLength(1);
  });

  it('supports Start blank followed by Seed a hospital substation', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const blank = await createBlankSite(deps, plannerCaller);
    expect(blank.ok).toBe(true);
    if (!blank.ok) return;
    expect(blank.data.site?.name).toBe('PLAT Substation');
    expect(blank.data.devices).toHaveLength(0);
    expect(blank.data.links).toHaveLength(0);

    // Calling createBlankSite twice is idempotent
    const blankAgain = await createBlankSite(deps, plannerCaller);
    expect(blankAgain.ok).toBe(true);
    if (blankAgain.ok) {
      expect(blankAgain.data.site?.id).toBe(blank.data.site?.id);
    }

    // Seeding populates the existing blank site cleanly
    const seeded = await seedDemo(deps, plannerCaller);
    expect(seeded.ok).toBe(true);
    if (!seeded.ok) return;
    expect(seeded.data.site?.id).toBe(blank.data.site?.id);
    expect(seeded.data.site?.name).toBe('Hospital Substation');
    expect(seeded.data.devices).toHaveLength(25);
    expect(seeded.data.links).toHaveLength(24);

    const events = await getSiteEvents(db, blank.data.site!.id);
    expect(events.map((e) => e.kind)).toEqual([
      'site_created_blank',
      'site_seeded',
    ]);
  });

  it('toggles a switch with optimistic concurrency, recomputes walk, and appends an event', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const seeded = await seedDemo(deps, plannerCaller);
    expect(seeded.ok).toBe(true);
    if (!seeded.ok || !seeded.data.site) return;

    // Open CB-CAP (version 1 -> 2): Bus A, F1, F2 drop to DEAD_UNPROVEN; Bay 3 stays LIVE
    const toggle1 = await toggleDevice(deps, plannerCaller, {
      deviceId: 'CB-CAP',
      nextState: 'open',
      version: 1,
    });
    expect(toggle1.ok).toBe(true);
    if (!toggle1.ok) return;

    expect(toggle1.data.device.state).toBe('open');
    expect(toggle1.data.device.version).toBe(2);
    expect(toggle1.data.walk.deviceStates['CB-CAP']).toBe('OPEN');
    expect(toggle1.data.walk.deviceStates['BUS-A']).toBe('DEAD_UNPROVEN');
    expect(toggle1.data.walk.deviceStates['F1']).toBe('DEAD_UNPROVEN');
    expect(toggle1.data.walk.deviceStates['F2']).toBe('DEAD_UNPROVEN');
    expect(toggle1.data.walk.deviceStates['BAY-3']).toBe('LIVE');

    // Stale version (1) returns CONFLICT and does not mutate state or log an event
    const stale = await toggleDevice(deps, plannerCaller, {
      deviceId: 'CB-CAP',
      nextState: 'closed',
      version: 1,
    });
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.code).toBe('CONFLICT');
      expect(stale.message).toBe(
        'Someone else saved this a moment ago. Reload to see their changes.',
      );
    }

    // Subsequent seedDemo does NOT overwrite the toggled breaker state
    const reseed = await seedDemo(deps, plannerCaller);
    expect(reseed.ok).toBe(true);
    if (reseed.ok) {
      const cbCap = reseed.data.devices.find((d) => d.id === 'CB-CAP');
      expect(cbCap?.state).toBe('open');
      expect(cbCap?.version).toBe(2);
    }

    // Crew member sees the saved diagram read-only via getSite
    const crewView = await getSite(deps, crewCaller);
    expect(crewView.ok).toBe(true);
    if (crewView.ok) {
      expect(crewView.data.role).toBe('Crew');
      expect(crewView.data.walk?.deviceStates['BUS-A']).toBe('DEAD_UNPROVEN');
    }

    const events = await getSiteEvents(db, seeded.data.site.id);
    expect(events.map((e) => e.kind)).toEqual(['site_seeded', 'device_toggled']);
    expect(events[1]?.actor).toBe('acc-planner');
    expect(events[1]?.payload).toMatchObject({
      deviceId: 'CB-CAP',
      previousState: 'closed',
      nextState: 'open',
      previousVersion: 1,
      nextVersion: 2,
    });
  });

  it('rejects toggling non-switch devices and invalid inputs', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    await seedDemo(deps, plannerCaller);

    const busToggle = await toggleDevice(deps, plannerCaller, {
      deviceId: 'BUS-A',
      nextState: 'open',
      version: 1,
    });
    expect(busToggle.ok).toBe(false);
    if (!busToggle.ok) expect(busToggle.code).toBe('VALIDATION_ERROR');

    const badState = await toggleDevice(deps, plannerCaller, {
      deviceId: 'CB-MAIN',
      nextState: 'tripped',
      version: 1,
    });
    expect(badState.ok).toBe(false);
    if (!badState.ok) expect(badState.code).toBe('VALIDATION_ERROR');

    const missing = await toggleDevice(deps, plannerCaller, {
      deviceId: 'NO-SUCH-BREAKER',
      nextState: 'open',
      version: 1,
    });
    expect(missing.ok).toBe(false);
    if (!missing.ok) expect(missing.code).toBe('NOT_FOUND');
  });

  it('isolates data across multiple Jira projects using composite primary keys', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const projectA: CallerContext = {
      accountId: 'acc-planner',
      projectId: '10001',
      projectKey: 'PLAT',
    };
    const projectB: CallerContext = {
      accountId: 'acc-planner',
      projectId: '10002',
      projectKey: 'DEMO',
    };

    const seedA = await seedDemo(deps, projectA);
    const seedB = await seedDemo(deps, projectB);
    expect(seedA.ok && seedB.ok).toBe(true);
    expect(db.devices.size).toBe(50);
    expect(db.links.size).toBe(48);

    // Open CB-CAP in project A only
    const toggleA = await toggleDevice(deps, projectA, {
      deviceId: 'CB-CAP',
      nextState: 'open',
      version: 1,
    });
    expect(toggleA.ok).toBe(true);

    // Project B remains completely unaffected
    const viewB = await getSite(deps, projectB);
    expect(viewB.ok).toBe(true);
    if (viewB.ok) {
      const cbCapB = viewB.data.devices.find((d) => d.id === 'CB-CAP');
      expect(cbCapB?.state).toBe('closed');
      expect(cbCapB?.version).toBe(1);
      expect(viewB.data.walk?.deviceStates['BUS-A']).toBe('LIVE');
    }
  });

  it('guards toggleDevice against logging no-op toggles while still detecting stale versions', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const seeded = await seedDemo(deps, plannerCaller);
    expect(seeded.ok).toBe(true);
    if (!seeded.ok || !seeded.data.site) return;

    // CB-CAP starts closed at version 1; toggling to closed again is a no-op with no extra event.
    const noop = await toggleDevice(deps, plannerCaller, {
      deviceId: 'CB-CAP',
      nextState: 'closed',
      version: 1,
    });
    expect(noop.ok).toBe(true);
    if (noop.ok) {
      expect(noop.data.device.state).toBe('closed');
      expect(noop.data.device.version).toBe(1);
    }
    expect(db.events).toHaveLength(1);

    // Real toggle bumps device version 1 -> 2.
    const opened = await toggleDevice(deps, plannerCaller, {
      deviceId: 'CB-CAP',
      nextState: 'open',
      version: 1,
    });
    expect(opened.ok).toBe(true);
    expect(db.events).toHaveLength(2);

    // Calling with current state ('open') but stale version (1) must still return CONFLICT.
    const staleSameState = await toggleDevice(deps, plannerCaller, {
      deviceId: 'CB-CAP',
      nextState: 'open',
      version: 1,
    });
    expect(staleSameState.ok).toBe(false);
    if (!staleSameState.ok) {
      expect(staleSameState.code).toBe('CONFLICT');
    }
    expect(db.events).toHaveLength(2);
  });

  it('saves and reloads an edited site through saveSite and getSite, appending site_saved and site_imported events', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const blank = await createBlankSite(deps, plannerCaller);
    expect(blank.ok).toBe(true);
    if (!blank.ok || !blank.data.site) return;

    const saved = await saveSite(deps, plannerCaller, {
      name: 'North Yard',
      version: blank.data.site.version,
      devices: [
        {
          id: 'UTIL-1',
          type: 'utility_feed',
          name: 'Utility Feed 1',
          x: 160,
          y: 64,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
        {
          id: 'CB-1',
          type: 'circuit_breaker',
          name: 'Main Breaker 1',
          x: 160,
          y: 160,
          normalState: 'closed',
          state: 'open',
          canSelfClose: false,
        },
        {
          id: 'BUS-1',
          type: 'bus',
          name: 'Main Bus 1',
          x: 160,
          y: 256,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
      ],
      links: [
        { id: 'L-UTIL1-CB1', from: 'UTIL-1', to: 'CB-1', kind: 'cable' },
        { id: 'L-CB1-BUS1', from: 'CB-1', to: 'BUS-1', kind: 'cable' },
      ],
    });

    expect(saved.ok).toBe(true);
    if (!saved.ok) return;

    expect(saved.data.site.name).toBe('North Yard');
    expect(saved.data.site.version).toBe(2);
    expect(saved.data.devices).toHaveLength(3);
    expect(saved.data.links).toHaveLength(2);
    expect(saved.data.walk.deviceStates['UTIL-1']).toBe('LIVE');
    expect(saved.data.walk.deviceStates['CB-1']).toBe('OPEN');
    expect(saved.data.walk.deviceStates['BUS-1']).toBe('DEAD_UNPROVEN');

    // Reload via getSite returns the exact persisted state.
    const reloaded = await getSite(deps, plannerCaller);
    expect(reloaded.ok).toBe(true);
    if (!reloaded.ok) return;
    expect(reloaded.data.site?.name).toBe('North Yard');
    expect(reloaded.data.site?.version).toBe(2);
    expect(reloaded.data.devices).toEqual(saved.data.devices);
    expect(reloaded.data.links).toEqual(saved.data.links);
    expect(reloaded.data.walk).toEqual(saved.data.walk);

    // Second save with source: 'csv_import' logs site_imported and closes CB-1 -> BUS-1 LIVE.
    const imported = await saveSite(deps, plannerCaller, {
      name: 'North Yard',
      version: 2,
      source: 'csv_import',
      devices: saved.data.devices.map((d) =>
        d.id === 'CB-1' ? { ...d, state: 'closed' as const } : d,
      ),
      links: saved.data.links,
    });
    expect(imported.ok).toBe(true);
    if (!imported.ok) return;
    expect(imported.data.site.version).toBe(3);
    expect(imported.data.walk.deviceStates['BUS-1']).toBe('LIVE');

    const events = await getSiteEvents(db, blank.data.site.id);
    expect(events.map((e) => e.kind)).toEqual([
      'site_created_blank',
      'site_saved',
      'site_imported',
    ]);
    expect(events[1]?.payload).toMatchObject({
      siteName: 'North Yard',
      previousVersion: 1,
      nextVersion: 2,
      deviceCount: 3,
      linkCount: 2,
      source: 'editor',
    });
    expect(events[2]?.payload).toMatchObject({
      previousVersion: 2,
      nextVersion: 3,
      source: 'csv_import',
    });
  });

  it('refuses a stale saveSite version with CONFLICT and overwrites nothing', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const blank = await createBlankSite(deps, plannerCaller);
    expect(blank.ok).toBe(true);
    if (!blank.ok || !blank.data.site) return;

    // Two clients load version 1; first save succeeds (1 -> 2).
    const firstSave = await saveSite(deps, plannerCaller, {
      name: 'Substation Alpha',
      version: 1,
      devices: [
        {
          id: 'UTIL-1',
          type: 'utility_feed',
          name: 'Utility Alpha',
          x: 160,
          y: 64,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
      ],
      links: [],
    });
    expect(firstSave.ok).toBe(true);

    // Second save still sends version 1 -> must fail with CONFLICT and leave Alpha intact.
    const secondSave = await saveSite(deps, plannerCaller, {
      name: 'Substation Stale Overwrite',
      version: 1,
      devices: [
        {
          id: 'GEN-9',
          type: 'generator',
          name: 'Stale Generator',
          x: 320,
          y: 64,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: true,
        },
      ],
      links: [],
    });
    expect(secondSave.ok).toBe(false);
    if (!secondSave.ok) {
      expect(secondSave.code).toBe('CONFLICT');
      expect(secondSave.message).toBe(
        'Someone else saved this a moment ago. Reload to see their changes.',
      );
    }

    const reloaded = await getSite(deps, plannerCaller);
    expect(reloaded.ok).toBe(true);
    if (reloaded.ok) {
      expect(reloaded.data.site?.name).toBe('Substation Alpha');
      expect(reloaded.data.site?.version).toBe(2);
      expect(reloaded.data.devices.map((d) => d.id)).toEqual(['UTIL-1']);
    }

    const events = await getSiteEvents(db, blank.data.site.id);
    expect(events.map((e) => e.kind)).toEqual(['site_created_blank', 'site_saved']);
  });

  it('refuses saveSite for Crew, Viewer, and outsiders with FORBIDDEN', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const seeded = await seedDemo(deps, plannerCaller);
    expect(seeded.ok).toBe(true);
    if (!seeded.ok || !seeded.data.site) return;

    const payload = {
      name: 'Unauthorized Edit',
      version: seeded.data.site.version,
      devices: [],
      links: [],
    };

    for (const nonAdmin of [crewCaller, viewerCaller, outsiderCaller]) {
      const res = await saveSite(deps, nonAdmin, payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('FORBIDDEN');
      }
    }

    const after = await getSite(deps, plannerCaller);
    expect(after.ok).toBe(true);
    if (after.ok) {
      expect(after.data.site?.name).toBe('Hospital Substation');
      expect(after.data.devices).toHaveLength(25);
    }
    expect(db.events).toHaveLength(1);
  });

  it('validates saveSite payloads before any database write and rejects invalid inputs', async () => {
    const db = new InMemorySqlExecutor();
    const deps = { db, checkPermissions: perms, now: makeClock(), generateId: makeIds() };

    const blank = await createBlankSite(deps, plannerCaller);
    expect(blank.ok).toBe(true);
    if (!blank.ok || !blank.data.site) return;

    const validDevice = {
      id: 'UTIL-1',
      type: 'utility_feed' as const,
      name: 'Utility 1',
      x: 160,
      y: 64,
      normalState: 'closed' as const,
      state: 'closed' as const,
      canSelfClose: false,
    };
    const validBus = {
      id: 'BUS-1',
      type: 'bus' as const,
      name: 'Bus 1',
      x: 160,
      y: 160,
      normalState: 'closed' as const,
      state: 'closed' as const,
      canSelfClose: false,
    };

    const invalidPayloads: unknown[] = [
      null,
      { name: '   ', version: 1, devices: [], links: [] },
      { name: 'Site', version: 0, devices: [], links: [] },
      { name: 'Site', version: 1.5, devices: [], links: [] },
      { name: 'Site', version: 1, source: 'unknown', devices: [], links: [] },
      {
        name: 'Site',
        version: 1,
        devices: [{ ...validDevice, type: 'nuclear_reactor' }],
        links: [],
      },
      {
        name: 'Site',
        version: 1,
        devices: [{ ...validDevice, name: '   ' }],
        links: [],
      },
      {
        name: 'Site',
        version: 1,
        devices: [{ ...validDevice, x: 10 }],
        links: [],
      },
      {
        name: 'Site',
        version: 1,
        devices: [validDevice, { ...validDevice, id: 'util-1' }],
        links: [],
      },
      {
        name: 'Site',
        version: 1,
        devices: [{ ...validDevice, state: 'faulted' }],
        links: [],
      },
      {
        name: 'Site',
        version: 1,
        devices: [{ ...validDevice, canSelfClose: 'yes' }],
        links: [],
      },
      {
        name: 'Site',
        version: 1,
        devices: [validDevice],
        links: [{ id: 'L-1', from: 'UTIL-1', to: 'MISSING', kind: 'cable' }],
      },
      {
        name: 'Site',
        version: 1,
        devices: [validDevice],
        links: [{ id: 'L-1', from: 'UTIL-1', to: 'UTIL-1', kind: 'cable' }],
      },
      {
        name: 'Site',
        version: 1,
        devices: [validDevice, validBus],
        links: [
          { id: 'L-1', from: 'UTIL-1', to: 'BUS-1', kind: 'cable' },
          { id: 'L-2', from: 'BUS-1', to: 'UTIL-1', kind: 'cable' },
        ],
      },
      {
        name: 'Site',
        version: 1,
        devices: [validDevice, validBus],
        links: [{ id: 'L-1', from: 'UTIL-1', to: 'BUS-1', kind: 'busbar' }],
      },
    ];

    const writesBefore = db.history.length;
    for (const payload of invalidPayloads) {
      const res = await saveSite(deps, plannerCaller, payload);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe('VALIDATION_ERROR');
      }
    }
    expect(db.history.length).toBe(writesBefore);
    expect(db.events).toHaveLength(1);

    // Plain messages that say what to do next.
    const unnamed = await saveSite(deps, plannerCaller, {
      name: 'Site',
      version: 1,
      devices: [{ ...validDevice, name: '   ' }],
      links: [],
    });
    expect(unnamed).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!unnamed.ok) {
      expect(unnamed.message).toContain('type a name in the device inspector, then save again');
    }
    const sameSpot = await saveSite(deps, plannerCaller, {
      name: 'Site',
      version: 1,
      devices: [validDevice, { ...validBus, x: validDevice.x, y: validDevice.y }],
      links: [],
    });
    expect(sameSpot).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!sameSpot.ok) {
      expect(sameSpot.message).toBe(
        'Devices "UTIL-1" and "BUS-1" sit on the same spot. Drag one of them to a clear spot, then save again.',
      );
    }
    expect(db.history.length).toBe(writesBefore);
  });
});

describe('SQL safety, prepared statements, and append-only events invariants', () => {
  it('defines idempotent migrations with composite site_id keys', () => {
    expect(SCHEMA_MIGRATIONS.map((m) => m.name)).toEqual([
      'v001_create_sites',
      'v001_create_devices',
      'v001_create_links',
      'v001_create_events',
      'v002_create_jobs',
      'v002_create_locks',
      'v002_create_tests',
      'v002_create_grounds',
    ]);
    for (const migration of SCHEMA_MIGRATIONS) {
      expect(migration.statement).toContain('CREATE TABLE IF NOT EXISTS');
    }
    const devicesSql = SCHEMA_MIGRATIONS.find((m) => m.name === 'v001_create_devices')?.statement ?? '';
    const linksSql = SCHEMA_MIGRATIONS.find((m) => m.name === 'v001_create_links')?.statement ?? '';
    expect(devicesSql).toContain('PRIMARY KEY (site_id, id)');
    expect(linksSql).toContain('PRIMARY KEY (site_id, id)');
  });

  it('has zero UPDATE or DELETE statements targeting events anywhere in src/db or src/services', () => {
    const filesToCheck = [
      'src/db/client.ts',
      'src/db/migrations.ts',
      'src/db/queries.ts',
      'src/services/events.ts',
      'src/services/sites.ts',
      'src/functions/resolver.ts',
    ];
    for (const relPath of filesToCheck) {
      const absPath = path.resolve(process.cwd(), relPath);
      const source = readFileSync(absPath, 'utf8');
      expect(source).not.toMatch(/\b(UPDATE|DELETE)\b[^;]*\bevents\b/i);
    }
  });
});
