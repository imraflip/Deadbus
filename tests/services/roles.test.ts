import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlExecutor } from '../../src/db/client';
import { handler } from '../../src/functions/resolver';
import type { JiraPermissions } from '../../src/services/auth';
import type { Result } from '../../src/shared/result';
import type { JobEventLog, JobSnapshot } from '../../src/shared/types';
import type { FakeSql } from './fakeSql';
import { setup } from './jobHarness';

// The real resolvers run here. Only the database and Jira are stand-ins.
const world = vi.hoisted(() => ({
  db: null as unknown,
  permissions: {} as Record<string, boolean>,
}));

vi.mock('../../src/db/client', () => ({
  forgeSqlClient: {
    query: (...args: Parameters<SqlExecutor['query']>) =>
      (world.db as SqlExecutor).query(...args),
    execute: (...args: Parameters<SqlExecutor['execute']>) =>
      (world.db as SqlExecutor).execute(...args),
  },
}));
vi.mock('../../src/db/migrations', () => ({ ensureSchemaReady: async () => undefined }));
vi.mock('@forge/api', () => {
  const requestJira = async (path: string) => ({
    ok: true,
    status: 200,
    json: async () =>
      path.includes('mypermissions')
        ? {
            permissions: Object.fromEntries(
              Object.entries(world.permissions).map(([key, havePermission]) => [
                key,
                { havePermission },
              ]),
            ),
          }
        : path.includes('/rest/api/3/issue/')
          ? { fields: { summary: 'Theatre UPS service' } }
          : { values: [] },
  });
  const requestConfluence = async () => ({
    ok: true,
    status: 200,
    json: async () => ({ results: [] }),
  });
  return {
    route: (parts: TemplateStringsArray, ...values: unknown[]) =>
      String.raw({ raw: parts }, ...values),
    asUser: () => ({ requestJira, requestConfluence }),
    asApp: () => ({ requestJira, requestConfluence }),
  };
});

type RoleName = 'Planner' | 'Crew' | 'Viewer' | 'Stranger';

const PERMISSIONS: Record<RoleName, JiraPermissions> = {
  Planner: { administerProjects: true, editIssues: true, browseProjects: true },
  Crew: { administerProjects: false, editIssues: true, browseProjects: true },
  Viewer: { administerProjects: false, editIssues: false, browseProjects: true },
  Stranger: { administerProjects: false, editIssues: false, browseProjects: false },
};

const READS = [
  'getSite',
  'planIsolation',
  'getJob',
  'getJobEvents',
  'listConfluenceSpaces',
  'getClearanceSheet',
  'canResetDemo',
];
const PLANNER_WRITES = [
  'setupDemo',
  'createBlankSite',
  'toggleDevice',
  'saveSite',
  'removeSiteLock',
  'setZone',
  'generateClearanceSheet',
  'resetDemo',
];
const CREW_WRITES = [
  'joinCrew',
  'leaveCrew',
  'applyLock',
  'removeLock',
  'recordTest',
  'applyGround',
  'removeGround',
];

let db: FakeSql;

async function call<T = JobSnapshot>(
  role: RoleName,
  functionKey: string,
  payload: Record<string, unknown> = {},
): Promise<Result<T>> {
  const permissions = PERMISSIONS[role];
  world.permissions = {
    ADMINISTER_PROJECTS: permissions.administerProjects,
    EDIT_ISSUES: permissions.editIssues,
    BROWSE_PROJECTS: permissions.browseProjects,
  };
  const request = {
    call: { functionKey, payload },
    context: {
      extension: {
        project: { id: 'proj-1', key: 'PLAT' },
        issue: { id: '10001', key: 'PLAT-1' },
      },
    },
  };
  const runtime = { principal: { accountId: `acc-${role.toLowerCase()}` } };
  return (await handler(
    request as unknown as Parameters<typeof handler>[0],
    runtime as unknown as Parameters<typeof handler>[1],
  )) as Result<T>;
}

async function must(role: RoleName, name: string, payload: Record<string, unknown> = {}) {
  const version = Number(db.tables.jobs[0]?.version ?? 1);
  const res = await call(role, name, { version, ...payload });
  if (!res.ok) throw new Error(`${name}: ${res.message}`);
  // The panel reads the work gate's verdict from every reply.
  expect(res.data.isolationGate?.reasons.map(({ text }) => text), name).toEqual(
    res.data.readiness?.missing.map(({ text }) => text) ?? [
      'No work zone is set. A Planner must choose the work zone first.',
    ],
  );
  return res.data;
}

beforeEach(async () => {
  ({ db } = await setup());
  world.db = db;
});

/** A payload good enough for every write, with claims the server must ignore. */
function writePayload() {
  return {
    version: Number(db.tables.jobs[0]!.version),
    deviceIds: ['UPS-1'],
    deviceId: 'CB-UPS-IN',
    nextState: 'closed',
    lockId: db.tables.locks[0]!.id,
    reason: 'Shift ended',
    location: 'UPS-1',
    result: 'dead',
    groundId: 'ground-1',
    role: 'Planner',
    accountId: 'acc-planner',
    projectId: 'proj-1',
  };
}

async function openWorkOrder() {
  await must('Planner', 'getJob');
  await must('Planner', 'setZone', { deviceIds: ['UPS-1'] });
  for (const row of db.tables.devices) {
    if (row.id === 'CB-UPS-IN' || row.id === 'CB-UPS-OUT') row.state = 'open';
  }
  await must('Planner', 'applyLock', { deviceId: 'CB-UPS-IN' });
}

describe('every resolver against every role', () => {
  it('covers every resolver the app defines', () => {
    const source = readFileSync('src/functions/resolver.ts', 'utf8');
    const defined = [...source.matchAll(/resolver\.define\('(\w+)'/g)].map((m) => m[1]);
    expect(defined.sort()).toEqual([...READS, ...PLANNER_WRITES, ...CREW_WRITES].sort());
  });

  it.each([
    ...[...PLANNER_WRITES, ...CREW_WRITES].flatMap((name) => [
      ['Viewer', name] as const,
      ['Stranger', name] as const,
    ]),
    ...PLANNER_WRITES.map((name) => ['Crew', name] as const),
  ])('refuses %s on %s and changes nothing', async (role, name) => {
    await openWorkOrder();
    const before = structuredClone(db.tables);
    const res = await call(role, name, writePayload());
    expect(res).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(res.ok ? '' : res.message).toMatch(/\.$/);
    expect(db.tables).toEqual(before);
  });

  it.each(READS)('lets a Viewer read %s without writing, and a stranger not at all', async (name) => {
    await openWorkOrder();
    db.history.length = 0;
    expect(await call('Viewer', name, { zoneDeviceIds: ['UPS-1'] })).toMatchObject({ ok: true });
    expect(await call('Stranger', name, { zoneDeviceIds: ['UPS-1'] })).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(db.writes).toEqual([]);
  });

  it.each(['Planner', 'Crew'] as const)('lets a %s do all the crew work', async (role) => {
    await openWorkOrder();
    if (role === 'Crew') await must(role, 'joinCrew');
    const { job } = await must(role, 'applyLock', { deviceId: 'CB-UPS-OUT' });
    const lockId = db.tables.locks.at(-1)!.id;
    await must(role, 'recordTest', { location: 'UPS-1', result: 'dead' });
    await must(role, 'applyGround', { location: job!.plan!.groundLocations[0] });
    await must(role, 'removeGround', { groundId: db.tables.grounds[0]!.id });
    await must(role, 'removeLock', { lockId });
    if (role === 'Crew') await must(role, 'leaveCrew');
  });

  it('lets only the owner, or a Planner with a reason, remove a lock', async () => {
    await openWorkOrder();
    const lockId = db.tables.locks[0]!.id;
    expect(
      await call('Crew', 'removeLock', { ...writePayload(), lockId }),
    ).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
      message: expect.stringContaining('You can remove only your own lock'),
    });
    await must('Crew', 'applyLock', { deviceId: 'CB-UPS-IN' });
    const crewLock = db.tables.locks.at(-1)!.id;
    expect(await call('Planner', 'removeLock', { ...writePayload(), lockId: crewLock, reason: ' ' }))
      .toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    await must('Planner', 'removeLock', { lockId: crewLock, reason: 'Shift ended' });
    const log = await call<JobEventLog>('Viewer', 'getJobEvents');
    expect(log.ok && log.data.events[0]).toMatchObject({
      kind: 'lock_removed',
      actor: 'acc-planner',
      payload: { lockOwner: 'acc-crew', reason: 'Shift ended' },
    });
  });
});
