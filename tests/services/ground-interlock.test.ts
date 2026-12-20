import { describe, expect, it } from 'vitest';
import type { SqlParam } from '../../src/db/client';
import { getJob, setZone, type JobServiceDeps } from '../../src/services/jobs';
import { applyLock, removeLock } from '../../src/services/locks';
import { saveSite, toggleDevice, type SiteServiceDeps } from '../../src/services/sites';
import { applyGround, recordTest, removeGround } from '../../src/services/tests';
import type { FakeSql } from './fakeSql';
import { caller, setup } from './jobHarness';

const ALL_ACCESS = { administerProjects: true, editIssues: true, browseProjects: true };
const CONFLICT_TEXT = 'Someone else saved this a moment ago. Reload to see their changes.';

/** UPS-1 isolated by the crew, tested dead and grounded. */
async function grounded() {
  const { db, deps } = await setup();
  let tick = 0;
  const now = () => new Date(Date.UTC(2026, 11, 16, 10, ++tick)).toISOString();
  const jobDeps: JobServiceDeps = { ...deps, now };
  const siteDeps: SiteServiceDeps = {
    db,
    now,
    checkPermissions: async () => ALL_ACCESS,
    lookupNames: deps.lookupNames,
  };
  const version = () => Number(db.tables.jobs[0]!.version);
  const must = <T,>(res: { ok: true; data: T } | { ok: false; message: string }) => {
    if (!res.ok) throw new Error(res.message);
    return res.data;
  };

  await getJob(jobDeps, caller('acc-planner'));
  const snapshot = must(
    await setZone(jobDeps, caller('acc-planner'), { deviceIds: ['UPS-1'], version: version() }),
  );
  const cuts = snapshot.job!.plan!.cutPoints.map((point) => point.deviceId);
  for (const deviceId of cuts) {
    const row = db.tables.devices.find((item) => item.id === deviceId)!;
    if (row.state !== 'open') {
      must(
        await toggleDevice(siteDeps, caller('acc-planner'), {
          deviceId,
          nextState: 'open',
          version: Number(row.version),
        }),
      );
    }
    must(await applyLock(jobDeps, caller('acc-crew'), { deviceId, version: version() }));
  }
  must(
    await recordTest(jobDeps, caller('acc-crew'), {
      location: 'UPS-1',
      result: 'dead',
      version: version(),
    }),
  );
  for (const location of snapshot.job!.plan!.groundLocations) {
    must(await applyGround(jobDeps, caller('acc-crew'), { location, version: version() }));
  }
  return { db, jobDeps, siteDeps, cuts, version };
}

function dropLocks(db: FakeSql) {
  for (const row of db.tables.locks) {
    row.removed_at = '2026-12-16T11:00:00.000Z';
    row.removed_by = String(row.account_id);
  }
}

function networkPayload(db: FakeSql, change: (devices: Record<string, unknown>[]) => void) {
  const devices = db.tables.devices.map((row) => ({
    id: row.id,
    type: row.type,
    name: row.name,
    x: row.x,
    y: row.y,
    normalState: row.normal_state,
    state: row.state,
    canSelfClose: Boolean(row.can_self_close),
  }));
  change(devices);
  const ids = new Set(devices.map((device) => device.id));
  return {
    name: String(db.tables.sites[0]!.name),
    version: Number(db.tables.sites[0]!.version),
    devices,
    links: db.tables.links
      .filter((row) => ids.has(row.from_device) && ids.has(row.to_device))
      .map((row) => ({ id: row.id, from: row.from_device, to: row.to_device, kind: 'cable' })),
  };
}

describe('grounds interlock', () => {
  it('refuses to take a lock off while grounds are on, then allows it once they are off', async () => {
    const { db, jobDeps, version } = await grounded();
    const lock = db.tables.locks[0]!;
    const refused = await removeLock(jobDeps, caller('acc-crew'), {
      lockId: lock.id,
      version: version(),
    });
    expect(refused.ok).toBe(false);
    expect(!refused.ok && refused.message).toMatch(/^Remove the grounds first\. Grounds are still on at /);
    expect(lock.removed_at ?? null).toBeNull();

    for (const ground of db.tables.grounds) {
      const res = await removeGround(jobDeps, caller('acc-crew'), {
        groundId: ground.id,
        version: version(),
      });
      expect(res.ok).toBe(true);
    }
    const allowed = await removeLock(jobDeps, caller('acc-crew'), {
      lockId: lock.id,
      version: version(),
    });
    expect(allowed.ok).toBe(true);
  });

  it('refuses a Planner removing someone else’s lock while grounds are on', async () => {
    const { db, jobDeps, version } = await grounded();
    const res = await removeLock(jobDeps, caller('acc-planner'), {
      lockId: db.tables.locks[0]!.id,
      reason: 'Crew went home',
      version: version(),
    });
    expect(!res.ok && res.message).toMatch(/^Remove the grounds first\./);
  });

  it('refuses closing a switch that would energize a ground', async () => {
    const { db, siteDeps, cuts } = await grounded();
    dropLocks(db);
    const row = db.tables.devices.find((item) => item.id === cuts[0])!;
    const before = structuredClone(db.tables.devices);
    const res = await toggleDevice(siteDeps, caller('acc-planner'), {
      deviceId: cuts[0],
      nextState: 'closed',
      version: Number(row.version),
    });
    expect(res.ok).toBe(false);
    expect(!res.ok && res.message).toMatch(
      /^Closing .+ would put energy onto the grounds at .*UPS-1\. Remove the grounds first, then follow the restore order\.$/,
    );
    expect(db.tables.devices).toEqual(before);
  });

  it('refuses a save or import that drops a grounded device or closes onto a ground', async () => {
    const { db, siteDeps, cuts } = await grounded();
    const dropped = await saveSite(siteDeps, caller('acc-planner'), {
      ...networkPayload(db, (devices) => {
        devices.splice(
          devices.findIndex((device) => device.id === 'UPS-1'),
          1,
        );
      }),
      source: 'csv_import',
    });
    expect(!dropped.ok && dropped.message).toMatch(
      /^Grounds are on at .*UPS-1\. Remove those grounds before this import takes the device out of the network\.$/,
    );

    dropLocks(db);
    const closed = await saveSite(
      siteDeps,
      caller('acc-planner'),
      networkPayload(db, (devices) => {
        devices.find((device) => device.id === cuts[0])!.state = 'closed';
      }),
    );
    expect(!closed.ok && closed.message).toMatch(/^This save would put energy onto the grounds at /);
    expect(db.tables.devices.some((row) => row.id === 'UPS-1')).toBe(true);
  });
});

/** Runs `hook` once, right after the first statement that matches `pattern`. */
function after(db: FakeSql, pattern: RegExp, hook: () => void | Promise<void>) {
  const execute = db.execute.bind(db);
  let fired = false;
  db.execute = async (statement: string, params: readonly SqlParam[] = []) => {
    const res = await execute(statement, params);
    if (!fired && pattern.test(statement)) {
      fired = true;
      await hook();
    }
    return res;
  };
}

describe('network save races', () => {
  it('puts the site version back when a save fails part-way', async () => {
    const { db } = await setup();
    const sitesDeps: SiteServiceDeps = { db, checkPermissions: async () => ALL_ACCESS };
    const payload = networkPayload(db, () => undefined);
    after(db, /^DELETE FROM devices/, () => {
      throw new Error('Forge SQL timed out');
    });
    const res = await saveSite(sitesDeps, caller('acc-planner'), payload);
    expect(res.ok).toBe(false);
    expect(!res.ok && res.code).toBe('INTERNAL_ERROR');
    expect(!res.ok && res.message).toMatch(/Your changes are still in the editor\. Press Save again\.$/);
    expect(!res.ok && res.ref).toBeTruthy();
    expect(Number(db.tables.sites[0]!.version)).toBe(payload.version);

    const retry = await saveSite(sitesDeps, caller('acc-planner'), payload);
    expect(retry.ok).toBe(true);
    expect(db.tables.devices).toHaveLength(payload.devices.length);
  });

  it('undoes a switch change when a network save lands at the same moment', async () => {
    const { db } = await setup();
    const sitesDeps: SiteServiceDeps = { db, checkPermissions: async () => ALL_ACCESS };
    const row = db.tables.devices.find((item) => item.id === 'CB-MAIN')!;
    const state = row.state;
    after(db, /^UPDATE devices SET state/, () => {
      db.tables.sites[0]!.version = Number(db.tables.sites[0]!.version) + 1;
    });
    const res = await toggleDevice(sitesDeps, caller('acc-planner'), {
      deviceId: 'CB-MAIN',
      nextState: state === 'open' ? 'closed' : 'open',
      version: Number(row.version),
    });
    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(row.state).toBe(state);
  });

  it('refuses a lock when the network was saved after the device was read', async () => {
    const { db, jobDeps, cuts, version } = await grounded();
    for (const ground of db.tables.grounds) {
      await removeGround(jobDeps, caller('acc-crew'), { groundId: ground.id, version: version() });
    }
    after(db, /^UPDATE jobs SET crew_json/, () => {
      db.tables.sites[0]!.version = Number(db.tables.sites[0]!.version) + 1;
    });
    const locksBefore = db.tables.locks.length;
    const res = await applyLock(jobDeps, caller('acc-ben'), { deviceId: cuts[0], version: version() });
    expect(res).toEqual({ ok: false, code: 'CONFLICT', message: CONFLICT_TEXT });
    expect(db.tables.locks).toHaveLength(locksBefore);
  });
});
