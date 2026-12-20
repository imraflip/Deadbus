import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlExecutor } from '../../src/db/client';
import {
  insertDeadTest,
  insertDevicesIgnore,
  insertGround,
  insertLinksIgnore,
  insertLock,
} from '../../src/db/queries';
import {
  extractActionAccountId,
  extractActionIssueKey,
  FORMAL_RECORD_NOTE,
  isDead,
  plan,
  whyLive,
  type ActionContext,
  type ActionPayload,
  type IsDeadSuccessResponse,
  type PlanSuccessResponse,
  type WhyLiveSuccessResponse,
} from '../../src/functions/actions';
import type { JiraPermissions } from '../../src/services/auth';
import { checkGate, withIsolationGate, type GateDeps, type GateIssue } from '../../src/services/gate';
import { getJob, setZone, type JobServiceDeps } from '../../src/services/jobs';
import { applyLock, removeLock } from '../../src/services/locks';
import { applyGround, recordTest, removeGround } from '../../src/services/tests';
import { notDeadStop } from '../../src/shared/readiness';
import type { Result } from '../../src/shared/result';
import type { JobSnapshot } from '../../src/shared/types';
import type { FakeSql } from './fakeSql';
import { caller, NAMES, setup } from './jobHarness';

type JiraReply = { status: number; body: unknown };

const world = vi.hoisted(() => ({
  db: null as unknown,
  schema: async (): Promise<void> => undefined,
  userJira: async (_path: string): Promise<JiraReply> => ({ status: 500, body: null }),
  appJira: async (_path: string): Promise<JiraReply> => ({ status: 500, body: null }),
  userRequests: [] as string[],
  appRequests: [] as string[],
}));

vi.mock('../../src/db/client', () => ({
  forgeSqlClient: {
    query: (...args: Parameters<SqlExecutor['query']>) =>
      (world.db as SqlExecutor).query(...args),
    execute: (...args: Parameters<SqlExecutor['execute']>) =>
      (world.db as SqlExecutor).execute(...args),
  },
}));

vi.mock('../../src/db/migrations', () => ({
  ensureSchemaReady: () => world.schema(),
}));

vi.mock('@forge/api', () => ({
  route: (parts: TemplateStringsArray, ...values: unknown[]) =>
    String.raw({ raw: parts }, ...values),
  asUser: () => ({
    requestJira: async (path: string) => {
      world.userRequests.push(path);
      const { status, body } = await world.userJira(path);
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    },
  }),
  asApp: () => ({
    requestJira: async (path: string) => {
      world.appRequests.push(path);
      const { status, body } = await world.appJira(path);
      return { ok: status >= 200 && status < 300, status, json: async () => body };
    },
  }),
}));

const CUTS = {
  'CB-F3': ['CB-UPS-IN', 'ATS-1', 'DS-SOLAR', 'TIE-1'],
  'UPS-1': ['CB-UPS-IN', 'CB-UPS-OUT'],
} as const;

type Zone = keyof typeof CUTS;

const ROLE_PERMS: Record<string, JiraPermissions> = {
  'acc-planner': { administerProjects: true, editIssues: true, browseProjects: true },
  'acc-crew': { administerProjects: false, editIssues: true, browseProjects: true },
  'acc-ben': { administerProjects: false, editIssues: true, browseProjects: true },
  'acc-viewer': { administerProjects: false, editIssues: false, browseProjects: true },
  'acc-stranger': { administerProjects: false, editIssues: false, browseProjects: false },
};

let db: FakeSql;
let deps: JobServiceDeps;
let gateDeps: GateDeps;
let issue: GateIssue | null;
let people: Record<string, string>;
let activePerms: JiraPermissions;
let issueStatusCode: number;
let issueKeyOnServer: string;
let projectKeyOnServer: string;
let userBulkStatusCode: number;
let tick: number;

const now = () => new Date(Date.UTC(2026, 11, 16, 4, 0, tick++)).toISOString();

function permissionsBody(perms: JiraPermissions) {
  return {
    permissions: {
      ADMINISTER_PROJECTS: { havePermission: perms.administerProjects },
      EDIT_ISSUES: { havePermission: perms.editIssues },
      BROWSE_PROJECTS: { havePermission: perms.browseProjects },
    },
  };
}

function userBulkBody(names: Record<string, string>) {
  return {
    values: Object.entries(names).map(([accountId, displayName]) => ({
      accountId,
      displayName,
    })),
  };
}

beforeEach(async () => {
  ({ db, deps } = await setup());
  tick = 0;
  people = { ...NAMES };
  deps = { ...deps, now, lookupNames: async () => people };
  issue = {
    projectId: 'proj-1',
    status: 'Isolating',
    summary: 'Bay 3 breaker replacement',
  };
  gateDeps = {
    db,
    readIssue: async () => issue,
    lookupNames: async () => people,
  };
  activePerms = ROLE_PERMS['acc-planner']!;
  issueStatusCode = 200;
  issueKeyOnServer = 'PLAT-1';
  projectKeyOnServer = 'PLAT';
  userBulkStatusCode = 200;

  world.db = db;
  world.schema = async () => undefined;
  world.userRequests.length = 0;
  world.appRequests.length = 0;

  world.userJira = async (path: string) => {
    if (path.startsWith('/rest/api/3/issue/')) {
      if (issueStatusCode !== 200 || !issue) {
        return { status: issueStatusCode === 200 ? 404 : issueStatusCode, body: null };
      }
      return {
        status: 200,
        body: {
          id: '10001',
          key: issueKeyOnServer,
          fields: {
            project: { id: issue.projectId, key: projectKeyOnServer },
            summary: issue.summary,
            status: { name: issue.status },
          },
        },
      };
    }
    if (path.startsWith('/rest/api/3/mypermissions')) {
      return { status: 200, body: permissionsBody(activePerms) };
    }
    if (path.startsWith('/rest/api/3/user/bulk')) {
      return {
        status: userBulkStatusCode,
        body: userBulkStatusCode === 200 ? userBulkBody(people) : null,
      };
    }
    return { status: 404, body: null };
  };

  world.appJira = async (path: string) => {
    if (path.startsWith('/rest/api/3/user/bulk')) {
      return {
        status: userBulkStatusCode,
        body: userBulkStatusCode === 200 ? userBulkBody(people) : null,
      };
    }
    return { status: 500, body: null };
  };
});

type JobAction = (
  deps: JobServiceDeps,
  who: ReturnType<typeof caller>,
  payload: unknown,
) => Promise<Result<JobSnapshot>>;

async function act(
  action: JobAction,
  who: string,
  payload: Record<string, unknown> = {},
): Promise<JobSnapshot> {
  const res = await action(deps, caller(who), {
    version: Number(db.tables.jobs[0]?.version ?? 1),
    ...payload,
  });
  if (!res.ok) {
    throw new Error(res.message);
  }
  return res.data;
}

function setSwitch(deviceId: string, state: 'open' | 'closed'): void {
  db.tables.devices.find((row) => row.id === deviceId)!.state = state;
}

function lockOf(who: string, deviceId: string) {
  return db.tables.locks.find(
    (row) =>
      row.account_id === who &&
      row.device_id === deviceId &&
      (row.removed_at ?? null) === null,
  )!;
}

/** Takes a lock off in storage, as if by hand: the panel refuses while grounds are on. */
function dropLock(who: string, deviceId: string) {
  const row = lockOf(who, deviceId);
  row.removed_at = now();
  row.removed_by = who;
}

function setCrew(accountIds: string[]): void {
  db.tables.jobs[0]!.crew_json = JSON.stringify(
    accountIds.map((accountId) => ({
      accountId,
      joinedAt: '2026-12-16T04:00:00.000Z',
    })),
  );
}

async function openZone(zone: Zone): Promise<void> {
  await act(getJob as JobAction, 'acc-planner');
  await act(setZone, 'acc-planner', { deviceIds: [zone] });
}

async function makeReady(zone: Zone): Promise<JobSnapshot> {
  await openZone(zone);
  for (const deviceId of CUTS[zone]) {
    setSwitch(deviceId, 'open');
  }
  for (const who of ['acc-crew', 'acc-ben']) {
    for (const deviceId of CUTS[zone]) {
      await act(applyLock, who, { deviceId });
    }
  }
  let snapshot = await act(recordTest, 'acc-crew', { location: zone, result: 'dead' });
  for (const location of snapshot.job!.plan!.groundLocations) {
    snapshot = await act(applyGround, 'acc-crew', { location });
  }
  return snapshot;
}

function actionCtx(accountId = 'acc-planner'): ActionContext {
  return { principal: { accountId } };
}

function actionPayload(issueKey = 'PLAT-1'): ActionPayload {
  return { issueKey };
}

async function assertFullParity(who = 'acc-viewer'): Promise<{
  dead: IsDeadSuccessResponse;
  live: WhyLiveSuccessResponse;
  planRes: PlanSuccessResponse;
  panel: JobSnapshot;
}> {
  activePerms = ROLE_PERMS[who]!;
  const panel = withIsolationGate(await act(getJob as JobAction, who));
  const gateOutcome = await checkGate(gateDeps, { issueId: '10001', gate: 'isolation' });

  db.history.length = 0;
  const dead = await isDead(actionPayload(), actionCtx(who));
  const live = await whyLive(actionPayload(), actionCtx(who));
  const planRes = await plan(actionPayload(), actionCtx(who));
  expect(db.writes).toEqual([]);

  expect(dead.ok).toBe(true);
  expect(live.ok).toBe(true);
  expect(planRes.ok).toBe(true);
  if (!dead.ok || !live.ok || !planRes.ok) {
    throw new Error('Expected all three actions to succeed');
  }

  const nameOf = (id: string) =>
    panel.devices.find((device) => device.id === id)?.name ?? id;

  // deadbus-is-dead parity with panel isolationGate and checkGate
  expect(dead.pass).toBe(panel.isolationGate!.ready);
  expect(dead.pass).toBe(gateOutcome.pass);
  expect(dead.reasons).toEqual(panel.isolationGate!.reasons);
  expect(dead.status).toBe(panel.readiness?.status ?? null);
  expect(dead.planCurrent).toBe(panel.readiness?.planCurrent ?? false);
  expect(dead.zone).toEqual(
    (panel.job?.zone?.deviceIds ?? []).map((deviceId) => ({
      deviceId,
      name: nameOf(deviceId),
    })),
  );
  expect(dead.crew).toEqual(
    (panel.job?.crew ?? []).map((member) => ({
      name: panel.people[member.accountId] ?? 'Former user',
    })),
  );
  expect(dead.nextStep).toBe(panel.readiness?.nextStep);
  expect(dead.formalRecordNote).toBe(FORMAL_RECORD_NOTE);
  expect(dead.summary).toContain(FORMAL_RECORD_NOTE);

  // deadbus-why-live parity with panel readiness.live
  expect(live.hasNetwork).toBe(panel.devices.length > 0);
  expect(live.hasZone).toBe(panel.readiness !== null);
  expect(live.status).toBe(panel.readiness?.status ?? null);
  expect(live.planCurrent).toBe(panel.readiness?.planCurrent ?? false);
  expect(live.primaryReason).toEqual(panel.readiness?.live ?? null);
  expect(live.live).toBe(panel.readiness?.live !== null);
  expect(live.notDeadStop).toBe(
    panel.readiness ? notDeadStop(panel.readiness.testPoints) : null,
  );
  expect(live.nextStep).toBe(panel.readiness?.nextStep);
  if (panel.readiness?.live) {
    expect(live.paths.length).toBeGreaterThanOrEqual(1);
    const first = live.paths[0]!;
    expect(first).toEqual({
      targetId: panel.readiness.live.path.targetId,
      targetName: nameOf(panel.readiness.live.path.targetId),
      kind: panel.readiness.live.kind,
      sourceId: panel.readiness.live.path.sourceId,
      sourceName: nameOf(panel.readiness.live.path.sourceId),
      deviceIds: panel.readiness.live.path.deviceIds,
      deviceNames: panel.readiness.live.path.deviceNames,
      pathSummary: panel.readiness.live.path.summary,
      cutPointId: panel.readiness.live.cutPointId,
      cutPointName: panel.readiness.live.cutPointId
        ? nameOf(panel.readiness.live.cutPointId)
        : null,
      text: panel.readiness.live.text,
    });
  } else {
    expect(live.paths).toEqual([]);
  }
  expect(live.summary).toContain(FORMAL_RECORD_NOTE);

  // deadbus-plan parity with panel job.plan and readiness.cutPoints / readiness.steps
  expect(planRes.hasNetwork).toBe(panel.devices.length > 0);
  expect(planRes.hasZone).toBe(panel.readiness !== null);
  expect(planRes.status).toBe(panel.readiness?.status ?? null);
  expect(planRes.planCurrent).toBe(panel.readiness?.planCurrent ?? false);
  expect(planRes.zone).toEqual(
    (panel.job?.zone?.deviceIds ?? []).map((deviceId) => ({
      deviceId,
      name: nameOf(deviceId),
    })),
  );
  expect(planRes.cutPoints).toEqual(
    (panel.readiness?.cutPoints ?? []).map((point) => ({
      deviceId: point.deviceId,
      name: point.name,
      state: point.state,
      open: point.open,
      lockedBy: point.lockedBy.map((id) => panel.people[id] ?? 'Former user'),
    })),
  );
  const progressByIndex = new Map(
    (panel.readiness?.steps ?? []).map((step) => [step.index, step]),
  );
  expect(planRes.switchingSteps).toEqual(
    (panel.job?.plan?.switchingSteps ?? []).map((step) => {
      const progress = progressByIndex.get(step.index)!;
      return {
        index: step.index,
        kind: step.kind,
        deviceIds: step.deviceIds,
        text: step.text,
        ...(step.offLoad !== undefined ? { offLoad: step.offLoad } : {}),
        state: progress.state,
        label: progress.label,
        energy: progress.energy,
      };
    }),
  );
  expect(planRes.restoreSteps).toEqual(panel.job?.plan?.restoreSteps ?? []);
  expect(planRes.dischargeDeviceIds).toEqual(panel.job?.plan?.dischargeDeviceIds ?? []);
  expect(planRes.groundLocations).toEqual(
    (panel.job?.plan?.groundLocations ?? []).map((deviceId) => ({
      deviceId,
      name: nameOf(deviceId),
    })),
  );
  expect(planRes.nextStep).toBe(panel.readiness?.nextStep);
  expect(planRes.summary).toContain(FORMAL_RECORD_NOTE);

  // Never leak raw accountIds in any action output
  const serialized = JSON.stringify([dead, live, planRes]);
  for (const accountId of Object.keys(ROLE_PERMS)) {
    expect(serialized).not.toContain(accountId);
  }

  return { dead, live, planRes, panel };
}

describe.each(['CB-F3', 'UPS-1'] as const)(
  'action parity with panel and gate on %s',
  (zone) => {
    it('matches in the initial seeded state', async () => {
      await openZone(zone);
      const { dead, live, planRes } = await assertFullParity('acc-planner');
      expect(dead.pass).toBe(false);
      expect(live.live).toBe(true);
      expect(planRes.dischargeDeviceIds).toEqual(zone === 'UPS-1' ? ['UPS-1'] : []);
    });

    it('matches in a partial-lock state with one crew member', async () => {
      await openZone(zone);
      const firstCut = CUTS[zone][0];
      setSwitch(firstCut, 'open');
      await act(applyLock, 'acc-crew', { deviceId: firstCut });

      const { dead, live, planRes } = await assertFullParity('acc-crew');
      expect(dead.pass).toBe(false);
      expect(dead.crew).toEqual([{ name: 'Ana Silva' }]);
      expect(live.live).toBe(true);
      const lockedCut = planRes.cutPoints.find((point) => point.deviceId === firstCut)!;
      expect(lockedCut.lockedBy).toEqual(['Ana Silva']);
      expect(planRes.summary).toContain('Ana Silva');
    });

    it('matches in a multi-crew state where one person still needs to lock', async () => {
      await makeReady(zone);
      dropLock('acc-ben', 'CB-UPS-IN');

      const { dead, live, planRes } = await assertFullParity('acc-viewer');
      expect(dead.pass).toBe(false);
      expect(dead.reasons).toEqual([
        { code: 'CREW_LOCKS', text: 'Ben Sato has not locked CB-UPS-IN.' },
      ]);
      expect(live.live).toBe(false);
      expect(live.status).toBe('PROVEN_DEAD');
      const partiallyLocked = planRes.cutPoints.find(
        (point) => point.deviceId === 'CB-UPS-IN',
      )!;
      expect(partiallyLocked.lockedBy).toEqual(['Ana Silva']);
    });

    it('matches in the ready proven-dead state', async () => {
      await makeReady(zone);

      const { dead, live, planRes } = await assertFullParity('acc-planner');
      expect(dead.pass).toBe(true);
      expect(dead.reasons).toEqual([]);
      expect(dead.status).toBe('PROVEN_DEAD');
      expect(live.live).toBe(false);
      expect(live.paths).toEqual([]);
      expect(planRes.cutPoints.every((point) => point.lockedBy.length === 2)).toBe(true);
    });
  },
);

describe('deadbus-is-dead isolation gate refusal parity', () => {
  async function assertRefusalMatchesGate(expectedCodes: string[]) {
    const gateOutcome = await checkGate(gateDeps, { issueId: '10001', gate: 'isolation' });
    const res = await isDead(actionPayload(), actionCtx('acc-planner'));
    expect(gateOutcome.pass).toBe(false);
    expect(res.ok).toBe(true);
    if (!res.ok) {
      throw new Error('Expected ok response with pass: false');
    }
    expect(res.pass).toBe(false);
    for (const code of expectedCodes) {
      expect(res.reasons.some((reason) => reason.code === code)).toBe(true);
    }
    return res;
  }

  it('refuses with NO_NETWORK when the project has no Deadbus site', async () => {
    issue!.projectId = 'proj-without-site';
    const res = await assertRefusalMatchesGate(['NO_NETWORK']);
    expect(res.status).toBeNull();
    expect(res.zone).toEqual([]);

    const liveRes = await whyLive(actionPayload(), actionCtx('acc-planner'));
    const planRes = await plan(actionPayload(), actionCtx('acc-planner'));
    expect(liveRes).toMatchObject({ ok: true, hasNetwork: false, hasZone: false, paths: [] });
    expect(planRes).toMatchObject({ ok: true, hasNetwork: false, hasZone: false, cutPoints: [] });
  });

  it('refuses with NO_ZONE for both unopened issues and opened issues without a zone', async () => {
    const unopened = await assertRefusalMatchesGate(['NO_ZONE']);
    expect(unopened.status).toBeNull();
    expect(db.writes).toEqual([]);

    const liveUnopened = await whyLive(actionPayload(), actionCtx('acc-planner'));
    const planUnopened = await plan(actionPayload(), actionCtx('acc-planner'));
    expect(liveUnopened).toMatchObject({ ok: true, hasNetwork: true, hasZone: false, paths: [] });
    expect(planUnopened).toMatchObject({ ok: true, hasNetwork: true, hasZone: false, cutPoints: [] });
    expect(db.writes).toEqual([]);

    await act(getJob as JobAction, 'acc-planner');
    await assertRefusalMatchesGate(['NO_ZONE']);
  });

  it('refuses with PLAN_OUT_OF_DATE when the plan hash no longer matches', async () => {
    await makeReady('CB-F3');
    db.tables.jobs[0]!.plan_hash = 'stale-hash';
    const res = await assertRefusalMatchesGate(['PLAN_OUT_OF_DATE']);
    expect(res.planCurrent).toBe(false);
    const planRes = await plan(actionPayload(), actionCtx('acc-planner'));
    expect(planRes).toMatchObject({ ok: true, planCurrent: false });
    if (planRes.ok) {
      expect(planRes.summary).toContain('network changed');
    }
  });

  it('refuses with ZONE_LIVE (energized) and CUT_POINTS (locked while closed) when a locked cut point is closed', async () => {
    await makeReady('CB-F3');
    // Mutate the stored switch row directly (the editor refuses closing a locked switch).
    const breaker = db.tables.devices.find((item) => item.id === 'CB-UPS-IN')!;
    breaker.state = 'closed';
    breaker.version = Number(breaker.version) + 1;

    const res = await assertRefusalMatchesGate(['ZONE_LIVE', 'CUT_POINTS']);
    expect(res.reasons.some((reason) => reason.text.includes('locked but closed'))).toBe(true);
  });

  it('refuses with ZONE_LIVE (could_close) when an open tie switch loses every lock', async () => {
    await makeReady('CB-F3');
    for (const who of ['acc-crew', 'acc-ben']) {
      dropLock(who, 'TIE-1');
    }
    const res = await assertRefusalMatchesGate([
      'ZONE_LIVE',
      'CUT_POINTS',
      'CREW_LOCKS',
      'DEAD_TEST',
    ]);
    expect(res.reasons[0]?.text).toContain('TIE-1 is open but not locked');

    const liveRes = await whyLive(actionPayload(), actionCtx('acc-planner'));
    expect(liveRes.ok).toBe(true);
    if (liveRes.ok) {
      expect(liveRes.live).toBe(true);
      expect(liveRes.paths[0]?.kind).toBe('could_close');
      expect(liveRes.paths[0]?.cutPointId).toBe('TIE-1');
    }
  });

  it('refuses with NOT_ISOLATED when an unlocked open bypass switch can reach the zone', async () => {
    await makeReady('CB-F3');
    await insertDevicesIgnore(db, 'site-1', [
      {
        id: 'CB-BYPASS',
        type: 'circuit_breaker',
        name: 'Bypass Breaker CB-BYPASS',
        x: 900,
        y: 500,
        normalState: 'open',
        state: 'open',
        canSelfClose: false,
        version: 1,
      },
    ]);
    await insertLinksIgnore(db, 'site-1', [
      { id: 'L-BYPASS-1', from: 'UTIL-1', to: 'CB-BYPASS', kind: 'cable' },
      { id: 'L-BYPASS-2', from: 'CB-BYPASS', to: 'CB-F3', kind: 'cable' },
    ]);

    await assertRefusalMatchesGate(['PLAN_OUT_OF_DATE', 'NOT_ISOLATED']);
  });

  it('refuses with CREW_EMPTY when no crew member is on the work order', async () => {
    await makeReady('CB-F3');
    setCrew([]);
    await assertRefusalMatchesGate(['CREW_EMPTY']);
  });

  it('refuses with CREW_LOCKS when one crew member removes a lock', async () => {
    await makeReady('UPS-1');
    dropLock('acc-ben', 'CB-UPS-OUT');
    const res = await assertRefusalMatchesGate(['CREW_LOCKS']);
    expect(res.reasons).toEqual([
      { code: 'CREW_LOCKS', text: 'Ben Sato has not locked CB-UPS-OUT.' },
    ]);
  });

  it('refuses with LOCK_OUTSIDE_PLAN when a non-plan switch is locked', async () => {
    await makeReady('CB-F3');
    await insertLock(db, {
      id: 'stray-lock',
      jobId: 'job-1',
      deviceId: 'CB-F1',
      accountId: 'acc-crew',
      appliedAt: now(),
    });
    await assertRefusalMatchesGate(['LOCK_OUTSIDE_PLAN']);
  });

  it('refuses with DEAD_TEST missing, not_dead, and outdated', async () => {
    await makeReady('CB-F3');
    db.tables.tests.length = 0;
    await assertRefusalMatchesGate(['DEAD_TEST']);

    await insertDeadTest(db, {
      id: 'test-not-dead',
      jobId: 'job-1',
      accountId: 'acc-crew',
      location: 'CB-F3',
      result: 'not_dead',
      recordedAt: now(),
    });
    await assertRefusalMatchesGate(['DEAD_TEST']);
    const liveWithStop = await whyLive(actionPayload(), actionCtx('acc-planner'));
    expect(liveWithStop.ok).toBe(true);
    if (liveWithStop.ok) {
      expect(liveWithStop.notDeadStop).toContain('Stop. The last test at Feeder 3 Breaker CB-F3 was not dead.');
      expect(liveWithStop.summary).toContain('Do not apply grounds.');
    }

    // A newer dead test (stored directly: grounds stay on in this fixture), then toggle a
    // cut point in site events to outdate it
    await insertDeadTest(db, {
      id: 'test-dead-again',
      jobId: 'job-1',
      accountId: 'acc-crew',
      location: 'CB-F3',
      result: 'dead',
      recordedAt: now(),
    });
    db.tables.events.push({
      id: 'evt-toggle-after-test',
      site_id: 'site-1',
      job_id: null,
      kind: 'device_toggled',
      actor: 'acc-planner',
      at: now(),
      payload_json: JSON.stringify({ deviceId: 'ATS-1', nextState: 'open' }),
    });
    const outdated = await assertRefusalMatchesGate(['DEAD_TEST']);
    expect(outdated.reasons.some((reason) => reason.text.includes('Test for dead again'))).toBe(
      true,
    );
  });

  it('refuses with GROUNDS when a ground is removed and GROUND_OUTSIDE_PLAN when an extra ground exists', async () => {
    await makeReady('CB-F3');
    await insertGround(db, {
      id: 'stray-ground',
      jobId: 'job-1',
      location: 'BUS-A',
      appliedBy: 'acc-crew',
      appliedAt: now(),
    });
    await assertRefusalMatchesGate(['GROUND_OUTSIDE_PLAN']);

    const plannedGround = db.tables.grounds.find((row) => row.location === 'CB-F3')!;
    await act(removeGround, 'acc-crew', { groundId: plannedGround.id });
    await assertRefusalMatchesGate(['GROUNDS', 'GROUND_OUTSIDE_PLAN']);
  });

  it('refuses missing or invalid issueKey without calling Jira or writing SQL', async () => {
    for (const fn of [isDead, whyLive, plan]) {
      const missing = await fn({}, actionCtx('acc-planner'));
      expect(missing).toMatchObject({ ok: false, code: 'MISSING_ISSUE_KEY' });

      const invalid = await fn({ issueKey: 'not-a-key' }, actionCtx('acc-planner'));
      expect(invalid).toMatchObject({ ok: false, code: 'INVALID_ISSUE_KEY' });
    }
    expect(world.userRequests).toEqual([]);
    expect(world.appRequests).toEqual([]);
    expect(db.writes).toEqual([]);
  });
});

describe('asUser permission enforcement across all three actions', () => {
  it('refuses callers without BROWSE_PROJECTS on every action and never calls asApp', async () => {
    await makeReady('CB-F3');
    activePerms = ROLE_PERMS['acc-stranger']!;
    db.history.length = 0;

    for (const fn of [isDead, whyLive, plan]) {
      const res = await fn(actionPayload('PLAT-1'), actionCtx('acc-stranger'));
      expect(res).toEqual({
        ok: false,
        code: 'NO_ACCESS',
        message:
          "You don't have access to this work order. Ask a project administrator for Browse projects permission on PLAT.",
        summary:
          "You don't have access to this work order. Ask a project administrator for Browse projects permission on PLAT.",
      });
    }
    expect(world.appRequests).toEqual([]);
    expect(world.userRequests.every((path) => path.includes('/issue/') || path.includes('/mypermissions'))).toBe(true);
    expect(db.writes).toEqual([]);
  });

  it.each([401, 403, 404])(
    'refuses with NO_ACCESS when asUser issue lookup returns HTTP %i and never calls asApp',
    async (status) => {
      await makeReady('CB-F3');
      issueStatusCode = status;
      db.history.length = 0;

      for (const fn of [isDead, whyLive, plan]) {
        const res = await fn(actionPayload('DEADBUS-9'), actionCtx('acc-stranger'));
        expect(res).toEqual({
          ok: false,
          code: 'NO_ACCESS',
          message:
            "You don't have access to this work order. Ask a project administrator for Browse projects permission on DEADBUS.",
          summary:
            "You don't have access to this work order. Ask a project administrator for Browse projects permission on DEADBUS.",
        });
      }
      expect(world.appRequests).toEqual([]);
      expect(db.writes).toEqual([]);
    },
  );

  it('never uses asApp for issue lookup or permission checks on authorized calls', async () => {
    await openZone('CB-F3');
    activePerms = ROLE_PERMS['acc-viewer']!;

    const dead = await isDead(actionPayload('  plat-1  '), actionCtx('acc-viewer'));
    const live = await whyLive({ inputs: { issueKey: 'plat-1' } }, actionCtx('acc-viewer'));
    const planRes = await plan(
      { context: { jira: { issueKey: 'PLAT-1' } } },
      actionCtx('acc-viewer'),
    );

    expect(dead.ok).toBe(true);
    expect(live.ok).toBe(true);
    expect(planRes.ok).toBe(true);
    expect(world.appRequests).toEqual([]);
    expect(world.userRequests.filter((path) => path.startsWith('/rest/api/3/issue/PLAT-1'))).toHaveLength(3);
    expect(world.userRequests.filter((path) => path.startsWith('/rest/api/3/mypermissions'))).toHaveLength(3);
  });

  it('extracts issueKey and accountId from every supported payload/context shape', () => {
    expect(extractActionIssueKey({ issueKey: ' deadbus-1 ' })).toBe('DEADBUS-1');
    expect(extractActionIssueKey({ inputs: { issueKey: 'deadbus-2' } })).toBe('DEADBUS-2');
    expect(extractActionIssueKey({ context: { jira: { issueKey: 'plat-9' } } })).toBe('PLAT-9');
    expect(extractActionIssueKey({ context: { issueKey: 'mp-3' } })).toBe('MP-3');
    expect(extractActionIssueKey({})).toBeNull();

    expect(extractActionAccountId({ principal: { accountId: 'acc-1' } })).toBe('acc-1');
    expect(extractActionAccountId({ accountId: 'acc-2' })).toBe('acc-2');
    expect(extractActionAccountId(undefined)).toBe('');
  });
});

describe('multi-device zones, display names, and unexpected errors', () => {
  it('returns per-device live paths for multi-device zones with paths[0] matching primaryReason', async () => {
    await act(getJob as JobAction, 'acc-planner');
    await act(setZone, 'acc-planner', { deviceIds: ['CB-F3', 'CB-F4'] });

    const { live } = await assertFullParity('acc-planner');
    expect(live.live).toBe(true);
    expect(live.paths.map((item) => item.targetId).sort()).toEqual(['CB-F3', 'CB-F4']);
    expect(live.paths[0]?.targetId).toBe(live.primaryReason?.path.targetId);
    expect(live.paths[0]?.pathSummary).toBe(live.primaryReason?.path.summary);
    expect(live.summary).toContain('CB-F3');
    expect(live.summary).toContain('CB-F4');
  });

  it('resolves unknown users to Former user and falls back cleanly when user lookup fails', async () => {
    await makeReady('UPS-1');
    await insertLock(db, {
      id: 'lock-former',
      jobId: 'job-1',
      deviceId: 'CB-UPS-IN',
      accountId: 'acc-deleted-9999',
      appliedAt: now(),
    });
    const planWithFormer = await plan(actionPayload(), actionCtx('acc-planner'));
    expect(planWithFormer.ok).toBe(true);
    if (planWithFormer.ok) {
      const cut = planWithFormer.cutPoints.find((point) => point.deviceId === 'CB-UPS-IN')!;
      expect(cut.lockedBy).toContain('Former user');
      expect(JSON.stringify(planWithFormer)).not.toContain('acc-deleted-9999');
    }

    userBulkStatusCode = 503;
    const planFallback = await plan(actionPayload(), actionCtx('acc-planner'));
    expect(planFallback.ok).toBe(true);
    if (planFallback.ok) {
      const serialized = JSON.stringify(planFallback);
      expect(serialized).toContain('User ending 9999');
      expect(serialized).not.toContain('acc-deleted-9999');
    }
  });

  it.each([
    ['deadbus-is-dead', isDead],
    ['deadbus-why-live', whyLive],
    ['deadbus-plan', plan],
  ] as const)(
    'returns INTERNAL_ERROR with a logged action_error ref when %s throws unexpectedly',
    async (actionKey, fn) => {
      world.schema = async () => {
        throw new Error('Schema check unavailable');
      };

      const res = await fn(actionPayload('PLAT-1'), actionCtx('acc-planner'));
      expect(res.ok).toBe(false);
      if (res.ok) {
        throw new Error('Expected error response');
      }
      expect(res.code).toBe('INTERNAL_ERROR');
      expect(res.ref).toMatch(/^[a-f0-9]{8}$/);
      expect(res.message).toContain(`Reference: ${res.ref}.`);

      const row = db.tables.events.at(-1)!;
      expect(row).toMatchObject({ kind: 'action_error', actor: 'acc-planner' });
      expect(JSON.parse(String(row.payload_json))).toMatchObject({
        ref: res.ref,
        actionKey,
        issueKey: 'PLAT-1',
      });
    },
  );

  it('still returns INTERNAL_ERROR when event logging itself fails', async () => {
    world.db = {
      query: async () => {
        throw new Error('SQL down');
      },
      execute: async () => {
        throw new Error('SQL down');
      },
    };

    const res = await whyLive(actionPayload('PLAT-1'), actionCtx('acc-planner'));
    expect(res).toMatchObject({
      ok: false,
      code: 'INTERNAL_ERROR',
      ref: expect.stringMatching(/^[a-f0-9]{8}$/),
    });
  });
});

describe('manifest and prompt wiring consistency', () => {
  it('declares exact action keys, GET verb, required issueKey input, and agent prompt resource', () => {
    const root = resolve(process.cwd());
    const manifest = readFileSync(resolve(root, 'manifest.yml'), 'utf8');
    const promptPath = resolve(root, 'prompts/deadbus-agent.md');
    const promptText = readFileSync(promptPath, 'utf8');
    expect(promptText).toContain('I can only help with Deadbus work orders');

    const agentBlock = manifest.slice(
      manifest.indexOf('\n  rovo:agent:'),
      manifest.indexOf('\n  action:'),
    );
    const actionBlock = manifest.slice(
      manifest.indexOf('\n  action:'),
      manifest.indexOf('\n  function:'),
    );

    const agentActions = [...agentBlock.matchAll(/^\s+- (deadbus-[a-z-]+)$/gm)].map(
      (match) => match[1],
    );
    const actionKeys = [...actionBlock.matchAll(/^\s+- key: ([a-z-]+)$/gm)].map(
      (match) => match[1],
    );
    const verbs = [...actionBlock.matchAll(/^\s+actionVerb: ([A-Z]+)$/gm)].map(
      (match) => match[1],
    );
    const issueKeyInputs = [...actionBlock.matchAll(/^\s+issueKey:$/gm)];
    const requiredFlags = [...actionBlock.matchAll(/^\s+required: true$/gm)];

    expect(agentActions).toEqual(['deadbus-is-dead', 'deadbus-why-live', 'deadbus-plan']);
    expect(actionKeys).toEqual(['deadbus-is-dead', 'deadbus-why-live', 'deadbus-plan']);
    expect(verbs).toEqual(['GET', 'GET', 'GET']);
    expect(issueKeyInputs).toHaveLength(3);
    expect(requiredFlags).toHaveLength(3);

    expect(agentBlock).toContain('name: Deadbus');
    expect(agentBlock).toContain('prompt: resource:agent-prompts;deadbus-agent.md');
    expect(agentBlock).toContain('What does this work order still need?');
    expect(agentBlock).toContain('Why is part of the zone still live?');
    expect(agentBlock).toContain('What is the switching order?');
    expect(agentBlock).toContain('followUpPrompt:');
    expect(manifest).toContain('key: agent-prompts');
    expect(promptText.trim().length).toBeGreaterThan(0);
    expect(promptText).toContain('deadbus-is-dead');
    expect(promptText).toContain('deadbus-why-live');
    expect(promptText).toContain('deadbus-plan');
    expect(promptText).toContain('pass: true');
    expect(promptText).toContain("You don't have access to this work order.");
    expect(promptText).toContain(FORMAL_RECORD_NOTE);

    const questionsPath = resolve(root, 'tests/agent/questions.md');
    const questionsText = readFileSync(questionsPath, 'utf8');
    expect(questionsText).toContain('## Q1');
    expect(questionsText).toContain('## Q2');
    expect(questionsText).toContain('## Q3');
    expect(questionsText).toContain('## Q4');
    expect(questionsText).toContain('## Q5');
    expect(questionsText).toContain('Missing issue key');
  });
});

describe('deadbus-plan partial restore parity with panel', () => {
  it('returns live partial restore steps matching the panel while a peer job holds a switch, then full restore when peer is Done', async () => {
    let peerStatus = 'Isolating';
    let peerCategory = 'indeterminate';

    world.userJira = async (path: string) => {
      if (path.startsWith('/rest/api/3/issue/DEADBUS-1')) {
        return {
          status: 200,
          body: {
            id: '10001',
            key: 'DEADBUS-1',
            fields: {
              project: { id: 'proj-1', key: 'DEADBUS' },
              summary: 'Bay 3 breaker replacement',
            },
          },
        };
      }
      if (path === '/rest/api/3/issue/bulkfetch') {
        return {
          status: 200,
          body: {
            issues: [
              {
                id: '10002',
                key: 'DEADBUS-2',
                fields: {
                  summary: 'Theatre UPS service',
                  status: {
                    name: peerStatus,
                    statusCategory: { key: peerCategory },
                  },
                },
              },
            ],
          },
        };
      }
      if (path.startsWith('/rest/api/3/mypermissions')) {
        return { status: 200, body: permissionsBody(ROLE_PERMS['acc-planner']!) };
      }
      if (path.startsWith('/rest/api/3/user/bulk')) {
        return { status: 200, body: userBulkBody(people) };
      }
      return { status: 404, body: null };
    };

    const lookupIssues = async (issueIds: readonly string[]) =>
      Object.fromEntries(
        issueIds.flatMap((id) =>
          id === '10002'
            ? [
                [
                  id,
                  {
                    issueId: '10002',
                    key: 'DEADBUS-2',
                    summary: 'Theatre UPS service',
                    status: peerStatus,
                    statusCategoryKey: peerCategory,
                    orphaned: false,
                  },
                ],
              ]
            : [],
        ),
      );
    const localDeps: JobServiceDeps = { ...deps, lookupIssues };
    const jobAPlanner = {
      ...caller('acc-planner'),
      issueId: '10001',
      issueKey: 'DEADBUS-1',
    };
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
    const versionOf = (issueId: string) =>
      Number(db.tables.jobs.find((row) => row.issue_id === issueId)!.version);

    await getJob(localDeps, jobAPlanner);
    await setZone(localDeps, jobAPlanner, {
      deviceIds: ['CB-F3'],
      version: versionOf('10001'),
    });
    await getJob(localDeps, jobBPlanner);
    await setZone(localDeps, jobBPlanner, {
      deviceIds: ['UPS-1'],
      version: versionOf('10002'),
    });
    for (const id of ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1', 'CB-UPS-OUT']) {
      db.tables.devices.find((row) => row.id === id)!.state = 'open';
    }
    await applyLock(localDeps, jobBCrew, {
      deviceId: 'CB-UPS-IN',
      version: versionOf('10002'),
    });

    const panelRes = await getJob(localDeps, jobAPlanner);
    expect(panelRes.ok).toBe(true);
    if (!panelRes.ok) return;

    const planAction = await plan(
      { issueKey: 'DEADBUS-1' },
      { principal: { accountId: 'acc-planner' } },
    );
    expect(planAction.ok).toBe(true);
    if (!planAction.ok) return;

    expect(planAction.restoreSteps).toEqual(panelRes.data.readiness!.restoreSteps);
    expect(planAction.restoreSteps.at(-1)).toEqual({
      index: 8,
      kind: 'hold_open',
      deviceIds: ['CB-UPS-IN'],
      text: 'Leave CB-UPS-IN open: DEADBUS-2 still needs it',
      heldBy: ['DEADBUS-2'],
    });
    expect(planAction.summary).toContain(
      'Leave CB-UPS-IN open: DEADBUS-2 still needs it',
    );

    // After Job B removes its lock and transitions to Done, full restore returns.
    const lockId = String(db.tables.locks[0]!.id);
    await removeLock(localDeps, jobBCrew, {
      lockId,
      version: versionOf('10002'),
    });
    peerStatus = 'Done';
    peerCategory = 'done';

    const donePlan = await plan(
      { issueKey: 'DEADBUS-1' },
      { principal: { accountId: 'acc-planner' } },
    );
    expect(donePlan.ok).toBe(true);
    if (!donePlan.ok) return;
    expect(donePlan.restoreSteps.at(-1)).toEqual({
      index: 8,
      kind: 'close',
      deviceIds: ['CB-UPS-IN'],
      text: 'Close UPS Input Breaker CB-UPS-IN',
    });
    expect(donePlan.summary).not.toContain('Partial restore holds open');
  });
});
