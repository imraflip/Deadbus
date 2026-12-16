import { describe, expect, it } from 'vitest';
import { planIsolation, walkNetwork } from '../../src/engine';
import { layoutNetwork } from '../../src/engine/layout';
import { runIsDead, runPlan, runWhyLive } from '../../src/functions/actions';
import { checkGate } from '../../src/services/gate';
import {
  FORMER_USER_NAME,
  getJob,
  getJobEvents,
  setZone,
} from '../../src/services/jobs';
import { applyLock, joinCrew, removeLock } from '../../src/services/locks';
import {
  generateClearanceSheet,
  getClearanceSheet,
} from '../../src/services/sheet';
import {
  createBlankSite,
  getSite,
  removeSiteLock,
  saveSite,
  toggleDevice,
  type SiteServiceDeps,
} from '../../src/services/sites';
import { applyGround, recordTest } from '../../src/services/tests';
import { buildActivePeerJobs } from '../../src/services/siteLocks';
import { formatLockJobShortLabel } from '../../src/shared/lockMessage';
import {
  describeEvent,
  EVENT_TYPES,
} from '../../static/network-ui/src/deadbus-panel/eventText';
import { FakeSql } from './fakeSql';
import { caller, setup } from './jobHarness';

const ALL_ACCESS = {
  administerProjects: true,
  editIssues: true,
  browseProjects: true,
};

const CREW_ACCESS = {
  administerProjects: false,
  editIssues: true,
  browseProjects: true,
};

const VIEWER_ACCESS = {
  administerProjects: false,
  editIssues: false,
  browseProjects: true,
};

describe('edge cases (G6) and orphaned lock removal', () => {
  it('1. handles empty zone with plain messages across plan, job, gate, sheet and actions', async () => {
    const { db, deps } = await setup();
    const jobRes = await getJob(deps, caller('acc-planner'));
    expect(jobRes.ok).toBe(true);
    if (!jobRes.ok) return;
    expect(jobRes.data.job?.zone).toBeNull();
    expect(jobRes.data.readiness).toBeNull();

    const emptyZone = await setZone(deps, caller('acc-planner'), {
      deviceIds: [],
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(emptyZone).toEqual({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'The work zone is empty. Choose the equipment to work on.',
    });

    const gate = await checkGate(
      {
        db,
        readIssue: async () => ({
          projectId: 'proj-1',
          status: 'Isolating',
          summary: 'Unplanned work order',
        }),
        lookupNames: deps.lookupNames,
      },
      { issueId: '10001', gate: 'isolation' },
    );
    expect(gate.pass).toBe(false);
    expect(gate.message).toContain('No work zone is set');

    const sheetRead = await getClearanceSheet(deps, caller('acc-planner'));
    expect(sheetRead.ok && sheetRead.data).toMatchObject({
      hasNetwork: true,
      hasZone: false,
      sheet: null,
    });

    const sheetGen = await generateClearanceSheet(deps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(sheetGen).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('Set a work zone'),
    });
  });

  it('2. refuses continuous source in zone and plans discharge step for serviceable stored-energy sources', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));

    // Utility feed (continuous source) cannot be isolated by switching.
    const utility = await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UTIL-1'],
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(utility).toMatchObject({
      ok: false,
      code: 'INFEASIBLE',
      detail: {
        reason: 'CONTINUOUS_SOURCE_IN_ZONE',
        deviceId: 'UTIL-1',
      },
    });
    expect(utility.ok ? '' : utility.message).toContain(
      'Utility Feed is inside the work zone',
    );

    // Capacitor bank (stored energy source) IS serviceable and produces a discharge step.
    const cap = await setZone(deps, caller('acc-planner'), {
      deviceIds: ['CAP-1'],
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(cap.ok).toBe(true);
    if (!cap.ok) return;
    expect(
      cap.data.job?.plan?.switchingSteps.some((step) => step.kind === 'discharge'),
    ).toBe(true);
  });

  it('3. handles a disconnected network part with no source (0 cut points) cleanly end-to-end', async () => {
    const db = new FakeSql();
    let tick = 0;
    const now = () =>
      new Date(Date.UTC(2026, 11, 16, 11, ++tick)).toISOString();
    const siteDeps: SiteServiceDeps = {
      db,
      now,
      checkPermissions: async () => ALL_ACCESS,
      lookupNames: async () => ({
        'acc-planner': 'Pat Lee',
        'acc-crew': 'Ana Silva',
      }),
    };

    const blank = await createBlankSite(siteDeps, caller('acc-planner'));
    expect(blank.ok).toBe(true);
    if (!blank.ok || !blank.data.site) return;

    // Two disconnected islands: live Utility -> BUS-LIVE, and unpowered BUS-ISO -> CB-ISO.
    const saved = await saveSite(siteDeps, caller('acc-planner'), {
      name: 'Split Substation',
      version: blank.data.site.version,
      devices: [
        {
          id: 'UTIL-1',
          type: 'utility_feed',
          name: 'Utility Feed',
          x: 64,
          y: 64,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
        {
          id: 'BUS-LIVE',
          type: 'bus',
          name: 'Live Bus',
          x: 192,
          y: 64,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
        {
          id: 'BUS-ISO',
          type: 'bus',
          name: 'Spare Bus',
          x: 64,
          y: 256,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
        {
          id: 'CB-ISO',
          type: 'circuit_breaker',
          name: 'Spare Breaker',
          x: 192,
          y: 256,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
      ],
      links: [
        { id: 'L1', from: 'UTIL-1', to: 'BUS-LIVE', kind: 'cable' },
        { id: 'L2', from: 'BUS-ISO', to: 'CB-ISO', kind: 'cable' },
      ],
    });
    expect(saved.ok).toBe(true);

    const jobDeps = {
      db,
      now,
      fetchIssuePermissions: async () => ALL_ACCESS,
      lookupNames: siteDeps.lookupNames,
    };
    await getJob(jobDeps, caller('acc-planner'));
    const zoned = await setZone(jobDeps, caller('acc-planner'), {
      deviceIds: ['BUS-ISO'],
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(zoned.ok).toBe(true);
    if (!zoned.ok) return;
    expect(zoned.data.job?.plan?.cutPoints).toEqual([]);
    expect(zoned.data.readiness?.live).toBeNull();
    expect(zoned.data.readiness?.status).toBe('DEAD_UNPROVEN');

    // Crew joins, tests dead, applies ground -> work order reaches PROVEN_DEAD and READY!
    await joinCrew(jobDeps, caller('acc-crew'), {
      version: Number(db.tables.jobs[0]!.version),
    });
    await recordTest(jobDeps, caller('acc-crew'), {
      location: 'BUS-ISO',
      result: 'dead',
      version: Number(db.tables.jobs[0]!.version),
    });
    const readySnap = await applyGround(jobDeps, caller('acc-crew'), {
      location: 'BUS-ISO',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(readySnap.ok).toBe(true);
    if (!readySnap.ok) return;
    expect(readySnap.data.readiness?.status).toBe('PROVEN_DEAD');
    expect(readySnap.data.readiness?.ready).toBe(true);

    const gate = await checkGate(
      {
        db,
        readIssue: async () => ({
          projectId: 'proj-1',
          status: 'Isolating',
          summary: 'Spare bus service',
        }),
        lookupNames: siteDeps.lookupNames,
      },
      { issueId: '10001', gate: 'isolation' },
    );
    expect(gate).toEqual({ pass: true, message: null });

    // Rovo actions work cleanly with 0 cut points.
    const actionDeps = {
      db,
      ensureReady: async () => undefined,
      readIssueAsUser: async () => ({
        issueId: '10001',
        issueKey: 'PLAT-1',
        projectId: 'proj-1',
        projectKey: 'PLAT',
        title: 'Spare bus service',
      }),
      fetchIssuePermissions: async () => ALL_ACCESS,
      lookupNames: siteDeps.lookupNames,
    };
    const isDead = await runIsDead(
      actionDeps,
      { issueKey: 'PLAT-1' },
      { principal: { accountId: 'acc-planner' } },
    );
    expect(isDead.ok && isDead.pass).toBe(true);
    const whyLive = await runWhyLive(
      actionDeps,
      { issueKey: 'PLAT-1' },
      { principal: { accountId: 'acc-planner' } },
    );
    expect(whyLive.ok && whyLive.live).toBe(false);
    const planRes = await runPlan(
      actionDeps,
      { issueKey: 'PLAT-1' },
      { principal: { accountId: 'acc-planner' } },
    );
    expect(planRes.ok && planRes.cutPoints).toEqual([]);
  });

  it('4. handles a single device with no links across layout, walk, plan and grounding', () => {
    const devices = [
      {
        id: 'BUS-LONE',
        type: 'bus' as const,
        name: 'Standalone Bus',
        x: 64,
        y: 64,
        normalState: 'closed' as const,
        state: 'closed' as const,
        canSelfClose: false,
      },
    ];
    const layout = layoutNetwork({ devices, links: [] });
    expect(layout.devices).toHaveLength(1);
    expect(Number.isFinite(layout.devices[0]!.x)).toBe(true);
    expect(Number.isFinite(layout.devices[0]!.y)).toBe(true);

    const walk = walkNetwork({ devices, links: [] }, { lockedDeviceIds: [] });
    expect(walk.deviceStates['BUS-LONE']).toBe('DEAD_UNPROVEN');

    const plan = planIsolation(
      { devices, links: [] },
      { deviceIds: ['BUS-LONE'] },
      { lockedDeviceIds: [] },
    );
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;
    expect(plan.cutPoints).toEqual([]);
    expect(plan.groundLocations).toEqual(['BUS-LONE']);
  });

  it('5. displays removed Jira user as Former user everywhere and allows Planner removal with reason', async () => {
    const { db, deps } = await setup();
    const formerLookup = async (ids: readonly string[]) => {
      // Omit 'acc-former' as Jira /user/bulk does for deleted accounts.
      const known: Record<string, string> = { 'acc-planner': 'Pat Lee' };
      return Object.fromEntries(
        ids.filter((id) => id in known).map((id) => [id, known[id]!]),
      );
    };
    const jobDeps = {
      ...deps,
      lookupNames: formerLookup,
      fetchIssuePermissions: async (issueId: string, accountId: string) =>
        accountId === 'acc-former'
          ? CREW_ACCESS
          : deps.fetchIssuePermissions!(issueId, accountId),
    };
    const siteDeps: SiteServiceDeps = {
      db,
      checkPermissions: async () => ALL_ACCESS,
      lookupNames: formerLookup,
      lookupIssues: async () => ({
        '10001': {
          issueId: '10001',
          key: 'PLAT-1',
          summary: 'Theatre UPS service',
          status: 'Isolating',
          statusCategoryKey: 'indeterminate',
          orphaned: false,
        },
      }),
    };

    await getJob(jobDeps, caller('acc-planner'));
    await setZone(jobDeps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });
    for (const deviceId of ['CB-UPS-IN', 'CB-UPS-OUT']) {
      const dev = db.tables.devices.find((d) => d.id === deviceId)!;
      await toggleDevice(siteDeps, caller('acc-planner'), {
        deviceId,
        nextState: 'open',
        version: Number(dev.version),
      });
    }
    // Former user applied a lock before leaving the company.
    await applyLock(jobDeps, caller('acc-former'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    const lockId = String(db.tables.locks[0]!.id);

    // Every read surface resolves 'acc-former' to 'Former user' (never raw accountId).
    const siteSnap = await getSite(siteDeps, caller('acc-planner'));
    expect(siteSnap.ok && siteSnap.data.people['acc-former']).toBe(FORMER_USER_NAME);

    const jobSnap = await getJob(jobDeps, caller('acc-planner'));
    expect(jobSnap.ok && jobSnap.data.people['acc-former']).toBe(FORMER_USER_NAME);

    const gateRestore = await checkGate(
      {
        db,
        readIssue: async () => ({
          projectId: 'proj-1',
          status: 'Work complete',
          summary: 'Theatre UPS service',
        }),
        lookupNames: formerLookup,
      },
      { issueId: '10001', gate: 'restore' },
    );
    expect(gateRestore.pass).toBe(false);
    expect(gateRestore.message).toContain(FORMER_USER_NAME);
    expect(gateRestore.message).not.toContain('acc-former');

    const sheetSnap = await getClearanceSheet(
      { ...jobDeps, fetchIssueSummary: async () => 'Theatre UPS service' },
      caller('acc-planner'),
    );
    expect(sheetSnap.ok).toBe(true);
    if (sheetSnap.ok) {
      const point = sheetSnap.data.sheet!.cutPoints.find(
        (p) => p.deviceId === 'CB-UPS-IN',
      )!;
      expect(point.locks[0]!.ownerName).toBe(FORMER_USER_NAME);
    }

    // Planner removes Former user's lock with a written reason; Former user leaves the crew.
    const removed = await removeLock(jobDeps, caller('acc-planner'), {
      lockId,
      version: Number(db.tables.jobs[0]!.version),
      reason: 'Employee left the site and verified clear by shift supervisor',
    });
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.data.locks.every((l) => l.removedAt !== null)).toBe(true);
    expect(removed.data.job?.crew).toEqual([]);
  });

  it('6. marks locks from deleted Jira work items as orphaned and lets only a Planner remove them with a written reason', async () => {
    const { db, deps } = await setup();
    let tick = 0;
    const now = () =>
      new Date(Date.UTC(2026, 11, 16, 12, ++tick)).toISOString();
    const timedDeps = { ...deps, now };

    const orphanedLookup = async () => ({
      '10001': {
        issueId: '10001',
        key: null,
        summary: null,
        status: null,
        statusCategoryKey: null,
        orphaned: true,
      },
    });
    const liveLookup = async () => ({
      '10001': {
        issueId: '10001',
        key: 'PLAT-1',
        summary: 'Theatre UPS service',
        status: 'Isolating',
        statusCategoryKey: 'indeterminate',
        orphaned: false,
      },
    });

    const plannerSiteDeps: SiteServiceDeps = {
      db,
      now,
      checkPermissions: async () => ALL_ACCESS,
      lookupNames: deps.lookupNames,
      lookupIssues: orphanedLookup,
    };

    await getJob(timedDeps, caller('acc-planner'));
    await setZone(timedDeps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });
    const cbIn = db.tables.devices.find((d) => d.id === 'CB-UPS-IN')!;
    await toggleDevice(plannerSiteDeps, caller('acc-planner'), {
      deviceId: 'CB-UPS-IN',
      nextState: 'open',
      version: Number(cbIn.version),
    });
    await applyLock(timedDeps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    const lockId = String(db.tables.locks[0]!.id);
    const jobVersion = Number(db.tables.jobs[0]!.version);

    // Site snapshot marks the lock and job as orphaned and short label states "(orphaned)".
    const beforeSnap = await getSite(plannerSiteDeps, caller('acc-planner'));
    expect(beforeSnap.ok).toBe(true);
    if (!beforeSnap.ok) return;
    expect(beforeSnap.data.activeLocks).toHaveLength(1);
    expect(beforeSnap.data.activeLocks[0]!.orphaned).toBe(true);
    expect(formatLockJobShortLabel(beforeSnap.data.activeLocks[0]!)).toBe(
      'Deleted work item (orphaned)',
    );
    expect(beforeSnap.data.walk?.deviceStates['CB-UPS-IN']).toBe('LOCKED');

    // Crew and Viewer cannot call removeSiteLock.
    const crewRefused = await removeSiteLock(
      { ...plannerSiteDeps, checkPermissions: async () => CREW_ACCESS },
      caller('acc-crew'),
      { lockId, version: jobVersion, reason: 'Try as crew' },
    );
    expect(crewRefused).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    const viewerRefused = await removeSiteLock(
      { ...plannerSiteDeps, checkPermissions: async () => VIEWER_ACCESS },
      caller('acc-viewer'),
      { lockId, version: jobVersion, reason: 'Try as viewer' },
    );
    expect(viewerRefused).toMatchObject({ ok: false, code: 'FORBIDDEN' });

    // Empty reason is refused.
    const emptyReason = await removeSiteLock(
      plannerSiteDeps,
      caller('acc-planner'),
      { lockId, version: jobVersion, reason: '   ' },
    );
    expect(emptyReason).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'Enter a reason before removing this lock.',
    });

    // Non-orphaned work item cannot be removed via removeSiteLock.
    const liveRefused = await removeSiteLock(
      { ...plannerSiteDeps, lookupIssues: liveLookup },
      caller('acc-planner'),
      { lockId, version: jobVersion, reason: 'Should use work order panel' },
    );
    expect(liveRefused).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('PLAT-1'),
    });

    // Planner removes orphaned lock with a written reason.
    const removed = await removeSiteLock(
      plannerSiteDeps,
      caller('acc-planner'),
      {
        lockId,
        version: jobVersion,
        reason: 'Jira issue was deleted; field check confirmed crew clear',
      },
    );
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.data.activeLocks).toEqual([]);
    expect(removed.data.walk?.deviceStates['CB-UPS-IN']).toBe('OPEN');

    // Append-only lock_removed event records orphaned: true and the written reason.
    const removalEvent = db.tables.events.find(
      (row) => row.kind === 'lock_removed',
    );
    expect(removalEvent).toBeDefined();
    expect(JSON.parse(String(removalEvent!.payload_json))).toMatchObject({
      lockId,
      deviceId: 'CB-UPS-IN',
      lockOwner: 'acc-crew',
      orphaned: true,
      reason: 'Jira issue was deleted; field check confirmed crew clear',
      leftCrew: true,
    });

    // Now the Planner can close CB-UPS-IN cleanly.
    const refreshedCb = db.tables.devices.find((d) => d.id === 'CB-UPS-IN')!;
    const closeRes = await toggleDevice(plannerSiteDeps, caller('acc-planner'), {
      deviceId: 'CB-UPS-IN',
      nextState: 'closed',
      version: Number(refreshedCb.version),
    });
    expect(closeRes.ok).toBe(true);
  });

  it('surfaces site_saved and site_imported events in work order event log so outdated tests are traceable (P4-N3)', async () => {
    const { db, deps } = await setup();
    let tick = 0;
    const now = () =>
      new Date(Date.UTC(2026, 11, 16, 13, ++tick)).toISOString();
    const timedDeps = { ...deps, now };
    const siteDeps: SiteServiceDeps = {
      db,
      now,
      checkPermissions: async () => ALL_ACCESS,
      lookupNames: deps.lookupNames,
    };

    await getJob(timedDeps, caller('acc-planner'));
    await setZone(timedDeps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    // Planner saves the network after the work zone was set.
    const siteVersion = Number(db.tables.sites[0]!.version);
    const saved = await saveSite(siteDeps, caller('acc-planner'), {
      name: 'Hospital Substation',
      version: siteVersion,
      source: 'editor',
      devices: db.tables.devices.map((d) => ({
        id: String(d.id),
        type: String(d.type),
        name: String(d.name),
        x: Number(d.x),
        y: Number(d.y),
        normalState: String(d.normal_state),
        state: String(d.state),
        canSelfClose: Boolean(Number(d.can_self_close)),
      })),
      links: db.tables.links.map((l) => ({
        id: String(l.id),
        from: String(l.from_device),
        to: String(l.to_device),
        kind: String(l.kind),
      })),
    });
    expect(saved.ok).toBe(true);

    const logRes = await getJobEvents(timedDeps, caller('acc-viewer'));
    expect(logRes.ok).toBe(true);
    if (!logRes.ok) return;
    const siteEvent = logRes.data.events.find((e) => e.kind === 'site_saved');
    expect(siteEvent).toBeDefined();
    expect(EVENT_TYPES).toContainEqual({
      id: 'network',
      label: 'Network changes',
    });
    const text = describeEvent(siteEvent!, [], (id) => logRes.data.people[id] ?? id);
    expect(text).toMatchObject({
      types: ['network'],
      title: 'Network saved',
      equipment: 'Hospital Substation',
      details: ['Earlier tests for dead must be repeated.'],
    });
  });

  it('clears a deleted work item from active peer restore holds once all its orphaned locks are removed', () => {
    const job = {
      id: 'job-del',
      siteId: 'site-1',
      issueId: '99999',
      zone: {
        deviceIds: ['CB-F3'],
        linkIds: [],
        savedAt: '2026-12-16T10:00:00.000Z',
        savedBy: 'acc-planner',
      },
      crew: [],
      plan: null,
      planHash: null,
      version: 3,
    };
    const orphanedMeta = {
      '99999': {
        issueId: '99999',
        key: null,
        summary: null,
        status: null,
        statusCategoryKey: null,
        orphaned: true,
      },
    };
    const leftoverGround = [
      {
        id: 'g-1',
        jobId: 'job-del',
        location: 'CB-F3',
        appliedBy: 'acc-crew',
        appliedAt: '2026-12-16T10:05:00.000Z',
        removedBy: null,
        removedAt: null,
      },
    ];
    const activeLock = [
      {
        id: 'l-1',
        jobId: 'job-del',
        deviceId: 'CB-UPS-IN',
        accountId: 'acc-crew',
        appliedAt: '2026-12-16T10:02:00.000Z',
        removedAt: null,
        removedBy: null,
        removalReason: null,
      },
    ];

    // While an orphaned lock remains, the deleted work item still holds that lock open.
    const withLock = buildActivePeerJobs([job], activeLock, leftoverGround, orphanedMeta);
    expect(withLock).toHaveLength(1);
    expect(withLock[0]!.lockedDeviceIds).toEqual(['CB-UPS-IN']);

    // Once all orphaned locks are removed, the deleted work item no longer blocks restore.
    const withoutLock = buildActivePeerJobs([job], [], leftoverGround, orphanedMeta);
    expect(withoutLock).toEqual([]);
  });
});
