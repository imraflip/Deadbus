import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { appendEvent } from '../../src/services/events';
import { getJob, getJobEvents, setZone } from '../../src/services/jobs';
import { applyLock, joinCrew, leaveCrew, removeLock } from '../../src/services/locks';
import { toggleDevice } from '../../src/services/sites';
import { applyGround, recordTest, removeGround } from '../../src/services/tests';
import { JOB_LOG_LIMIT, type JobEventLog } from '../../src/shared/types';
import { describeEvent } from '../../static/network-ui/src/deadbus-panel/eventText';
import { caller, NAMES, setup } from './jobHarness';

const ACTIONS = {
  setZone,
  joinCrew,
  leaveCrew,
  applyLock,
  removeLock,
  recordTest,
  applyGround,
  removeGround,
};
const ALL_ACCESS = { administerProjects: true, editIssues: true, browseProjects: true };

/** A work order on UPS-1, whose cut points are CB-UPS-IN and CB-UPS-OUT. */
async function setupLog() {
  const { db, deps } = await setup();
  let tick = 0;
  deps.now = () => new Date(Date.UTC(2026, 11, 15, 2, ++tick)).toISOString();
  await getJob(deps, caller('acc-planner'));
  const must = async (
    name: keyof typeof ACTIONS,
    accountId: string,
    payload: Record<string, unknown> = {},
  ) => {
    const version = Number(db.tables.jobs[0]!.version);
    const res = await ACTIONS[name](deps, caller(accountId), { version, ...payload });
    if (!res.ok) throw new Error(`${name}: ${res.message}`);
    return res.data;
  };
  const toggle = async (deviceId: string, nextState: 'open' | 'closed') => {
    const row = db.tables.devices.find((item) => item.id === deviceId)!;
    const res = await toggleDevice(
      { db, now: deps.now, checkPermissions: async () => ALL_ACCESS },
      caller('acc-planner'),
      { deviceId, nextState, version: Number(row.version) },
    );
    if (!res.ok) throw new Error(res.message);
  };
  const log = async (accountId = 'acc-viewer', issueId?: string): Promise<JobEventLog> => {
    const res = await getJobEvents(deps, caller(accountId, issueId));
    if (!res.ok) throw new Error(res.message);
    return res.data;
  };
  const lines = async () => {
    const { events, people } = await log();
    return events.map((event) => {
      const text = describeEvent(event, [], (id) => people[id] ?? id);
      return [text.title, people[event.actor], text.equipment, ...text.details].join(' | ');
    });
  };
  return { db, deps, must, toggle, log, lines };
}

describe('getJobEvents', () => {
  it('is empty before anything happens, and reading it writes nothing', async () => {
    const { db, log } = await setupLog();
    db.history.length = 0;
    expect(await log()).toEqual({ events: [], total: 0, people: {} });
    expect(await log('acc-viewer', '10009')).toMatchObject({ total: 0 });
    expect(db.writes).toEqual([]);
  });

  it('refuses someone who cannot see the work item', async () => {
    const { deps } = await setupLog();
    expect(await getJobEvents(deps, caller('acc-stranger'))).toMatchObject({
      ok: false,
      code: 'FORBIDDEN',
    });
  });

  it('shows every kind of action newest first, with the right person', async () => {
    const { db, must, toggle, lines } = await setupLog();
    await must('setZone', 'acc-planner', { deviceIds: ['UPS-1'] });
    await toggle('CB-UPS-IN', 'open');
    await toggle('CB-UPS-OUT', 'open');
    await must('joinCrew', 'acc-crew');
    await must('applyLock', 'acc-crew', { deviceId: 'CB-UPS-IN' });
    const crewLock = String(db.tables.locks.at(-1)!.id);
    await must('applyLock', 'acc-ben', { deviceId: 'CB-UPS-OUT' });
    const benLock = String(db.tables.locks.at(-1)!.id);
    await must('recordTest', 'acc-crew', { location: 'UPS-1', result: 'not_dead' });
    await must('recordTest', 'acc-crew', { location: 'UPS-1', result: 'dead' });
    const location = (await must('joinCrew', 'acc-planner')).job!.plan!.groundLocations[0]!;
    await must('applyGround', 'acc-crew', { location });
    await must('removeGround', 'acc-ben', { groundId: db.tables.grounds[0]!.id });
    await must('removeLock', 'acc-crew', { lockId: crewLock });
    await must('removeLock', 'acc-planner', { lockId: benLock, reason: ' Shift ended ' });
    await must('leaveCrew', 'acc-crew');

    expect((await lines()).reverse()).toEqual([
      'Zone set | Pat Lee | UPS-1 | Cut points: CB-UPS-IN, CB-UPS-OUT.',
      'Device opened | Pat Lee | CB-UPS-IN',
      'Device opened | Pat Lee | CB-UPS-OUT',
      'Joined crew | Ana Silva | ',
      'Lock applied | Ana Silva | CB-UPS-IN',
      'Lock applied | Ben Sato | CB-UPS-OUT | Joined the crew with this lock.',
      'Test for dead: NOT DEAD | Ana Silva | UPS-1',
      'Test for dead: DEAD | Ana Silva | UPS-1',
      'Joined crew | Pat Lee | ',
      `Ground applied | Ana Silva | ${location}`,
      `Ground removed | Ben Sato | ${location} | Applied by Ana Silva.`,
      'Lock removed | Ana Silva | CB-UPS-IN',
      'Lock removed | Pat Lee | CB-UPS-OUT | Lock of Ben Sato. | Reason: "Shift ended" | Ben Sato is no longer in the crew.',
      'Left crew | Ana Silva | ',
    ]);
  });

  it('includes only switch changes on equipment that mattered at that moment', async () => {
    const { must, toggle, log } = await setupLog();
    await toggle('CB-UPS-IN', 'open');
    await toggle('CB-UPS-IN', 'closed');
    await must('setZone', 'acc-planner', { deviceIds: ['UPS-1'] });
    await toggle('CB-CAP', 'open');
    await toggle('CB-UPS-OUT', 'open');
    // CB-F3 is isolated by other cut points, so CB-UPS-OUT no longer matters.
    await must('setZone', 'acc-planner', { deviceIds: ['CB-F3'] });
    await toggle('CB-UPS-OUT', 'closed');
    await toggle('ATS-1', 'open');
    const { events } = await log();
    expect(
      events.map(({ kind, payload }) => [kind, payload.deviceId, payload.nextState]),
    ).toEqual([
      ['device_toggled', 'ATS-1', 'open'],
      ['zone_set', undefined, undefined],
      ['device_toggled', 'CB-UPS-OUT', 'open'],
      ['zone_set', undefined, undefined],
    ]);
  });

  it('keeps switch changes when the zone entry itself was lost', async () => {
    const { db, must, toggle, log } = await setupLog();
    await must('setZone', 'acc-planner', { deviceIds: ['UPS-1'] });
    db.tables.events.length = 0;
    await toggle('CB-UPS-IN', 'open');
    expect((await log()).events).toHaveLength(1);
  });

  it('never mixes in another work order', async () => {
    const { deps, must, log } = await setupLog();
    await getJob(deps, caller('acc-planner', '10002'));
    await must('joinCrew', 'acc-crew');
    expect((await log()).total).toBe(1);
    expect((await log('acc-viewer', '10002')).total).toBe(0);
  });

  it('uses the work order version to order entries from the same millisecond', async () => {
    const { deps, must, log } = await setupLog();
    deps.now = () => '2026-12-15T03:00:00.000Z';
    for (let i = 0; i < 5; i += 1) {
      await must('joinCrew', 'acc-crew');
      await must('leaveCrew', 'acc-crew');
    }
    expect((await log()).events.map((event) => event.payload.jobVersion)).toEqual([
      11, 10, 9, 8, 7, 6, 5, 4, 3, 2,
    ]);
  });

  it('returns the newest entries and the full count of a long log', async () => {
    const { db, log } = await setupLog();
    const jobId = String(db.tables.jobs[0]!.id);
    for (let i = 0; i < JOB_LOG_LIMIT + 3; i += 1) {
      await appendEvent(db, {
        siteId: 'site-1',
        jobId,
        kind: 'crew_joined',
        actor: 'acc-crew',
        at: new Date(Date.UTC(2026, 11, 15, 4, 0, i)).toISOString(),
        payload: { i },
      });
    }
    const res = await log();
    expect(res.total).toBe(JOB_LOG_LIMIT + 3);
    expect(res.events).toHaveLength(JOB_LOG_LIMIT);
    expect(res.events[0]!.payload.i).toBe(JOB_LOG_LIMIT + 2);
    expect(res.people).toEqual({ 'acc-crew': NAMES['acc-crew'] });
  });
});

describe('append-only events', () => {
  it('has no statement anywhere in the source that changes or deletes an event', () => {
    const files = readdirSync('src', { recursive: true, encoding: 'utf8' }).filter((file) =>
      file.endsWith('.ts'),
    );
    expect(files).toContain(join('db', 'queries.ts'));
    const change =
      /\b(update|delete\s+from|truncate(\s+table)?|replace\s+into|drop\s+table(\s+if\s+exists)?|alter\s+table)\s+`?events\b/i;
    expect(
      files.filter((file) => change.test(readFileSync(join('src', file), 'utf8'))),
    ).toEqual([]);
    expect(change.test('DELETE\n FROM events')).toBe(true);
  });
});
