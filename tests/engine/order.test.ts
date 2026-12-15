import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { buildGraph } from '../../src/engine/graph';
import {
  buildSwitchingOrder,
  findGroundLocations,
  SWITCHING_GROUP_RANK,
} from '../../src/engine/order';
import { planIsolation } from '../../src/engine/plan';
import type {
  DeviceType,
  IsolationPlan,
  Network,
  NetworkDevice,
  NetworkLink,
  PlanStep,
  SwitchState,
} from '../../src/engine/types';

const HOSPITAL: Network = (
  JSON.parse(
    readFileSync(resolve(process.cwd(), 'tests/engine/golden/hospital-substation.json'), 'utf8'),
  ) as { network: Network }
).network;

function device(
  id: string,
  type: DeviceType,
  state: SwitchState = 'closed',
  extra: Partial<NetworkDevice> = {},
): NetworkDevice {
  return { id, type, name: `Name ${id}`, state, ...extra };
}

function cable(from: string, to: string): NetworkLink {
  return { id: `L-${from}-${to}`, from, to, kind: 'cable' };
}

function expectPlan(result: ReturnType<typeof planIsolation>): IsolationPlan {
  if (!result.ok) {
    throw new Error(`expected a plan, got ${result.reason}: ${result.message}`);
  }
  return result;
}

function summary(steps: readonly PlanStep[]): string[] {
  return steps.map((step) => `${step.index} ${step.kind} ${step.deviceIds.join('+')}`);
}

describe('switching group rank', () => {
  it('opens load-break devices before disconnects', () => {
    expect(SWITCHING_GROUP_RANK).toEqual({
      circuit_breaker: 0,
      ats: 1,
      tie_switch: 2,
      disconnect: 3,
    });
  });
});

describe('hospital Bay 3 order', () => {
  const plan = expectPlan(planIsolation(HOSPITAL, { deviceIds: ['CB-F3'] }));

  it('opens, locks, tests and grounds in the safe sequence', () => {
    expect(summary(plan.switchingSteps)).toEqual([
      '1 open CB-UPS-IN',
      '2 open ATS-1',
      '3 open DS-SOLAR',
      '4 lock CB-UPS-IN',
      '5 lock ATS-1',
      '6 lock TIE-1',
      '7 lock DS-SOLAR',
      '8 test CB-F3',
      '9 ground CB-F3',
    ]);
  });

  it('uses device names and the DESIGN wording', () => {
    expect(plan.switchingSteps.map((step) => step.text)).toEqual([
      'Open UPS Input Breaker CB-UPS-IN',
      'Open Transfer Switch ATS-1',
      'Open Solar Disconnect DS-SOLAR only after Solar Inverter SOLAR-1 has stopped feeding. A disconnect must not break load.',
      'Lock and tag UPS Input Breaker CB-UPS-IN',
      'Lock and tag Transfer Switch ATS-1',
      'Lock open Bus Tie TIE-1',
      'Lock and tag Solar Disconnect DS-SOLAR',
      'Test for dead at Feeder 3 Breaker CB-F3',
      'Apply grounds on every side at Feeder 3 Breaker CB-F3',
    ]);
  });

  it('flags only the disconnect step with offLoad', () => {
    const flagged = plan.switchingSteps.filter((step) => step.offLoad !== undefined);
    expect(flagged.map((step) => [step.deviceIds[0], step.offLoad])).toEqual([
      ['DS-SOLAR', false],
    ]);
  });

  it('restores in exact reverse, closing only what the plan opened', () => {
    expect(summary(plan.restoreSteps)).toEqual([
      '1 remove_ground CB-F3',
      '2 remove_lock DS-SOLAR',
      '3 remove_lock TIE-1',
      '4 remove_lock ATS-1',
      '5 remove_lock CB-UPS-IN',
      '6 close DS-SOLAR',
      '7 close ATS-1',
      '8 close CB-UPS-IN',
    ]);
    expect(plan.restoreSteps.map((step) => step.text)).toEqual([
      'Remove grounds at Feeder 3 Breaker CB-F3',
      'Remove lock and tag from Solar Disconnect DS-SOLAR',
      'Remove lock and tag from Bus Tie TIE-1',
      'Remove lock and tag from Transfer Switch ATS-1',
      'Remove lock and tag from UPS Input Breaker CB-UPS-IN',
      'Close Solar Disconnect DS-SOLAR',
      'Close Transfer Switch ATS-1',
      'Close UPS Input Breaker CB-UPS-IN',
    ]);
  });

  it('lists the ground locations', () => {
    expect(plan.groundLocations).toEqual(['CB-F3']);
  });
});

describe('hospital Theatre UPS order', () => {
  const plan = expectPlan(planIsolation(HOSPITAL, { deviceIds: ['UPS-1'] }));

  it('cuts both sides, discharges after the locks and before the test', () => {
    expect(summary(plan.switchingSteps)).toEqual([
      '1 open CB-UPS-IN',
      '2 open CB-UPS-OUT',
      '3 lock CB-UPS-IN',
      '4 lock CB-UPS-OUT',
      '5 discharge UPS-1',
      '6 test UPS-1',
      '7 ground UPS-1',
    ]);
    expect(plan.switchingSteps[4]?.text).toBe('Discharge stored energy in Operating Theatre UPS-1');
    expect(summary(plan.restoreSteps)).toEqual([
      '1 remove_ground UPS-1',
      '2 remove_lock CB-UPS-OUT',
      '3 remove_lock CB-UPS-IN',
      '4 close CB-UPS-OUT',
      '5 close CB-UPS-IN',
    ]);
  });
});

describe('order rules on hand-made networks', () => {
  const allTypes: Network = {
    devices: [
      device('UTIL', 'utility_feed'),
      device('GEN', 'generator', 'closed', { canSelfClose: true }),
      device('PV', 'solar_inverter'),
      device('U2', 'utility_feed'),
      device('DS-1', 'disconnect'),
      device('ATS-1', 'ats'),
      device('TIE-1', 'tie_switch', 'open'),
      device('CB-9', 'circuit_breaker'),
      device('BUS', 'bus'),
      device('LOAD', 'bus'),
      device('CB-Z', 'circuit_breaker'),
    ],
    links: [
      cable('UTIL', 'CB-9'),
      cable('CB-9', 'BUS'),
      cable('GEN', 'ATS-1'),
      cable('ATS-1', 'BUS'),
      cable('PV', 'DS-1'),
      cable('DS-1', 'BUS'),
      cable('U2', 'TIE-1'),
      cable('TIE-1', 'BUS'),
      cable('BUS', 'CB-Z'),
      cable('CB-Z', 'LOAD'),
    ],
  };

  it('orders breaker, ATS, tie, disconnect, and skips the open step of an open tie', () => {
    const plan = expectPlan(planIsolation(allTypes, { deviceIds: ['BUS'] }));
    expect(plan.cutPoints.map((point) => point.deviceId)).toEqual([
      'ATS-1',
      'CB-9',
      'DS-1',
      'TIE-1',
    ]);
    expect(summary(plan.switchingSteps)).toEqual([
      '1 open CB-9',
      '2 open ATS-1',
      '3 open DS-1',
      '4 lock CB-9',
      '5 lock ATS-1',
      '6 lock TIE-1',
      '7 lock DS-1',
      '8 test BUS',
      '9 ground BUS',
    ]);
    const tieLock = plan.switchingSteps.find(
      (step) => step.kind === 'lock' && step.deviceIds[0] === 'TIE-1',
    );
    expect(tieLock?.text).toBe('Lock open Name TIE-1');
    expect(plan.restoreSteps.filter((step) => step.kind === 'close').map((s) => s.deviceIds[0])).toEqual(
      ['DS-1', 'ATS-1', 'CB-9'],
    );
  });

  it('marks a disconnect off load when every other feed is already open', () => {
    const net: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('CB-1', 'circuit_breaker'),
        device('DS-1', 'disconnect'),
        device('BUS', 'bus'),
      ],
      links: [cable('UTIL', 'CB-1'), cable('CB-1', 'DS-1'), cable('DS-1', 'BUS')],
    };
    const plan = expectPlan(planIsolation(net, { deviceIds: ['BUS'] }));
    expect(plan.cutPoints.map((point) => point.deviceId)).toEqual(['DS-1']);
    const open = plan.switchingSteps[0];
    expect(open?.kind).toBe('open');
    expect(open?.offLoad).toBe(false);
    expect(open?.text).toBe(
      'Open Name DS-1 only after Name UTIL has stopped feeding. A disconnect must not break load.',
    );

    const opened = expectPlan(
      planIsolation(
        { ...net, devices: net.devices.map((d) => (d.id === 'CB-1' ? { ...d, state: 'open' } : d)) },
        { deviceIds: ['BUS'] },
      ),
    );
    const step = opened.switchingSteps[0];
    expect(step?.offLoad).toBe(true);
    expect(step?.text).toBe('Open Name DS-1');
  });

  it('treats an open but unlocked ATS as carrying nothing for the load check only', () => {
    const net: Network = {
      devices: [
        device('GEN', 'generator', 'closed', { canSelfClose: true }),
        device('ATS-1', 'ats'),
        device('PV', 'solar_inverter'),
        device('DS-PV', 'disconnect'),
        device('BUS', 'bus'),
        device('CB-Z', 'circuit_breaker'),
      ],
      links: [
        cable('GEN', 'ATS-1'),
        cable('ATS-1', 'BUS'),
        cable('PV', 'DS-PV'),
        cable('DS-PV', 'BUS'),
        cable('BUS', 'CB-Z'),
      ],
    };
    const plan = expectPlan(planIsolation(net, { deviceIds: ['CB-Z'] }));
    expect(summary(plan.switchingSteps).slice(0, 2)).toEqual(['1 open ATS-1', '2 open DS-PV']);
    expect(plan.switchingSteps[1]?.offLoad).toBe(false);
  });

  it('gives an already-locked cut point no step', () => {
    const net: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('TIE-1', 'tie_switch', 'open'),
        device('GEN', 'generator', 'closed', { canSelfClose: true }),
        device('CB-G', 'circuit_breaker'),
        device('BUS', 'bus'),
      ],
      links: [cable('UTIL', 'TIE-1'), cable('TIE-1', 'BUS'), cable('GEN', 'CB-G'), cable('CB-G', 'BUS')],
    };
    const plan = expectPlan(
      planIsolation(net, { deviceIds: ['BUS'] }, { lockedDeviceIds: ['TIE-1'] }),
    );
    expect(plan.alreadyLocked).toEqual(['TIE-1']);
    expect(plan.switchingSteps.some((step) => step.deviceIds.includes('TIE-1'))).toBe(false);
    expect(plan.restoreSteps.some((step) => step.deviceIds.includes('TIE-1'))).toBe(false);
  });

  it('grounds both ends of a zone cable and names the cable in the test step', () => {
    const net: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('CB-A', 'circuit_breaker'),
        device('CB-B', 'circuit_breaker'),
        device('GEN', 'generator', 'open'),
      ],
      links: [
        { id: 'L1', from: 'UTIL', to: 'CB-A', kind: 'cable' },
        { id: 'L-ZONE', from: 'CB-A', to: 'CB-B', kind: 'cable' },
        { id: 'L3', from: 'CB-B', to: 'GEN', kind: 'cable' },
      ],
    };
    const plan = expectPlan(planIsolation(net, { deviceIds: [], linkIds: ['L-ZONE'] }));
    expect(plan.groundLocations).toEqual(['CB-A', 'CB-B']);
    const test = plan.switchingSteps.find((step) => step.kind === 'test');
    expect(test?.deviceIds).toEqual(['CB-A', 'CB-B']);
    expect(test?.text).toBe('Test for dead at the cable from Name CB-A to Name CB-B');
    expect(plan.switchingSteps.at(-1)?.text).toBe(
      'Apply grounds on every side at Name CB-A, Name CB-B',
    );
  });

  it('grounds only the zone devices that border equipment outside the zone', () => {
    const net: Network = {
      devices: [
        device('UTIL', 'utility_feed'),
        device('CB-1', 'circuit_breaker'),
        device('B1', 'bus'),
        device('TX', 'transformer'),
        device('B2', 'bus'),
        device('CB-2', 'circuit_breaker'),
        device('GEN', 'generator', 'closed', { canSelfClose: true }),
      ],
      links: [
        cable('UTIL', 'CB-1'),
        cable('CB-1', 'B1'),
        cable('B1', 'TX'),
        cable('TX', 'B2'),
        cable('B2', 'CB-2'),
        cable('CB-2', 'GEN'),
      ],
    };
    const graph = buildGraph(net);
    expect(
      findGroundLocations(graph, { deviceIds: ['B1', 'B2', 'TX'], linkIds: [] }),
    ).toEqual(['B1', 'B2']);
    expect(findGroundLocations(graph, { deviceIds: ['TX'], linkIds: [] })).toEqual(['TX']);
  });

  it('falls back to the zone itself when nothing borders it', () => {
    const graph = buildGraph({ devices: [device('B1', 'bus')], links: [] });
    expect(findGroundLocations(graph, { deviceIds: ['B1'], linkIds: [] })).toEqual(['B1']);
  });

  it('numbers steps from 1 with no gaps', () => {
    const graph = buildGraph(HOSPITAL);
    const order = buildSwitchingOrder({
      graph,
      cut: {
        zone: { deviceIds: ['CAP-1'], linkIds: [] },
        cutPoints: [
          { deviceId: 'CB-CAP', name: 'Capacitor Breaker CB-CAP', type: 'circuit_breaker', hops: 1, mandatory: true },
        ],
        dischargeDeviceIds: ['CAP-1'],
      },
      lockedDeviceIds: new Set<string>(),
    });
    expect(order.switchingSteps.map((step) => step.index)).toEqual([1, 2, 3, 4, 5]);
    expect(order.restoreSteps.map((step) => step.index)).toEqual([1, 2, 3]);
    expect(summary(order.switchingSteps)).toEqual([
      '1 open CB-CAP',
      '2 lock CB-CAP',
      '3 discharge CAP-1',
      '4 test CAP-1',
      '5 ground CAP-1',
    ]);
  });
});

describe('planIsolation errors', () => {
  it('passes typed infeasible results through without a plan', () => {
    const result = planIsolation(HOSPITAL, { deviceIds: ['GEN-G2'] });
    expect(result.ok).toBe(false);
    if (result.ok) {
      return;
    }
    expect(result.reason).toBe('CONTINUOUS_SOURCE_IN_ZONE');
    expect(result.deviceId).toBe('GEN-G2');
    expect('switchingSteps' in result).toBe(false);
  });
});
