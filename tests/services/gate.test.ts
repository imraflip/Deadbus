import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlExecutor } from '../../src/db/client';
import { insertDeadTest, insertGround, insertLock } from '../../src/db/queries';
import { validate, type ValidatorPayload } from '../../src/functions/gate';
import { checkGate, withIsolationGate, type GateDeps, type GateIssue } from '../../src/services/gate';
import { getJob, setZone, type JobServiceDeps } from '../../src/services/jobs';
import { applyLock, removeLock } from '../../src/services/locks';
import { applyGround, recordTest, removeGround } from '../../src/services/tests';
import {
  buildGateMessage,
  NO_ACCESS_MESSAGE,
  NOT_CONFIGURED_MESSAGE,
  type GateReason,
} from '../../src/shared/gateMessage';
import type { Result } from '../../src/shared/result';
import type { JobSnapshot } from '../../src/shared/types';
import type { FakeSql } from './fakeSql';
import { caller, NAMES, setup } from './jobHarness';

const world = vi.hoisted(() => ({
  db: null as unknown,
  schema: async (): Promise<void> => undefined,
  jira: async (_path: string): Promise<{ status: number; body: unknown }> => ({
    status: 500,
    body: null,
  }),
}));

vi.mock('../../src/db/client', () => ({
  forgeSqlClient: {
    query: (...args: Parameters<SqlExecutor['query']>) =>
      (world.db as SqlExecutor).query(...args),
    execute: (...args: Parameters<SqlExecutor['execute']>) =>
      (world.db as SqlExecutor).execute(...args),
  },
}));
vi.mock('../../src/db/migrations', () => ({ ensureSchemaReady: () => world.schema() }));
vi.mock('@forge/api', () => ({
  route: (parts: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: parts }, ...values),
  asUser: () => {
    throw new Error('The gate has no user session.');
  },
  asApp: () => ({
    requestJira: async (path: string) => {
      const { status, body } = await world.jira(path);
      return { ok: status < 300, status, json: async () => body };
    },
  }),
}));

const CUTS = {
  'CB-F3': ['CB-UPS-IN', 'ATS-1', 'DS-SOLAR', 'TIE-1'],
  'UPS-1': ['CB-UPS-IN', 'CB-UPS-OUT'],
} as const;
type Zone = keyof typeof CUTS;
const ZONE_NAME = { 'CB-F3': 'Feeder 3 Breaker CB-F3', 'UPS-1': '' };
const HEAD = 'Bay 3 breaker replacement cannot start yet:';
const RESTORE_HEAD = 'Bay 3 breaker replacement cannot be re-energized yet:';
const NEXT = 'Open the Deadbus panel on this work order to complete the missing steps.';

let db: FakeSql;
let deps: JobServiceDeps;
let issue: GateIssue | null;
let gateDeps: GateDeps;
let people: Record<string, string>;
let tick: number;

const now = () => new Date(Date.UTC(2026, 11, 15, 2, 0, tick++)).toISOString();

beforeEach(async () => {
  ({ db, deps } = await setup());
  tick = 0;
  people = { ...NAMES };
  deps = { ...deps, now, lookupNames: async () => people };
  issue = { projectId: 'proj-1', status: 'Isolating', summary: 'Bay 3 breaker replacement' };
  gateDeps = { db, readIssue: async () => issue, lookupNames: async () => people };
  world.db = db;
  world.schema = async () => undefined;
  ZONE_NAME['UPS-1'] = String(db.tables.devices.find((row) => row.id === 'UPS-1')!.name);
});

type Action = (
  deps: JobServiceDeps,
  who: ReturnType<typeof caller>,
  payload: unknown,
) => Promise<Result<JobSnapshot>>;

async function act(action: Action, who: string, payload: Record<string, unknown> = {}) {
  const res = await action(deps, caller(who), {
    version: Number(db.tables.jobs[0]?.version ?? 1),
    ...payload,
  });
  if (!res.ok) throw new Error(res.message);
  return res.data;
}

function setSwitch(deviceId: string, state: 'open' | 'closed') {
  db.tables.devices.find((row) => row.id === deviceId)!.state = state;
}

async function openZone(zone: Zone) {
  await act(getJob as Action, 'acc-planner');
  await act(setZone, 'acc-planner', { deviceIds: [zone] });
}

/** Isolated, locked by two people, tested and grounded, all through the panel's services. */
async function makeReady(zone: Zone): Promise<JobSnapshot> {
  await openZone(zone);
  for (const deviceId of CUTS[zone]) setSwitch(deviceId, 'open');
  for (const who of ['acc-crew', 'acc-ben']) {
    for (const deviceId of CUTS[zone]) await act(applyLock, who, { deviceId });
  }
  let snapshot = await act(recordTest, 'acc-crew', { location: zone, result: 'dead' });
  for (const location of snapshot.job!.plan!.groundLocations) {
    snapshot = await act(applyGround, 'acc-crew', { location });
  }
  return snapshot;
}

const check = (gate: 'isolation' | 'restore') =>
  checkGate(gateDeps, { issueId: '10001', gate });

async function refusal(gate: 'isolation' | 'restore', next = NEXT): Promise<string[]> {
  const outcome = await check(gate);
  expect(outcome.pass).toBe(false);
  const lines = outcome.message!.split('\n');
  expect(lines[0]).toBe(gate === 'isolation' ? HEAD : RESTORE_HEAD);
  expect(lines.at(-1)).toBe(next);
  return lines.slice(1, -1);
}

const lockOf = (who: string, deviceId: string) =>
  db.tables.locks.find(
    (row) =>
      row.account_id === who && row.device_id === deviceId && (row.removed_at ?? null) === null,
  )!;

/** Takes a lock off in storage, as if by hand: the panel refuses while grounds are on. */
function dropLock(who: string, deviceId: string) {
  const row = lockOf(who, deviceId);
  row.removed_at = now();
  row.removed_by = who;
}

function setCrew(accountIds: string[]) {
  db.tables.jobs[0]!.crew_json = JSON.stringify(
    accountIds.map((accountId) => ({ accountId, joinedAt: '2026-12-15T02:00:00.000Z' })),
  );
}

describe.each(['CB-F3', 'UPS-1'] as const)('isolation gate on %s', (zone) => {
  it('lets the work order through when nothing is missing', async () => {
    await makeReady(zone);
    expect(await check('isolation')).toEqual({ pass: true, message: null });
  });

  it('names the one crew member whose lock is missing', async () => {
    await makeReady(zone);
    // Ana's lock still holds the cut point, so the dead test stands.
    dropLock('acc-ben', 'CB-UPS-IN');
    expect(await refusal('isolation')).toEqual(['\u2022 Ben Sato has not locked CB-UPS-IN.']);
  });

  it('refuses an empty crew', async () => {
    await makeReady(zone);
    setCrew([]);
    expect(await refusal('isolation')).toEqual([
      '\u2022 No crew member has joined this work order.',
    ]);
  });

  it('refuses without a dead test', async () => {
    await makeReady(zone);
    db.tables.tests.length = 0;
    expect(await refusal('isolation')).toEqual([
      `\u2022 Test for dead is not recorded for ${ZONE_NAME[zone]}.`,
    ]);
  });

  it('refuses when the newest test was not dead', async () => {
    await makeReady(zone);
    await insertDeadTest(db, {
      id: 'test-late',
      jobId: 'job-1',
      accountId: 'acc-ben',
      location: zone,
      result: 'not_dead',
      recordedAt: now(),
    });
    expect(await refusal('isolation')).toEqual([
      `\u2022 The last test at ${ZONE_NAME[zone]} was not dead. Find the source and test again.`,
    ]);
  });

  it('refuses when a ground is off', async () => {
    await makeReady(zone);
    const ground = db.tables.grounds[0]!;
    await act(removeGround, 'acc-crew', { groundId: ground.id });
    const name = db.tables.devices.find((row) => row.id === ground.location)!.name;
    expect(await refusal('isolation')).toEqual([`\u2022 Grounds are not applied at ${String(name)}.`]);
  });

  it('refuses a plan made for another network', async () => {
    await makeReady(zone);
    db.tables.jobs[0]!.plan_hash = 'made-for-an-older-network';
    expect(await refusal('isolation')).toEqual([
      '\u2022 The network changed after this plan was made. A Planner must save the work zone again.',
    ]);
  });

  it('puts the source first when a cut point loses every lock', async () => {
    await makeReady(zone);
    const { deviceId, source } = {
      'CB-F3': {
        deviceId: 'TIE-1',
        source: /^\u2022 Feeder 3 Breaker CB-F3 could become live from .*TIE-1 is open but not locked, so it could close\.$/,
      },
      'UPS-1': { deviceId: 'CB-UPS-IN', source: /^\u2022 .*UPS-1 holds its own stored energy\.$/ },
    }[zone];
    for (const who of ['acc-crew', 'acc-ben']) {
      dropLock(who, deviceId);
    }
    const lines = await refusal('isolation');
    expect(lines[0]).toMatch(source);
    expect(lines.slice(1)).toEqual([
      `\u2022 ${CUTS[zone].length - 1} of ${CUTS[zone].length} cut points are open and locked. Still to lock: ${deviceId}.`,
      `\u2022 Ana Silva has not locked ${deviceId}.`,
      `\u2022 Ben Sato has not locked ${deviceId}.`,
      `\u2022 The network or locks changed after the test at ${ZONE_NAME[zone]}. Test for dead again.`,
    ]);
  });

  it('reruns the checks on the stored switch state, not on an earlier answer', async () => {
    await makeReady(zone);
    expect((await check('isolation')).pass).toBe(true);

    // Mutate the stored switch row directly (the editor refuses closing a locked switch).
    const device = db.tables.devices.find((item) => item.id === 'CB-UPS-IN')!;
    device.state = 'closed';
    device.version = Number(device.version) + 1;

    const lines = await refusal('isolation');
    expect(lines[0]).toMatch(
      zone === 'CB-F3'
        ? /^\u2022 Feeder 3 Breaker CB-F3 is still live from .* via .*CB-UPS-IN\.$/
        : /^\u2022 .*UPS-1 is still live from .* via .*CB-UPS-IN\. It also holds its own stored energy\.$/,
    );
    expect(lines.join('\n')).toContain('CB-UPS-IN is locked but closed. Open it.');
  });
});

describe('isolation gate without a full plan', () => {
  it('refuses a project without a network', async () => {
    issue!.projectId = 'proj-without-site';
    const next = 'Open Deadbus from the project header to set up the network.';
    expect(await refusal('isolation', next)).toEqual([
      '\u2022 This project has no Deadbus network. A Planner must set up the network first.',
    ]);
  });

  it('refuses a work order nobody opened, and one without a zone', async () => {
    const reason = ['\u2022 No work zone is set. A Planner must choose the work zone first.'];
    expect(await refusal('isolation')).toEqual(reason);
    await act(getJob as Action, 'acc-planner');
    expect(await refusal('isolation')).toEqual(reason);
  });

  it('refuses when the app may not see the work item', async () => {
    issue = null;
    expect(await check('isolation')).toEqual({ pass: false, message: NO_ACCESS_MESSAGE });
    expect(await check('restore')).toEqual({ pass: false, message: NO_ACCESS_MESSAGE });
  });

  it('still refuses when names cannot be looked up', async () => {
    await makeReady('CB-F3');
    dropLock('acc-ben', 'ATS-1');
    gateDeps.lookupNames = async () => {
      throw new Error('Jira is down');
    };
    expect(await refusal('isolation')).toEqual(['\u2022 User ending -ben has not locked ATS-1.']);
  });

  it('never writes', async () => {
    await makeReady('CB-F3');
    db.history.length = 0;
    await check('isolation');
    await check('restore');
    expect(db.writes).toEqual([]);
  });
});

describe('long refusals', () => {
  it('keeps every kind of reason for a crew of eight', async () => {
    await openZone('CB-F3');
    const crew = Array.from({ length: 8 }, (_, index) => `acc-${index + 1}`);
    people = Object.fromEntries(crew.map((id, index) => [id, `Person ${index + 1}`]));
    setCrew(crew);
    expect(await refusal('isolation')).toEqual([
      '\u2022 Feeder 3 Breaker CB-F3 is still live from Generator G2 via Transfer Switch ATS-1.',
      '\u2022 0 of 4 cut points are open and locked. Still to lock: ATS-1, CB-UPS-IN, DS-SOLAR, TIE-1.',
      '\u2022 Person 1, Person 2, Person 3, Person 4, Person 5, Person 6, Person 7 and Person 8 have not locked every cut point.',
      '\u2022 Test for dead is not recorded for Feeder 3 Breaker CB-F3.',
      '\u2022 Grounds are not applied at Feeder 3 Breaker CB-F3.',
    ]);
  });

  it('counts what does not fit even then', () => {
    const codes = [
      'PLAN_OUT_OF_DATE',
      'ZONE_LIVE',
      'CUT_POINTS',
      'CREW_LOCKS',
      'CREW_LOCKS',
      'DEAD_TEST',
      'GROUNDS',
      'GROUND_OUTSIDE_PLAN',
      'GROUND_OUTSIDE_PLAN',
    ] as const;
    const reasons: GateReason[] = codes.map((code, index) => ({ code, text: `Reason ${index}.` }));
    const lines = buildGateMessage(
      null,
      { gate: 'isolation', ready: false, reasons },
      { CREW_LOCKS: 'Two people.' },
    ).split('\n');
    expect(lines).toEqual([
      'This work order cannot start yet:',
      '\u2022 Reason 0.',
      '\u2022 Reason 1.',
      '\u2022 Reason 2.',
      '\u2022 Two people.',
      '\u2022 Reason 5.',
      'And 3 more on the Deadbus panel.',
      NEXT,
    ]);
  });

  it('joins several tests and stray locks into one line each', async () => {
    await act(getJob as Action, 'acc-planner');
    await act(setZone, 'acc-planner', { deviceIds: ['CB-F3', 'CB-F4'] });
    setCrew(['acc-crew', 'acc-ben']);
    for (const deviceId of ['CB-F1', 'CB-F2']) {
      await insertLock(db, {
        id: `stray-${deviceId}`,
        jobId: 'job-1',
        deviceId,
        accountId: 'acc-crew',
        appliedAt: now(),
      });
    }
    await insertDeadTest(db, {
      id: 'test-1',
      jobId: 'job-1',
      accountId: 'acc-crew',
      location: 'CB-F4',
      result: 'not_dead',
      recordedAt: now(),
    });
    const text = (await refusal('isolation')).join('\n');
    expect(text).toContain('\u2022 Ana Silva and Ben Sato have not locked every cut point.');
    expect(text).toContain(
      'Feeder 1 Breaker CB-F1 and Feeder 2 Breaker CB-F2 are locked for this work order but are not in the plan. Remove those locks.',
    );
    expect(text).toMatch(/The last test at .*CB-F4 was not dead\..* Test for dead is still needed at .*CB-F3\./);
  });
});

describe('the panel and the gate', () => {
  it('show the same verdict, reason for reason', async () => {
    await makeReady('UPS-1');
    const compare = async () => {
      const panel = withIsolationGate(await act(getJob as Action, 'acc-viewer')).isolationGate!;
      const outcome = await check('isolation');
      expect(outcome.pass).toBe(panel.ready);
      if (!panel.ready) {
        expect(panel.reasons.length).toBeLessThanOrEqual(5);
        expect(await refusal('isolation')).toEqual(panel.reasons.map(({ text }) => `\u2022 ${text}`));
      }
      return panel.ready;
    };
    expect(await compare()).toBe(true);
    dropLock('acc-ben', 'CB-UPS-OUT');
    expect(await compare()).toBe(false);
    dropLock('acc-crew', 'CB-UPS-OUT');
    expect(await compare()).toBe(false);
  });
});

describe.each(['CB-F3', 'UPS-1'] as const)('restore gate on %s', (zone) => {
  /** Work complete, with every lock and ground off again. */
  async function makeRestored() {
    await makeReady(zone);
    for (const row of [...db.tables.grounds]) {
      await act(removeGround, 'acc-crew', { groundId: row.id });
    }
    for (const who of ['acc-crew', 'acc-ben']) {
      for (const deviceId of CUTS[zone]) {
        await act(removeLock, who, { lockId: lockOf(who, deviceId).id });
      }
    }
    issue!.status = 'Work complete';
  }

  it('lets the work order through when nothing is left on', async () => {
    await makeRestored();
    expect(await check('restore')).toEqual({ pass: true, message: null });
    issue!.status = 'WORK COMPLETE';
    expect((await check('restore')).pass).toBe(true);
  });

  it('names the lock that is still on and whose it is', async () => {
    await makeRestored();
    await act(applyLock, 'acc-ben', { deviceId: 'CB-UPS-IN' });
    expect(await refusal('restore')).toEqual(['\u2022 Ben Sato still has a lock on CB-UPS-IN.']);
  });

  it('lists the cut points of one person in a fixed order', async () => {
    await makeRestored();
    const [first, last] = [...CUTS[zone]].sort().slice(0, 2);
    for (const deviceId of [last!, first!]) await act(applyLock, 'acc-ben', { deviceId });
    expect(await refusal('restore')).toEqual([
      `\u2022 Ben Sato still has a lock on ${first}, ${last}.`,
    ]);
  });

  it('names the ground that is still on', async () => {
    await makeRestored();
    await insertGround(db, {
      id: 'ground-late',
      jobId: 'job-1',
      location: zone,
      appliedBy: 'acc-crew',
      appliedAt: now(),
    });
    expect(await refusal('restore')).toEqual([`\u2022 Grounds are still on at ${ZONE_NAME[zone]}.`]);
  });

  it('refuses before the work is marked complete', async () => {
    await makeRestored();
    issue!.status = 'In progress';
    const next =
      'Move this work order to Work complete when the work is finished, then try again.';
    expect(await refusal('restore', next)).toEqual([
      '\u2022 The work is not marked Work complete. The status is In progress.',
    ]);
  });
});

describe('restore gate on other work orders', () => {
  it('needs only the status when Deadbus has no record of the work order', async () => {
    issue!.status = 'Work complete';
    expect((await check('restore')).pass).toBe(true);
    issue!.projectId = 'proj-without-site';
    expect((await check('restore')).pass).toBe(true);
    issue!.status = 'Isolating';
    expect((await check('restore')).pass).toBe(false);
  });

  it('puts many lock owners on one line and keeps the other reasons', async () => {
    await openZone('CB-F3');
    const owners = ['acc-crew', 'acc-ben', 'acc-planner', 'acc-viewer', 'acc-gone'];
    for (const accountId of owners) {
      await insertLock(db, {
        id: `lock-${accountId}`,
        jobId: 'job-1',
        deviceId: accountId === 'acc-ben' ? 'TIE-1' : 'ATS-1',
        accountId,
        appliedAt: now(),
      });
    }
    expect(await refusal('restore')).toEqual([
      '\u2022 The work is not marked Work complete. The status is Isolating.',
      '\u2022 Ana Silva, Ben Sato, Pat Lee, Vic Roe and Former user still have locks on ATS-1, TIE-1.',
    ]);
  });
});

describe('validator function', () => {
  const payload = (configuration?: ValidatorPayload['configuration']): ValidatorPayload => ({
    issue: { id: '10001', key: 'PLAT-1' },
    ...(configuration === undefined ? {} : { configuration }),
    user: { accountId: 'acc-crew' },
    transition: { from: { id: '1' }, to: { id: '2' } },
  });
  const jiraIssue = (status = 'Isolating') => ({
    fields: {
      project: { id: 'proj-1' },
      status: { name: status },
      summary: 'Bay 3 breaker replacement',
    },
  });

  beforeEach(() => {
    world.jira = async (path) => ({
      status: 200,
      body: path.includes('/user/bulk')
        ? {
            values: Object.entries(NAMES).map(([accountId, displayName]) => ({
              accountId,
              displayName,
            })),
          }
        : jiraIssue(),
    });
  });

  it.each([undefined, '', 'not json', '{}', '{"gate":"other"}', {}])(
    'refuses when the saved configuration is %j',
    async (configuration) => {
      expect(await validate(payload(configuration as never))).toEqual({
        result: false,
        errorMessage: NOT_CONFIGURED_MESSAGE,
      });
      expect(db.history).toEqual([]);
    },
  );

  it('refuses, then passes, reading Jira as the app', async () => {
    await makeReady('CB-F3');
    expect(await validate(payload('{"gate":"isolation"}'))).toEqual({ result: true });
    dropLock('acc-ben', 'ATS-1');
    const refused = await validate(payload({ gate: 'isolation' }));
    expect(refused.result).toBe(false);
    expect(refused.errorMessage).toBe(
      [HEAD, '\u2022 Ben Sato has not locked ATS-1.', NEXT].join('\n'),
    );
  });

  it.each([403, 404])('refuses with a plain reason when Jira answers %i', async (status) => {
    world.jira = async () => ({ status, body: null });
    expect(await validate(payload('{"gate":"restore"}'))).toEqual({
      result: false,
      errorMessage: NO_ACCESS_MESSAGE,
    });
  });

  it.each([
    ['Jira fails', () => (world.jira = async () => ({ status: 503, body: null }))],
    ['Jira leaves out the status', () => (world.jira = async () => ({ status: 200, body: {} }))],
    [
      'the tables are not ready',
      () =>
        (world.schema = async () => {
          throw new Error('Migration failed');
        }),
    ],
  ])('refuses with a recorded reference when %s', async (_name, breakIt) => {
    breakIt();
    const res = await validate(payload('{"gate":"restore"}'));
    expect(res.result).toBe(false);
    const ref = /Reference: (\w{8})\./.exec(res.errorMessage!)![1];
    const row = db.tables.events.at(-1)!;
    expect(row).toMatchObject({ kind: 'gate_error', actor: 'acc-crew' });
    expect(JSON.parse(String(row.payload_json))).toMatchObject({
      ref,
      gate: 'restore',
      issueId: '10001',
    });
  });

  it('refuses when not even the error can be recorded', async () => {
    world.db = {
      query: async () => {
        throw new Error('SQL is down');
      },
      execute: async () => {
        throw new Error('SQL is down');
      },
    };
    expect(await validate(payload('{"gate":"isolation"}'))).toMatchObject({
      result: false,
      errorMessage: expect.stringContaining('could not check this work order'),
    });
  });

  it('refuses a payload without a work item', async () => {
    expect(await validate({ configuration: '{"gate":"restore"}' })).toMatchObject({
      result: false,
    });
  });
});

describe('partial restore across jobs and moved work items on the restore gate', () => {
  it('allows Job A restore once Job A removes its own locks and grounds, even while Job B holds shared CB-UPS-IN and grounds UPS-1', async () => {
    const jobBPlanner = {
      ...caller('acc-planner'),
      issueId: '10002',
      issueKey: 'DEADBUS-2',
    };
    const jobBCrew = {
      ...caller('acc-ben'),
      issueId: '10002',
      issueKey: 'DEADBUS-2',
    };

    // Set up and isolate Job A (CB-F3) on issue 10001.
    await makeReady('CB-F3');

    // Set up Job B (UPS-1) on issue 10002, locking CB-UPS-IN & CB-UPS-OUT and grounding UPS-1.
    expect((await getJob(deps, jobBPlanner)).ok).toBe(true);
    const jobBVer = () =>
      Number(db.tables.jobs.find((row) => row.issue_id === '10002')!.version);
    expect(
      (await setZone(deps, jobBPlanner, { deviceIds: ['UPS-1'], version: jobBVer() })).ok,
    ).toBe(true);
    setSwitch('CB-UPS-OUT', 'open');
    expect(
      (
        await applyLock(deps, jobBCrew, {
          deviceId: 'CB-UPS-IN',
          version: jobBVer(),
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await applyLock(deps, jobBCrew, {
          deviceId: 'CB-UPS-OUT',
          version: jobBVer(),
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await recordTest(deps, jobBCrew, {
          location: 'UPS-1',
          result: 'dead',
          version: jobBVer(),
        })
      ).ok,
    ).toBe(true);
    expect(
      (
        await applyGround(deps, jobBCrew, {
          location: 'UPS-1',
          version: jobBVer(),
        })
      ).ok,
    ).toBe(true);

    // Job A removes its own grounds and locks on issue 10001, leaving Job B's active locks/grounds intact.
    const jobAId = String(
      db.tables.jobs.find((row) => row.issue_id === '10001')!.id,
    );
    for (const row of db.tables.grounds.filter(
      (g) => g.job_id === jobAId && (g.removed_at ?? null) === null,
    )) {
      await act(removeGround, 'acc-crew', { groundId: row.id });
    }
    for (const row of db.tables.locks.filter(
      (l) => l.job_id === jobAId && (l.removed_at ?? null) === null,
    )) {
      await act(removeLock, String(row.account_id), { lockId: row.id });
    }
    issue!.status = 'Work complete';

    const outcome = await checkGate(
      {
        ...gateDeps,
        lookupIssues: async () => ({
          '10002': {
            issueId: '10002',
            key: 'DEADBUS-2',
            summary: 'Theatre UPS service',
            status: 'In progress',
            statusCategoryKey: 'indeterminate',
            orphaned: false,
          },
        }),
      },
      { issueId: '10001', gate: 'restore' },
    );
    expect(outcome).toEqual({ pass: true, message: null });

    // If Job A re-applies its own lock on CB-UPS-IN, Job A's restore gate still refuses and names only Job A's holder.
    await act(applyLock, 'acc-crew', { deviceId: 'CB-UPS-IN' });
    const refused = await checkGate(
      {
        ...gateDeps,
        lookupIssues: async () => ({
          '10002': {
            issueId: '10002',
            key: 'DEADBUS-2',
            summary: 'Theatre UPS service',
            status: 'In progress',
            statusCategoryKey: 'indeterminate',
            orphaned: false,
          },
        }),
      },
      { issueId: '10001', gate: 'restore' },
    );
    expect(refused.pass).toBe(false);
    expect(refused.message).toContain('Ana Silva still has a lock on CB-UPS-IN.');
    expect(refused.message).not.toContain('Ben Sato');
    expect(refused.message).not.toContain('UPS-1');
  });

  it('still blocks restore when a work item with active locks or grounds was moved to another project', async () => {
    await makeReady('CB-F3');
    // Simulate Jira moving issue 10001 into another project without a Deadbus site.
    issue = {
      projectId: 'proj-other',
      status: 'Work complete',
      summary: 'Bay 3 breaker replacement',
    };
    const outcome = await checkGate(gateDeps, {
      issueId: '10001',
      gate: 'restore',
    });
    expect(outcome.pass).toBe(false);
    expect(outcome.message).toContain('Grounds are still on at Feeder 3 Breaker CB-F3.');
    expect(outcome.message).toContain('Ana Silva still has a lock on');
  });
});
