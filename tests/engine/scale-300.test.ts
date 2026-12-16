import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { describe, expect, it } from 'vitest';
import {
  buildGraph,
  checkIsolation,
  DEVICE_TYPES,
  planIsolation,
  planPartialRestore,
  verifyPartialRestore,
  walkNetwork,
  type IsolationPlan,
  type Network,
} from '../../src/engine';
import {
  findDeviceOverlaps,
  findLineDeviceIntersections,
  layoutNetwork,
} from '../../src/engine/layout';
import { parseNetworkCsv } from '../../src/shared/csv';
import { evaluateJob, planFingerprint } from '../../src/shared/readiness';
import type { JobRecord, SiteDevice, SiteLink } from '../../src/shared/types';
import { judgeIsolation, judgeRestore } from '../../src/services/gate';
import { createBlankSite, saveSite } from '../../src/services/sites';
import { FakeSql } from '../services/fakeSql';

const FIXTURE_PATH = resolve(process.cwd(), 'tests/fixtures/network-300.csv');

function load300Csv(): string {
  return readFileSync(FIXTURE_PATH, 'utf8');
}

function measure<T>(fn: () => T): { value: T; ms: number } {
  const start = performance.now();
  const value = fn();
  return { value, ms: performance.now() - start };
}

describe('300-device plant scale fixture and timing', () => {
  it('parses tests/fixtures/network-300.csv with exactly 300 devices, valid links and full device-type coverage', () => {
    const rawCsv = load300Csv();
    const { value: parsed, ms: parseMs } = measure(() => parseNetworkCsv(rawCsv));
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.devices).toHaveLength(300);
    expect(parsed.links).toHaveLength(310);

    const presentTypes = new Set(parsed.devices.map((d) => d.type));
    for (const type of DEVICE_TYPES) {
      expect(presentTypes.has(type), `missing device type ${type}`).toBe(true);
    }

    // Confirm the 300-device plant is a single connected network.
    const graph = buildGraph({ devices: parsed.devices, links: parsed.links });
    const visited = new Set<string>();
    const queue = [parsed.devices[0]!.id];
    visited.add(queue[0]!);
    while (queue.length > 0) {
      const id = queue.shift()!;
      for (const neighborId of graph.adjacency.get(id) ?? []) {
        if (!visited.has(neighborId)) {
          visited.add(neighborId);
          queue.push(neighborId);
        }
      }
    }
    expect(visited.size).toBe(300);
    console.info(`[scale-300] CSV parse: ${parseMs.toFixed(1)} ms`);
  });

  it('lays out, recolours, plans, partial-restores and evaluates gates quickly on 300 devices', () => {
    const rawCsv = load300Csv();
    const parsed = parseNetworkCsv(rawCsv);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const network: Network = { devices: parsed.devices, links: parsed.links };

    // 1. Auto-layout + orthogonal cable routing
    const { value: laidOut, ms: layoutMs } = measure(() => layoutNetwork(network));
    expect(laidOut.devices).toHaveLength(300);
    expect(laidOut.routes).toHaveLength(310);
    expect(findDeviceOverlaps(laidOut.devices, laidOut.busGeometries, 0)).toEqual([]);
    expect(
      findLineDeviceIntersections(
        laidOut.devices,
        laidOut.links,
        laidOut.routes,
        laidOut.busGeometries,
      ),
    ).toEqual([]);

    // 2. Recolour (walkNetwork) baseline and with locked switches
    const { value: walkBase, ms: walkMs } = measure(() => walkNetwork(network));
    expect(walkBase.deviceStates['F-01C']).toBe('LIVE');
    expect(walkBase.deviceStates['BUS-B05']).toBe('LIVE');
    expect(walkBase.deviceStates['TIE-01']).toBe('OPEN');
    expect(walkBase.deviceStates['TIE-S01']).toBe('OPEN');

    // 3. Plan isolation across multiple representative zones
    const zones: Array<{ label: string; deviceIds: string[] }> = [
      { label: 'ringed-feeder-F-01C', deviceIds: ['F-01C'] },
      { label: 'main-bus-BUS-B05', deviceIds: ['BUS-B05'] },
      { label: 'ups-UPS-07', deviceIds: ['UPS-07'] },
      { label: 'multi-device-bay', deviceIds: ['CB-F03C', 'DS-F03C', 'F-03C'] },
      { label: 'capacitor-CAP-10', deviceIds: ['CAP-10'] },
    ];

    const planTimings: Record<string, number> = {};
    const plans: Record<string, IsolationPlan> = {};
    const graph = buildGraph(network);

    for (const z of zones) {
      const { value: result, ms } = measure(() =>
        planIsolation(network, { deviceIds: z.deviceIds }, { lockedDeviceIds: [] }),
      );
      expect(result.ok, `zone ${z.label} must be feasible`).toBe(true);
      if (!result.ok) continue;
      planTimings[z.label] = ms;
      plans[z.label] = result;

      // Self-check worst-case isolation for every planned zone
      const verify = checkIsolation({
        graph,
        zone: result.zone,
        lockedDeviceIds: new Set<string>(),
        openAndLockIds: new Set(result.cutPoints.map((c) => c.deviceId)),
      });
      expect(verify.zoneReached).toBe(false);
    }

    // Ringed feeder F-01C must cut both feed sides (CB-F01C and CB-RG01 or CB-F01D)
    expect(plans['ringed-feeder-F-01C']!.cutPoints.length).toBe(2);
    // Main bus BUS-B05 cuts ATS-05, CB-UI05, DS-SOL05, TIE-05, TIE-S05 (5 points)
    expect(plans['main-bus-BUS-B05']!.cutPoints.length).toBe(5);
    // UPS-07 requires mandatory input/output breakers plus a discharge step
    expect(plans['ups-UPS-07']!.cutPoints.map((c) => c.deviceId)).toEqual([
      'CB-UI07',
      'CB-UO07',
    ]);
    expect(plans['ups-UPS-07']!.dischargeDeviceIds).toEqual(['UPS-07']);

    // 4. Partial restore across two overlapping jobs on BUS-B05 & UPS-05
    const ups05PlanRes = planIsolation(
      network,
      { deviceIds: ['UPS-05'] },
      { lockedDeviceIds: [] },
    );
    expect(ups05PlanRes.ok).toBe(true);
    if (!ups05PlanRes.ok) return;
    const busB05Plan = plans['main-bus-BUS-B05']!;

    const peerJobs = [
      {
        jobId: 'job-ups05',
        label: 'SCALE-2',
        zone: ups05PlanRes.zone,
        cutPointIds: ups05PlanRes.cutPoints.map((c) => c.deviceId),
        lockedDeviceIds: ['CB-UI05', 'CB-UO05'],
      },
    ];
    const { value: partialRestore, ms: partialRestoreMs } = measure(() =>
      planPartialRestore({
        network,
        restoreSteps: busB05Plan.restoreSteps,
        peerJobs,
      }),
    );
    expect(partialRestore.heldOpen.map((h) => h.deviceId)).toContain('CB-UI05');
    const check = verifyPartialRestore(network, partialRestore, peerJobs);
    expect(check.safe).toBe(true);

    // 5. Readiness + isolation gate + restore gate evaluation on 300-device site
    const siteDevices: SiteDevice[] = laidOut.devices.map((d) => ({
      ...d,
      normalState: d.normalState ?? d.state,
      canSelfClose: d.canSelfClose ?? false,
      version: 1,
      state: busB05Plan.cutPoints.some((c) => c.deviceId === d.id) ? 'open' : d.state,
    }));
    const siteLinks: SiteLink[] = laidOut.links.map((l) => ({ ...l }));
    const jobZone = {
      deviceIds: busB05Plan.zone.deviceIds,
      linkIds: busB05Plan.zone.linkIds,
      savedAt: '2026-12-16T11:50:00.000Z',
      savedBy: 'acc-planner',
    };
    const job: JobRecord = {
      id: 'job-scale-1',
      siteId: 'site-scale',
      issueId: '10001',
      zone: jobZone,
      plan: busB05Plan,
      planHash: planFingerprint(busB05Plan.zone.deviceIds, siteDevices, siteLinks),
      crew: [{ accountId: 'acc-planner', joinedAt: '2026-12-16T11:51:00.000Z' }],
      version: 2,
    };
    const locks = busB05Plan.cutPoints.map((cp, idx) => ({
      id: `lock-${idx}`,
      jobId: job.id,
      deviceId: cp.deviceId,
      accountId: 'acc-planner',
      appliedAt: '2026-12-16T11:52:00.000Z',
      removedAt: null,
      removedBy: null,
      removalReason: null,
    }));
    const tests = [
      {
        id: 'test-1',
        jobId: job.id,
        accountId: 'acc-planner',
        location: 'BUS-B05',
        result: 'dead' as const,
        recordedAt: '2026-12-16T11:55:00.000Z',
      },
    ];
    const grounds = busB05Plan.groundLocations.map((location, idx) => ({
      id: `ground-${idx}`,
      jobId: job.id,
      location,
      appliedBy: 'acc-planner',
      appliedAt: '2026-12-16T11:56:00.000Z',
      removedAt: null,
      removedBy: null,
    }));
    const people = { 'acc-planner': 'Alex Planner' };

    const { value: status, ms: evaluateMs } = measure(() =>
      evaluateJob({
        devices: siteDevices,
        links: siteLinks,
        zone: jobZone,
        plan: busB05Plan,
        planCurrent: true,
        crew: job.crew,
        locks,
        siteLocks: locks,
        peerJobs,
        tests,
        grounds,
        siteEvents: [],
        people,
      }),
    );
    expect(status.readiness.missing).toEqual([]);
    expect(status.readiness.ready).toBe(true);

    const { value: isoVerdict, ms: isoGateMs } = measure(() =>
      judgeIsolation({
        devices: siteDevices,
        job,
        locks,
        grounds,
        readiness: status.readiness,
        people,
      }),
    );
    expect(isoVerdict.ready).toBe(true);

    const { value: restoreVerdict, ms: restoreGateMs } = measure(() =>
      judgeRestore(
        { devices: siteDevices, locks: [], grounds: [], people },
        'Work complete',
      ),
    );
    expect(restoreVerdict.ready).toBe(true);

    console.info(
      `[scale-300] timings: layout=${layoutMs.toFixed(1)} ms | walk=${walkMs.toFixed(1)} ms | ` +
        `plans=${Object.entries(planTimings)
          .map(([k, v]) => `${k}:${v.toFixed(1)}ms`)
          .join(', ')} | ` +
        `partialRestore=${partialRestoreMs.toFixed(1)} ms | evaluateJob=${evaluateMs.toFixed(1)} ms | ` +
        `judgeIsolation=${isoGateMs.toFixed(1)} ms | judgeRestore=${restoreGateMs.toFixed(1)} ms`,
    );

    // Sanity bounds well inside Forge limits (UI resolver 25 s, validator 55 s)
    expect(layoutMs).toBeLessThan(5_000);
    expect(walkMs).toBeLessThan(1_000);
    for (const ms of Object.values(planTimings)) {
      expect(ms).toBeLessThan(2_000);
    }
    expect(evaluateMs).toBeLessThan(1_000);
  });

  it('batches SQL device and link inserts when saving the 300-device network via saveSite', async () => {
    const parsed = parseNetworkCsv(load300Csv());
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const laidOut = layoutNetwork({
      devices: parsed.devices,
      links: parsed.links,
    });

    const db = new FakeSql();
    const caller = {
      accountId: 'acc-planner',
      projectId: 'proj-scale',
      projectKey: 'SCALE',
    };
    const deps = {
      db,
      checkPermissions: async () => ({
        browseProjects: true,
        editIssues: true,
        administerProjects: true,
      }),
      now: () => '2026-12-16T12:00:00.000Z',
    };

    const created = await createBlankSite(deps, caller);
    expect(created.ok).toBe(true);
    if (!created.ok || !created.data.site) return;

    const historyBefore = db.history.length;
    const saved = await saveSite(deps, caller, {
      name: '300-Device Plant',
      version: created.data.site.version,
      source: 'csv_import',
      devices: laidOut.devices.map((d) => ({
        id: d.id,
        type: d.type,
        name: d.name,
        x: d.x,
        y: d.y,
        normalState: d.normalState,
        state: d.state,
        canSelfClose: d.canSelfClose,
      })),
      links: laidOut.links.map((l) => ({
        id: l.id,
        from: l.from,
        to: l.to,
        kind: l.kind,
      })),
    });

    expect(saved.ok).toBe(true);
    if (!saved.ok) return;
    expect(saved.data.devices).toHaveLength(300);
    expect(saved.data.links).toHaveLength(310);

    const saveStatements = db.history.slice(historyBefore);
    const deviceInserts = saveStatements.filter((sql) =>
      sql.startsWith('INSERT IGNORE INTO devices'),
    );
    const linkInserts = saveStatements.filter((sql) =>
      sql.startsWith('INSERT IGNORE INTO links'),
    );
    expect(deviceInserts).toHaveLength(6); // 300 / 50
    expect(linkInserts).toHaveLength(4); // ceil(310 / 100)
    for (const sql of deviceInserts) {
      expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(500);
    }
    for (const sql of linkInserts) {
      expect((sql.match(/\?/g) ?? []).length).toBeLessThanOrEqual(500);
    }
  });
});
