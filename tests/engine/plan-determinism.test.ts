import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { planIsolation } from '../../src/engine/plan';
import type {
  DeviceType,
  IsolationPlanResult,
  Network,
  NetworkDevice,
  NetworkLink,
} from '../../src/engine/types';

const TEST_TIMEOUT_MS = 30_000;
const RUNS = 50;

const HOSPITAL: Network = (
  JSON.parse(
    readFileSync(resolve(process.cwd(), 'tests/engine/golden/hospital-substation.json'), 'utf8'),
  ) as { network: Network }
).network;

function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key]);
    }
  }
  return value;
}

/** Deterministic Fisher-Yates driven by a small linear congruential generator. */
function shuffled<T>(items: readonly T[], seed: number): T[] {
  const out = [...items];
  let state = seed >>> 0;
  for (let index = out.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const pick = state % (index + 1);
    const held = out[index] as T;
    out[index] = out[pick] as T;
    out[pick] = held;
  }
  return out;
}

const CASES: Array<{ name: string; zone: { deviceIds: string[]; linkIds?: string[] }; locked: string[] }> = [
  { name: 'Bay 3 breaker replacement', zone: { deviceIds: ['CB-F3'] }, locked: [] },
  { name: 'Theatre UPS service', zone: { deviceIds: ['UPS-1'] }, locked: [] },
  { name: 'Capacitor bank', zone: { deviceIds: ['CAP-1'] }, locked: [] },
  { name: 'Bay 3 with TIE-1 locked open', zone: { deviceIds: ['CB-F3'] }, locked: ['TIE-1'] },
  {
    name: 'Zone cable and devices',
    zone: { deviceIds: ['BAY-3', 'DS-F3'], linkIds: ['L-BUSB-CBF4'] },
    locked: ['ATS-1'],
  },
  { name: 'Generator in zone', zone: { deviceIds: ['GEN-G2'] }, locked: [] },
];

describe('planIsolation determinism', () => {
  for (const testCase of CASES) {
    it(
      `${testCase.name}: same plan across ${RUNS} runs and any input order`,
      () => {
        const network = deepFreeze(structuredClone(HOSPITAL));
        const zone = deepFreeze(structuredClone(testCase.zone));
        const locked = deepFreeze([...testCase.locked]);
        const snapshot = JSON.stringify({ network, zone, locked });

        const first = planIsolation(network, zone, { lockedDeviceIds: locked });
        for (let run = 1; run < RUNS; run += 1) {
          expect(planIsolation(network, zone, { lockedDeviceIds: locked })).toEqual(first);
        }

        for (let seed = 1; seed <= RUNS; seed += 1) {
          const reordered: Network = deepFreeze({
            devices: shuffled(network.devices, seed),
            links: shuffled(network.links, seed * 7919),
          });
          const reorderedZone = deepFreeze({
            deviceIds: shuffled(zone.deviceIds, seed),
            linkIds: zone.linkIds ? shuffled(zone.linkIds, seed) : undefined,
          });
          const result: IsolationPlanResult = planIsolation(reordered, reorderedZone, {
            lockedDeviceIds: shuffled(locked, seed),
          });
          expect(result).toEqual(first);
        }

        expect(JSON.stringify({ network, zone, locked })).toBe(snapshot);
        expect(JSON.stringify(first)).not.toMatch(/\d{4}-\d{2}-\d{2}T/);
      },
      TEST_TIMEOUT_MS,
    );
  }
});

/** A long radial plant: one utility, a main bus, many feeders and backup sources. */
function largeNetwork(feeders: number): Network {
  const devices: NetworkDevice[] = [];
  const links: NetworkLink[] = [];
  const add = (id: string, type: DeviceType, extra: Partial<NetworkDevice> = {}): void => {
    devices.push({ id, type, name: `Name ${id}`, state: 'closed', ...extra });
  };
  const link = (from: string, to: string): void => {
    links.push({ id: `L-${links.length}`, from, to, kind: 'cable' });
  };
  add('UTIL', 'utility_feed');
  add('CB-MAIN', 'circuit_breaker');
  add('BUS-MAIN', 'bus');
  link('UTIL', 'CB-MAIN');
  link('CB-MAIN', 'BUS-MAIN');
  for (let index = 0; index < feeders; index += 1) {
    const n = String(index).padStart(3, '0');
    add(`CB-${n}`, 'circuit_breaker');
    add(`DS-${n}`, 'disconnect');
    add(`BUS-${n}`, 'bus');
    link('BUS-MAIN', `CB-${n}`);
    link(`CB-${n}`, `DS-${n}`);
    link(`DS-${n}`, `BUS-${n}`);
    if (index % 5 === 0) {
      add(`GEN-${n}`, 'generator', { canSelfClose: true });
      add(`ATS-${n}`, 'ats');
      link(`GEN-${n}`, `ATS-${n}`);
      link(`ATS-${n}`, `BUS-${n}`);
    }
    if (index % 7 === 0 && index > 0) {
      const previous = String(index - 1).padStart(3, '0');
      add(`TIE-${n}`, 'tie_switch', { state: 'open' });
      link(`BUS-${previous}`, `TIE-${n}`);
      link(`TIE-${n}`, `BUS-${n}`);
    }
  }
  return { devices, links };
}

describe('planIsolation performance', () => {
  it(
    'plans a network of about 300 devices in well under the resolver limit',
    () => {
      const network = largeNetwork(85);
      expect(network.devices.length).toBeGreaterThanOrEqual(290);
      expect(network.devices.length).toBeLessThanOrEqual(320);

      const started = Date.now();
      const results = [
        planIsolation(network, { deviceIds: ['BUS-MAIN'] }),
        planIsolation(network, { deviceIds: ['BUS-042'] }),
        planIsolation(network, { deviceIds: ['BUS-035', 'BUS-036'] }),
      ];
      const elapsed = Date.now() - started;

      for (const result of results) {
        expect(result.ok).toBe(true);
      }
      expect(elapsed).toBeLessThan(2_000);
    },
    TEST_TIMEOUT_MS,
  );
});
