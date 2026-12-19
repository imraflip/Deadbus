import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildFlowNetwork,
  findIsolationCut,
  findMinimumCut,
  maxFlowMinCut,
} from '../../src/engine/mincut';
import { planIsolation } from '../../src/engine/plan';
import type {
  DeviceType,
  Network,
  NetworkDevice,
  NetworkLink,
  SwitchState,
} from '../../src/engine/types';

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

function chain(prefix: string, ids: readonly string[]): NetworkLink[] {
  const links: NetworkLink[] = [];
  for (let index = 0; index + 1 < ids.length; index += 1) {
    const from = ids[index];
    const to = ids[index + 1];
    if (from !== undefined && to !== undefined) {
      links.push(cable(`${prefix}${index + 1}`, from, to));
    }
  }
  return links;
}

const seriesBreaker: Network = {
  devices: [
    device('UTIL', 'utility_feed'),
    device('BUS-1', 'bus'),
    device('CB-1', 'circuit_breaker'),
    device('BUS-2', 'bus'),
  ],
  links: chain('L', ['UTIL', 'BUS-1', 'CB-1', 'BUS-2']),
};

const parallelFeeds: Network = {
  devices: [
    device('UTIL-A', 'utility_feed'),
    device('CB-A', 'circuit_breaker'),
    device('UTIL-B', 'utility_feed'),
    device('CB-B', 'circuit_breaker'),
    device('BUS-Z', 'bus'),
  ],
  links: [
    ...chain('A', ['UTIL-A', 'CB-A', 'BUS-Z']),
    ...chain('B', ['UTIL-B', 'CB-B', 'BUS-Z']),
  ],
};

describe('buildFlowNetwork', () => {
  it('splits each cuttable switch outside the zone into an in/out pair of capacity 1', () => {
    const flow = buildFlowNetwork(seriesBreaker, { deviceIds: ['BUS-2'] });
    const breaker = flow.deviceNodesById.get('CB-1');
    expect(breaker?.kind).toBe('cuttable');
    expect(breaker?.capacity).toBe(1);
    expect(breaker?.inNode).not.toBe(breaker?.outNode);

    const passage = flow.adjacency[breaker?.inNode ?? -1]?.find(
      (edge) => edge.to === breaker?.outNode,
    );
    expect(passage?.capacity).toBe(1);
  });

  it('keeps buses, transformers, sources and zone devices as single uncuttable nodes', () => {
    const flow = buildFlowNetwork(seriesBreaker, { deviceIds: ['CB-1'] });
    for (const id of ['UTIL', 'BUS-1', 'BUS-2', 'CB-1']) {
      const entry = flow.deviceNodesById.get(id);
      expect(entry?.kind).toBe('passive');
      expect(entry?.inNode).toBe(entry?.outNode);
      expect(entry?.capacity).toBe(flow.infinity);
    }
  });

  it('joins non-zone sources to the virtual source and zone devices to the virtual sink', () => {
    const flow = buildFlowNetwork(seriesBreaker, { deviceIds: ['BUS-2'] });
    const util = flow.deviceNodesById.get('UTIL');
    const zone = flow.deviceNodesById.get('BUS-2');
    expect(flow.adjacency[flow.source]?.map((edge) => edge.to)).toEqual([util?.inNode]);
    expect(
      flow.adjacency[zone?.outNode ?? -1]?.some(
        (edge) => edge.to === flow.sink && edge.capacity === flow.infinity,
      ),
    ).toBe(true);
  });

  it('gives an open, locked switch capacity 0 and a closed, locked switch capacity 1', () => {
    const network: Network = {
      ...parallelFeeds,
      devices: parallelFeeds.devices.map((entry) =>
        entry.id === 'CB-B' ? { ...entry, state: 'open' as const } : entry,
      ),
    };
    const flow = buildFlowNetwork(network, { deviceIds: ['BUS-Z'] }, {
      lockedDeviceIds: ['CB-A', 'CB-B'],
    });
    expect(flow.deviceNodesById.get('CB-B')?.capacity).toBe(0);
    expect(flow.deviceNodesById.get('CB-A')?.capacity).toBe(1);
  });

  it('does not mutate the input network', () => {
    const snapshot = JSON.stringify(parallelFeeds);
    findMinimumCut(parallelFeeds, { deviceIds: ['BUS-Z'] });
    expect(JSON.stringify(parallelFeeds)).toBe(snapshot);
  });
});

describe('maxFlowMinCut on hand-made graphs', () => {
  it('series breaker: cuts the one breaker', () => {
    expect(findMinimumCut(seriesBreaker, { deviceIds: ['BUS-2'] })).toEqual({
      feasible: true,
      flow: 1,
      cutDeviceIds: ['CB-1'],
      alreadyLockedIds: [],
    });
  });

  it('two parallel feeds: cuts both feeder breakers', () => {
    expect(findMinimumCut(parallelFeeds, { deviceIds: ['BUS-Z'] })).toEqual({
      feasible: true,
      flow: 2,
      cutDeviceIds: ['CB-A', 'CB-B'],
      alreadyLockedIds: [],
    });
  });

  it('a bus with three sources behind one feeder breaker: one cut point', () => {
    const network: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('GEN', 'generator', 'closed', { canSelfClose: true }),
        device('SOLAR', 'solar_inverter'),
        device('CB-U', 'circuit_breaker'),
        device('CB-G', 'circuit_breaker'),
        device('DS-S', 'disconnect'),
        device('BUS-SRC', 'bus'),
        device('CB-FEED', 'circuit_breaker'),
        device('BUS-Z', 'bus'),
      ],
      links: [
        ...chain('U', ['UTIL', 'CB-U', 'BUS-SRC']),
        ...chain('G', ['GEN', 'CB-G', 'BUS-SRC']),
        ...chain('S', ['SOLAR', 'DS-S', 'BUS-SRC']),
        ...chain('F', ['BUS-SRC', 'CB-FEED', 'BUS-Z']),
      ],
    };
    const result = findMinimumCut(network, { deviceIds: ['BUS-Z'] });
    expect(result.flow).toBe(1);
    expect(result.cutDeviceIds).toEqual(['CB-FEED']);
  });

  it('a bus with three sources: working on the source bus needs all three source switches', () => {
    const network: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('GEN', 'generator', 'open'),
        device('SOLAR', 'solar_inverter'),
        device('CB-U', 'circuit_breaker'),
        device('CB-G', 'circuit_breaker', 'open'),
        device('DS-S', 'disconnect'),
        device('BUS-SRC', 'bus'),
      ],
      links: [
        ...chain('U', ['UTIL', 'CB-U', 'BUS-SRC']),
        ...chain('G', ['GEN', 'CB-G', 'BUS-SRC']),
        ...chain('S', ['SOLAR', 'DS-S', 'BUS-SRC']),
      ],
    };
    expect(findMinimumCut(network, { deviceIds: ['BUS-SRC'] })).toEqual({
      feasible: true,
      flow: 3,
      cutDeviceIds: ['CB-G', 'CB-U', 'DS-S'],
      alreadyLockedIds: [],
    });
  });

  it('a cable-only path from a source to the zone has no valid cut', () => {
    const network: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('TX', 'transformer'),
        device('BUS-Z', 'bus'),
        device('CB-1', 'circuit_breaker'),
      ],
      links: [...chain('L', ['UTIL', 'TX', 'BUS-Z']), cable('X1', 'BUS-Z', 'CB-1')],
    };
    expect(findMinimumCut(network, { deviceIds: ['BUS-Z'] })).toEqual({
      feasible: false,
      flow: expect.any(Number),
      cutDeviceIds: [],
      alreadyLockedIds: [],
    });
  });

  it('a locked-open switch costs nothing and is reported as already locked', () => {
    const network: Network = {
      ...parallelFeeds,
      devices: parallelFeeds.devices.map((entry) =>
        entry.id === 'CB-B' ? { ...entry, state: 'open' as const } : entry,
      ),
    };
    expect(
      findMinimumCut(network, { deviceIds: ['BUS-Z'] }, { lockedDeviceIds: ['CB-B'] }),
    ).toEqual({
      feasible: true,
      flow: 1,
      cutDeviceIds: ['CB-A'],
      alreadyLockedIds: ['CB-B'],
    });
  });

  it('a locked-open switch that leads nowhere near the zone is not reported', () => {
    const network: Network = {
      devices: [...seriesBreaker.devices, device('CB-SPARE', 'circuit_breaker', 'open')],
      links: [...seriesBreaker.links, cable('SP1', 'BUS-1', 'CB-SPARE')],
    };
    expect(
      findMinimumCut(network, { deviceIds: ['BUS-2'] }, { lockedDeviceIds: ['CB-SPARE'] }),
    ).toEqual({
      feasible: true,
      flow: 1,
      cutDeviceIds: ['CB-1'],
      alreadyLockedIds: [],
    });
  });

  it('of two locked-open switches in series, the one nearer the source is reported', () => {
    const network: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('TIE-1', 'tie_switch', 'open'),
        device('BUS-M', 'bus'),
        device('TIE-2', 'tie_switch', 'open'),
        device('BUS-Z', 'bus'),
      ],
      links: chain('L', ['UTIL', 'TIE-1', 'BUS-M', 'TIE-2', 'BUS-Z']),
    };
    expect(
      findMinimumCut(network, { deviceIds: ['BUS-Z'] }, { lockedDeviceIds: ['TIE-1', 'TIE-2'] }),
    ).toEqual({
      feasible: true,
      flow: 0,
      cutDeviceIds: [],
      alreadyLockedIds: ['TIE-1'],
    });
  });

  it('an open switch that is not locked still counts as able to close', () => {
    const network: Network = {
      ...seriesBreaker,
      devices: seriesBreaker.devices.map((entry) =>
        entry.id === 'CB-1' ? { ...entry, state: 'open' as const } : entry,
      ),
    };
    expect(findMinimumCut(network, { deviceIds: ['BUS-2'] }).cutDeviceIds).toEqual(['CB-1']);
  });

  it('a locked source is not a source and blocks energy through it', () => {
    expect(
      findMinimumCut(parallelFeeds, { deviceIds: ['BUS-Z'] }, { lockedDeviceIds: ['UTIL-B'] }),
    ).toEqual({
      feasible: true,
      flow: 1,
      cutDeviceIds: ['CB-A'],
      alreadyLockedIds: [],
    });
  });

  it('a switch inside the zone is never a cut point', () => {
    const result = findMinimumCut(seriesBreaker, { deviceIds: ['CB-1'] });
    expect(result.feasible).toBe(false);
    expect(result.cutDeviceIds).toEqual([]);
  });

  it('energy crosses a transformer in both directions', () => {
    const network: Network = {
      devices: [
        device('BUS-HV', 'bus'),
        device('TX', 'transformer'),
        device('BUS-LV', 'bus'),
        device('CB-HV', 'circuit_breaker'),
        device('SOLAR', 'solar_inverter'),
        device('DS-S', 'disconnect'),
      ],
      links: [
        ...chain('T', ['BUS-HV', 'TX', 'BUS-LV']),
        cable('H1', 'BUS-HV', 'CB-HV'),
        ...chain('S', ['SOLAR', 'DS-S', 'BUS-LV']),
      ],
    };
    expect(findMinimumCut(network, { deviceIds: ['CB-HV'] }).cutDeviceIds).toEqual(['DS-S']);
  });

  it('a zone cable between two breakers is cut outside both ends', () => {
    const network: Network = {
      devices: [
        device('UTIL-A', 'utility_feed'),
        device('CB-A', 'circuit_breaker'),
        device('UTIL-B', 'utility_feed'),
        device('CB-B', 'circuit_breaker'),
      ],
      links: [
        cable('A1', 'UTIL-A', 'CB-A'),
        cable('ZONE', 'CB-A', 'CB-B'),
        cable('B1', 'CB-B', 'UTIL-B'),
      ],
    };
    expect(findMinimumCut(network, { deviceIds: [], linkIds: ['ZONE'] })).toEqual({
      feasible: true,
      flow: 2,
      cutDeviceIds: ['CB-A', 'CB-B'],
      alreadyLockedIds: [],
    });
  });

  it('a zone cable that ends at a locked source still joins the sink', () => {
    const network: Network = {
      devices: [
        device('UTIL-A', 'utility_feed'),
        device('UTIL-B', 'utility_feed'),
        device('CB-1', 'circuit_breaker'),
      ],
      links: [cable('L1', 'UTIL-A', 'CB-1'), cable('L-ZONE', 'CB-1', 'UTIL-B')],
    };
    const zone = { deviceIds: [], linkIds: ['L-ZONE'] };
    const result = findMinimumCut(network, zone, { lockedDeviceIds: ['UTIL-B'] });
    expect(result).toEqual({ feasible: true, flow: 1, cutDeviceIds: ['CB-1'], alreadyLockedIds: [] });
    const isolation = findIsolationCut(network, zone, { lockedDeviceIds: ['UTIL-B'] });
    expect(isolation.ok).toBe(true);
    if (isolation.ok) {
      expect(isolation.cutPoints.map((point) => point.deviceId)).toEqual(['CB-1']);
    }
  });

  it('a zone with no route from any source needs no cut points', () => {
    const network: Network = {
      devices: [device('BUS-ISLAND', 'bus'), ...seriesBreaker.devices],
      links: seriesBreaker.links,
    };
    expect(findMinimumCut(network, { deviceIds: ['BUS-ISLAND'] })).toEqual({
      feasible: true,
      flow: 0,
      cutDeviceIds: [],
      alreadyLockedIds: [],
    });
  });

  it('a flow network is consumed by one run; rebuilding gives the same cut', () => {
    const first = maxFlowMinCut(buildFlowNetwork(parallelFeeds, { deviceIds: ['BUS-Z'] }));
    const second = maxFlowMinCut(buildFlowNetwork(parallelFeeds, { deviceIds: ['BUS-Z'] }));
    expect(second).toEqual(first);
  });
});

describe('preferredCutIds cut-point reuse across overlapping jobs', () => {
  it('reuses an open preferred switch of the same cardinality ahead of a closer switch', () => {
    const network: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('CB-UP', 'circuit_breaker', 'open'),
        device('DS-NEAR', 'disconnect', 'closed'),
        device('BAY-3', 'bus'),
      ],
      links: chain('L', ['UTIL', 'CB-UP', 'DS-NEAR', 'BAY-3']),
    };

    const baseline = planIsolation(network, { deviceIds: ['BAY-3'] });
    expect(baseline.ok).toBe(true);
    if (baseline.ok) {
      expect(baseline.cutPoints.map((p) => p.deviceId)).toEqual(['DS-NEAR']);
      expect(baseline.alreadyLocked).toEqual([]);
    }

    const reused = planIsolation(
      network,
      { deviceIds: ['BAY-3'] },
      { preferredCutIds: ['CB-UP'] },
    );
    expect(reused.ok).toBe(true);
    if (reused.ok) {
      expect(reused.cutPoints.map((p) => p.deviceId)).toEqual(['CB-UP']);
      expect(reused.alreadyLocked).toEqual(['CB-UP']);
      expect(reused.switchingSteps.some((step) => step.kind === 'open')).toBe(false);
      expect(
        reused.switchingSteps.find((step) => step.kind === 'lock')?.text,
      ).toBe('Lock open CB-UP');
    }
  });

  it('ignores preferred switches that are closed and never increases cut cardinality', () => {
    const closedSeries: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('CB-UP', 'circuit_breaker', 'closed'),
        device('DS-NEAR', 'disconnect', 'closed'),
        device('BAY-3', 'bus'),
      ],
      links: chain('L', ['UTIL', 'CB-UP', 'DS-NEAR', 'BAY-3']),
    };
    const closedPreferred = findIsolationCut(
      closedSeries,
      { deviceIds: ['BAY-3'] },
      { preferredCutIds: ['CB-UP'] },
    );
    expect(closedPreferred.ok).toBe(true);
    if (closedPreferred.ok) {
      expect(closedPreferred.cutPoints.map((p) => p.deviceId)).toEqual(['DS-NEAR']);
      expect(closedPreferred.alreadyLocked).toEqual([]);
    }

    // Two parallel feeds behind a single downstream bottleneck CB-BOT.
    // Preferring only one upstream branch switch CB-A must not choose a 2-cut
    // when a 1-cut (CB-BOT) exists.
    const bottleneck: Network = {
      devices: [
        device('UTIL-A', 'utility_feed'),
        device('CB-A', 'circuit_breaker', 'open'),
        device('UTIL-B', 'utility_feed'),
        device('CB-B', 'circuit_breaker', 'closed'),
        device('BUS-MID', 'bus'),
        device('CB-BOT', 'circuit_breaker', 'closed'),
        device('BUS-Z', 'bus'),
      ],
      links: [
        ...chain('A', ['UTIL-A', 'CB-A', 'BUS-MID']),
        ...chain('B', ['UTIL-B', 'CB-B', 'BUS-MID']),
        ...chain('Z', ['BUS-MID', 'CB-BOT', 'BUS-Z']),
      ],
    };
    const minimal = findIsolationCut(
      bottleneck,
      { deviceIds: ['BUS-Z'] },
      { preferredCutIds: ['CB-A'] },
    );
    expect(minimal.ok).toBe(true);
    if (minimal.ok) {
      expect(minimal.cutPoints.map((p) => p.deviceId)).toEqual(['CB-BOT']);
      expect(minimal.alreadyLocked).toEqual([]);
    }
  });
});

describe('engine import boundary', () => {
  it('src/engine has no Forge, DOM or node: imports', () => {
    const engineDir = resolve(process.cwd(), 'src/engine');
    for (const file of readdirSync(engineDir).filter((name) => name.endsWith('.ts'))) {
      const source = readFileSync(join(engineDir, file), 'utf8');
      expect(source, file).not.toMatch(/from\s+['"]@forge\//);
      expect(source, file).not.toMatch(/from\s+['"]node:/);
      expect(source, file).not.toMatch(/\b(document|window)\./);
    }
  });
});

describe('a cable from a point back to itself', () => {
  it('as part of the work zone, is planned like its point instead of failing the self-check', () => {
    const network: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('CB-1', 'circuit_breaker'),
        device('BUS-1', 'bus'),
      ],
      links: [...chain('L', ['UTIL', 'CB-1', 'BUS-1']), cable('LOOP', 'BUS-1', 'BUS-1')],
    };
    const plan = planIsolation(network, { deviceIds: [], linkIds: ['LOOP'] });
    expect(plan.ok, JSON.stringify(plan)).toBe(true);
    if (plan.ok) {
      expect(plan.cutPoints.map((point) => point.deviceId)).toEqual(['CB-1']);
    }
  });
});
