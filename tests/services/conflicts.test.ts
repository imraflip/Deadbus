import { describe, expect, it } from 'vitest';
import { getJob, setZone } from '../../src/services/jobs';
import { applyLock, joinCrew, leaveCrew, removeLock } from '../../src/services/locks';
import { generateClearanceSheet, type SheetServiceDeps } from '../../src/services/sheet';
import {
  removeSiteLock,
  saveSite,
  toggleDevice,
  type SiteServiceDeps,
} from '../../src/services/sites';
import { applyGround, recordTest, removeGround } from '../../src/services/tests';
import { caller, setup } from './jobHarness';

const CONFLICT_TEXT =
  'Someone else saved this a moment ago. Reload to see their changes.';

const ALL_ACCESS = {
  administerProjects: true,
  editIssues: true,
  browseProjects: true,
};

function jsonResponse(status: number, body: unknown) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

async function setupWithZone() {
  const { db, deps } = await setup();
  let tick = 0;
  const now = () =>
    new Date(Date.UTC(2026, 11, 16, 10, ++tick)).toISOString();
  const timedDeps = { ...deps, now };
  const siteDeps: SiteServiceDeps = {
    db,
    now,
    checkPermissions: async () => ALL_ACCESS,
    lookupNames: deps.lookupNames,
  };

  await getJob(timedDeps, caller('acc-planner'));
  const setRes = await setZone(timedDeps, caller('acc-planner'), {
    deviceIds: ['UPS-1'],
    version: Number(db.tables.jobs[0]!.version),
  });
  if (!setRes.ok) throw new Error(setRes.message);

  // Open CB-UPS-IN and CB-UPS-OUT so locks and tests can proceed.
  for (const deviceId of ['CB-UPS-IN', 'CB-UPS-OUT']) {
    const dev = db.tables.devices.find((item) => item.id === deviceId)!;
    const toggleRes = await toggleDevice(siteDeps, caller('acc-planner'), {
      deviceId,
      nextState: 'open',
      version: Number(dev.version),
    });
    if (!toggleRes.ok) throw new Error(toggleRes.message);
  }

  return { db, deps: timedDeps, siteDeps };
}

describe('optimistic concurrency CONFLICT on every write path (G4)', () => {
  it('saveSite (editor) returns CONFLICT on stale site version without overwriting', async () => {
    const { db, siteDeps } = await setupWithZone();
    const staleVersion = Number(db.tables.sites[0]!.version);
    // Simulate another Planner saving first.
    db.tables.sites[0]!.version = staleVersion + 1;
    const before = structuredClone(db.tables);

    const res = await saveSite(siteDeps, caller('acc-planner'), {
      name: 'Overwritten Name',
      version: staleVersion,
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

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('saveSite (csv_import) returns CONFLICT on stale site version without overwriting', async () => {
    const { db, siteDeps } = await setupWithZone();
    const staleVersion = Number(db.tables.sites[0]!.version);
    db.tables.sites[0]!.version = staleVersion + 1;
    const before = structuredClone(db.tables);

    const res = await saveSite(siteDeps, caller('acc-planner'), {
      name: 'CSV Imported Name',
      version: staleVersion,
      source: 'csv_import',
      devices: [
        {
          id: 'BUS-NEW',
          type: 'bus',
          name: 'New Bus',
          x: 64,
          y: 64,
          normalState: 'closed',
          state: 'closed',
          canSelfClose: false,
        },
      ],
      links: [],
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('toggleDevice returns CONFLICT on stale device version without overwriting', async () => {
    const { db, siteDeps } = await setupWithZone();
    const device = db.tables.devices.find((d) => d.id === 'CB-F1')!;
    const staleVersion = Number(device.version);
    // Simulate another Planner toggling first.
    const first = await toggleDevice(siteDeps, caller('acc-planner'), {
      deviceId: 'CB-F1',
      nextState: 'open',
      version: staleVersion,
    });
    expect(first.ok).toBe(true);
    const before = structuredClone(db.tables);

    const stale = await toggleDevice(siteDeps, caller('acc-planner'), {
      deviceId: 'CB-F1',
      nextState: 'closed',
      version: staleVersion,
    });

    expect(stale).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('setZone returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-crew'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await setZone(deps, caller('acc-planner'), {
      deviceIds: ['CB-F3'],
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('joinCrew returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-ben'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await joinCrew(deps, caller('acc-crew'), {
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('leaveCrew returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    await joinCrew(deps, caller('acc-crew'), {
      version: Number(db.tables.jobs[0]!.version),
    });
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-ben'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await leaveCrew(deps, caller('acc-crew'), {
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('applyLock returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-ben'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('removeLock returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    const lockId = String(db.tables.locks[0]!.id);
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-ben'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await removeLock(deps, caller('acc-crew'), {
      lockId,
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('removeSiteLock returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps, siteDeps } = await setupWithZone();
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    const lockId = String(db.tables.locks[0]!.id);
    const staleVersion = Number(db.tables.jobs[0]!.version);
    // Simulate concurrent job bump before Planner submits orphaned lock removal.
    db.tables.jobs[0]!.version = staleVersion + 1;
    const before = structuredClone(db.tables);

    const res = await removeSiteLock(
      {
        ...siteDeps,
        lookupIssues: async () => ({
          '10001': {
            issueId: '10001',
            key: null,
            summary: null,
            status: null,
            statusCategoryKey: null,
            orphaned: true,
          },
        }),
      },
      caller('acc-planner'),
      {
        lockId,
        version: staleVersion,
        reason: 'Work item was deleted in Jira',
      },
    );

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('recordTest returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-OUT',
      version: Number(db.tables.jobs[0]!.version),
    });
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-ben'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await recordTest(deps, caller('acc-crew'), {
      location: 'UPS-1',
      result: 'dead',
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('applyGround returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-OUT',
      version: Number(db.tables.jobs[0]!.version),
    });
    await recordTest(deps, caller('acc-crew'), {
      location: 'UPS-1',
      result: 'dead',
      version: Number(db.tables.jobs[0]!.version),
    });
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-ben'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await applyGround(deps, caller('acc-crew'), {
      location: 'UPS-1',
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('removeGround returns CONFLICT on stale job version without overwriting', async () => {
    const { db, deps } = await setupWithZone();
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-OUT',
      version: Number(db.tables.jobs[0]!.version),
    });
    await recordTest(deps, caller('acc-crew'), {
      location: 'UPS-1',
      result: 'dead',
      version: Number(db.tables.jobs[0]!.version),
    });
    await applyGround(deps, caller('acc-crew'), {
      location: 'UPS-1',
      version: Number(db.tables.jobs[0]!.version),
    });
    const groundId = String(db.tables.grounds[0]!.id);
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-ben'), { version: staleVersion });
    const before = structuredClone(db.tables);

    const res = await removeGround(deps, caller('acc-crew'), {
      groundId,
      version: staleVersion,
    });

    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables).toEqual(before);
  });

  it('generateClearanceSheet returns CONFLICT on stale job version before calling Confluence and on mid-flight bump', async () => {
    const { db, deps } = await setupWithZone();
    const staleVersion = Number(db.tables.jobs[0]!.version);
    await joinCrew(deps, caller('acc-crew'), { version: staleVersion });
    const beforeFastFail = structuredClone(db.tables);

    let confluenceCalls = 0;
    const sheetDepsFastFail: SheetServiceDeps = {
      ...deps,
      fetchIssueSummary: async () => 'Theatre UPS service',
      requestConfluence: async () => {
        confluenceCalls += 1;
        return jsonResponse(200, {});
      },
    };

    const fastFail = await generateClearanceSheet(
      sheetDepsFastFail,
      caller('acc-planner'),
      { spaceId: '10', version: staleVersion },
    );
    expect(fastFail).toEqual({
      ok: false,
      code: 'CONFLICT',
      message: CONFLICT_TEXT,
    });
    expect(confluenceCalls).toBe(0);
    expect(db.tables).toEqual(beforeFastFail);

    // Mid-flight race: version matches on entry, someone bumps jobs.version while Confluence responds.
    const currentVersion = Number(db.tables.jobs[0]!.version);
    const sheetDepsRace: SheetServiceDeps = {
      ...deps,
      fetchIssueSummary: async () => 'Theatre UPS service',
      requestConfluence: async (path, init) => {
        const method = init?.method ?? 'GET';
        if (method === 'GET' && path.value === '/wiki/api/v2/spaces/10') {
          return jsonResponse(200, {
            id: '10',
            key: 'OPS',
            name: 'Electrical Ops',
            _links: { base: 'https://demo.atlassian.net/wiki' },
          });
        }
        if (method === 'GET' && path.value.startsWith('/wiki/api/v2/spaces/10/pages')) {
          return jsonResponse(200, { results: [] });
        }
        // Bump jobs.version right as Confluence finishes creating the page.
        db.tables.jobs[0]!.version = currentVersion + 1;
        return jsonResponse(200, {
          id: '501',
          spaceId: '10',
          title: 'Clearance sheet: PLAT-1 Theatre UPS service',
          version: { number: 1 },
          _links: {
            base: 'https://demo.atlassian.net/wiki',
            webui: '/spaces/OPS/pages/501/Sheet',
          },
        });
      },
    };

    const eventsBeforeRace = db.tables.events.length;
    const race = await generateClearanceSheet(
      sheetDepsRace,
      caller('acc-planner'),
      { spaceId: '10', version: currentVersion },
    );
    expect(race).toEqual({
      ok: false,
      code: 'CONFLICT',
      message: CONFLICT_TEXT,
    });
    // Must not append clearance_sheet_saved when the version check fails.
    expect(db.tables.events.length).toBe(eventsBeforeRace);
  });
});
