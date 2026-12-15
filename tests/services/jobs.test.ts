import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import {
  extractIssueCaller,
  FORMER_USER_NAME,
  getJob,
  resolvePeople,
  setZone,
} from '../../src/services/jobs';
import { planIsolation, type Network } from '../../src/engine';
import type { UserRole } from '../../src/shared/types';
import { caller, NAMES, setup } from './jobHarness';

describe('extractIssueCaller', () => {
  const base = { accountId: 'acc-crew', projectId: 'proj-1', projectKey: 'PLAT' };

  it('reads the work item from the Forge context', () => {
    expect(
      extractIssueCaller({ extension: { issue: { id: '10001', key: 'PLAT-1' } } }, base),
    ).toEqual({ ok: true, data: { ...base, issueId: '10001', issueKey: 'PLAT-1' } });
  });

  it('refuses a context without a usable work item id', () => {
    for (const context of [
      undefined,
      {},
      { extension: {} },
      { extension: { issue: { id: ' ' } } },
      { extension: { issue: { id: 10001 } } },
    ]) {
      expect(extractIssueCaller(context, base)).toMatchObject({
        ok: false,
        code: 'FORBIDDEN',
      });
    }
  });
});

describe('getJob', () => {
  it.each<[string, UserRole]>([
    ['acc-planner', 'Planner'],
    ['acc-crew', 'Crew'],
  ])('creates one empty job on the first visit by %s', async (accountId, role) => {
    const { db, deps, checkedIssues } = await setup();
    const first = await getJob(deps, caller(accountId));
    const second = await getJob(deps, caller(accountId));

    expect(first).toMatchObject({
      ok: true,
      data: {
        role,
        issueId: '10001',
        job: { id: 'job-1', zone: null, crew: [], plan: null, planHash: null, version: 1 },
        locks: [],
        tests: [],
        grounds: [],
        people: { [accountId]: NAMES[accountId] },
      },
    });
    expect(second).toEqual(first);
    expect(db.tables.jobs).toHaveLength(1);
    expect(db.tables.events).toHaveLength(0);
    expect(checkedIssues).toEqual(['10001', '10001']);
  });

  it('keeps one job when two people open the panel at the same time', async () => {
    const { db, deps } = await setup();
    const [a, b] = await Promise.all([
      getJob(deps, caller('acc-planner')),
      getJob(deps, caller('acc-crew')),
    ]);
    expect(db.tables.jobs).toHaveLength(1);
    expect(a.ok && a.data.job?.id).toBe('job-1');
    expect(b.ok && b.data.job?.id).toBe('job-1');
  });

  it('keeps work items apart', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-crew', '10001'));
    await getJob(deps, caller('acc-crew', '10002'));
    expect(db.tables.jobs.map((row) => row.issue_id)).toEqual(['10001', '10002']);
  });

  it('writes nothing for a Viewer, who can still read an existing job', async () => {
    const { db, deps } = await setup();
    const empty = await getJob(deps, caller('acc-viewer'));
    expect(empty).toMatchObject({ ok: true, data: { role: 'Viewer', job: null } });
    expect(empty.ok && empty.data.devices).toHaveLength(25);
    expect(db.writes).toEqual([]);

    await getJob(deps, caller('acc-planner'));
    expect(await getJob(deps, caller('acc-viewer'))).toMatchObject({
      ok: true,
      data: { job: { id: 'job-1' } },
    });
    expect(db.writes).toHaveLength(1);
  });

  it('refuses a caller without Browse projects before touching the database', async () => {
    const { db, deps } = await setup();
    expect(await getJob(deps, caller('acc-stranger'))).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
    expect(db.history).toEqual([]);
  });

  it('returns no site and writes nothing when the project has no network', async () => {
    const { db, deps } = await setup({ withSite: false });
    expect(await getJob(deps, caller('acc-planner'))).toMatchObject({
      ok: true,
      data: { site: null, devices: [], job: null, role: 'Planner' },
    });
    expect(db.writes).toEqual([]);
  });

  it('names everyone on the job and reads stored rows', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    db.tables.jobs[0]!.crew_json = JSON.stringify([
      { accountId: 'acc-crew', joinedAt: '2026-12-15T01:00:00.000Z' },
    ]);
    db.tables.locks.push({
      id: 'lock-1',
      job_id: 'job-1',
      device_id: 'TIE-1',
      account_id: 'acc-gone',
      applied_at: '2026-12-15T01:00:00.000Z',
      removed_at: null,
      removed_by: null,
      removal_reason: null,
    });
    expect(await getJob(deps, caller('acc-planner'))).toMatchObject({
      ok: true,
      data: {
        job: { crew: [{ accountId: 'acc-crew' }] },
        locks: [{ deviceId: 'TIE-1', removedAt: null }],
        people: {
          'acc-planner': 'Pat Lee',
          'acc-crew': 'Ana Silva',
          'acc-gone': FORMER_USER_NAME,
        },
      },
    });
  });

  it('throws on a damaged plan instead of showing it as not set', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    db.tables.jobs[0]!.plan_json = '{broken';
    await expect(getJob(deps, caller('acc-planner'))).rejects.toThrow();
  });
});

describe('setZone', () => {
  const golden = (
    JSON.parse(
      readFileSync(resolve(process.cwd(), 'tests/engine/golden/hospital-substation.json'), 'utf8'),
    ) as { network: Network }
  ).network;

  async function setupJob() {
    const context = await setup();
    await getJob(context.deps, caller('acc-planner'));
    context.db.history.length = 0;
    return context;
  }
  const lockRow = (id: string, deviceId: string, removedAt: string | null = null) => ({
    id,
    job_id: 'job-1',
    device_id: deviceId,
    account_id: 'acc-crew',
    applied_at: '2026-12-15T03:00:00.000Z',
    removed_at: removedAt,
    removed_by: null,
    removal_reason: null,
  });

  it.each([
    ['CB-F3', ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1']],
    ['UPS-1', ['CB-UPS-IN', 'CB-UPS-OUT']],
  ])('saves the golden plan for %s and keeps it as locks go on', async (zoneId, cut) => {
    const { db, deps } = await setupJob();
    const saved = await setZone(deps, caller('acc-planner'), {
      deviceIds: [zoneId, zoneId],
      version: 1,
    });
    expect(saved).toMatchObject({
      ok: true,
      data: {
        job: {
          version: 2,
          zone: {
            deviceIds: [zoneId],
            linkIds: [],
            savedAt: '2026-12-15T02:00:00.000Z',
            savedBy: 'acc-planner',
          },
        },
        readiness: { status: 'LIVE', planCurrent: true, ready: false },
      },
    });
    const plan = saved.ok ? saved.data.job!.plan! : null;
    expect(plan!.cutPoints.map((point) => point.deviceId)).toEqual(cut);
    expect(plan).toEqual(planIsolation(golden, { deviceIds: [zoneId] }, { lockedDeviceIds: [] }));
    expect(db.tables.events).toEqual([
      expect.objectContaining({ kind: 'zone_set', actor: 'acc-planner', job_id: 'job-1' }),
    ]);
    expect(JSON.parse(String(db.tables.events[0]!.payload_json))).toEqual({
      deviceIds: [zoneId],
      cutPointIds: cut,
      jobVersion: 2,
    });

    for (const id of cut) {
      db.tables.locks.push(lockRow(`lock-${id}`, id));
      db.tables.devices.find((row) => row.id === id)!.state = 'open';
      const again = await getJob(deps, caller('acc-crew'));
      expect(again.ok && again.data.job!.plan).toEqual(plan);
      expect(again.ok && again.data.readiness!.planCurrent).toBe(true);
    }
    expect(await getJob(deps, caller('acc-viewer'))).toMatchObject({
      ok: true,
      data: { readiness: { status: 'DEAD_UNPROVEN', live: null, ready: false } },
    });
  });

  it.each(['acc-crew', 'acc-viewer', 'acc-stranger'])('refuses %s, whatever the payload claims', async (accountId) => {
    const { db, deps } = await setupJob();
    expect(
      await setZone(deps, caller(accountId), {
        deviceIds: ['CB-F3'],
        version: 1,
        role: 'Planner',
        accountId: 'acc-planner',
      }),
    ).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(db.history).toEqual([]);
  });

  it('changes only the work item in the Forge context', async () => {
    const { db, deps } = await setupJob();
    await getJob(deps, caller('acc-planner', '10002'));
    await setZone(deps, caller('acc-planner', '10002'), {
      deviceIds: ['CB-F3'],
      version: 1,
      jobId: 'job-1',
      issueId: '10001',
    });
    expect(db.tables.jobs.map((row) => [row.id, row.version])).toEqual([
      ['job-1', 1],
      ['job-2', 2],
    ]);
  });

  it('refuses a stale version, also when the other save lands in between', async () => {
    const { db, deps } = await setupJob();
    await setZone(deps, caller('acc-planner'), { deviceIds: ['CB-F3'], version: 1 });
    const stale = { deviceIds: ['UPS-1'], version: 1 };
    expect(await setZone(deps, caller('acc-planner'), stale)).toMatchObject({
      ok: false,
      code: 'CONFLICT',
    });

    const execute = db.execute.bind(db);
    db.execute = async (statement, params) => {
      if (statement.startsWith('UPDATE jobs')) {
        db.tables.jobs[0]!.version = 3;
      }
      return execute(statement, params);
    };
    expect(
      await setZone(deps, caller('acc-planner'), { deviceIds: ['UPS-1'], version: 2 }),
    ).toMatchObject({ ok: false, code: 'CONFLICT' });
    expect(String(db.tables.jobs[0]!.zone_json)).toContain('CB-F3');
    expect(db.tables.events).toHaveLength(1);
  });

  it('is refused while a lock or a ground is on, and allowed once they are off', async () => {
    const { db, deps } = await setupJob();
    const input = { deviceIds: ['CB-F3'], version: 1 };
    db.tables.locks.push(lockRow('lock-1', 'TIE-1'));
    expect(await setZone(deps, caller('acc-planner'), input)).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('locks or grounds are on'),
    });
    db.tables.locks[0]!.removed_at = '2026-12-15T04:00:00.000Z';
    db.tables.grounds.push({
      id: 'ground-1',
      job_id: 'job-1',
      location: 'CB-F3',
      applied_by: 'acc-crew',
      applied_at: '2026-12-15T03:00:00.000Z',
      removed_by: null,
      removed_at: null,
    });
    expect(await setZone(deps, caller('acc-planner'), input)).toMatchObject({ ok: false });
    db.tables.grounds[0]!.removed_at = '2026-12-15T04:00:00.000Z';
    expect(await setZone(deps, caller('acc-planner'), input)).toMatchObject({ ok: true });
  });

  it.each([
    [undefined, 'VALIDATION_ERROR'],
    [{ deviceIds: [], version: 1 }, 'VALIDATION_ERROR'],
    [{ deviceIds: 'CB-F3', version: 1 }, 'VALIDATION_ERROR'],
    [{ deviceIds: ['CB-F3', 7], version: 1 }, 'VALIDATION_ERROR'],
    [{ deviceIds: ['CB-F3'] }, 'VALIDATION_ERROR'],
    [{ deviceIds: ['CB-F3'], version: '1' }, 'VALIDATION_ERROR'],
    [{ deviceIds: ['NOPE-1'], version: 1 }, 'VALIDATION_ERROR'],
    [{ deviceIds: ['UTIL-1'], version: 1 }, 'INFEASIBLE'],
  ])('writes nothing for %j', async (payload, code) => {
    const { db, deps } = await setupJob();
    expect(await setZone(deps, caller('acc-planner'), payload)).toMatchObject({ ok: false, code });
    expect(db.writes).toEqual([]);
  });

  it('asks for a reload when the work order was never opened', async () => {
    const { deps } = await setup();
    expect(
      await setZone(deps, caller('acc-planner'), { deviceIds: ['CB-F3'], version: 1 }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });
  });

  it('retries the log entry once, then says the zone was saved without it', async () => {
    const { db, deps } = await setupJob();
    const execute = db.execute.bind(db);
    let failures = 1;
    db.execute = vi.fn(async (statement, params) => {
      if (statement.startsWith('INSERT INTO events') && failures-- > 0) {
        throw new Error('timeout');
      }
      return execute(statement, params);
    });
    expect(
      await setZone(deps, caller('acc-planner'), { deviceIds: ['CB-F3'], version: 1 }),
    ).toMatchObject({ ok: true });
    expect(db.tables.events).toHaveLength(1);

    failures = 2;
    expect(
      await setZone(deps, caller('acc-planner'), { deviceIds: ['UPS-1'], version: 2 }),
    ).toMatchObject({ ok: false, code: 'INTERNAL_ERROR', ref: expect.any(String) });
    expect(db.tables.jobs[0]!.version).toBe(3);
  });

  it('marks the plan out of date when the topology changes, not when a switch or name does', async () => {
    const { db, deps } = await setupJob();
    await setZone(deps, caller('acc-planner'), { deviceIds: ['CB-F3'], version: 1 });
    const current = async () => {
      const res = await getJob(deps, caller('acc-crew'));
      return res.ok && res.data.readiness!.planCurrent;
    };
    const breaker = db.tables.devices.find((row) => row.id === 'CB-F4')!;
    breaker.state = 'open';
    breaker.name = 'Renamed';
    breaker.x = 16;
    expect(await current()).toBe(true);
    breaker.can_self_close = 1;
    expect(await current()).toBe(false);
    breaker.can_self_close = 0;
    db.tables.links.pop();
    expect(await current()).toBe(false);
  });
});

describe('resolvePeople', () => {
  it('keeps people distinguishable when the lookup fails', async () => {
    const people = await resolvePeople(['acc-0001', 'acc-0002', 'acc-0001'], async () => {
      throw new Error('503');
    });
    expect(people).toEqual({
      'acc-0001': 'User ending 0001',
      'acc-0002': 'User ending 0002',
    });
  });
});
