import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import { planIsolation } from '../../src/engine/plan';
import {
  compareIds,
  type DeviceType,
  type IsolationPlan,
  type Network,
  type NetworkDevice,
  type NetworkLink,
  type PlanStep,
  type SwitchState,
  type Zone,
} from '../../src/engine/types';
import { walkNetwork } from '../../src/engine/walk';

const PROPERTY_TIMEOUT_MS = 180_000;
const FIXED_SEED = 20261215;

const SWITCH_TYPES = ['circuit_breaker', 'disconnect', 'tie_switch', 'ats'] as const;
const OTHER_TYPES = [
  'utility_feed',
  'generator',
  'solar_inverter',
  'ups',
  'capacitor_bank',
  'bus',
  'bus',
  'transformer',
] as const;
const CONTINUOUS = new Set<string>(['utility_feed', 'generator', 'solar_inverter']);
const SERVICEABLE = new Set<string>(['ups', 'capacitor_bank']);
const SWITCHES = new Set<string>(SWITCH_TYPES);
const LOAD_BREAK = new Set<string>(['circuit_breaker', 'ats', 'tie_switch']);
const ID_PREFIX: Record<DeviceType, string> = {
  utility_feed: 'UTIL',
  generator: 'GEN',
  solar_inverter: 'PV',
  ups: 'UPS',
  capacitor_bank: 'CAP',
  circuit_breaker: 'CB',
  disconnect: 'DS',
  tie_switch: 'TIE',
  ats: 'ATS',
  transformer: 'TX',
  bus: 'BUS',
};

/** The tie-break written out: fewer hops, then this type rank, then lowest id. */
const TYPE_RANK: Record<string, number> = {
  circuit_breaker: 0,
  disconnect: 1,
  tie_switch: 2,
  ats: 3,
};

interface PlanCase {
  network: Network;
  zone: { deviceIds: string[]; linkIds: string[] };
  locked: string[];
}

const planCaseArb: fc.Arbitrary<PlanCase> = fc
  .record({
    switchCount: fc.integer({ min: 1, max: 12 }),
    otherCount: fc.integer({ min: 2, max: 7 }),
  })
  .chain(({ switchCount, otherCount }) => {
    const n = switchCount + otherCount;
    return fc.record({
      switchTypes: fc.array(fc.constantFrom(...SWITCH_TYPES), {
        minLength: switchCount,
        maxLength: switchCount,
      }),
      otherTypes: fc.array(fc.constantFrom(...OTHER_TYPES), {
        minLength: otherCount,
        maxLength: otherCount,
      }),
      placement: fc.array(fc.integer({ min: 0, max: 1_000_000 }), { minLength: n, maxLength: n }),
      states: fc.array(fc.constantFrom<SwitchState>('open', 'closed', 'closed'), {
        minLength: n,
        maxLength: n,
      }),
      selfClose: fc.array(fc.boolean(), { minLength: n, maxLength: n }),
      parents: fc.array(fc.nat(), { minLength: n, maxLength: n }),
      extra: fc.array(fc.tuple(fc.nat(n - 1), fc.nat(n - 1)), { maxLength: 6 }),
      allowSourceInZone: fc.integer({ min: 0, max: 7 }).map((value) => value === 0),
      zoneDevices: fc.uniqueArray(fc.nat(n - 1), { minLength: 0, maxLength: 3 }),
      zoneLinks: fc.uniqueArray(fc.nat(n + 3), { minLength: 0, maxLength: 1 }),
      locked: fc.uniqueArray(fc.nat(n - 1), { maxLength: 5 }),
    });
  })
  .map((raw) => {
    const types: DeviceType[] = [...raw.switchTypes, ...raw.otherTypes];
    const order = types
      .map((_, index) => index)
      .sort((a, b) => (raw.placement[a] ?? 0) - (raw.placement[b] ?? 0) || a - b);
    const devices: NetworkDevice[] = order.map((typeIndex, position) => {
      const type = types[typeIndex] ?? 'bus';
      const selfClose = raw.selfClose[position] ?? false;
      const device: NetworkDevice = {
        id: `${ID_PREFIX[type]}-${String(position).padStart(2, '0')}`,
        type,
        name: `${type} ${position}`,
        state: raw.states[position] ?? 'closed',
      };
      if (type === 'generator' || type === 'tie_switch') {
        device.canSelfClose = selfClose;
      }
      return device;
    });
    const links: NetworkLink[] = [];
    for (let index = 1; index < devices.length; index += 1) {
      const parent = devices[(raw.parents[index] ?? 0) % index];
      const child = devices[index];
      if (parent && child) {
        links.push({ id: `L-${links.length}`, from: parent.id, to: child.id, kind: 'cable' });
      }
    }
    for (const [a, b] of raw.extra) {
      const from = devices[a];
      const to = devices[b];
      if (from && to && a !== b) {
        links.push({ id: `L-${links.length}`, from: from.id, to: to.id, kind: 'cable' });
      }
    }
    const zoneDeviceIds = raw.zoneDevices.flatMap((index) => {
      const found = devices[index];
      if (!found || (CONTINUOUS.has(found.type) && !raw.allowSourceInZone)) {
        return [];
      }
      return [found.id];
    });
    const zoneLinkIds = raw.zoneLinks.flatMap((index) => {
      const found = links[index];
      return found ? [found.id] : [];
    });
    if (zoneDeviceIds.length === 0 && zoneLinkIds.length === 0) {
      const fallback = devices.find((d) => d.type === 'bus') ?? devices[devices.length - 1];
      if (fallback) {
        zoneDeviceIds.push(fallback.id);
      }
    }
    const locked = raw.locked.flatMap((index) => {
      const found = devices[index];
      return found ? [found.id] : [];
    });
    return {
      network: { devices, links },
      zone: { deviceIds: zoneDeviceIds, linkIds: zoneLinkIds },
      locked,
    };
  });

/** Decision 11 worst-case walk, written independently of the engine helper. */
function isolates(planCase: PlanCase, openIds: ReadonlySet<string>): boolean {
  const zone = new Set(planCase.zone.deviceIds);
  const locked = new Set(planCase.locked);
  const devices = planCase.network.devices.map((d): NetworkDevice => {
    if (zone.has(d.id)) {
      if (SERVICEABLE.has(d.type)) {
        return { ...d, type: 'bus', state: 'closed' };
      }
      return SWITCHES.has(d.type) || CONTINUOUS.has(d.type) ? { ...d, state: 'closed' } : { ...d };
    }
    if (SWITCHES.has(d.type)) {
      const stays = openIds.has(d.id) || (d.state === 'open' && locked.has(d.id));
      return { ...d, state: stays ? 'open' : 'closed' };
    }
    return CONTINUOUS.has(d.type) || SERVICEABLE.has(d.type) ? { ...d, state: 'closed' } : { ...d };
  });
  const walkLocked = new Set<string>([...planCase.locked].filter((id) => !zone.has(id)));
  for (const id of openIds) {
    walkLocked.add(id);
  }
  const walk = walkNetwork(
    { devices, links: planCase.network.links },
    { lockedDeviceIds: walkLocked, treatUnlockedTieAsLive: true },
  );
  const live = new Set(walk.energizedDeviceIds);
  if (planCase.zone.deviceIds.some((id) => live.has(id))) {
    return false;
  }
  for (const linkId of planCase.zone.linkIds) {
    const link = planCase.network.links.find((l) => l.id === linkId);
    if (link && (live.has(link.from) || live.has(link.to))) {
      return false;
    }
  }
  return true;
}

function neighborsOf(planCase: PlanCase, id: string): string[] {
  const out: string[] = [];
  for (const link of planCase.network.links) {
    if (link.from === id && link.to !== id) {
      out.push(link.to);
    } else if (link.to === id && link.from !== id) {
      out.push(link.from);
    }
  }
  return out;
}

function mandatoryCuts(planCase: PlanCase): Set<string> {
  const byId = new Map(planCase.network.devices.map((d) => [d.id, d]));
  const zone = new Set(planCase.zone.deviceIds);
  const locked = new Set(planCase.locked);
  const out = new Set<string>();
  for (const id of zone) {
    if (!SERVICEABLE.has(byId.get(id)?.type ?? '')) {
      continue;
    }
    for (const nb of neighborsOf(planCase, id)) {
      const d = byId.get(nb);
      if (d && SWITCHES.has(d.type) && !zone.has(nb) && !(d.state === 'open' && locked.has(nb))) {
        out.add(nb);
      }
    }
  }
  return out;
}

function hopsFromZone(planCase: PlanCase): Map<string, number> {
  const hops = new Map<string, number>();
  const queue: string[] = [];
  for (const id of planCase.zone.deviceIds) {
    hops.set(id, 0);
    queue.push(id);
  }
  for (const linkId of planCase.zone.linkIds) {
    const link = planCase.network.links.find((l) => l.id === linkId);
    for (const end of link ? [link.from, link.to] : []) {
      if (!hops.has(end)) {
        hops.set(end, 1);
        queue.push(end);
      }
    }
  }
  for (let head = 0; head < queue.length; head += 1) {
    const current = queue[head] as string;
    for (const nb of neighborsOf(planCase, current)) {
      if (!hops.has(nb)) {
        hops.set(nb, (hops.get(current) ?? 0) + 1);
        queue.push(nb);
      }
    }
  }
  return hops;
}

function* combinations(items: readonly string[], size: number, start = 0): Generator<string[]> {
  if (size === 0) {
    yield [];
    return;
  }
  for (let index = start; index <= items.length - size; index += 1) {
    for (const rest of combinations(items, size - 1, index + 1)) {
      yield [items[index] as string, ...rest];
    }
  }
}

type BruteResult =
  | { feasible: false }
  | { feasible: true; mandatory: string[]; best: string[]; minSize: number };

function bruteForce(planCase: PlanCase): BruteResult {
  const byId = new Map(planCase.network.devices.map((d) => [d.id, d]));
  const zone = new Set(planCase.zone.deviceIds);
  const locked = new Set(planCase.locked);
  const mandatory = mandatoryCuts(planCase);
  const candidates = planCase.network.devices
    .filter(
      (d) =>
        SWITCHES.has(d.type) &&
        !zone.has(d.id) &&
        !mandatory.has(d.id) &&
        !(d.state === 'open' && locked.has(d.id)),
    )
    .map((d) => d.id)
    .sort(compareIds);

  if (!isolates(planCase, new Set([...mandatory, ...candidates]))) {
    return { feasible: false };
  }

  const hops = hopsFromZone(planCase);
  const rankKey = (id: string): [number, number, string] => [
    hops.get(id) ?? Number.MAX_SAFE_INTEGER,
    TYPE_RANK[byId.get(id)?.type ?? ''] ?? 9,
    id,
  ];
  const compareKey = (a: string, b: string): number => {
    const [ha, ta, ia] = rankKey(a);
    const [hb, tb, ib] = rankKey(b);
    return ha - hb || ta - tb || compareIds(ia, ib);
  };
  const compareSubsets = (a: string[], b: string[]): number => {
    for (let index = 0; index < a.length; index += 1) {
      const delta = compareKey(a[index] as string, b[index] as string);
      if (delta !== 0) {
        return delta;
      }
    }
    return 0;
  };

  for (let size = 0; size <= candidates.length; size += 1) {
    let best: string[] | null = null;
    for (const subset of combinations(candidates, size)) {
      if (!isolates(planCase, new Set([...mandatory, ...subset]))) {
        continue;
      }
      const ranked = [...subset].sort(compareKey);
      if (best === null || compareSubsets(ranked, best) < 0) {
        best = ranked;
      }
    }
    if (best !== null) {
      return {
        feasible: true,
        mandatory: [...mandatory].sort(compareIds),
        best: [...best].sort(compareIds),
        minSize: mandatory.size + size,
      };
    }
  }
  return { feasible: false };
}

function checkOrderInvariants(plan: IsolationPlan, network: Network): void {
  const byId = new Map(network.devices.map((d) => [d.id, d]));
  const steps = plan.switchingSteps;
  expect(steps.map((s) => s.index)).toEqual(steps.map((_, i) => i + 1));
  expect(plan.restoreSteps.map((s) => s.index)).toEqual(plan.restoreSteps.map((_, i) => i + 1));

  const at = (kind: PlanStep['kind']): number[] =>
    steps.flatMap((s, i) => (s.kind === kind ? [i] : []));
  const opens = at('open');
  const loadBreakOpens = opens.filter((i) => LOAD_BREAK.has(byId.get(steps[i]?.deviceIds[0] ?? '')?.type ?? ''));
  const disconnectOpens = opens.filter((i) => byId.get(steps[i]?.deviceIds[0] ?? '')?.type === 'disconnect');
  if (loadBreakOpens.length > 0 && disconnectOpens.length > 0) {
    expect(Math.max(...loadBreakOpens)).toBeLessThan(Math.min(...disconnectOpens));
  }
  for (const i of disconnectOpens) {
    expect(typeof steps[i]?.offLoad).toBe('boolean');
  }

  const cutIds = plan.cutPoints.map((p) => p.deviceId).sort(compareIds);
  const lockSteps = at('lock').map((i) => steps[i] as PlanStep);
  expect(lockSteps.every((s) => s.deviceIds.length === 1)).toBe(true);
  expect(lockSteps.map((s) => s.deviceIds[0] as string).sort(compareIds)).toEqual(cutIds);

  for (const id of plan.alreadyLocked) {
    expect(steps.some((s) => (s.kind === 'open' || s.kind === 'lock') && s.deviceIds.includes(id))).toBe(
      false,
    );
  }

  const opened = opens.map((i) => steps[i]?.deviceIds[0] as string).sort(compareIds);
  expect(opened).toEqual(cutIds.filter((id) => byId.get(id)?.state === 'closed'));

  const tests = at('test');
  const grounds = at('ground');
  expect(tests).toHaveLength(1);
  expect(grounds).toEqual([steps.length - 1]);
  expect(tests[0]).toBe(steps.length - 2);
  const lastLock = Math.max(-1, ...at('lock'));
  if (opens.length > 0) {
    expect(Math.max(...opens)).toBeLessThan(Math.min(...at('lock')));
  }
  for (const i of at('discharge')) {
    expect(i).toBeGreaterThan(lastLock);
    expect(i).toBeLessThan(tests[0] as number);
  }
  expect(at('discharge').map((i) => steps[i]?.deviceIds[0])).toEqual(plan.dischargeDeviceIds);

  const inverse: Record<string, string> = { open: 'close', lock: 'remove_lock', ground: 'remove_ground' };
  const invertible = steps.filter((s) => s.kind in inverse).reverse();
  expect(plan.restoreSteps.map((s) => [s.kind, s.deviceIds])).toEqual(
    invertible.map((s) => [inverse[s.kind], s.deviceIds]),
  );
}

interface Tally {
  types: Set<string>;
  autoGenerators: number;
  manualGenerators: number;
  zoneCables: number;
  serviceableInZonePlans: number;
  lockedOpenSwitches: number;
  lockedClosedSwitches: number;
  openTies: number;
  closedTies: number;
  transformers: number;
  reasons: Set<string>;
  plans: number;
  multiCut: number;
}

function newTally(): Tally {
  return {
    types: new Set(),
    autoGenerators: 0,
    manualGenerators: 0,
    zoneCables: 0,
    serviceableInZonePlans: 0,
    lockedOpenSwitches: 0,
    lockedClosedSwitches: 0,
    openTies: 0,
    closedTies: 0,
    transformers: 0,
    reasons: new Set(),
    plans: 0,
    multiCut: 0,
  };
}

function runCase(planCase: PlanCase, tally?: Tally): void {
  const brute = bruteForce(planCase);
  const zoneInput: Zone = planCase.zone;
  const result = planIsolation(planCase.network, zoneInput, { lockedDeviceIds: planCase.locked });
  const byId = new Map(planCase.network.devices.map((d) => [d.id, d]));
  const continuousInZone = planCase.zone.deviceIds.find((id) =>
    CONTINUOUS.has(byId.get(id)?.type ?? ''),
  );

  if (tally) {
    const locked = new Set(planCase.locked);
    for (const d of planCase.network.devices) {
      tally.types.add(d.type);
      if (d.type === 'generator') {
        if (d.canSelfClose) {
          tally.autoGenerators += 1;
        } else {
          tally.manualGenerators += 1;
        }
      }
      if (d.type === 'tie_switch') {
        if (d.state === 'open') {
          tally.openTies += 1;
        } else {
          tally.closedTies += 1;
        }
      }
      if (d.type === 'transformer') {
        tally.transformers += 1;
      }
      if (SWITCHES.has(d.type) && locked.has(d.id)) {
        if (d.state === 'open') {
          tally.lockedOpenSwitches += 1;
        } else {
          tally.lockedClosedSwitches += 1;
        }
      }
    }
    tally.zoneCables += planCase.zone.linkIds.length;
  }

  if (!brute.feasible) {
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe(continuousInZone ? 'CONTINUOUS_SOURCE_IN_ZONE' : 'NO_VALID_CUT');
      expect('cutPoints' in result).toBe(false);
      tally?.reasons.add(result.reason);
    }
    return;
  }

  expect(continuousInZone).toBeUndefined();
  expect(result.ok).toBe(true);
  if (!result.ok) {
    return;
  }
  const cutIds = result.cutPoints.map((p) => p.deviceId).sort(compareIds);
  expect(cutIds).toHaveLength(brute.minSize);
  for (const id of cutIds) {
    expect(SWITCHES.has(byId.get(id)?.type ?? '')).toBe(true);
  }
  expect(isolates(planCase, new Set(cutIds))).toBe(true);
  expect(result.cutPoints.filter((p) => p.mandatory).map((p) => p.deviceId)).toEqual(brute.mandatory);
  expect(result.cutPoints.filter((p) => !p.mandatory).map((p) => p.deviceId)).toEqual(brute.best);
  checkOrderInvariants(result, planCase.network);

  if (tally) {
    tally.plans += 1;
    if (cutIds.length >= 2) {
      tally.multiCut += 1;
    }
    if (result.dischargeDeviceIds.length > 0) {
      tally.serviceableInZonePlans += 1;
    }
  }
}

describe('isolation plan properties', () => {
  it(
    'matches brute force on the fixed seed and covers every device kind',
    () => {
      const tally = newTally();
      fc.assert(
        fc.property(planCaseArb, (planCase) => {
          runCase(planCase, tally);
        }),
        { seed: FIXED_SEED, numRuns: 1000 },
      );
      expect([...tally.types].sort()).toEqual(
        [
          'ats',
          'bus',
          'capacitor_bank',
          'circuit_breaker',
          'disconnect',
          'generator',
          'solar_inverter',
          'tie_switch',
          'transformer',
          'ups',
          'utility_feed',
        ],
      );
      expect(tally.autoGenerators).toBeGreaterThan(0);
      expect(tally.manualGenerators).toBeGreaterThan(0);
      expect(tally.openTies).toBeGreaterThan(0);
      expect(tally.closedTies).toBeGreaterThan(0);
      expect(tally.transformers).toBeGreaterThan(0);
      expect(tally.zoneCables).toBeGreaterThan(0);
      expect(tally.serviceableInZonePlans).toBeGreaterThan(0);
      expect(tally.lockedOpenSwitches).toBeGreaterThan(0);
      expect(tally.lockedClosedSwitches).toBeGreaterThan(0);
      expect([...tally.reasons].sort()).toEqual(['CONTINUOUS_SOURCE_IN_ZONE', 'NO_VALID_CUT']);
      expect(tally.plans).toBeGreaterThan(400);
      expect(tally.multiCut).toBeGreaterThan(80);
    },
    PROPERTY_TIMEOUT_MS,
  );

  it(
    'matches brute force on a fresh random seed',
    () => {
      fc.assert(
        fc.property(planCaseArb, (planCase) => {
          runCase(planCase);
        }),
        { numRuns: 500 },
      );
    },
    PROPERTY_TIMEOUT_MS,
  );
});
