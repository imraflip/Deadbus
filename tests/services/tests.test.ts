import { describe, expect, it } from 'vitest';
import { getJob, setZone } from '../../src/services/jobs';
import { applyLock, removeLock } from '../../src/services/locks';
import { toggleDevice } from '../../src/services/sites';
import { applyGround, recordTest, removeGround } from '../../src/services/tests';
import type { Readiness } from '../../src/shared/readiness';
import type { Result } from '../../src/shared/result';
import type { JobSnapshot } from '../../src/shared/types';
import { caller, setup } from './jobHarness';

const CUTS: Record<string, string[]> = {
  'CB-F3': ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'],
  'UPS-1': ['CB-UPS-IN', 'CB-UPS-OUT'],
};
const WRITES = { applyLock, removeLock, recordTest, applyGround, removeGround };
const NEW_WRITES = ['recordTest', 'applyGround', 'removeGround'] as const;

/** A work order whose cut points are open and locked by Ana, unless told otherwise. */
async function setupLocked(options: { zone?: string[]; lock?: string[] } = {}) {
  const zone = options.zone ?? ['CB-F3'];
  const lock = options.lock ?? CUTS[zone[0]!]!;
  const { db, deps } = await setup();
  let tick = 0;
  deps.now = () => new Date(Date.UTC(2026, 11, 15, 2, ++tick)).toISOString();
  await getJob(deps, caller('acc-planner'));
  const saved = await setZone(deps, caller('acc-planner'), { deviceIds: zone, version: 1 });
  if (!saved.ok) throw new Error(saved.message);
  const cut = saved.data.job!.plan!.cutPoints.map((point) => point.deviceId);
  for (const row of db.tables.devices) {
    if (cut.includes(String(row.id))) row.state = 'open';
  }

  const version = () => Number(db.tables.jobs[0]!.version);
  const act = (
    name: keyof typeof WRITES,
    accountId: string,
    payload: Record<string, unknown> = {},
  ) => WRITES[name](deps, caller(accountId), { version: version(), ...payload });
  const must = async (...args: Parameters<typeof act>) => {
    const res = await act(...args);
    if (!res.ok) throw new Error(res.message);
    return res.data;
  };
  for (const deviceId of lock) {
    await must('applyLock', 'acc-crew', { deviceId });
  }
  /** Switches a device the way the project page does. */
  const toggle = async (deviceId: string, nextState: 'open' | 'closed') => {
    const row = db.tables.devices.find((item) => item.id === deviceId)!;
    const res = await toggleDevice(
      {
        db,
        now: deps.now,
        checkPermissions: async () => ({
          administerProjects: true,
          editIssues: true,
          browseProjects: true,
        }),
      },
      caller('acc-planner'),
      { deviceId, nextState, version: Number(row.version) },
    );
    if (!res.ok) throw new Error(res.message);
  };
  db.tables.events.length = 0;
  db.history.length = 0;
  const readiness = async (): Promise<Readiness> => {
    const res = await getJob(deps, caller('acc-crew'));
    if (!res.ok) throw new Error(res.message);
    return res.data.readiness!;
  };
  const events = () =>
    db.tables.events.map((row) => ({
      kind: row.kind,
      actor: row.actor,
      ...(JSON.parse(String(row.payload_json)) as Record<string, unknown>),
    }));
  return { db, deps, act, must, toggle, readiness, events, version };
}

const DEAD = { location: 'CB-F3', result: 'dead' };
const NOT_DEAD = { location: 'CB-F3', result: 'not_dead' };
const GROUND = { location: 'CB-F3' };
const refused = (res: Result<JobSnapshot>) => (res.ok ? null : [res.code, res.message]);

describe('roles', () => {
  it.each(['acc-viewer', 'acc-stranger'])(
    'refuses every test and ground write from %s, whatever the payload claims',
    async (accountId) => {
      const { db, act, must } = await setupLocked();
      await must('recordTest', 'acc-crew', DEAD);
      await must('applyGround', 'acc-crew', GROUND);
      const before = structuredClone(db.tables);
      db.history.length = 0;
      for (const name of NEW_WRITES) {
        expect(
          await act(name, accountId, {
            ...DEAD,
            groundId: String(db.tables.grounds[0]!.id),
            role: 'Planner',
            accountId: 'acc-planner',
          }),
        ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
      }
      expect(db.history).toEqual([]);
      expect(db.tables).toEqual(before);
    },
  );

  it.each(['acc-crew', 'acc-planner'])('lets %s test, ground and unground', async (accountId) => {
    const { act, db } = await setupLocked();
    const spoof = { accountId: 'acc-ben', jobId: 'other', role: 'Viewer' };
    expect(await act('recordTest', accountId, { ...DEAD, ...spoof })).toMatchObject({ ok: true });
    expect(await act('applyGround', accountId, { ...GROUND, ...spoof })).toMatchObject({ ok: true });
    const groundId = String(db.tables.grounds[0]!.id);
    expect(await act('removeGround', accountId, { groundId, ...spoof })).toMatchObject({ ok: true });
    expect(db.tables.tests).toMatchObject([{ job_id: 'job-1', account_id: accountId }]);
    expect(db.tables.grounds).toMatchObject([
      { job_id: 'job-1', applied_by: accountId, removed_by: accountId },
    ]);
  });
});

describe('recordTest', () => {
  it('waits until every cut point is open and locked', async () => {
    const { db, act } = await setupLocked({ lock: ['ATS-1', 'CB-UPS-IN'] });
    for (const payload of [DEAD, NOT_DEAD]) {
      expect(refused(await act('recordTest', 'acc-crew', payload))).toEqual([
        'VALIDATION_ERROR',
        'Lock all cut points before testing. Not open and locked yet: DS-SOLAR, TIE-1.',
      ]);
    }
    expect(db.tables.tests).toEqual([]);
    expect(db.tables.events).toEqual([]);
  });

  it('refuses a cut point that is locked but closed again', async () => {
    const { db, act } = await setupLocked();
    const ats = db.tables.devices.find((item) => item.id === 'ATS-1')!;
    ats.state = 'closed';
    ats.version = Number(ats.version) + 1;
    expect(refused(await act('recordTest', 'acc-crew', DEAD))?.[1]).toContain('yet: ATS-1.');
  });

  it('proves the zone dead and logs who tested where', async () => {
    const { must, events, version } = await setupLocked();
    const { readiness, tests } = await must('recordTest', 'acc-crew', DEAD);
    expect(readiness).toMatchObject({
      status: 'PROVEN_DEAD',
      ready: false,
      testPoints: [{ deviceId: 'CB-F3', status: 'dead', latest: { accountId: 'acc-crew' } }],
    });
    expect(readiness!.missing.map((item) => item.code)).toEqual(['GROUNDS']);
    expect(events()).toEqual([
      { kind: 'test_recorded', actor: 'acc-crew', testId: tests[0]!.id, ...DEAD, jobVersion: version() },
    ]);
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['a place outside the zone', { location: 'BUS-A', result: 'dead' }, 'BUS-A is not in the work zone'],
    ['no place', { result: 'dead' }, 'No test location'],
    ['an unknown result', { location: 'CB-F3', result: 'maybe' }, 'Record DEAD or NOT DEAD'],
    ['no result', { location: 'CB-F3' }, 'Record DEAD or NOT DEAD'],
  ])('refuses %s', async (_what, payload, message) => {
    const { act, db } = await setupLocked();
    const res = refused(await act('recordTest', 'acc-crew', payload));
    expect(res).toEqual(['VALIDATION_ERROR', expect.stringContaining(message)]);
    expect(db.tables.tests).toEqual([]);
  });

  it('refuses a test against an outdated plan', async () => {
    const { act, db } = await setupLocked();
    db.tables.links.pop();
    expect(refused(await act('recordTest', 'acc-crew', DEAD))?.[1]).toContain(
      'A Planner must save the work zone again',
    );
  });

  it('refuses a work order without a work zone', async () => {
    const { deps } = await setup();
    await getJob(deps, caller('acc-crew'));
    for (const write of [recordTest, applyGround]) {
      expect(
        refused(await write(deps, caller('acc-crew'), { version: 1, ...DEAD })),
      ).toEqual(['VALIDATION_ERROR', expect.stringContaining('no isolation plan yet')]);
    }
  });
});

describe('the not-dead stop rule', () => {
  it('blocks grounds until a new test is dead', async () => {
    const { db, act, must, readiness } = await setupLocked();
    const first = await must('recordTest', 'acc-crew', NOT_DEAD);
    const stop =
      'Stop. The last test at Feeder 3 Breaker CB-F3 was not dead. Do not apply grounds. Find the source and test again.';
    expect(first.readiness).toMatchObject({ status: 'DEAD_UNPROVEN', nextStep: stop });
    expect(refused(await act('applyGround', 'acc-crew', GROUND))).toEqual([
      'VALIDATION_ERROR',
      stop,
    ]);
    expect(db.tables.grounds).toEqual([]);

    await must('recordTest', 'acc-ben', DEAD);
    expect((await readiness()).status).toBe('PROVEN_DEAD');
    expect(await act('applyGround', 'acc-crew', GROUND)).toMatchObject({
      ok: true,
      data: { readiness: { ready: true } },
    });
  });

  it('lets a later not-dead result overrule a dead one', async () => {
    const { act, must } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    await must('recordTest', 'acc-ben', NOT_DEAD);
    expect(refused(await act('applyGround', 'acc-crew', GROUND))?.[1]).toMatch(/^Stop\./);
  });

  it('needs a dead result at every device in the zone', async () => {
    const { act, must } = await setupLocked({
      zone: ['CB-F3', 'BAY-3'],
      lock: CUTS['CB-F3'],
    });
    await must('recordTest', 'acc-crew', DEAD);
    expect(refused(await act('applyGround', 'acc-crew', GROUND))?.[1]).toMatch(
      /^Record test for dead before grounding\. Waiting for a DEAD result at .*Bay 3/,
    );
    await must('recordTest', 'acc-crew', { location: 'BAY-3', result: 'not_dead' });
    expect(refused(await act('applyGround', 'acc-crew', GROUND))?.[1]).toMatch(/^Stop\./);
  });
});

describe('an earlier dead result stops counting', () => {
  it('after a cut point is unlocked and locked again', async () => {
    const { db, act, must, readiness } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    const lockId = String(db.tables.locks.find((row) => row.device_id === 'TIE-1')!.id);
    await must('removeLock', 'acc-crew', { lockId });
    await must('applyLock', 'acc-crew', { deviceId: 'TIE-1' });
    expect((await readiness()).testPoints[0]!.status).toBe('outdated');
    expect(refused(await act('applyGround', 'acc-crew', GROUND))?.[1]).toContain(
      'Record test for dead before grounding.',
    );
    await must('recordTest', 'acc-crew', DEAD);
    await must('applyGround', 'acc-crew', GROUND);
  });

  it('after a locked cut point is closed and opened again', async () => {
    const { db, act, must, toggle, readiness } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    // Simulate a closed-but-locked row directly (the editor refuses closing a locked switch).
    const ats = db.tables.devices.find((item) => item.id === 'ATS-1')!;
    ats.state = 'closed';
    ats.version = Number(ats.version) + 1;
    await toggle('ATS-1', 'open');
    expect(await readiness()).toMatchObject({
      status: 'DEAD_UNPROVEN',
      testPoints: [{ status: 'outdated' }],
    });
    expect(await act('applyGround', 'acc-crew', GROUND)).toMatchObject({ ok: false });
  });
});

describe('grounds', () => {
  it('go on once per location, come off once, and can go on again', async () => {
    const { db, act, must, events } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    await must('applyGround', 'acc-crew', GROUND);
    expect(refused(await act('applyGround', 'acc-ben', GROUND))).toEqual([
      'VALIDATION_ERROR',
      'A ground is already on at CB-F3.',
    ]);
    const groundId = String(db.tables.grounds[0]!.id);
    const off = await must('removeGround', 'acc-ben', { groundId });
    expect(off.readiness!.ready).toBe(false);
    expect(refused(await act('removeGround', 'acc-ben', { groundId }))?.[0]).toBe('CONFLICT');
    await must('applyGround', 'acc-ben', GROUND);
    expect(events().slice(1)).toMatchObject([
      { kind: 'ground_applied', actor: 'acc-crew', groundId, ...GROUND },
      { kind: 'ground_removed', actor: 'acc-ben', groundId, ...GROUND, appliedBy: 'acc-crew' },
      { kind: 'ground_applied', actor: 'acc-ben', ...GROUND },
    ]);
  });

  it('go only where the plan says', async () => {
    const { act, must } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    expect(refused(await act('applyGround', 'acc-crew', { location: 'BUS-B' }))?.[1]).toContain(
      'BUS-B is not a ground location',
    );
    expect(refused(await act('applyGround', 'acc-crew'))?.[1]).toContain('No ground location');
    expect(refused(await act('removeGround', 'acc-crew', { groundId: 'nope' }))?.[0]).toBe(
      'NOT_FOUND',
    );
  });

  it('can come off even after the zone is no longer proven dead', async () => {
    const { db, must } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    await must('applyGround', 'acc-crew', GROUND);
    const ats = db.tables.devices.find((item) => item.id === 'ATS-1')!;
    ats.state = 'closed';
    ats.version = Number(ats.version) + 1;
    await must('removeGround', 'acc-crew', { groundId: String(db.tables.grounds[0]!.id) });
  });

  it('outside the plan are named and block readiness', async () => {
    const { db, must, readiness } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    await must('applyGround', 'acc-crew', GROUND);
    db.tables.grounds.push({ ...db.tables.grounds[0]!, id: 'stray', location: 'BUS-B' });
    expect((await readiness()).missing.map((item) => item.code)).toEqual(['GROUND_OUTSIDE_PLAN']);
  });

  it('work for a zone with stored energy', async () => {
    const { must } = await setupLocked({ zone: ['UPS-1'] });
    await must('recordTest', 'acc-crew', { location: 'UPS-1', result: 'dead' });
    const { readiness } = await must('applyGround', 'acc-crew', { location: 'UPS-1' });
    expect(readiness).toMatchObject({ ready: true, status: 'PROVEN_DEAD' });
  });
});

describe('test for dead with grounds on', () => {
  it('is refused until every ground is off, then accepted', async () => {
    const { db, must, act } = await setupLocked();
    await must('recordTest', 'acc-crew', DEAD);
    await must('applyGround', 'acc-crew', GROUND);
    const groundId = String(db.tables.grounds[0]!.id);
    const blocked = refused(await act('recordTest', 'acc-crew', DEAD));
    expect(blocked?.[0]).toBe('VALIDATION_ERROR');
    expect(blocked?.[1]).toContain('Remove the grounds before a new test for dead');
    expect(db.tables.tests).toHaveLength(1);
    await must('removeGround', 'acc-crew', { groundId });
    await must('recordTest', 'acc-crew', DEAD);
    expect(db.tables.tests).toHaveLength(2);
  });
});

describe('save conflicts', () => {
  it('stop every write made on an old version', async () => {
    const { db, deps, act, must, version } = await setupLocked();
    const old = version();
    await must('recordTest', 'acc-crew', DEAD);
    await must('applyGround', 'acc-crew', GROUND);
    const before = structuredClone(db.tables);
    const groundId = String(db.tables.grounds[0]!.id);
    for (const name of NEW_WRITES) {
      expect(
        refused(await act(name, 'acc-ben', { ...DEAD, groundId, version: old }))?.[0],
      ).toBe('CONFLICT');
    }
    expect(db.tables).toEqual(before);

    // Grounds come off before a new test; then both read the same version and only the first gets through.
    await must('removeGround', 'acc-crew', { groundId });
    const same = { ...NOT_DEAD, version: version() };
    const results = await Promise.all([
      recordTest(deps, caller('acc-crew'), same),
      recordTest(deps, caller('acc-ben'), same),
    ]);
    expect(results.map((res) => res.ok).sort()).toEqual([false, true]);
    expect(db.tables.tests).toHaveLength(2);
  });

  it('need a version', async () => {
    const { act } = await setupLocked();
    for (const name of NEW_WRITES) {
      expect(refused(await act(name, 'acc-crew', { ...DEAD, version: undefined }))?.[0]).toBe(
        'VALIDATION_ERROR',
      );
    }
  });
});
