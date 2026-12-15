import { describe, expect, it, vi } from 'vitest';
import { getJob, setZone } from '../../src/services/jobs';
import { applyLock, joinCrew, leaveCrew, removeLock } from '../../src/services/locks';
import type { Result } from '../../src/shared/result';
import { LOCK_REASON_MAX_LENGTH, type JobSnapshot } from '../../src/shared/types';
import { caller, setup } from './jobHarness';

const CUT = ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'];
const WRITES = { joinCrew, leaveCrew, applyLock, removeLock };

/** A work order on CB-F3 with its cut points open, unless told otherwise. */
async function setupPlan({ open = CUT }: { open?: string[] } = {}) {
  const { db, deps } = await setup();
  let tick = 0;
  deps.now = () => new Date(Date.UTC(2026, 11, 15, 2, ++tick)).toISOString();
  await getJob(deps, caller('acc-planner'));
  await setZone(deps, caller('acc-planner'), { deviceIds: ['CB-F3'], version: 1 });
  for (const row of db.tables.devices) {
    if (CUT.includes(String(row.id))) {
      row.state = open.includes(String(row.id)) ? 'open' : 'closed';
    }
  }
  db.tables.events.length = 0;
  db.history.length = 0;

  const version = () => Number(db.tables.jobs[0]!.version);
  const act = (
    name: keyof typeof WRITES,
    accountId: string,
    payload: Record<string, unknown> = {},
  ) => WRITES[name](deps, caller(accountId), { version: version(), ...payload });
  /** Applies a lock that must succeed, and returns its id. */
  const lock = async (accountId: string, deviceId: string) => {
    expect(await act('applyLock', accountId, { deviceId })).toMatchObject({ ok: true });
    return String(db.tables.locks.at(-1)!.id);
  };
  const crew = () =>
    (JSON.parse(String(db.tables.jobs[0]!.crew_json ?? '[]')) as { accountId: string }[]).map(
      (member) => member.accountId,
    );
  const events = () =>
    db.tables.events.map((row) => ({
      kind: row.kind,
      actor: row.actor,
      ...(JSON.parse(String(row.payload_json)) as Record<string, unknown>),
    }));
  return { db, deps, act, lock, crew, events, version };
}

function pointOf(res: Result<JobSnapshot>, deviceId: string) {
  return res.ok
    ? res.data.readiness!.cutPoints.find((point) => point.deviceId === deviceId)
    : undefined;
}

describe('roles', () => {
  it.each(['acc-viewer', 'acc-stranger'])(
    'refuses every lock and crew write from %s, whatever the payload claims',
    async (accountId) => {
      const { db, act, lock } = await setupPlan();
      const lockId = await lock('acc-crew', 'ATS-1');
      const before = structuredClone(db.tables);
      db.history.length = 0;
      for (const name of Object.keys(WRITES) as (keyof typeof WRITES)[]) {
        expect(
          await act(name, accountId, {
            deviceId: 'TIE-1',
            lockId,
            reason: 'Shift ended',
            role: 'Planner',
            accountId: 'acc-planner',
          }),
        ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
      }
      expect(db.history).toEqual([]);
      expect(db.tables).toEqual(before);
    },
  );

  it('always acts as the caller on the open work item', async () => {
    const { db, deps, act, events } = await setupPlan();
    await getJob(deps, caller('acc-planner', '10002'));
    const res = await act('applyLock', 'acc-crew', {
      deviceId: 'ATS-1',
      accountId: 'acc-planner',
      role: 'Planner',
      jobId: 'job-2',
      issueId: '10002',
    });
    expect(res).toMatchObject({ ok: true, data: { role: 'Crew' } });
    expect(db.tables.locks).toMatchObject([
      { job_id: 'job-1', device_id: 'ATS-1', account_id: 'acc-crew' },
    ]);
    expect(events()).toMatchObject([{ actor: 'acc-crew' }]);
    expect(db.tables.jobs[1]!.version).toBe(1);
  });
});

describe('crew', () => {
  it('lets Crew and Planners join and leave for themselves', async () => {
    const { act, crew, events } = await setupPlan();
    expect(await act('joinCrew', 'acc-crew')).toMatchObject({ ok: true });
    expect(await act('joinCrew', 'acc-planner')).toMatchObject({ ok: true });
    expect(crew()).toEqual(['acc-crew', 'acc-planner']);
    expect(await act('joinCrew', 'acc-crew')).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
    });
    expect(await act('leaveCrew', 'acc-crew')).toMatchObject({ ok: true });
    expect(crew()).toEqual(['acc-planner']);
    expect(await act('leaveCrew', 'acc-crew')).toMatchObject({ ok: false });
    expect(events()).toEqual([
      { kind: 'crew_joined', actor: 'acc-crew', jobVersion: 3 },
      { kind: 'crew_joined', actor: 'acc-planner', jobVersion: 4 },
      { kind: 'crew_left', actor: 'acc-crew', jobVersion: 5 },
    ]);
  });

  it('keeps someone in the crew until their own locks are off', async () => {
    const { act, lock, crew } = await setupPlan();
    const lockId = await lock('acc-crew', 'ATS-1');
    await lock('acc-ben', 'TIE-1');
    expect(await act('leaveCrew', 'acc-crew')).toMatchObject({
      ok: false,
      message: expect.stringContaining('ATS-1'),
    });
    expect(await act('removeLock', 'acc-crew', { lockId })).toMatchObject({ ok: true });
    expect(crew()).toEqual(['acc-crew', 'acc-ben']);
    expect(await act('leaveCrew', 'acc-crew')).toMatchObject({ ok: true });
    expect(crew()).toEqual(['acc-ben']);
  });
});

describe('applyLock', () => {
  it('locks an open cut point and joins the crew with the first lock only', async () => {
    const { act, crew, events } = await setupPlan();
    const res = await act('applyLock', 'acc-crew', { deviceId: 'ATS-1' });
    expect(pointOf(res, 'ATS-1')).toMatchObject({ state: 'LOCKED', lockedBy: ['acc-crew'] });
    await act('applyLock', 'acc-crew', { deviceId: 'TIE-1' });
    expect(crew()).toEqual(['acc-crew']);
    expect(events()).toMatchObject([
      { kind: 'lock_applied', deviceId: 'ATS-1', joinedCrew: true, jobVersion: 3 },
      { kind: 'lock_applied', deviceId: 'TIE-1', joinedCrew: false, jobVersion: 4 },
    ]);
  });

  it.each([
    ['acc-planner', 'Open ATS-1 before locking it.'],
    ['acc-crew', 'Open ATS-1 before locking it. Only a Planner can open it.'],
  ])('refuses a closed cut point for %s', async (accountId, message) => {
    const { db, act } = await setupPlan({ open: [] });
    expect(await act('applyLock', accountId, { deviceId: 'ATS-1' })).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
      message,
    });
    expect(db.writes).toEqual([]);
  });

  it.each([[undefined], [7], ['CB-F4'], ['CB-F3'], ['NOPE-1']])(
    'refuses %j, which is not a cut point of the plan',
    async (deviceId) => {
      const { db, act } = await setupPlan();
      expect(await act('applyLock', 'acc-crew', { deviceId })).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
      });
      expect(db.writes).toEqual([]);
    },
  );

  it('allows one active lock per person, and a new one after removal', async () => {
    const { db, act, lock } = await setupPlan();
    const lockId = await lock('acc-crew', 'ATS-1');
    expect(await act('applyLock', 'acc-crew', { deviceId: 'ATS-1' })).toMatchObject({
      ok: false,
      message: 'You already have a lock on ATS-1.',
    });
    await act('removeLock', 'acc-crew', { lockId });
    await lock('acc-crew', 'ATS-1');
    expect(db.tables.locks).toHaveLength(2);
  });

  it('needs a work zone and an opened work order', async () => {
    const { deps } = await setup();
    const input = { deviceId: 'ATS-1', version: 1 };
    expect(await applyLock(deps, caller('acc-crew'), input)).toMatchObject({
      code: 'NOT_FOUND',
    });
    await getJob(deps, caller('acc-crew'));
    expect(await applyLock(deps, caller('acc-crew'), input)).toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('work zone'),
    });
  });
});

describe('removeLock', () => {
  it('keeps a point locked until the second of two locks is off', async () => {
    const { act, lock } = await setupPlan();
    const first = await lock('acc-crew', 'ATS-1');
    const second = await lock('acc-ben', 'ATS-1');
    expect(
      pointOf(await act('removeLock', 'acc-crew', { lockId: first }), 'ATS-1'),
    ).toMatchObject({ state: 'LOCKED', lockedBy: ['acc-ben'] });
    const after = pointOf(await act('removeLock', 'acc-ben', { lockId: second }), 'ATS-1');
    expect(after!.lockedBy).toEqual([]);
    expect(after!.state).not.toBe('LOCKED');
  });

  it("refuses Crew on anyone else's lock, with or without a reason", async () => {
    const { db, act, lock } = await setupPlan();
    const lockId = await lock('acc-planner', 'ATS-1');
    db.history.length = 0;
    for (const reason of [undefined, 'Shift ended']) {
      expect(
        await act('removeLock', 'acc-crew', {
          lockId,
          reason,
          accountId: 'acc-planner',
          role: 'Planner',
        }),
      ).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
        message: expect.stringContaining('only your own lock'),
      });
    }
    expect(db.writes).toEqual([]);
  });

  it.each([[undefined], [''], ['  \n '], [42], ['x'.repeat(LOCK_REASON_MAX_LENGTH + 1)]])(
    "refuses a Planner removing another person's lock with the reason %j",
    async (reason) => {
      const { db, act, lock } = await setupPlan();
      const lockId = await lock('acc-crew', 'ATS-1');
      db.history.length = 0;
      expect(await act('removeLock', 'acc-planner', { lockId, reason })).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        message: expect.stringContaining('reason'),
      });
      expect(db.writes).toEqual([]);
    },
  );

  it('stores and logs the reason a Planner gives', async () => {
    const { db, act, lock, crew, events } = await setupPlan();
    const first = await lock('acc-crew', 'ATS-1');
    const second = await lock('acc-crew', 'TIE-1');
    const reason = 'Shift ended, confirmed clear by phone.';
    expect(
      await act('removeLock', 'acc-planner', { lockId: first, reason: `  ${reason}\n` }),
    ).toMatchObject({ ok: true });
    expect(db.tables.locks[0]).toMatchObject({
      removed_by: 'acc-planner',
      removal_reason: reason,
    });
    expect(crew()).toEqual(['acc-crew']);

    // The last one also takes the owner out of the crew.
    await act('removeLock', 'acc-planner', { lockId: second, reason });
    expect(crew()).toEqual([]);
    expect(events().slice(2)).toMatchObject([
      { kind: 'lock_removed', actor: 'acc-planner', lockOwner: 'acc-crew', reason, leftCrew: false },
      { kind: 'lock_removed', deviceId: 'TIE-1', reason, leftCrew: true },
    ]);
  });

  it('needs no reason for an own lock and stores none', async () => {
    const { db, act, lock, crew, events } = await setupPlan();
    const lockId = await lock('acc-planner', 'ATS-1');
    expect(
      await act('removeLock', 'acc-planner', { lockId, reason: 'ignored' }),
    ).toMatchObject({ ok: true });
    expect(db.tables.locks[0]!.removal_reason).toBeNull();
    expect(events()[1]).not.toHaveProperty('reason');
    expect(crew()).toEqual(['acc-planner']);
  });

  it('does not reach a lock on another work order', async () => {
    const { deps, lock } = await setupPlan();
    const lockId = await lock('acc-crew', 'ATS-1');
    await getJob(deps, caller('acc-crew', '10002'));
    expect(
      await removeLock(deps, caller('acc-crew', '10002'), { lockId, version: 1 }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('can take off a lock on a device outside the plan', async () => {
    const { db, act } = await setupPlan();
    db.tables.locks.push({
      id: 'stray',
      job_id: 'job-1',
      device_id: 'CB-F4',
      account_id: 'acc-crew',
      applied_at: '2026-12-15T02:00:30.000Z',
      removed_at: null,
      removed_by: null,
      removal_reason: null,
    });
    const codes = (res: Result<JobSnapshot>) =>
      res.ok ? res.data.readiness!.missing.map((item) => item.code) : [];
    expect(codes(await act('joinCrew', 'acc-ben'))).toContain('LOCK_OUTSIDE_PLAN');
    expect(codes(await act('removeLock', 'acc-crew', { lockId: 'stray' }))).not.toContain(
      'LOCK_OUTSIDE_PLAN',
    );
  });
});

describe('versions and the event log', () => {
  it('refuses a stale or missing version on every write', async () => {
    const { db, act, lock, version } = await setupPlan();
    const lockId = await lock('acc-crew', 'ATS-1');
    await lock('acc-ben', 'ATS-1');
    db.history.length = 0;
    const stale = version() - 1;
    for (const [name, accountId] of [
      ['joinCrew', 'acc-planner'],
      ['leaveCrew', 'acc-ben'],
      ['applyLock', 'acc-crew'],
      ['removeLock', 'acc-crew'],
    ] as const) {
      const payload = { deviceId: 'TIE-1', lockId };
      expect(await act(name, accountId, { ...payload, version: stale })).toMatchObject({
        ok: false,
        code: 'CONFLICT',
      });
      expect(await act(name, accountId, { ...payload, version: undefined })).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
      });
    }
    expect(db.writes).toEqual([]);
  });

  it('lets only one of two simultaneous writes through', async () => {
    const { db, act } = await setupPlan();
    const results = await Promise.all([
      act('applyLock', 'acc-crew', { deviceId: 'ATS-1' }),
      act('applyLock', 'acc-ben', { deviceId: 'ATS-1' }),
    ]);
    expect(results.map((res) => (res.ok ? 'ok' : res.code)).sort()).toEqual(['CONFLICT', 'ok']);
    expect(db.tables.locks).toHaveLength(1);
    expect(db.tables.events).toHaveLength(1);
  });

  it('reports a conflict when the lock came off in the meantime', async () => {
    const { db, act, lock } = await setupPlan();
    const lockId = await lock('acc-crew', 'ATS-1');
    const execute = db.execute.bind(db);
    db.execute = async (statement, params) => {
      if (statement.startsWith('UPDATE locks')) {
        db.tables.locks[0]!.removed_at = '2026-12-15T02:30:00.000Z';
      }
      return execute(statement, params);
    };
    expect(await act('removeLock', 'acc-crew', { lockId })).toMatchObject({
      ok: false,
      code: 'CONFLICT',
    });
    expect(db.tables.locks[0]!.removed_at).toBe('2026-12-15T02:30:00.000Z');
    expect(db.tables.events).toHaveLength(1);
  });

  it('says so when the lock is on but its log entry failed twice', async () => {
    const { db, act } = await setupPlan();
    const execute = db.execute.bind(db);
    db.execute = vi.fn(async (statement, params) => {
      if (statement.startsWith('INSERT INTO events')) throw new Error('timeout');
      return execute(statement, params);
    });
    expect(await act('applyLock', 'acc-crew', { deviceId: 'ATS-1' })).toMatchObject({
      ok: false,
      code: 'INTERNAL_ERROR',
      ref: expect.any(String),
    });
    expect(db.tables.locks).toMatchObject([{ device_id: 'ATS-1', account_id: 'acc-crew' }]);
  });
});
