import { beforeEach, describe, expect, it } from 'vitest';
import {
  insertDeadTest,
  insertDevicesIgnore,
  insertEvent,
  insertGround,
  insertJobIgnore,
  insertLinksIgnore,
  insertLock,
  insertSiteIgnore,
  listEventsByJob,
  listEventsBySite,
  updateDeviceStateWithVersion,
} from '../../src/db/queries';
import type { JiraPermissions } from '../../src/services/auth';
import {
  canResetDemo,
  resetDemo,
  type ResetDemoDeps,
  type ResetJiraRequest,
} from '../../src/services/reset';
import { buildHospitalSeedData } from '../../src/services/seed';
import type { CallerContext } from '../../src/shared/types';
import { FakeSql } from './fakeSql';

const DEMO = 'proj-demo';
const OTHER = 'proj-other';

const planner = (projectId = DEMO): CallerContext => ({
  accountId: 'acc-planner',
  projectId,
  projectKey: projectId === DEMO ? 'DEADBUS' : 'PLAT',
});
const crew = (): CallerContext => ({
  accountId: 'acc-crew',
  projectId: DEMO,
  projectKey: 'DEADBUS',
});

const PERMISSIONS: Record<string, JiraPermissions> = {
  'acc-planner': { administerProjects: true, editIssues: true, browseProjects: true },
  'acc-crew': { administerProjects: false, editIssues: true, browseProjects: true },
};

interface FakeIssue {
  id: string;
  key: string;
  projectId: string;
  summary: string;
  status: string;
  created: number;
}

/** A small Jira: two projects, their work items, and a search index that can lag. */
class FakeJira {
  projects: Record<string, { name: string; issueTypes: { id: string; name: string }[] }> = {
    [DEMO]: { name: 'Deadbus Demo', issueTypes: [{ id: 't-task', name: 'Task' }] },
    [OTHER]: { name: 'Platform', issueTypes: [{ id: 't-task', name: 'Task' }] },
  };
  issues: FakeIssue[] = [
    { id: '501', key: 'DEADBUS-1', projectId: DEMO, summary: 'Bay 3 breaker replacement', status: 'Planned', created: 1 },
    { id: '502', key: 'DEADBUS-2', projectId: DEMO, summary: 'Theatre UPS service', status: 'Planned', created: 2 },
    { id: '503', key: 'DEADBUS-3', projectId: DEMO, summary: 'Temporary check', status: 'Planned', created: 3 },
    { id: '601', key: 'PLAT-1', projectId: OTHER, summary: 'Bay 3 breaker replacement', status: 'In progress', created: 4 },
  ];
  /** Work items created after this are not in search results yet. */
  indexedUpTo = Number.POSITIVE_INFINITY;
  calls: string[] = [];
  private nextNumber = 10;

  request: ResetJiraRequest = async (method, path, body) => {
    const url = new URL(String((path as unknown as { value?: string }).value ?? path), 'https://jira.test');
    const call = `${method} ${url.pathname.replace('/rest/api/3/', '')}`;
    this.calls.push(call);
    const projectMatch = /^GET project\/(.+)$/.exec(call);
    if (projectMatch) {
      const project = this.projects[projectMatch[1]!];
      return project
        ? { status: 200, body: { id: projectMatch[1], ...project } }
        : { status: 404, body: null };
    }
    if (call === 'POST search/jql') {
      const jql = (body as { jql: string }).jql;
      const projectId = /^project = (\S+) /.exec(jql)?.[1];
      const issues = this.issues
        .filter((issue) => issue.projectId === projectId && issue.created <= this.indexedUpTo)
        .sort((a, b) => b.created - a.created)
        .map((issue) => this.body(issue));
      return { status: 200, body: { issues } };
    }
    const issueMatch = /^(GET|DELETE) issue\/(\w+)$/.exec(call);
    if (issueMatch) {
      const issue = this.issues.find((item) => item.id === issueMatch[2]);
      if (!issue) return { status: 404, body: null };
      if (issueMatch[1] === 'DELETE') {
        this.issues = this.issues.filter((item) => item !== issue);
        return { status: 204, body: null };
      }
      return { status: 200, body: this.body(issue) };
    }
    if (call === 'POST issue') {
      const fields = (body as { fields: { project: { id: string }; summary: string } }).fields;
      const number = this.nextNumber++;
      const issue: FakeIssue = {
        id: String(700 + number),
        key: `DEADBUS-${number}`,
        projectId: fields.project.id,
        summary: fields.summary,
        status: 'Planned',
        created: 100 + number,
      };
      this.issues.push(issue);
      return { status: 201, body: { id: issue.id, key: issue.key } };
    }
    throw new Error(`Unexpected Jira call: ${call}`);
  };

  private body(issue: FakeIssue) {
    return {
      id: issue.id,
      key: issue.key,
      fields: {
        summary: issue.summary,
        status: { name: issue.status },
        project: { id: issue.projectId },
      },
    };
  }

  planned(summary: string): FakeIssue[] {
    return this.issues.filter(
      (issue) => issue.projectId === DEMO && issue.summary === summary && issue.status === 'Planned',
    );
  }
}

async function seedSite(db: FakeSql, siteId: string, projectId: string) {
  const seed = buildHospitalSeedData();
  await insertSiteIgnore(db, {
    id: siteId,
    projectId,
    name: seed.name,
    version: 4,
    updatedAt: '2026-12-10T00:00:00.000Z',
    updatedBy: 'acc-planner',
  });
  await insertDevicesIgnore(db, siteId, seed.devices);
  await insertLinksIgnore(db, siteId, seed.links);
}

/** A used demo and a used second project, each with jobs, locks, tests, grounds and a log. */
async function buildWorld() {
  const db = new FakeSql();
  const jira = new FakeJira();
  await seedSite(db, 'site-demo', DEMO);
  await seedSite(db, 'site-other', OTHER);

  // The demo was edited and worked on.
  await updateDeviceStateWithVersion(db, 'site-demo', 'CB-F3', 'open', 1);
  await insertDevicesIgnore(db, 'site-demo', [
    { id: 'EXTRA-1', type: 'bus', name: 'Extra bus', x: 16, y: 16, normalState: 'closed', state: 'closed', canSelfClose: false, version: 1 },
  ]);
  for (const [siteId, prefix, issues] of [
    ['site-demo', 'd', ['501', '502', '503']],
    ['site-other', 'o', ['601']],
  ] as const) {
    for (const [index, issueId] of issues.entries()) {
      const jobId = `${prefix}-job-${index}`;
      await insertJobIgnore(db, jobId, siteId, issueId);
      await insertLock(db, { id: `${prefix}-lock-${index}`, jobId, deviceId: 'CB-F3', accountId: 'acc-crew', appliedAt: '2026-12-11T00:00:00.000Z' });
      await insertDeadTest(db, { id: `${prefix}-test-${index}`, jobId, accountId: 'acc-crew', location: 'BAY-3', result: 'dead', recordedAt: '2026-12-11T00:01:00.000Z' });
      await insertGround(db, { id: `${prefix}-ground-${index}`, jobId, location: 'BAY-3', appliedBy: 'acc-crew', appliedAt: '2026-12-11T00:02:00.000Z' });
      await insertEvent(db, { id: `${prefix}-ev-sheet-${index}`, siteId, jobId, kind: 'clearance_sheet_saved', actor: 'acc-planner', at: '2026-12-11T00:03:00.000Z', payload: { pageId: `page-${prefix}-${index}` } });
    }
  }
  await insertEvent(db, { id: 'd-ev-seed', siteId: 'site-demo', jobId: null, kind: 'site_seeded', actor: 'acc-planner', at: '2026-12-10T00:00:00.000Z', payload: {} });
  // Demo setup logs the work orders it creates, as the real setup does.
  await insertEvent(db, { id: 'd-ev-wo-1', siteId: 'site-demo', jobId: null, kind: 'demo_work_order_created', actor: 'acc-planner', at: '2026-12-10T00:00:01.000Z', payload: { summary: 'Bay 3 breaker replacement', issueId: '501', issueKey: 'DEADBUS-1' } });
  await insertEvent(db, { id: 'd-ev-wo-2', siteId: 'site-demo', jobId: null, kind: 'demo_work_order_created', actor: 'acc-planner', at: '2026-12-10T00:00:02.000Z', payload: { summary: 'Theatre UPS service', issueId: '502', issueKey: 'DEADBUS-2' } });

  let ms = Date.parse('2026-12-19T00:00:00.000Z');
  let ids = 0;
  const deps: ResetDemoDeps = {
    db,
    jira: jira.request,
    checkPermissions: async (_projectId, accountId) =>
      PERMISSIONS[accountId] ?? { administerProjects: false, editIssues: false, browseProjects: false },
    jobs: { generateId: () => `new-job-${++ids}` },
    site: { lookupNames: async () => ({}) },
    // Many calls share one millisecond, as they do in production.
    clock: () => Math.floor((ms += 0.25)),
    generateId: () => `id-${String(++ids).padStart(4, '0')}`,
  };
  db.history.length = 0;
  return { db, jira, deps };
}

function rowsOf(db: FakeSql, table: keyof FakeSql['tables'], siteOrJobs: (row: Record<string, unknown>) => boolean) {
  return db.tables[table].filter(siteOrJobs).map((row) => ({ ...row }));
}

function otherProjectRows(db: FakeSql) {
  const otherJobIds = new Set(db.tables.jobs.filter((row) => row.site_id === 'site-other').map((row) => row.id));
  return {
    sites: rowsOf(db, 'sites', (row) => row.id === 'site-other'),
    devices: rowsOf(db, 'devices', (row) => row.site_id === 'site-other'),
    links: rowsOf(db, 'links', (row) => row.site_id === 'site-other'),
    jobs: rowsOf(db, 'jobs', (row) => row.site_id === 'site-other'),
    locks: rowsOf(db, 'locks', (row) => otherJobIds.has(row.job_id as string)),
    tests: rowsOf(db, 'tests', (row) => otherJobIds.has(row.job_id as string)),
    grounds: rowsOf(db, 'grounds', (row) => otherJobIds.has(row.job_id as string)),
    events: rowsOf(db, 'events', (row) => row.site_id === 'site-other'),
  };
}

function expectSeededDemo(db: FakeSql) {
  const seed = buildHospitalSeedData();
  const devices = db.tables.devices.filter((row) => row.site_id === 'site-demo');
  const links = db.tables.links.filter((row) => row.site_id === 'site-demo');
  expect(devices).toHaveLength(25);
  expect(links).toHaveLength(24);
  for (const device of seed.devices) {
    const row = devices.find((item) => item.id === device.id);
    expect(row?.state, device.id).toBe(device.state);
    expect(Number(row?.version)).toBe(1);
  }
  expect(devices.filter((row) => row.state === 'open').map((row) => row.id).sort()).toEqual(['CB-MAIN', 'TIE-1']);

  const jobs = db.tables.jobs.filter((row) => row.site_id === 'site-demo');
  expect(jobs).toHaveLength(2);
  const zones = jobs.map((row) => (JSON.parse(String(row.zone_json)) as { deviceIds: string[] }).deviceIds[0]).sort();
  expect(zones).toEqual(['CB-F3', 'UPS-1']);
  const jobIds = new Set(jobs.map((row) => row.id));
  for (const table of ['locks', 'tests', 'grounds'] as const) {
    expect(db.tables[table].filter((row) => jobIds.has(row.job_id as string) || String(row.id).startsWith('d-'))).toHaveLength(0);
  }
}

describe('reset demo', () => {
  let world: Awaited<ReturnType<typeof buildWorld>>;

  beforeEach(async () => {
    world = await buildWorld();
  });

  it('is offered only to a Planner on Deadbus Demo', async () => {
    expect(await canResetDemo(world.deps, planner())).toEqual({ ok: true, data: { canReset: true } });
    expect(await canResetDemo(world.deps, planner(OTHER))).toEqual({ ok: true, data: { canReset: false } });
    expect(await canResetDemo(world.deps, crew())).toEqual({ ok: true, data: { canReset: false } });
    expect(world.db.writes).toEqual([]);
  });

  it('refuses a Crew member with no writes at all', async () => {
    const res = await resetDemo(world.deps, crew());
    expect(res.ok).toBe(false);
    if (!res.ok) expect(res.code).toBe('FORBIDDEN');
    expect(world.db.writes).toEqual([]);
    expect(world.jira.calls).toEqual([]);
  });

  it('refuses a Planner on any other project with no writes at all', async () => {
    const res = await resetDemo(world.deps, planner(OTHER));
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('FORBIDDEN');
      expect(res.message).toContain('Deadbus Demo');
    }
    expect(world.db.writes).toEqual([]);
    expect(world.jira.calls.filter((call) => !call.startsWith('GET project/'))).toEqual([]);
  });

  it('restores the seeded demo twice in a row and leaves the other project untouched', async () => {
    const before = otherProjectRows(world.db);
    const siteVersion = () => Number(world.db.tables.sites.find((row) => row.id === 'site-demo')!.version);
    const startVersion = siteVersion();

    for (let round = 1; round <= 2; round += 1) {
      const res = await resetDemo(world.deps, planner());
      expect(res.ok, JSON.stringify(res)).toBe(true);
      if (!res.ok) return;
      expectSeededDemo(world.db);
      expect(res.data.workOrders).toEqual([
        { issueKey: 'DEADBUS-1', summary: 'Bay 3 breaker replacement' },
        { issueKey: 'DEADBUS-2', summary: 'Theatre UPS service' },
      ]);
      expect(res.data.snapshot.devices).toHaveLength(25);
      expect(res.data.snapshot.links).toHaveLength(24);
      expect(res.data.snapshot.activeLocks).toEqual([]);
      expect(siteVersion()).toBe(startVersion + round);

      const log = await listEventsBySite(world.db, 'site-demo');
      expect(log[0]!.kind).toBe('site_seeded');
      expect(log.map((event) => event.kind)).toEqual([
        'site_seeded',
        'demo_work_order_created',
        'zone_set',
        'demo_work_order_created',
        'zone_set',
      ]);
      expect(log.some((event) => event.kind === 'clearance_sheet_saved')).toBe(false);
      expect(world.db.tables.events.filter((row) => row.kind === 'demo_reset')).toHaveLength(round);
    }

    // Seeded work orders were reused: nothing created or deleted in Jira.
    expect(world.jira.calls.filter((call) => call === 'POST issue' || call.startsWith('DELETE'))).toEqual([]);
    expect(world.jira.issues.map((issue) => issue.key)).toContain('DEADBUS-3');
    expect(otherProjectRows(world.db)).toEqual(before);
  });

  it('keeps every old event in the table and never edits or deletes one', async () => {
    const oldEvents = world.db.tables.events.map((row) => ({ ...row }));
    await resetDemo(world.deps, planner());
    await resetDemo(world.deps, planner());
    for (const old of oldEvents) {
      expect(world.db.tables.events).toContainEqual(old);
    }
    expect(world.db.history.some((text) => /^(UPDATE|DELETE)\b.*\bevents\b/.test(text))).toBe(false);
    // The old clearance sheet is detached from the restored work order.
    expect(await listEventsByJob(world.db, 'site-demo', 'd-job-0')).toEqual([]);
    // Every reset statement uses placeholders and touches demo rows only.
    for (const text of world.db.writes.filter((item) => item.startsWith('DELETE'))) {
      expect(text).toMatch(/WHERE (site_id = \?|job_id IN \(\?(, \?)*\))$/);
    }
  });

  it('replaces a seeded work order that moved past Planned, without duplicates', async () => {
    world.jira.issues.find((issue) => issue.key === 'DEADBUS-1')!.status = 'Done';
    const first = await resetDemo(world.deps, planner());
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const bay3 = first.data.workOrders[0]!;
    expect(bay3.summary).toBe('Bay 3 breaker replacement');
    expect(bay3.issueKey).not.toBe('DEADBUS-1');
    expect(world.jira.issues.some((issue) => issue.key === 'DEADBUS-1')).toBe(false);
    expect(world.jira.planned('Bay 3 breaker replacement')).toHaveLength(1);
    expect(world.jira.issues.find((issue) => issue.key === 'PLAT-1')).toBeDefined();

    // The search index has not caught up with the new work item yet.
    world.jira.indexedUpTo = 50;
    const creates = world.jira.calls.filter((call) => call === 'POST issue').length;
    const second = await resetDemo(world.deps, planner());
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.workOrders[0]!.issueKey).toBe(bay3.issueKey);
    expect(world.jira.calls.filter((call) => call === 'POST issue')).toHaveLength(creates);
    expect(world.jira.planned('Bay 3 breaker replacement')).toHaveLength(1);
    expect(world.jira.planned('Theatre UPS service')).toHaveLength(1);
    expectSeededDemo(world.db);
  });

  it('never deletes a work item Deadbus did not log, even with the same title', async () => {
    // A person made their own "Bay 3 breaker replacement" and started it.
    world.jira.issues.push({ id: '590', key: 'DEADBUS-90', projectId: DEMO, summary: 'Bay 3 breaker replacement', status: 'In progress', created: 90 });
    world.jira.issues.find((issue) => issue.key === 'DEADBUS-1')!.status = 'Done';
    const res = await resetDemo(world.deps, planner());
    expect(res.ok, JSON.stringify(res)).toBe(true);
    expect(world.jira.calls).toContain('DELETE issue/501');
    expect(world.jira.calls).not.toContain('DELETE issue/590');
    expect(world.jira.issues.some((issue) => issue.key === 'DEADBUS-90')).toBe(true);
    expect(world.jira.planned('Bay 3 breaker replacement')).toHaveLength(1);
  });

  it('changes nothing when Jira does not answer before the reset starts', async () => {
    const tablesBefore = structuredClone(world.db.tables);
    const failing: ResetJiraRequest = async (method, path, body) => {
      const text = String((path as unknown as { value?: string }).value ?? path);
      if (text.includes('search/jql') || /issue\/\d+/.test(text)) {
        return { status: 503, body: null };
      }
      return world.jira.request(method, path, body);
    };
    const res = await resetDemo({ ...world.deps, jira: failing }, planner());
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.code).toBe('INTERNAL_ERROR');
      expect(res.message).toContain('nothing was reset');
      expect(res.ref).toMatch(/^[A-Z0-9]{8}$/i);
    }
    // Only the error log row was added.
    const { events: eventsAfter, ...restAfter } = world.db.tables;
    const { events: eventsBefore, ...restBefore } = tablesBefore;
    expect(restAfter).toEqual(restBefore);
    expect(eventsAfter.filter((row) => !eventsBefore.some((old) => old.id === row.id)).map((row) => row.kind)).toEqual(['resolver_error']);
  });

  it('says to run it again when it stops part-way, and a second run finishes the reset', async () => {
    world.jira.issues.find((issue) => issue.key === 'DEADBUS-1')!.status = 'Done';
    let failCreate = true;
    const flaky: ResetJiraRequest = async (method, path, body) => {
      const text = String((path as unknown as { value?: string }).value ?? path);
      if (failCreate && method === 'POST' && text.endsWith('/rest/api/3/issue')) {
        failCreate = false;
        return { status: 502, body: null };
      }
      return world.jira.request(method, path, body);
    };
    const first = await resetDemo({ ...world.deps, jira: flaky }, planner());
    expect(first.ok).toBe(false);
    if (!first.ok) {
      expect(first.code).toBe('INTERNAL_ERROR');
      expect(first.message).toContain('Select Reset demo again to finish');
      expect(first.ref).toBeDefined();
    }
    const second = await resetDemo({ ...world.deps, jira: flaky }, planner());
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expectSeededDemo(world.db);
    expect(world.jira.planned('Bay 3 breaker replacement')).toHaveLength(1);
    expect(world.jira.planned('Theatre UPS service')).toHaveLength(1);
  });

  it('creates the site when Deadbus Demo has none yet', async () => {
    world.db.tables.sites = world.db.tables.sites.filter((row) => row.id !== 'site-demo');
    world.db.tables.devices = world.db.tables.devices.filter((row) => row.site_id !== 'site-demo');
    world.db.tables.links = world.db.tables.links.filter((row) => row.site_id !== 'site-demo');
    world.db.tables.jobs = world.db.tables.jobs.filter((row) => row.site_id !== 'site-demo');
    const res = await resetDemo(world.deps, planner());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.snapshot.site?.projectId).toBe(DEMO);
    expect(res.data.snapshot.devices).toHaveLength(25);
  });
});
