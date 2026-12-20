import { describe, expect, it } from 'vitest';
import { planIsolation, type IsolationPlan } from '../../src/engine';
import { buildHospitalSeedData } from '../../src/services/seed';
import { evaluateJob, type ReadinessInput } from '../../src/shared/readiness';
import type {
  DeadTestRecord,
  EventRecord,
  GroundRecord,
  LockRecord,
} from '../../src/shared/types';

/** Times of day on one date, so "10:00" < "10:05" holds as text. */
const at = (time: string) => `2026-12-15T${time}:00.000Z`;

const lock = (
  deviceId: string,
  accountId = 'acc-ana',
  from = '09:00',
  to: string | null = null,
): LockRecord => ({
  id: `${deviceId}-${accountId}-${from}`,
  jobId: 'job-1',
  deviceId,
  accountId,
  appliedAt: at(from),
  removedAt: to && at(to),
  removedBy: to && accountId,
  removalReason: null,
});
const test = (
  location: string,
  time: string,
  result: DeadTestRecord['result'] = 'dead',
): DeadTestRecord => ({
  id: `${location}-${time}-${result}`,
  jobId: 'job-1',
  accountId: 'acc-ana',
  location,
  result,
  recordedAt: at(time),
});
const ground = (location: string, to: string | null = null): GroundRecord => ({
  id: `g-${location}`,
  jobId: 'job-1',
  location,
  appliedBy: 'acc-ana',
  appliedAt: at('10:30'),
  removedBy: null,
  removedAt: to && at(to),
});
const event = (kind: string, time: string, deviceId?: string): EventRecord => ({
  id: `${kind}-${time}`,
  siteId: 'site-1',
  jobId: null,
  kind,
  actor: 'acc-pat',
  at: at(time),
  payload: deviceId ? { deviceId } : {},
});

const CUTS: Record<string, string[]> = {
  'CB-F3': ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'],
  'UPS-1': ['CB-UPS-IN', 'CB-UPS-OUT'],
};

function seedPlan(zoneIds: string[]): IsolationPlan {
  const { devices, links } = buildHospitalSeedData();
  const plan = planIsolation({ devices, links }, { deviceIds: zoneIds }, { lockedDeviceIds: [] });
  if (!plan.ok) throw new Error(plan.message);
  return plan;
}

function run(
  options: {
    zoneIds?: string[];
    open?: string[];
    close?: string[];
  } & Partial<ReadinessInput> = {},
) {
  const { zoneIds = ['CB-F3'], open = [], close = [], ...rest } = options;
  const { devices, links } = buildHospitalSeedData();
  for (const device of devices) {
    if (open.includes(device.id)) device.state = 'open';
    if (close.includes(device.id)) device.state = 'closed';
  }
  return evaluateJob({
    devices,
    links,
    zone: { deviceIds: zoneIds, linkIds: [], savedAt: at('08:00'), savedBy: 'acc-pat' },
    plan: seedPlan(zoneIds),
    planCurrent: true,
    crew: [{ accountId: 'acc-ana', joinedAt: at('08:30') }],
    locks: [],
    tests: [],
    grounds: [],
    siteEvents: [],
    people: { 'acc-ana': 'Ana Silva', 'acc-ben': 'Ben Sato' },
    ...rest,
  });
}

const isolated = (zoneId = 'CB-F3') => ({
  zoneIds: [zoneId],
  open: CUTS[zoneId]!,
  locks: CUTS[zoneId]!.map((id) => lock(id)),
});
const codes = (status: ReturnType<typeof run>) =>
  status.readiness.missing.map((item) => item.code);

describe('why the work zone is live', () => {
  it('names the feed into the theatre UPS, not only its stored energy', () => {
    const { readiness } = run({ zoneIds: ['UPS-1'] });
    expect(readiness.live?.kind).toBe('live');
    expect(readiness.live?.path.deviceIds.length).toBeGreaterThan(1);
    expect(readiness.live?.text).toMatch(
      /^.*UPS-1 is still live from .+\. It also holds its own stored energy\.$/,
    );
    expect(readiness.missing[0]?.text).toMatch(
      /UPS-1 is still live from .+ via .+\. It also holds its own stored energy\.$/,
    );
  });

  it('names the generator path on the seeded site', () => {
    const { readiness } = run();
    expect(readiness.status).toBe('LIVE');
    expect(readiness.live).toMatchObject({
      kind: 'live',
      cutPointId: 'ATS-1',
      text: 'Feeder 3 Breaker CB-F3 is still live from Generator G2.',
      path: {
        deviceIds: ['GEN-G2', 'ATS-1', 'BUS-B', 'CB-F3'],
        linkIds: ['L-GEN-ATS1', 'L-ATS1-BUSB', 'L-BUSB-CBF3'],
      },
    });
    expect(readiness.missing.map((item) => item.text)).toEqual([
      'Feeder 3 Breaker CB-F3 is still live from Generator G2 via Transfer Switch ATS-1.',
      '0 of 4 cut points are open and locked. Still to lock: ATS-1, CB-UPS-IN, DS-SOLAR, TIE-1.',
      'Ana Silva has not locked ATS-1, CB-UPS-IN, DS-SOLAR, TIE-1.',
      'Test for dead is not recorded for Feeder 3 Breaker CB-F3.',
      'Grounds are not applied at Feeder 3 Breaker CB-F3.',
    ]);
    expect(readiness.nextStep).toBe('Open UPS Input Breaker CB-UPS-IN.');
    expect(readiness.live?.otherFeeds).toEqual([
      {
        sourceId: 'SOLAR-1',
        backFeedVia: 'Transformer TX-1',
        summary:
          'Solar Inverter SOLAR-1 \u2192 Solar Disconnect DS-SOLAR \u2192 Transformer TX-1 \u2192 Bus B (Backup & Solar) \u2192 Feeder 3 Breaker CB-F3',
      },
      {
        sourceId: 'UPS-1',
        backFeedVia: null,
        summary:
          'Operating Theatre UPS-1 \u2192 UPS Input Breaker CB-UPS-IN \u2192 Bus B (Backup & Solar) \u2192 Feeder 3 Breaker CB-F3',
      },
    ]);
  });

  it('reports an energized path before one that could only close', () => {
    // The open, unlocked transfer switch is nearer, but solar is really feeding.
    const { readiness } = run({ open: ['ATS-1', 'CB-UPS-IN'] });
    expect(readiness.live).toMatchObject({
      kind: 'live',
      cutPointId: 'DS-SOLAR',
      path: { sourceId: 'SOLAR-1' },
    });
  });

  it('stays LIVE while an open transfer switch or tie is not locked', () => {
    const ats = run({ open: ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR'] }).readiness;
    expect(ats).toMatchObject({
      status: 'LIVE',
      live: {
        kind: 'could_close',
        cutPointId: 'ATS-1',
        text: 'Feeder 3 Breaker CB-F3 could become live from Generator G2. Transfer Switch ATS-1 is open but not locked, so it could close.',
      },
    });
    const tie = run({
      open: ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR'],
      locks: [lock('ATS-1')],
    }).readiness;
    expect(tie).toMatchObject({
      status: 'LIVE',
      live: { kind: 'could_close', cutPointId: 'TIE-1' },
    });
  });

  it('does not treat opening the breaker under repair as isolation', () => {
    expect(run({ open: ['CB-F3'] }).readiness).toMatchObject({
      status: 'LIVE',
      live: { kind: 'live', path: { targetId: 'CB-F3' } },
    });
  });

  it('says a UPS holds its own energy until its cut points are locked', () => {
    expect(run({ zoneIds: ['UPS-1'], open: CUTS['UPS-1'] }).readiness).toMatchObject({
      status: 'LIVE',
      live: { kind: 'stored', text: 'Operating Theatre UPS-1 holds its own stored energy.' },
    });
    const locked = run(isolated('UPS-1'));
    expect(locked.readiness).toMatchObject({ status: 'DEAD_UNPROVEN', live: null });
    expect(locked.walk.deviceStates['UPS-1']).toBe('DEAD_UNPROVEN');
    expect(locked.readiness.nextStep).toBe('Discharge stored energy in Operating Theatre UPS-1.');
  });

  it('reports a locked cut point that was closed again', () => {
    const { readiness } = run({ ...isolated(), open: ['CB-UPS-IN', 'DS-SOLAR', 'TIE-1'] });
    expect(readiness.status).toBe('LIVE');
    expect(readiness.ready).toBe(false);
    expect(readiness.missing.map((item) => item.text)).toContain(
      'Transfer Switch ATS-1 is locked but closed. Open it.',
    );
  });
});

describe('readiness', () => {
  const complete = {
    ...isolated(),
    tests: [test('CB-F3', '10:00')],
    grounds: [ground('CB-F3')],
  };

  it('is ready only with isolation, crew locks, a dead test and grounds', () => {
    const done = run(complete);
    expect(done.readiness).toMatchObject({
      ready: true,
      status: 'PROVEN_DEAD',
      missing: [],
      nextStep: 'Move this work order to Ready to work.',
    });
    expect(done.readiness.steps.every((step) => step.state === 'done')).toBe(true);
    expect(done.walk.deviceStates['CB-F3']).toBe('PROVEN_DEAD');

    expect(codes(run({ ...complete, grounds: [] }))).toEqual(['GROUNDS']);
    expect(codes(run({ ...complete, grounds: [ground('CB-F3', '11:00')] }))).toEqual(['GROUNDS']);
    expect(codes(run({ ...complete, tests: [] }))).toEqual(['DEAD_TEST']);
    expect(codes(run({ ...complete, crew: [] }))).toEqual(['CREW_EMPTY']);
  });

  it('needs every crew member on every cut point', () => {
    const { readiness } = run({
      ...complete,
      crew: [
        { accountId: 'acc-ana', joinedAt: at('08:30') },
        { accountId: 'acc-ben', joinedAt: at('08:30') },
      ],
      locks: [...complete.locks, lock('ATS-1', 'acc-ben'), lock('TIE-1', 'acc-ben')],
    });
    expect(readiness.missing).toEqual([
      { code: 'CREW_LOCKS', text: 'Ben Sato has not locked CB-UPS-IN, DS-SOLAR.' },
    ]);
  });

  it('is blocked by an outdated plan and never called proven dead', () => {
    const { readiness } = run({ ...complete, planCurrent: false });
    expect(readiness).toMatchObject({
      ready: false,
      status: 'DEAD_UNPROVEN',
      nextStep: 'A Planner must save the work zone again.',
    });
    expect(readiness.missing[0]?.code).toBe('PLAN_OUT_OF_DATE');
  });

  it('names a lock on a device outside the plan', () => {
    const { readiness } = run({ ...complete, locks: [...complete.locks, lock('CB-F4')] });
    expect(readiness.missing).toEqual([
      { code: 'LOCK_OUTSIDE_PLAN', text: expect.stringContaining('Feeder 4 Breaker CB-F4') },
    ]);
  });

  it.each<[string, Partial<ReadinessInput>]>([
    ['it is older than the work zone', { tests: [test('CB-F3', '07:00')] }],
    ['a later test was not dead', { tests: [test('CB-F3', '10:00'), test('CB-F3', '10:10', 'not_dead')] }],
    ['a cut point was switched since', { siteEvents: [event('device_toggled', '10:05', 'ATS-1')] }],
    ['the network was saved since', { siteEvents: [event('site_saved', '10:05')] }],
    ['a network was imported since', { siteEvents: [event('site_imported', '10:05')] }],
    [
      'a cut point was unlocked for a while',
      {
        locks: [
          ...complete.locks.filter((item) => item.deviceId !== 'TIE-1'),
          lock('TIE-1', 'acc-ana', '09:00', '10:05'),
          lock('TIE-1', 'acc-ana', '10:06'),
        ],
      },
    ],
  ])('a dead result stops counting when %s', (_why, change) => {
    const { readiness } = run({ ...complete, ...change });
    expect(readiness.status).toBe('DEAD_UNPROVEN');
    expect(readiness.missing.map((item) => item.code)).toEqual(['DEAD_TEST']);
  });

  it.each<[string, Partial<ReadinessInput>]>([
    ['an unrelated switch moved', { siteEvents: [event('device_toggled', '10:05', 'CB-F1')] }],
    ['a cut point was switched before the test', { siteEvents: [event('device_toggled', '09:55', 'ATS-1')] }],
    ['a not-dead result was tested again', { tests: [test('CB-F3', '09:50', 'not_dead'), test('CB-F3', '10:00')] }],
    [
      'one lock took over from another without a gap',
      {
        locks: [
          ...complete.locks.filter((item) => item.deviceId !== 'TIE-1'),
          lock('TIE-1', 'acc-ben', '09:00', '10:05'),
          lock('TIE-1', 'acc-ana', '10:04'),
        ],
      },
    ],
  ])('a dead result still counts when %s', (_why, change) => {
    expect(run({ ...complete, ...change }).readiness.ready).toBe(true);
  });
});

describe('step progress', () => {
  const view = (status: ReturnType<typeof run>) =>
    status.readiness.steps.map((step) => [step.state, step.label, step.energy]);

  it('marks one next step and follows the switching order', () => {
    expect(view(run({ open: ['CB-UPS-IN'] }))).toEqual([
      ['done', 'Done', null],
      ['next', 'Not done', 'LIVE'],
      ['todo', 'Not done', 'LIVE'],
      ['todo', 'Not locked', 'OPEN'],
      ['todo', 'Pending', null],
      ['todo', 'Not locked', 'OPEN'],
      ['todo', 'Pending', null],
      ['todo', 'Not done', null],
      ['todo', 'Off', null],
    ]);
  });

  it('shows locked points and waits for the test', () => {
    expect(view(run(isolated())).slice(3)).toEqual([
      ['done', 'Done', 'LOCKED'],
      ['done', 'Done', 'LOCKED'],
      ['done', 'Done', 'LOCKED'],
      ['done', 'Done', 'LOCKED'],
      ['next', 'Not done', null],
      ['todo', 'Off', null],
    ]);
  });

  it('asks to open a tie that was closed after the plan was saved', () => {
    const { readiness } = run({
      open: ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR'],
      close: ['TIE-1'],
      locks: [lock('CB-UPS-IN'), lock('ATS-1')],
    });
    expect(readiness.nextStep).toBe('Open Bus Tie TIE-1 before locking it.');
  });
});
