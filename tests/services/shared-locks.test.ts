import { describe, expect, it } from 'vitest';
import {
  runIsDead,
  runPlan,
  runWhyLive,
  type ActionDeps,
} from '../../src/functions/actions';
import type { JiraPermissions } from '../../src/services/auth';
import { checkGate, withIsolationGate } from '../../src/services/gate';
import {
  getJob,
  setZone,
  type JobServiceDeps,
} from '../../src/services/jobs';
import { applyLock, removeLock } from '../../src/services/locks';
import { planIsolationForCaller } from '../../src/services/plan';
import type { IssueMetaLookup, JiraIssueMeta } from '../../src/services/siteLocks';
import {
  getSite,
  saveSite,
  toggleDevice,
  type SiteServiceDeps,
} from '../../src/services/sites';
import { formatLockedDeviceRefusal } from '../../src/shared/lockMessage';
import { testBlocker } from '../../src/shared/readiness';
import type { IssueCallerContext } from '../../src/shared/types';
import { NAMES, setup } from './jobHarness';

const PLANNER_PERMS: JiraPermissions = {
  administerProjects: true,
  editIssues: true,
  browseProjects: true,
};

const ISSUES: Record<string, JiraIssueMeta> = {
  '10001': {
    issueId: '10001',
    key: 'DEADBUS-1',
    summary: 'Bay 3 breaker replacement',
    status: 'Isolating',
    statusCategoryKey: 'indeterminate',
    orphaned: false,
  },
  '10002': {
    issueId: '10002',
    key: 'DEADBUS-2',
    summary: 'Theatre UPS service',
    status: 'Isolating',
    statusCategoryKey: 'indeterminate',
    orphaned: false,
  },
  '10099': {
    issueId: '10099',
    key: null,
    summary: null,
    status: null,
    statusCategoryKey: null,
    orphaned: true,
  },
};

function makeCaller(
  accountId: string,
  issueId: string,
  issueKey: string,
): IssueCallerContext {
  return {
    accountId,
    projectId: 'proj-1',
    projectKey: 'DEADBUS',
    issueId,
    issueKey,
  };
}

async function setupMultiJob(customIssues: Record<string, JiraIssueMeta> = ISSUES) {
  const { db, deps: baseDeps } = await setup();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 16, 10, ++tick)).toISOString();
  const lookupIssues: IssueMetaLookup = async (issueIds) =>
    Object.fromEntries(
      issueIds.flatMap((id) => (customIssues[id] ? [[id, customIssues[id]!]] : [])),
    );
  const jobDeps: JobServiceDeps = {
    ...baseDeps,
    now,
    lookupIssues,
  };
  const siteDeps: SiteServiceDeps = {
    db,
    checkPermissions: async () => PLANNER_PERMS,
    lookupNames: async () => NAMES,
    lookupIssues,
    now,
  };

  const openSwitches = (ids: readonly string[]) => {
    for (const row of db.tables.devices) {
      if (ids.includes(String(row.id))) {
        row.state = 'open';
      }
    }
  };

  const jobVersion = (issueId: string) =>
    Number(db.tables.jobs.find((row) => row.issue_id === issueId)!.version);

  return { db, jobDeps, siteDeps, openSwitches, jobVersion, lookupIssues };
}

describe('shared locks across jobs', () => {
  it('keeps a device LOCKED after job B removes all its locks and shows job A lock read-only on job B', async () => {
    const { db, jobDeps, siteDeps, openSwitches, jobVersion } =
      await setupMultiJob();
    const jobAPlanner = makeCaller('acc-planner', '10001', 'DEADBUS-1');
    const jobACrew = makeCaller('acc-crew', '10001', 'DEADBUS-1');
    const jobBPlanner = makeCaller('acc-planner', '10002', 'DEADBUS-2');
    const jobBCrew = makeCaller('acc-ben', '10002', 'DEADBUS-2');

    // Job A on CB-F3 (cut points: ATS-1, CB-UPS-IN, DS-SOLAR, TIE-1)
    await getJob(jobDeps, jobAPlanner);
    const setA = await setZone(jobDeps, jobAPlanner, {
      deviceIds: ['CB-F3'],
      version: jobVersion('10001'),
    });
    expect(setA.ok).toBe(true);

    // Job B on UPS-1 (cut points: CB-UPS-IN, CB-UPS-OUT)
    await getJob(jobDeps, jobBPlanner);
    const setB = await setZone(jobDeps, jobBPlanner, {
      deviceIds: ['UPS-1'],
      version: jobVersion('10002'),
    });
    expect(setB.ok).toBe(true);

    openSwitches(['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1', 'CB-UPS-OUT']);

    // Ana locks CB-UPS-IN for Job A.
    const lockA = await applyLock(jobDeps, jobACrew, {
      deviceId: 'CB-UPS-IN',
      version: jobVersion('10001'),
    });
    expect(lockA.ok).toBe(true);
    const jobALockId = String(
      db.tables.locks.find(
        (row) => row.device_id === 'CB-UPS-IN' && row.account_id === 'acc-crew',
      )!.id,
    );

    // Ben locks CB-UPS-IN and CB-UPS-OUT for Job B.
    expect(
      await applyLock(jobDeps, jobBCrew, {
        deviceId: 'CB-UPS-IN',
        version: jobVersion('10002'),
      }),
    ).toMatchObject({ ok: true });
    expect(
      await applyLock(jobDeps, jobBCrew, {
        deviceId: 'CB-UPS-OUT',
        version: jobVersion('10002'),
      }),
    ).toMatchObject({ ok: true });

    // Ben removes all of Job B's locks.
    const jobBLocks = db.tables.locks.filter(
      (row) => row.account_id === 'acc-ben' && (row.removed_at ?? null) === null,
    );
    expect(jobBLocks).toHaveLength(2);
    for (const row of jobBLocks) {
      const removed = await removeLock(jobDeps, jobBCrew, {
        lockId: String(row.id),
        version: jobVersion('10002'),
      });
      expect(removed.ok).toBe(true);
    }

    // Job B snapshot: CB-UPS-IN must still be LOCKED physically, with Job A's lock read-only.
    const snapB = await getJob(jobDeps, jobBCrew);
    expect(snapB.ok).toBe(true);
    if (!snapB.ok) return;

    expect(snapB.data.walk?.deviceStates['CB-UPS-IN']).toBe('LOCKED');
    const cbUpsInPoint = snapB.data.readiness!.cutPoints.find(
      (point) => point.deviceId === 'CB-UPS-IN',
    );
    expect(cbUpsInPoint).toMatchObject({
      deviceId: 'CB-UPS-IN',
      state: 'LOCKED',
      open: true,
      lockedBy: [],
    });
    expect(snapB.data.otherJobLocks).toEqual([
      expect.objectContaining({
        lockId: jobALockId,
        issueId: '10001',
        issueKey: 'DEADBUS-1',
        deviceId: 'CB-UPS-IN',
        accountId: 'acc-crew',
        orphaned: false,
      }),
    ]);
    expect(snapB.data.people['acc-crew']).toBe('Ana Silva');

    // Job B cannot remove Job A's lock through Job B's panel.
    expect(
      await removeLock(jobDeps, jobBPlanner, {
        lockId: jobALockId,
        version: jobVersion('10002'),
        reason: 'Trying from another job',
      }),
    ).toMatchObject({ ok: false, code: 'NOT_FOUND' });

    // Job B personal-lock accountability still blocks testing and gate readiness.
    expect(testBlocker(snapB.data.readiness!)).toContain('CB-UPS-IN');
    expect(
      snapB.data.readiness!.missing.some(
        (item) =>
          item.code === 'CREW_LOCKS' &&
          item.text.includes('Ben Sato') &&
          item.text.includes('CB-UPS-IN'),
      ),
    ).toBe(true);

    // Site snapshot reflects CB-UPS-IN as LOCKED with activeLocks, deviceJobs, and display names.
    const siteSnap = await getSite(siteDeps, jobAPlanner);
    expect(siteSnap.ok).toBe(true);
    if (!siteSnap.ok) return;
    expect(siteSnap.data.walk?.deviceStates['CB-UPS-IN']).toBe('LOCKED');
    expect(siteSnap.data.activeLocks).toHaveLength(1);
    expect(siteSnap.data.activeLocks[0]).toMatchObject({
      deviceId: 'CB-UPS-IN',
      issueKey: 'DEADBUS-1',
      accountId: 'acc-crew',
    });
    expect(siteSnap.data.people['acc-crew']).toBe('Ana Silva');
    expect(siteSnap.data.deviceJobs.map((j) => j.issueKey)).toEqual([
      'DEADBUS-1',
      'DEADBUS-2',
    ]);
  });

  it('refuses closing, deleting, or retyping a locked device in the editor and names the job and person', async () => {
    const { db, jobDeps, siteDeps, openSwitches, jobVersion } =
      await setupMultiJob();
    const jobAPlanner = makeCaller('acc-planner', '10001', 'DEADBUS-1');
    const jobACrew = makeCaller('acc-crew', '10001', 'DEADBUS-1');
    const jobBPlanner = makeCaller('acc-planner', '10002', 'DEADBUS-2');
    const jobBCrew = makeCaller('acc-ben', '10002', 'DEADBUS-2');

    await getJob(jobDeps, jobAPlanner);
    await setZone(jobDeps, jobAPlanner, {
      deviceIds: ['CB-F3'],
      version: jobVersion('10001'),
    });
    await getJob(jobDeps, jobBPlanner);
    await setZone(jobDeps, jobBPlanner, {
      deviceIds: ['UPS-1'],
      version: jobVersion('10002'),
    });
    openSwitches(['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1', 'CB-UPS-OUT']);

    expect(
      await applyLock(jobDeps, jobACrew, {
        deviceId: 'CB-UPS-IN',
        version: jobVersion('10001'),
      }),
    ).toMatchObject({ ok: true });

    const beforeSite = await getSite(siteDeps, jobAPlanner);
    expect(beforeSite.ok).toBe(true);
    if (!beforeSite.ok) return;
    const cbUpsIn = beforeSite.data.devices.find((d) => d.id === 'CB-UPS-IN')!;

    // Single lock close refusal via toggleDevice.
    const closeOne = await toggleDevice(siteDeps, jobAPlanner, {
      deviceId: 'CB-UPS-IN',
      nextState: 'closed',
      version: cbUpsIn.version,
    });
    expect(closeOne).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!closeOne.ok) {
      expect(closeOne.message).toContain('CB-UPS-IN');
      expect(closeOne.message).toContain('Ana Silva');
      expect(closeOne.message).toContain('DEADBUS-1');
      expect(closeOne.message).not.toContain('acc-crew');
    }

    // Add second lock on Job B and verify refusal names both people and both jobs.
    expect(
      await applyLock(jobDeps, jobBCrew, {
        deviceId: 'CB-UPS-IN',
        version: jobVersion('10002'),
      }),
    ).toMatchObject({ ok: true });

    const closeTwo = await toggleDevice(siteDeps, jobAPlanner, {
      deviceId: 'CB-UPS-IN',
      nextState: 'closed',
      version: cbUpsIn.version,
    });
    expect(closeTwo).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!closeTwo.ok) {
      expect(closeTwo.message).toContain('Ana Silva on DEADBUS-1');
      expect(closeTwo.message).toContain('Ben Sato on DEADBUS-2');
    }

    // Opening an unlocked switch still succeeds and preserves CB-UPS-IN as LOCKED.
    const cbF1 = beforeSite.data.devices.find((d) => d.id === 'CB-F1')!;
    const openOther = await toggleDevice(siteDeps, jobAPlanner, {
      deviceId: 'CB-F1',
      nextState: 'open',
      version: cbF1.version,
    });
    expect(openOther.ok).toBe(true);
    if (openOther.ok) {
      expect(openOther.data.walk.deviceStates['CB-UPS-IN']).toBe('LOCKED');
      expect(openOther.data.activeLocks).toHaveLength(2);
    }

    // Reload site version before saveSite checks.
    const currentSite = await getSite(siteDeps, jobAPlanner);
    expect(currentSite.ok).toBe(true);
    if (!currentSite.ok) return;
    const siteVersion = currentSite.data.site!.version;
    const baseDevices = currentSite.data.devices.map((d) => ({
      id: d.id,
      type: d.type,
      name: d.name,
      x: d.x,
      y: d.y,
      normalState: d.normalState,
      state: d.state,
      canSelfClose: d.canSelfClose,
    }));
    const baseLinks = currentSite.data.links;

    // saveSite (editor): refuse deleting locked device without bumping version.
    const delRes = await saveSite(siteDeps, jobAPlanner, {
      name: currentSite.data.site!.name,
      version: siteVersion,
      devices: baseDevices.filter((d) => d.id !== 'CB-UPS-IN'),
      links: baseLinks.filter(
        (l) => l.from !== 'CB-UPS-IN' && l.to !== 'CB-UPS-IN',
      ),
      source: 'editor',
    });
    expect(delRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!delRes.ok) {
      expect(delRes.message).toContain('Cannot delete');
      expect(delRes.message).toContain('Ana Silva on DEADBUS-1');
      expect(delRes.message).toContain('Ben Sato on DEADBUS-2');
    }
    expect(Number(db.tables.sites[0]!.version)).toBe(siteVersion);

    // saveSite (csv_import): refuse closing locked device without bumping version.
    const csvCloseRes = await saveSite(siteDeps, jobAPlanner, {
      name: currentSite.data.site!.name,
      version: siteVersion,
      devices: baseDevices.map((d) =>
        d.id === 'CB-UPS-IN' ? { ...d, state: 'closed' as const } : d,
      ),
      links: baseLinks,
      source: 'csv_import',
    });
    expect(csvCloseRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!csvCloseRes.ok) {
      expect(csvCloseRes.message).toContain('Cannot close');
      expect(csvCloseRes.message).toContain('DEADBUS-1');
    }
    expect(Number(db.tables.sites[0]!.version)).toBe(siteVersion);

    // saveSite: refuse retyping locked switch to a non-switch.
    const retypeRes = await saveSite(siteDeps, jobAPlanner, {
      name: currentSite.data.site!.name,
      version: siteVersion,
      devices: baseDevices.map((d) =>
        d.id === 'CB-UPS-IN' ? { ...d, type: 'bus' as const } : d,
      ),
      links: baseLinks,
      source: 'editor',
    });
    expect(retypeRes).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!retypeRes.ok) {
      expect(retypeRes.message).toContain('non-switch');
      expect(retypeRes.message).toContain('Ana Silva');
    }
    expect(Number(db.tables.sites[0]!.version)).toBe(siteVersion);

    // saveSite: succeeds when the locked device stays open and a switch.
    const safeSave = await saveSite(siteDeps, jobAPlanner, {
      name: currentSite.data.site!.name,
      version: siteVersion,
      devices: baseDevices,
      links: baseLinks,
      source: 'editor',
    });
    expect(safeSave.ok).toBe(true);
    if (safeSave.ok) {
      expect(safeSave.data.walk.deviceStates['CB-UPS-IN']).toBe('LOCKED');
    }

    // Once both locks are removed, closing CB-UPS-IN succeeds.
    for (const [who, issueId, key] of [
      ['acc-crew', '10001', 'DEADBUS-1'],
      ['acc-ben', '10002', 'DEADBUS-2'],
    ] as const) {
      const lockRow = db.tables.locks.find(
        (row) => row.account_id === who && (row.removed_at ?? null) === null,
      )!;
      expect(
        await removeLock(jobDeps, makeCaller(who, issueId, key), {
          lockId: String(lockRow.id),
          version: jobVersion(issueId),
        }),
      ).toMatchObject({ ok: true });
    }

    const unlockedSite = await getSite(siteDeps, jobAPlanner);
    expect(unlockedSite.ok).toBe(true);
    if (!unlockedSite.ok) return;
    const unlockedBreaker = unlockedSite.data.devices.find(
      (d) => d.id === 'CB-UPS-IN',
    )!;
    const closedAfterUnlock = await toggleDevice(siteDeps, jobAPlanner, {
      deviceId: 'CB-UPS-IN',
      nextState: 'closed',
      version: unlockedBreaker.version,
    });
    expect(closedAfterUnlock.ok).toBe(true);
  });

  it('reuses existing locked cut points when planning an overlapping second job on the hospital seed', async () => {
    const { db, jobDeps, openSwitches, jobVersion } = await setupMultiJob();
    const jobAPlanner = makeCaller('acc-planner', '10001', 'DEADBUS-1');
    const jobACrew = makeCaller('acc-crew', '10001', 'DEADBUS-1');
    const jobBPlanner = makeCaller('acc-planner', '10002', 'DEADBUS-2');

    // Job A isolates DS-F3, which requires cut point CB-F3.
    await getJob(jobDeps, jobAPlanner);
    const setA = await setZone(jobDeps, jobAPlanner, {
      deviceIds: ['DS-F3'],
      version: jobVersion('10001'),
    });
    expect(setA.ok).toBe(true);
    if (!setA.ok) return;
    expect(setA.data.job!.plan!.cutPoints.map((p) => p.deviceId)).toEqual(['CB-F3']);

    // Open and lock CB-F3 for Job A.
    openSwitches(['CB-F3']);
    expect(
      await applyLock(jobDeps, jobACrew, {
        deviceId: 'CB-F3',
        version: jobVersion('10001'),
      }),
    ).toMatchObject({ ok: true });

    // Read-only planIsolationForCaller for BAY-3 reuses CB-F3 instead of picking DS-F3.
    const preview = await planIsolationForCaller(
      { db, checkPermissions: async () => PLANNER_PERMS },
      jobBPlanner,
      { zoneDeviceIds: ['BAY-3'] },
    );
    expect(preview.ok).toBe(true);
    if (preview.ok) {
      expect(preview.data.plan.cutPoints.map((p) => p.deviceId)).toEqual(['CB-F3']);
      expect(preview.data.plan.alreadyLocked).toEqual(['CB-F3']);
    }

    // Saving Job B on BAY-3 reuses CB-F3, marks it alreadyLocked, and emits Lock open.
    await getJob(jobDeps, jobBPlanner);
    const setB = await setZone(jobDeps, jobBPlanner, {
      deviceIds: ['BAY-3'],
      version: jobVersion('10002'),
    });
    expect(setB.ok).toBe(true);
    if (!setB.ok) return;

    const planB = setB.data.job!.plan!;
    expect(planB.cutPoints.map((p) => p.deviceId)).toEqual(['CB-F3']);
    expect(planB.alreadyLocked).toEqual(['CB-F3']);
    expect(planB.switchingSteps.some((step) => step.kind === 'open')).toBe(false);
    expect(planB.switchingSteps[0]).toMatchObject({
      kind: 'lock',
      deviceIds: ['CB-F3'],
      text: 'Lock open Feeder 3 Breaker CB-F3',
    });
    expect(setB.data.readiness!.cutPoints[0]).toMatchObject({
      deviceId: 'CB-F3',
      state: 'LOCKED',
      lockedBy: [],
    });
    expect(setB.data.readiness!.steps[0]).toMatchObject({
      state: 'next',
      label: 'Locked by other job',
      energy: 'LOCKED',
    });

    // When Job A later unlocks CB-F3, Job B's plan stays current (planCurrent: true).
    const lockAId = String(db.tables.locks[0]!.id);
    expect(
      await removeLock(jobDeps, jobACrew, {
        lockId: lockAId,
        version: jobVersion('10001'),
      }),
    ).toMatchObject({ ok: true });

    const reloadedB = await getJob(jobDeps, jobBPlanner);
    expect(reloadedB.ok).toBe(true);
    if (!reloadedB.ok) return;
    expect(reloadedB.data.readiness!.planCurrent).toBe(true);
  });

  it('keeps Rovo actions and workflow gate in exact parity with cross-job locks', async () => {
    const { db, jobDeps, openSwitches, jobVersion, lookupIssues } =
      await setupMultiJob();
    const jobAPlanner = makeCaller('acc-planner', '10001', 'DEADBUS-1');
    const jobACrew = makeCaller('acc-crew', '10001', 'DEADBUS-1');
    const jobBPlanner = makeCaller('acc-planner', '10002', 'DEADBUS-2');

    await getJob(jobDeps, jobAPlanner);
    await setZone(jobDeps, jobAPlanner, {
      deviceIds: ['CB-F3'],
      version: jobVersion('10001'),
    });
    await getJob(jobDeps, jobBPlanner);
    await setZone(jobDeps, jobBPlanner, {
      deviceIds: ['UPS-1'],
      version: jobVersion('10002'),
    });
    openSwitches(['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1', 'CB-UPS-OUT']);
    await applyLock(jobDeps, jobACrew, {
      deviceId: 'CB-UPS-IN',
      version: jobVersion('10001'),
    });

    const panelRes = await getJob(jobDeps, jobBPlanner);
    expect(panelRes.ok).toBe(true);
    if (!panelRes.ok) return;
    const panel = withIsolationGate(panelRes.data);

    const actionDeps: ActionDeps = {
      db,
      readIssueAsUser: async () => ({
        issueId: '10002',
        issueKey: 'DEADBUS-2',
        projectId: 'proj-1',
        projectKey: 'DEADBUS',
        title: 'Theatre UPS service',
      }),
      fetchIssuePermissions: async () => PLANNER_PERMS,
      lookupNames: async () => NAMES,
      lookupIssues,
    };
    const payload = { issueKey: 'DEADBUS-2' };
    const ctx = { principal: { accountId: 'acc-planner' } };

    const [dead, live, planRes, gate] = await Promise.all([
      runIsDead(actionDeps, payload, ctx),
      runWhyLive(actionDeps, payload, ctx),
      runPlan(actionDeps, payload, ctx),
      checkGate(
        {
          db,
          readIssue: async () => ({
            projectId: 'proj-1',
            status: 'Isolating',
            summary: 'Theatre UPS service',
          }),
          lookupNames: async () => NAMES,
        },
        { issueId: '10002', gate: 'isolation' },
      ),
    ]);

    expect(dead.ok).toBe(true);
    if (dead.ok) {
      expect(dead.pass).toBe(false);
      expect(dead.pass).toBe(gate.pass);
      expect(dead.reasons).toEqual(panel.isolationGate!.reasons);
    }

    expect(live.ok).toBe(true);
    if (live.ok) {
      expect(live.primaryReason).toEqual(panel.readiness!.live);
    }

    expect(planRes.ok).toBe(true);
    if (planRes.ok) {
      const cbUpsIn = planRes.cutPoints.find((p) => p.deviceId === 'CB-UPS-IN');
      expect(cbUpsIn).toEqual({
        deviceId: 'CB-UPS-IN',
        name: 'UPS Input Breaker CB-UPS-IN',
        state: 'LOCKED',
        open: true,
        lockedBy: [],
      });
      expect(planRes.summary).toContain('locked by another work order');
    }
  });

  it('formats orphaned and former-user locks cleanly in refusal messages', () => {
    const message = formatLockedDeviceRefusal(
      'delete',
      'UPS Input Breaker CB-UPS-IN',
      [
        {
          lockId: 'lock-1',
          jobId: 'job-99',
          jobVersion: 1,
          issueId: '10099',
          issueKey: null,
          issueSummary: null,
          deviceId: 'CB-UPS-IN',
          accountId: 'acc-removed',
          appliedAt: '2026-12-16T10:00:00.000Z',
          orphaned: true,
        },
      ],
      {},
    );
    expect(message).toBe(
      'Cannot delete UPS Input Breaker CB-UPS-IN while it is locked by Former user on a deleted work item (orphaned). Remove the lock first.',
    );

    const grouped = formatLockedDeviceRefusal(
      'close',
      'UPS Input Breaker CB-UPS-IN',
      [
        {
          lockId: 'lock-1',
          jobId: 'job-98',
          jobVersion: 1,
          issueId: '10098',
          issueKey: null,
          issueSummary: null,
          deviceId: 'CB-UPS-IN',
          accountId: 'acc-crew',
          appliedAt: '2026-12-16T10:00:00.000Z',
          orphaned: true,
        },
        {
          lockId: 'lock-2',
          jobId: 'job-99',
          jobVersion: 1,
          issueId: '10099',
          issueKey: null,
          issueSummary: null,
          deviceId: 'CB-UPS-IN',
          accountId: 'acc-crew',
          appliedAt: '2026-12-16T10:01:00.000Z',
          orphaned: true,
        },
        {
          lockId: 'lock-3',
          jobId: 'job-1',
          jobVersion: 1,
          issueId: '10001',
          issueKey: 'DEADBUS-1',
          issueSummary: 'Bay 3 breaker replacement',
          deviceId: 'CB-UPS-IN',
          accountId: 'acc-crew',
          appliedAt: '2026-12-16T10:02:00.000Z',
          orphaned: false,
        },
      ],
      NAMES,
    );
    expect(grouped).toBe(
      'Cannot close UPS Input Breaker CB-UPS-IN while it is locked by Ana Silva on 2 deleted work items (orphaned) and Ana Silva on DEADBUS-1. Remove the locks first.',
    );
  });
});
