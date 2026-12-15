import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { checkIsolation } from '../../src/engine/mincut';
import { buildGraph } from '../../src/engine/graph';
import { planIsolation } from '../../src/engine/plan';
import type {
  IsolationPlan,
  Network,
  PlanInfeasible,
  PlanStep,
} from '../../src/engine/types';
import { buildHospitalSeedData } from '../../src/services/seed';

const HOSPITAL: Network = (
  JSON.parse(
    readFileSync(resolve(process.cwd(), 'tests/engine/golden/hospital-substation.json'), 'utf8'),
  ) as { network: Network }
).network;

function expectPlan(network: Network, deviceIds: string[]): IsolationPlan {
  const result = planIsolation(network, { deviceIds }, { lockedDeviceIds: [] });
  if (!result.ok) {
    throw new Error(`expected a plan, got ${result.reason}: ${result.message}`);
  }
  return result;
}

function expectInfeasible(network: Network, deviceIds: string[]): PlanInfeasible {
  const result = planIsolation(network, { deviceIds }, { lockedDeviceIds: [] });
  if (result.ok) {
    throw new Error('expected an infeasible result, got a plan');
  }
  return result;
}

function steps(list: readonly PlanStep[]): Array<[string, string[], string]> {
  return list.map((step) => [step.kind, step.deviceIds, step.text]);
}

describe('pinned hospital fixture matches the seed', () => {
  it('plans on the same network the seeder writes', () => {
    const seed = buildHospitalSeedData();
    const fromSeed: Network = { devices: seed.devices, links: seed.links };
    expect(expectPlan(fromSeed, ['CB-F3'])).toEqual(expectPlan(HOSPITAL, ['CB-F3']));
    expect(expectPlan(fromSeed, ['UPS-1'])).toEqual(expectPlan(HOSPITAL, ['UPS-1']));
  });
});

describe('Bay 3 breaker replacement (zone CB-F3)', () => {
  const plan = expectPlan(HOSPITAL, ['CB-F3']);

  it('cuts the utility/tie, generator/ATS, solar and UPS sides with four points', () => {
    expect(plan.zone).toEqual({ deviceIds: ['CB-F3'], linkIds: [] });
    expect(plan.cutPoints).toEqual([
      { deviceId: 'ATS-1', name: 'Transfer Switch ATS-1', type: 'ats', hops: 2, mandatory: false },
      { deviceId: 'CB-UPS-IN', name: 'UPS Input Breaker CB-UPS-IN', type: 'circuit_breaker', hops: 2, mandatory: false },
      { deviceId: 'DS-SOLAR', name: 'Solar Disconnect DS-SOLAR', type: 'disconnect', hops: 3, mandatory: false },
      { deviceId: 'TIE-1', name: 'Bus Tie TIE-1', type: 'tie_switch', hops: 2, mandatory: false },
    ]);
    expect(plan.alreadyLocked).toEqual([]);
    expect(plan.dischargeDeviceIds).toEqual([]);
    expect(plan.groundLocations).toEqual(['CB-F3']);
  });

  it('the tie beats the two utility-side breakers on size', () => {
    const ids = plan.cutPoints.map((point) => point.deviceId);
    expect(ids).toContain('TIE-1');
    expect(ids).not.toContain('CB-MAIN');
    expect(ids).not.toContain('CB-CAP');
  });

  it('opening and locking the cut leaves Bay 3 unreachable in the worst case', () => {
    const check = checkIsolation({
      graph: buildGraph(HOSPITAL),
      zone: plan.zone,
      lockedDeviceIds: new Set<string>(),
      openAndLockIds: new Set(plan.cutPoints.map((point) => point.deviceId)),
    });
    expect(check.zoneReached).toBe(false);
  });

  it('switching order: breakers, ATS, disconnect, locks, test, grounds', () => {
    expect(steps(plan.switchingSteps)).toEqual([
      ['open', ['CB-UPS-IN'], 'Open UPS Input Breaker CB-UPS-IN'],
      ['open', ['ATS-1'], 'Open Transfer Switch ATS-1'],
      [
        'open',
        ['DS-SOLAR'],
        'Open Solar Disconnect DS-SOLAR only after Solar Inverter SOLAR-1 has stopped feeding. A disconnect must not break load.',
      ],
      ['lock', ['CB-UPS-IN'], 'Lock and tag UPS Input Breaker CB-UPS-IN'],
      ['lock', ['ATS-1'], 'Lock and tag Transfer Switch ATS-1'],
      ['lock', ['TIE-1'], 'Lock open Bus Tie TIE-1'],
      ['lock', ['DS-SOLAR'], 'Lock and tag Solar Disconnect DS-SOLAR'],
      ['test', ['CB-F3'], 'Test for dead at Feeder 3 Breaker CB-F3'],
      ['ground', ['CB-F3'], 'Apply grounds on every side at Feeder 3 Breaker CB-F3'],
    ]);
    expect(plan.switchingSteps.map((step) => step.index)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const offLoad = plan.switchingSteps
      .filter((step) => step.offLoad !== undefined)
      .map((step) => [step.deviceIds[0], step.offLoad]);
    expect(offLoad).toEqual([['DS-SOLAR', false]]);
  });

  it('TIE-1 is already open, so it gets a lock but no open or close step', () => {
    const tieKinds = [...plan.switchingSteps, ...plan.restoreSteps]
      .filter((step) => step.deviceIds.includes('TIE-1'))
      .map((step) => step.kind);
    expect(tieKinds).toEqual(['lock', 'remove_lock']);
  });

  it('restore order is the exact reverse: grounds, locks, then close DS-SOLAR, ATS-1, CB-UPS-IN', () => {
    expect(steps(plan.restoreSteps)).toEqual([
      ['remove_ground', ['CB-F3'], 'Remove grounds at Feeder 3 Breaker CB-F3'],
      ['remove_lock', ['DS-SOLAR'], 'Remove lock and tag from Solar Disconnect DS-SOLAR'],
      ['remove_lock', ['TIE-1'], 'Remove lock and tag from Bus Tie TIE-1'],
      ['remove_lock', ['ATS-1'], 'Remove lock and tag from Transfer Switch ATS-1'],
      ['remove_lock', ['CB-UPS-IN'], 'Remove lock and tag from UPS Input Breaker CB-UPS-IN'],
      ['close', ['DS-SOLAR'], 'Close Solar Disconnect DS-SOLAR'],
      ['close', ['ATS-1'], 'Close Transfer Switch ATS-1'],
      ['close', ['CB-UPS-IN'], 'Close UPS Input Breaker CB-UPS-IN'],
    ]);
  });
});

describe('Theatre UPS service (zone UPS-1)', () => {
  const plan = expectPlan(HOSPITAL, ['UPS-1']);

  it('cuts the input and output breakers as mandatory points', () => {
    expect(plan.cutPoints).toEqual([
      { deviceId: 'CB-UPS-IN', name: 'UPS Input Breaker CB-UPS-IN', type: 'circuit_breaker', hops: 1, mandatory: true },
      { deviceId: 'CB-UPS-OUT', name: 'UPS Output Breaker CB-UPS-OUT', type: 'circuit_breaker', hops: 1, mandatory: true },
    ]);
    expect(plan.dischargeDeviceIds).toEqual(['UPS-1']);
    expect(plan.groundLocations).toEqual(['UPS-1']);
  });

  it('opens, locks, discharges, tests and grounds in order', () => {
    expect(steps(plan.switchingSteps)).toEqual([
      ['open', ['CB-UPS-IN'], 'Open UPS Input Breaker CB-UPS-IN'],
      ['open', ['CB-UPS-OUT'], 'Open UPS Output Breaker CB-UPS-OUT'],
      ['lock', ['CB-UPS-IN'], 'Lock and tag UPS Input Breaker CB-UPS-IN'],
      ['lock', ['CB-UPS-OUT'], 'Lock and tag UPS Output Breaker CB-UPS-OUT'],
      ['discharge', ['UPS-1'], 'Discharge stored energy in Operating Theatre UPS-1'],
      ['test', ['UPS-1'], 'Test for dead at Operating Theatre UPS-1'],
      ['ground', ['UPS-1'], 'Apply grounds on every side at Operating Theatre UPS-1'],
    ]);
  });

  it('restores in exact reverse with no discharge or test inverse', () => {
    expect(steps(plan.restoreSteps)).toEqual([
      ['remove_ground', ['UPS-1'], 'Remove grounds at Operating Theatre UPS-1'],
      ['remove_lock', ['CB-UPS-OUT'], 'Remove lock and tag from UPS Output Breaker CB-UPS-OUT'],
      ['remove_lock', ['CB-UPS-IN'], 'Remove lock and tag from UPS Input Breaker CB-UPS-IN'],
      ['close', ['CB-UPS-OUT'], 'Close UPS Output Breaker CB-UPS-OUT'],
      ['close', ['CB-UPS-IN'], 'Close UPS Input Breaker CB-UPS-IN'],
    ]);
  });
});

describe('other hospital zones', () => {
  it('CAP-1 is serviceable: cut CB-CAP plus a discharge step', () => {
    const plan = expectPlan(HOSPITAL, ['CAP-1']);
    expect(plan.cutPoints.map((point) => [point.deviceId, point.mandatory])).toEqual([['CB-CAP', true]]);
    expect(plan.dischargeDeviceIds).toEqual(['CAP-1']);
    expect(steps(plan.switchingSteps).map(([kind, ids]) => `${kind} ${ids.join('+')}`)).toEqual([
      'open CB-CAP',
      'lock CB-CAP',
      'discharge CAP-1',
      'test CAP-1',
      'ground CAP-1',
    ]);
  });

  it.each([
    ['GEN-G2', 'Generator G2 is inside the work zone. Remove it from the zone or choose the equipment it feeds.'],
    ['UTIL-1', 'Utility Feed is inside the work zone. Remove it from the zone or choose the equipment it feeds.'],
    ['SOLAR-1', 'Solar Inverter SOLAR-1 is inside the work zone. Remove it from the zone or choose the equipment it feeds.'],
  ])('%s in the zone is infeasible and names the device', (deviceId, message) => {
    const result = expectInfeasible(HOSPITAL, [deviceId]);
    expect(result).toEqual({
      ok: false,
      reason: 'CONTINUOUS_SOURCE_IN_ZONE',
      deviceId,
      message,
    });
  });
});
