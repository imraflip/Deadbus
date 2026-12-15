import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildGraph } from '../../src/engine/graph';
import {
  checkIsolation,
  compareCutRank,
  computeZoneHops,
  findIsolationCut,
  findMandatoryCuts,
  normalizeZone,
} from '../../src/engine/mincut';
import { planIsolation } from '../../src/engine/plan';
import {
  CUT_TYPE_RANK,
  type DeviceType,
  type Network,
  type NetworkDevice,
  type NetworkLink,
  type PlanInfeasibleReason,
  type PlanStepKind,
  type SwitchState,
  type Zone,
} from '../../src/engine/types';

interface PlanGoldenStep {
  kind: PlanStepKind;
  deviceIds: string[];
  text: string;
  offLoad?: boolean;
}

interface PlanGoldenOk {
  ok: true;
  cut: string[];
  hops: Record<string, number>;
  mandatory: string[];
  alreadyLocked: string[];
  discharge: string[];
  groundLocations: string[];
  switchingSteps: PlanGoldenStep[];
  restoreSteps: PlanGoldenStep[];
}

interface PlanGoldenInfeasible {
  ok: false;
  reason: PlanInfeasibleReason;
  deviceId: string | null;
  messageNames?: string;
  path?: string[];
}

interface PlanGolden {
  name: string;
  description: string;
  networkFile?: string;
  network?: Network;
  stateOverrides?: Record<string, SwitchState>;
  zone: Zone;
  lockedDeviceIds: string[];
  expected: PlanGoldenOk | PlanGoldenInfeasible;
}

const GOLDEN_DIR = resolve(process.cwd(), 'tests/engine/golden');
const PLAN_DIR = join(GOLDEN_DIR, 'plan');

const EXPECTED_PLAN_FILES = [
  'ats-locked-open.json',
  'ats-unlocked.json',
  'capacitor-feeds-bus.json',
  'capacitor-in-zone.json',
  'continuous-generator-in-zone.json',
  'continuous-solar-in-zone.json',
  'continuous-utility-in-zone.json',
  'empty-zone.json',
  'hospital-bay3-ats-locked-open.json',
  'hospital-bay3-tie-locked.json',
  'no-valid-cut-cable.json',
  'no-valid-cut-transformer.json',
  'ring-feed-south.json',
  'solar-and-ups-bus-b.json',
  'tie-switch-closed-locked.json',
  'tie-switch-closed.json',
  'tie-switch-locked-open.json',
  'tie-switch-open-unlocked.json',
  'transformer-back-feed.json',
  'unknown-zone-cable.json',
  'unknown-zone-device.json',
  'ups-in-zone-input-locked.json',
  'ups-in-zone.json',
  'zone-cable.json',
];

function loadPlanGolden(filename: string): { golden: PlanGolden; network: Network } {
  const golden = JSON.parse(readFileSync(join(PLAN_DIR, filename), 'utf8')) as PlanGolden;
  let network: Network | undefined = golden.network;
  if (golden.networkFile) {
    const base = JSON.parse(readFileSync(join(GOLDEN_DIR, golden.networkFile), 'utf8')) as {
      network: Network;
    };
    network = base.network;
  }
  if (!network) {
    throw new Error(`${filename} has no network`);
  }
  const overrides = golden.stateOverrides ?? {};
  return {
    golden,
    network: {
      devices: network.devices.map((entry) => {
        const state = overrides[entry.id];
        return state ? { ...entry, state } : { ...entry };
      }),
      links: network.links.map((link) => ({ ...link })),
    },
  };
}

function device(
  id: string,
  type: DeviceType,
  state: SwitchState = 'closed',
  extra: Partial<NetworkDevice> = {},
): NetworkDevice {
  return { id, type, name: id, state, ...extra };
}

function cable(id: string, from: string, to: string): NetworkLink {
  return { id, from, to, kind: 'cable' };
}

describe('isolation plan golden cases', () => {
  it('contains exactly the expected plan golden files', () => {
    const files = readdirSync(PLAN_DIR)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(files).toEqual(EXPECTED_PLAN_FILES);
  });

  for (const filename of EXPECTED_PLAN_FILES) {
    it(`matches plan golden ${filename}`, () => {
      const { golden, network } = loadPlanGolden(filename);
      const result = planIsolation(network, golden.zone, {
        lockedDeviceIds: golden.lockedDeviceIds,
      });
      const expected = golden.expected;

      if (expected.ok) {
        expect(result.ok).toBe(true);
        if (!result.ok) {
          return;
        }
        expect(result.cutPoints.map((point) => point.deviceId)).toEqual(expected.cut);
        expect(
          Object.fromEntries(result.cutPoints.map((point) => [point.deviceId, point.hops])),
        ).toEqual(expected.hops);
        expect(
          result.cutPoints.filter((point) => point.mandatory).map((point) => point.deviceId),
        ).toEqual(expected.mandatory);
        expect(result.alreadyLocked).toEqual(expected.alreadyLocked);
        expect(result.dischargeDeviceIds).toEqual(expected.discharge);
        expect(result.groundLocations).toEqual(expected.groundLocations);
        expect(result.zone).toEqual(normalizeZone(golden.zone));
        expect(result.switchingSteps).toEqual(
          expected.switchingSteps.map((step, i) => ({ index: i + 1, ...step })),
        );
        expect(result.restoreSteps).toEqual(
          expected.restoreSteps.map((step, i) => ({ index: i + 1, ...step })),
        );

        const byId = new Map(network.devices.map((entry) => [entry.id, entry]));
        for (const point of result.cutPoints) {
          expect(point.name).toBe(byId.get(point.deviceId)?.name);
          expect(point.type).toBe(byId.get(point.deviceId)?.type);
          expect(['circuit_breaker', 'disconnect', 'tie_switch', 'ats']).toContain(point.type);
        }

        const check = checkIsolation({
          graph: buildGraph(network),
          zone: result.zone,
          lockedDeviceIds: new Set(golden.lockedDeviceIds),
          openAndLockIds: new Set(expected.cut),
        });
        expect(check.zoneReached).toBe(false);
        return;
      }

      expect(result.ok).toBe(false);
      if (result.ok) {
        return;
      }
      expect(result.reason).toBe(expected.reason);
      expect(result.deviceId).toBe(expected.deviceId);
      expect(result.message.length).toBeGreaterThan(0);
      expect(result).not.toHaveProperty('cutPoints');
      expect(result).not.toHaveProperty('switchingSteps');
      expect(result).not.toHaveProperty('restoreSteps');
      if (expected.messageNames) {
        expect(result.message).toContain(expected.messageNames);
      }
      if (expected.path) {
        expect(result.path?.deviceIds).toEqual(expected.path);
        expect(result.path?.sourceId).toBe(expected.deviceId);
      } else {
        expect(result.path).toBeUndefined();
      }
    });
  }
});

describe('tie-break rank among minimum cuts', () => {
  // Rank, best first: fewer hops from the zone, then type
  // (circuit_breaker < disconnect < tie_switch < ats), then lowest device id.
  it('spells out the type rank', () => {
    expect(CUT_TYPE_RANK).toEqual({
      circuit_breaker: 0,
      disconnect: 1,
      tie_switch: 2,
      ats: 3,
    });
  });

  // Hop case: UTIL - FAR - NEAR - ZONE. NEAR is 1 hop away, FAR is 2.
  function seriesNetwork(far: NetworkDevice, near: NetworkDevice): Network {
    return {
      devices: [device('UTIL', 'utility_feed'), far, near, device('ZONE', 'bus')],
      links: [cable('L1', 'UTIL', far.id), cable('L2', far.id, near.id), cable('L3', near.id, 'ZONE')],
    };
  }

  // Equal-hop case: UTIL - A - B - MID - ZONE, plus a locked-open tie LT from A to ZONE.
  // LT carries nothing, but hops ignore switch state, so A and B are both 2 hops away
  // and either one alone is a minimum cut.
  function equalHopNetwork(a: NetworkDevice, b: NetworkDevice): Network {
    return {
      devices: [
        device('UTIL', 'utility_feed'),
        a,
        b,
        device('MID', 'bus'),
        device('ZONE', 'bus'),
        device('LT', 'tie_switch', 'open'),
      ],
      links: [
        cable('L1', 'UTIL', a.id),
        cable('L2', a.id, b.id),
        cable('L3', b.id, 'MID'),
        cable('L4', 'MID', 'ZONE'),
        cable('L5', a.id, 'LT'),
        cable('L6', 'LT', 'ZONE'),
      ],
    };
  }

  const table: Array<{
    level: string;
    network: Network;
    winner: string;
    loser: string;
  }> = [
    {
      level: 'hops: a disconnect 1 hop away beats a breaker 2 hops away',
      network: seriesNetwork(
        device('CB-FAR', 'circuit_breaker'),
        device('DS-NEAR', 'disconnect'),
      ),
      winner: 'DS-NEAR',
      loser: 'CB-FAR',
    },
    {
      level: 'type at equal hops: a breaker beats a disconnect (breaker nearer the source)',
      network: equalHopNetwork(device('CB-X', 'circuit_breaker'), device('DS-X', 'disconnect')),
      winner: 'CB-X',
      loser: 'DS-X',
    },
    {
      level: 'type at equal hops: a breaker beats a disconnect (breaker nearer the zone)',
      network: equalHopNetwork(device('DS-X', 'disconnect'), device('CB-X', 'circuit_breaker')),
      winner: 'CB-X',
      loser: 'DS-X',
    },
    {
      level: 'type at equal hops: a tie beats an ATS (ATS nearer the source)',
      network: equalHopNetwork(
        device('ATS-X', 'ats', 'closed', { canSelfClose: true }),
        device('TIE-X', 'tie_switch'),
      ),
      winner: 'TIE-X',
      loser: 'ATS-X',
    },
    {
      level: 'type at equal hops: a tie beats an ATS (ATS nearer the zone)',
      network: equalHopNetwork(
        device('TIE-X', 'tie_switch'),
        device('ATS-X', 'ats', 'closed', { canSelfClose: true }),
      ),
      winner: 'TIE-X',
      loser: 'ATS-X',
    },
    {
      level: 'id at equal hops and type: CB-A beats CB-B (CB-A nearer the source)',
      network: equalHopNetwork(device('CB-A', 'circuit_breaker'), device('CB-B', 'circuit_breaker')),
      winner: 'CB-A',
      loser: 'CB-B',
    },
    {
      level: 'id at equal hops and type: CB-A beats CB-B (CB-A nearer the zone)',
      network: equalHopNetwork(device('CB-B', 'circuit_breaker'), device('CB-A', 'circuit_breaker')),
      winner: 'CB-A',
      loser: 'CB-B',
    },
  ];

  for (const row of table) {
    it(row.level, () => {
      const result = findIsolationCut(row.network, { deviceIds: ['ZONE'] }, {
        lockedDeviceIds: ['LT'],
      });
      expect(result.ok).toBe(true);
      if (!result.ok) {
        return;
      }
      expect(result.cutPoints.map((point) => point.deviceId)).toEqual([row.winner]);

      // The loser alone would also isolate, so the choice is the tie-break.
      const graph = buildGraph(row.network);
      const loserCheck = checkIsolation({
        graph,
        zone: normalizeZone({ deviceIds: ['ZONE'] }),
        lockedDeviceIds: new Set(['LT']),
        openAndLockIds: new Set([row.loser]),
      });
      expect(loserCheck.zoneReached).toBe(false);
    });
  }

  it('orders candidates by hops, then type, then id', () => {
    const ranked = [
      { id: 'CB-B', hops: 2, type: 'circuit_breaker' as const },
      { id: 'ATS-1', hops: 1, type: 'ats' as const },
      { id: 'DS-1', hops: 2, type: 'disconnect' as const },
      { id: 'CB-A', hops: 2, type: 'circuit_breaker' as const },
      { id: 'TIE-1', hops: 1, type: 'tie_switch' as const },
    ].sort(compareCutRank);
    expect(ranked.map((entry) => entry.id)).toEqual(['TIE-1', 'ATS-1', 'CB-A', 'CB-B', 'DS-1']);
  });
});

describe('plan helpers', () => {
  const network: Network = {
    devices: [
      device('UTIL', 'utility_feed'),
      device('CB-IN', 'circuit_breaker'),
      device('UPS', 'ups'),
      device('CB-OUT', 'circuit_breaker', 'open'),
      device('BUS-OUT', 'bus'),
      device('BUS-SIDE', 'bus'),
    ],
    links: [
      cable('L1', 'UTIL', 'CB-IN'),
      cable('L2', 'CB-IN', 'UPS'),
      cable('L3', 'UPS', 'CB-OUT'),
      cable('L4', 'CB-OUT', 'BUS-OUT'),
      cable('L5', 'UPS', 'BUS-SIDE'),
    ],
  };

  it('measures hops from zone devices and from both ends of a zone cable', () => {
    const graph = buildGraph(network);
    expect(Object.fromEntries(computeZoneHops(graph, normalizeZone({ deviceIds: ['UPS'] })))).toEqual(
      { UPS: 0, 'CB-IN': 1, 'CB-OUT': 1, 'BUS-SIDE': 1, UTIL: 2, 'BUS-OUT': 2 },
    );
    expect(
      Object.fromEntries(computeZoneHops(graph, normalizeZone({ deviceIds: [], linkIds: ['L3'] }))),
    ).toEqual({ UPS: 1, 'CB-OUT': 1, 'CB-IN': 2, 'BUS-SIDE': 2, 'BUS-OUT': 2, UTIL: 3 });
  });

  it('makes every switch cabled to a serviceable device in the zone mandatory', () => {
    const graph = buildGraph(network);
    const zone = normalizeZone({ deviceIds: ['UPS'] });
    expect(findMandatoryCuts(graph, zone, new Set())).toEqual({
      mandatoryIds: ['CB-IN', 'CB-OUT'],
      lockedOpenIds: [],
      dischargeDeviceIds: ['UPS'],
    });
    expect(findMandatoryCuts(graph, zone, new Set(['CB-OUT']))).toEqual({
      mandatoryIds: ['CB-IN'],
      lockedOpenIds: ['CB-OUT'],
      dischargeDeviceIds: ['UPS'],
    });
    expect(
      findMandatoryCuts(graph, normalizeZone({ deviceIds: ['UPS', 'CB-IN'] }), new Set()),
    ).toEqual({ mandatoryIds: ['CB-OUT'], lockedOpenIds: [], dischargeDeviceIds: ['UPS'] });
  });

  it('cuts both sides of a UPS even when only one side has a source', () => {
    const result = findIsolationCut(network, { deviceIds: ['UPS'] });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.cutPoints).toEqual([
        { deviceId: 'CB-IN', name: 'CB-IN', type: 'circuit_breaker', hops: 1, mandatory: true },
        { deviceId: 'CB-OUT', name: 'CB-OUT', type: 'circuit_breaker', hops: 1, mandatory: true },
      ]);
      expect(result.dischargeDeviceIds).toEqual(['UPS']);
    }
  });

  it('treats a manual generator that is off as live, and a locked one as not', () => {
    const genNetwork: Network = {
      devices: [
        device('GEN', 'generator', 'open', { canSelfClose: false }),
        device('CB-G', 'circuit_breaker'),
        device('BUS', 'bus'),
      ],
      links: [cable('L1', 'GEN', 'CB-G'), cable('L2', 'CB-G', 'BUS')],
    };
    const live = findIsolationCut(genNetwork, { deviceIds: ['BUS'] });
    expect(live.ok && live.cutPoints.map((point) => point.deviceId)).toEqual(['CB-G']);
    const locked = findIsolationCut(genNetwork, { deviceIds: ['BUS'] }, { lockedDeviceIds: ['GEN'] });
    expect(locked.ok && locked.cutPoints).toEqual([]);
  });

  it('ignores duplicate zone ids and sorts the zone', () => {
    const result = findIsolationCut(network, { deviceIds: ['BUS-OUT', 'BUS-OUT'], linkIds: ['L4', 'L4'] });
    expect(result.ok && result.zone).toEqual({ deviceIds: ['BUS-OUT'], linkIds: ['L4'] });
  });

  it('names the device in the continuous-source message', () => {
    const result = findIsolationCut(
      {
        devices: [device('GEN-G2', 'generator', 'closed', { name: 'Generator G2' })],
        links: [],
      },
      { deviceIds: ['GEN-G2'] },
    );
    expect(result).toEqual({
      ok: false,
      reason: 'CONTINUOUS_SOURCE_IN_ZONE',
      deviceId: 'GEN-G2',
      message:
        'Generator G2 is inside the work zone. Remove it from the zone or choose the equipment it feeds.',
    });
  });

  it('does not change its input', () => {
    const frozen = JSON.parse(JSON.stringify(network)) as Network;
    const before = JSON.stringify(frozen);
    findIsolationCut(frozen, { deviceIds: ['BUS-OUT'] }, { lockedDeviceIds: ['CB-OUT'] });
    expect(JSON.stringify(frozen)).toBe(before);
  });
});
