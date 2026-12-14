import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isSourceDeviceType,
  type Network,
  type NetworkDevice,
  type NetworkLink,
} from '../../src/engine/types';
import { parseNetworkCsv, SAMPLE_NETWORK_CSV } from '../../src/shared/csv';
import type { SiteDevice, SiteLink } from '../../src/shared/types';
import {
  addDeviceToDraft,
  connectDevicesInDraft,
} from '../../static/network-ui/src/deadbus-network/editorState';
import {
  computeBusGeometries,
  findDeviceOverlaps,
  findLineDeviceIntersections,
  LAYOUT_GRID_SIZE,
  layoutNetwork,
  routeOrthogonalLinks,
  type RoutedLink,
} from '../../src/engine/layout';

interface GoldenFixture {
  network: {
    devices: Array<NetworkDevice & { x: number; y: number }>;
    links: NetworkLink[];
  };
}

function loadHospitalFixture(): GoldenFixture {
  const path = resolve(
    process.cwd(),
    'tests/engine/golden/hospital-substation.json',
  );
  return JSON.parse(readFileSync(path, 'utf8')) as GoldenFixture;
}

function stripCoordinates(network: Network): Network {
  return {
    devices: network.devices.map(({ x: _x, y: _y, ...rest }) => rest),
    links: network.links.map((link) => ({ ...link })),
  };
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const copy = [...items];
  let state = seed >>> 0;
  for (let i = copy.length - 1; i > 0; i -= 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    const j = state % (i + 1);
    const tmp = copy[i]!;
    copy[i] = copy[j]!;
    copy[j] = tmp;
  }
  return copy;
}

function assertAllSegmentsOrthogonal(routes: readonly RoutedLink[]): void {
  for (const route of routes) {
    expect(route.points.length).toBeGreaterThanOrEqual(2);
    for (let i = 0; i < route.points.length - 1; i += 1) {
      const a = route.points[i]!;
      const b = route.points[i + 1]!;
      const isHorizontal = a.y === b.y;
      const isVertical = a.x === b.x;
      expect(
        isHorizontal || isVertical,
        `Non-orthogonal segment on ${route.linkId}: (${a.x},${a.y}) -> (${b.x},${b.y})`,
      ).toBe(true);
    }
  }
}

function buildGeneratedRingNetwork(): Network {
  const devices: NetworkDevice[] = [
    { id: 'UTIL-1', type: 'utility_feed', name: 'Utility Feed 1', state: 'closed' },
    { id: 'CB-U1', type: 'circuit_breaker', name: 'Utility Breaker 1', state: 'closed' },
    { id: 'GEN-1', type: 'generator', name: 'Standby Generator 1', state: 'closed', canSelfClose: true },
    { id: 'ATS-1', type: 'ats', name: 'Transfer Switch 1', state: 'closed', canSelfClose: true },
    { id: 'BUS-1', type: 'bus', name: 'Ring Bus 1', state: 'closed' },
    { id: 'TIE-1', type: 'tie_switch', name: 'Ring Tie 1', state: 'open' },
    { id: 'BUS-2', type: 'bus', name: 'Ring Bus 2', state: 'closed' },
    { id: 'CB-R1', type: 'circuit_breaker', name: 'Ring Breaker R1', state: 'closed' },
    { id: 'BUS-3', type: 'bus', name: 'Ring Bus 3', state: 'closed' },
    { id: 'CB-R2', type: 'circuit_breaker', name: 'Ring Breaker R2', state: 'closed' },
    { id: 'BUS-4', type: 'bus', name: 'Ring Bus 4', state: 'closed' },
    { id: 'CB-R3', type: 'circuit_breaker', name: 'Ring Breaker R3', state: 'closed' },
    { id: 'CB-L1', type: 'circuit_breaker', name: 'Load Breaker 1', state: 'closed' },
    { id: 'LOAD-1', type: 'bus', name: 'Load Panel 1', state: 'closed' },
    { id: 'CB-L2', type: 'circuit_breaker', name: 'Load Breaker 2', state: 'closed' },
    { id: 'LOAD-2', type: 'bus', name: 'Load Panel 2', state: 'closed' },
  ];

  const links: NetworkLink[] = [
    { id: 'L-1', from: 'UTIL-1', to: 'CB-U1', kind: 'cable' },
    { id: 'L-2', from: 'CB-U1', to: 'BUS-1', kind: 'cable' },
    { id: 'L-3', from: 'GEN-1', to: 'ATS-1', kind: 'cable' },
    { id: 'L-4', from: 'ATS-1', to: 'BUS-2', kind: 'cable' },
    { id: 'L-5', from: 'BUS-1', to: 'TIE-1', kind: 'cable' },
    { id: 'L-6', from: 'TIE-1', to: 'BUS-2', kind: 'cable' },
    { id: 'L-7', from: 'BUS-2', to: 'CB-R1', kind: 'cable' },
    { id: 'L-8', from: 'CB-R1', to: 'BUS-3', kind: 'cable' },
    { id: 'L-9', from: 'BUS-3', to: 'CB-R2', kind: 'cable' },
    { id: 'L-10', from: 'CB-R2', to: 'BUS-4', kind: 'cable' },
    { id: 'L-11', from: 'BUS-4', to: 'CB-R3', kind: 'cable' },
    { id: 'L-12', from: 'CB-R3', to: 'BUS-1', kind: 'cable' },
    { id: 'L-13', from: 'BUS-3', to: 'CB-L1', kind: 'cable' },
    { id: 'L-14', from: 'CB-L1', to: 'LOAD-1', kind: 'cable' },
    { id: 'L-15', from: 'BUS-4', to: 'CB-L2', kind: 'cable' },
    { id: 'L-16', from: 'CB-L2', to: 'LOAD-2', kind: 'cable' },
  ];

  return { devices, links };
}

function buildSwitchCycleRingNetwork(): Network {
  const devices: NetworkDevice[] = [
    { id: 'UTIL-1', type: 'utility_feed', name: 'Utility Feed', state: 'closed' },
    { id: 'CB-1', type: 'circuit_breaker', name: 'Breaker 1', state: 'closed' },
    { id: 'CB-2', type: 'circuit_breaker', name: 'Breaker 2', state: 'closed' },
    { id: 'CB-3', type: 'circuit_breaker', name: 'Breaker 3', state: 'closed' },
    { id: 'CB-4', type: 'circuit_breaker', name: 'Breaker 4', state: 'closed' },
    { id: 'CB-5', type: 'circuit_breaker', name: 'Breaker 5', state: 'closed' },
    { id: 'CB-6', type: 'circuit_breaker', name: 'Breaker 6', state: 'closed' },
  ];

  const links: NetworkLink[] = [
    { id: 'L-U1', from: 'UTIL-1', to: 'CB-1', kind: 'cable' },
    { id: 'L-12', from: 'CB-1', to: 'CB-2', kind: 'cable' },
    { id: 'L-23', from: 'CB-2', to: 'CB-3', kind: 'cable' },
    { id: 'L-34', from: 'CB-3', to: 'CB-4', kind: 'cable' },
    { id: 'L-45', from: 'CB-4', to: 'CB-5', kind: 'cable' },
    { id: 'L-56', from: 'CB-5', to: 'CB-6', kind: 'cable' },
    { id: 'L-61', from: 'CB-6', to: 'CB-1', kind: 'cable' },
    { id: 'L-25', from: 'CB-2', to: 'CB-5', kind: 'cable' },
  ];

  return { devices, links };
}

function findForeignOverlaps(routes: readonly RoutedLink[]): string[] {
  const found: string[] = [];
  for (let i = 0; i < routes.length; i += 1) {
    for (let j = i + 1; j < routes.length; j += 1) {
      const a = routes[i]!;
      const b = routes[j]!;
      if ([a.from, a.to].some((id) => id === b.from || id === b.to)) continue;
      for (let p = 0; p + 1 < a.points.length; p += 1) {
        for (let q = 0; q + 1 < b.points.length; q += 1) {
          const a1 = a.points[p]!;
          const a2 = a.points[p + 1]!;
          const b1 = b.points[q]!;
          const b2 = b.points[q + 1]!;
          const sameRow = a1.y === a2.y && b1.y === b2.y && a1.y === b1.y;
          const sameCol = a1.x === a2.x && b1.x === b2.x && a1.x === b1.x;
          const axis = sameRow ? 'x' : sameCol ? 'y' : null;
          if (!axis) continue;
          const lo = Math.max(Math.min(a1[axis], a2[axis]), Math.min(b1[axis], b2[axis]));
          const hi = Math.min(Math.max(a1[axis], a2[axis]), Math.max(b1[axis], b2[axis]));
          if (hi > lo) found.push(`${a.linkId}~${b.linkId}`);
        }
      }
    }
  }
  return found;
}

describe('auto-layout and obstacle-avoiding cable router', () => {
  it('stays pure with zero Forge or browser imports', () => {
    const source = readFileSync(
      resolve(process.cwd(), 'src/engine/layout.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/from\s+['"]@forge\//);
    expect(source).not.toMatch(/\b(window|document|HTMLElement|SVGElement)\b/);
  });

  it('lays out the hospital substation seed on the 16-unit grid with sources at top, no overlaps and no line through a device', () => {
    const fixture = loadHospitalFixture();
    const input = stripCoordinates(fixture.network);
    const result = layoutNetwork(input);

    expect(result.devices).toHaveLength(25);
    expect(result.links).toHaveLength(24);
    expect(result.routes).toHaveLength(24);

    // Every coordinate is an integer multiple of 16.
    for (const device of result.devices) {
      expect(Number.isInteger(device.x)).toBe(true);
      expect(Number.isInteger(device.y)).toBe(true);
      expect(device.x % LAYOUT_GRID_SIZE).toBe(0);
      expect(device.y % LAYOUT_GRID_SIZE).toBe(0);
    }

    // All sources sit on the top tier.
    const minY = Math.min(...result.devices.map((d) => d.y));
    const sources = result.devices.filter((d) => isSourceDeviceType(d.type));
    expect(sources.length).toBe(5);
    for (const src of sources) {
      expect(src.y).toBe(minY);
    }

    // Main buses and tie switch share a horizontal bus row with TIE-1 between BUS-A and BUS-B.
    const byId = new Map(result.devices.map((d) => [d.id, d]));
    const busA = byId.get('BUS-A')!;
    const busB = byId.get('BUS-B')!;
    const tie1 = byId.get('TIE-1')!;
    expect(busA.y).toBe(busB.y);
    expect(tie1.y).toBe(busA.y);
    expect(tie1.x).toBeGreaterThan(Math.min(busA.x, busB.x));
    expect(tie1.x).toBeLessThan(Math.max(busA.x, busB.x));
    expect(busA.y).toBeGreaterThan(minY);

    // Zero overlaps and zero line-through-device intersections.
    expect(
      findDeviceOverlaps(result.devices, result.busGeometries, 8),
    ).toEqual([]);
    expect(
      findLineDeviceIntersections(
        result.devices,
        result.links,
        result.routes,
        result.busGeometries,
      ),
    ).toEqual([]);
    assertAllSegmentsOrthogonal(result.routes);
  });

  it('produces identical layouts for the hospital substation regardless of input device/link order', () => {
    const fixture = loadHospitalFixture();
    const baseInput = stripCoordinates(fixture.network);
    const baseline = layoutNetwork(baseInput);

    for (const seed of [1, 7, 42, 999]) {
      const shuffled: Network = {
        devices: seededShuffle(baseInput.devices, seed),
        links: seededShuffle(baseInput.links, seed + 17),
      };
      const next = layoutNetwork(shuffled);

      expect(
        next.devices.map((d) => ({ id: d.id, x: d.x, y: d.y })),
      ).toEqual(baseline.devices.map((d) => ({ id: d.id, x: d.x, y: d.y })));
      expect(next.routes).toEqual(baseline.routes);
    }
  });

  it('routes the hand-placed hospital seed coordinates with zero overlaps and zero line intersections', () => {
    const fixture = loadHospitalFixture();
    const busGeometries = computeBusGeometries(
      fixture.network.devices,
      fixture.network.links,
    );
    const routes = routeOrthogonalLinks(
      fixture.network.devices,
      fixture.network.links,
      busGeometries,
    );

    expect(routes).toHaveLength(fixture.network.links.length);
    expect(
      findDeviceOverlaps(fixture.network.devices, busGeometries, 8),
    ).toEqual([]);
    expect(
      findLineDeviceIntersections(
        fixture.network.devices,
        fixture.network.links,
        routes,
        busGeometries,
      ),
    ).toEqual([]);
    assertAllSegmentsOrthogonal(routes);
  });

  it('lays out a generated multi-bus ring network with no overlaps, no line through a device, and deterministic output', () => {
    const ring = buildGeneratedRingNetwork();
    const result = layoutNetwork(ring);

    expect(result.devices).toHaveLength(ring.devices.length);
    expect(result.routes).toHaveLength(ring.links.length);

    for (const device of result.devices) {
      expect(device.x % LAYOUT_GRID_SIZE).toBe(0);
      expect(device.y % LAYOUT_GRID_SIZE).toBe(0);
    }

    const minY = Math.min(...result.devices.map((d) => d.y));
    for (const src of result.devices.filter((d) => isSourceDeviceType(d.type))) {
      expect(src.y).toBe(minY);
    }

    expect(
      findDeviceOverlaps(result.devices, result.busGeometries, 8),
    ).toEqual([]);
    expect(
      findLineDeviceIntersections(
        result.devices,
        result.links,
        result.routes,
        result.busGeometries,
      ),
    ).toEqual([]);
    assertAllSegmentsOrthogonal(result.routes);

    // Determinism under shuffled input order.
    const shuffled = layoutNetwork({
      devices: seededShuffle(ring.devices, 12345),
      links: seededShuffle(ring.links, 54321),
    });
    expect(
      shuffled.devices.map((d) => ({ id: d.id, x: d.x, y: d.y })),
    ).toEqual(result.devices.map((d) => ({ id: d.id, x: d.x, y: d.y })));
    expect(shuffled.routes).toEqual(result.routes);
  });

  it('lays out a cross-linked switch cycle with zero line-through-device intersections', () => {
    const cycle = buildSwitchCycleRingNetwork();
    const result = layoutNetwork(cycle);

    for (const device of result.devices) {
      expect(device.x % LAYOUT_GRID_SIZE).toBe(0);
      expect(device.y % LAYOUT_GRID_SIZE).toBe(0);
    }

    expect(
      findDeviceOverlaps(result.devices, result.busGeometries, 8),
    ).toEqual([]);
    expect(
      findLineDeviceIntersections(
        result.devices,
        result.links,
        result.routes,
        result.busGeometries,
      ),
    ).toEqual([]);
    assertAllSegmentsOrthogonal(result.routes);
  });

  it('handles edge cases: empty network, single node, disconnected components, and bus tie', () => {
    // Empty network
    const empty = layoutNetwork({ devices: [], links: [] });
    expect(empty.devices).toEqual([]);
    expect(empty.links).toEqual([]);
    expect(empty.routes).toEqual([]);

    // Single node
    const single = layoutNetwork({
      devices: [
        { id: 'UTIL-1', type: 'utility_feed', name: 'Solo Feed', state: 'closed' },
      ],
      links: [],
    });
    expect(single.devices).toHaveLength(1);
    expect(single.devices[0]!.x % LAYOUT_GRID_SIZE).toBe(0);
    expect(single.devices[0]!.y % LAYOUT_GRID_SIZE).toBe(0);
    expect(
      findDeviceOverlaps(single.devices, single.busGeometries, 8),
    ).toEqual([]);

    // Disconnected components + bus tie
    const multi: Network = {
      devices: [
        { id: 'UTIL-A', type: 'utility_feed', name: 'Utility A', state: 'closed' },
        { id: 'CB-A', type: 'circuit_breaker', name: 'Breaker A', state: 'closed' },
        { id: 'BUS-1', type: 'bus', name: 'Bus 1', state: 'closed' },
        { id: 'TIE-1', type: 'tie_switch', name: 'Tie 1', state: 'open' },
        { id: 'BUS-2', type: 'bus', name: 'Bus 2', state: 'closed' },
        { id: 'GEN-B', type: 'generator', name: 'Generator B', state: 'closed' },
        { id: 'CB-B', type: 'circuit_breaker', name: 'Breaker B', state: 'closed' },
        { id: 'TX-ORPHAN', type: 'transformer', name: 'Spare Transformer', state: 'closed' },
        { id: 'DS-ISLAND', type: 'disconnect', name: 'Island Switch', state: 'open' },
        { id: 'BUS-ISLAND', type: 'bus', name: 'Island Bus', state: 'closed' },
      ],
      links: [
        { id: 'L-1', from: 'UTIL-A', to: 'CB-A', kind: 'cable' },
        { id: 'L-2', from: 'CB-A', to: 'BUS-1', kind: 'cable' },
        { id: 'L-3', from: 'BUS-1', to: 'TIE-1', kind: 'cable' },
        { id: 'L-4', from: 'TIE-1', to: 'BUS-2', kind: 'cable' },
        { id: 'L-5', from: 'GEN-B', to: 'CB-B', kind: 'cable' },
        { id: 'L-6', from: 'CB-B', to: 'BUS-2', kind: 'cable' },
        { id: 'L-7', from: 'DS-ISLAND', to: 'BUS-ISLAND', kind: 'cable' },
      ],
    };

    const multiResult = layoutNetwork(multi);
    expect(multiResult.devices).toHaveLength(multi.devices.length);
    for (const device of multiResult.devices) {
      expect(device.x % LAYOUT_GRID_SIZE).toBe(0);
      expect(device.y % LAYOUT_GRID_SIZE).toBe(0);
    }

    const byId = new Map(multiResult.devices.map((d) => [d.id, d]));
    expect(byId.get('BUS-1')!.y).toBe(byId.get('TIE-1')!.y);
    expect(byId.get('BUS-2')!.y).toBe(byId.get('TIE-1')!.y);

    expect(
      findDeviceOverlaps(multiResult.devices, multiResult.busGeometries, 8),
    ).toEqual([]);
    expect(
      findLineDeviceIntersections(
        multiResult.devices,
        multiResult.links,
        multiResult.routes,
        multiResult.busGeometries,
      ),
    ).toEqual([]);
    assertAllSegmentsOrthogonal(multiResult.routes);
  });

  it('keeps every bus label above the bar clear of the vertical drops that feed the bus', () => {
    const parsed = parseNetworkCsv(SAMPLE_NETWORK_CSV);
    if (!parsed.ok) throw new Error('sample CSV must parse');
    const ring: Network = {
      devices: [
        { id: 'UTIL-1', type: 'utility_feed', name: 'U', normalState: 'closed', state: 'closed', canSelfClose: false },
        { id: 'CB-U1', type: 'circuit_breaker', name: 'CB', normalState: 'closed', state: 'closed', canSelfClose: false },
        { id: 'BUS-1', type: 'bus', name: 'B1', normalState: 'closed', state: 'closed', canSelfClose: false },
        { id: 'GEN-1', type: 'generator', name: 'G', normalState: 'closed', state: 'closed', canSelfClose: true },
        { id: 'ATS-1', type: 'ats', name: 'A', normalState: 'closed', state: 'closed', canSelfClose: true },
        { id: 'BUS-2', type: 'bus', name: 'B2', normalState: 'closed', state: 'closed', canSelfClose: false },
        { id: 'TIE-1', type: 'tie_switch', name: 'T', normalState: 'open', state: 'open', canSelfClose: false },
        { id: 'CB-R1', type: 'circuit_breaker', name: 'R1', normalState: 'closed', state: 'closed', canSelfClose: false },
        { id: 'CB-R2', type: 'circuit_breaker', name: 'R2', normalState: 'closed', state: 'closed', canSelfClose: false },
        { id: 'BUS-3', type: 'bus', name: 'B3', normalState: 'closed', state: 'closed', canSelfClose: false },
      ],
      links: [
        ['UTIL-1', 'CB-U1'], ['CB-U1', 'BUS-1'], ['GEN-1', 'ATS-1'], ['ATS-1', 'BUS-2'],
        ['BUS-1', 'TIE-1'], ['TIE-1', 'BUS-2'], ['BUS-1', 'CB-R1'], ['CB-R1', 'BUS-3'],
        ['BUS-2', 'CB-R2'], ['CB-R2', 'BUS-3'],
      ].map(([from, to], i) => ({ id: `L-${i}`, from: from!, to: to!, kind: 'cable' as const })),
    };

    for (const network of [{ devices: parsed.devices, links: parsed.links }, ring, loadHospitalFixture().network]) {
      const result = layoutNetwork(network);
      const byId = new Map(result.devices.map((d) => [d.id, d]));
      for (const device of result.devices) {
        if (device.type !== 'bus') continue;
        const geom = result.busGeometries.get(device.id)!;
        if (!geom.labelAbove) continue;
        const upperTapXs = result.links
          .filter((link) => link.from === device.id || link.to === device.id)
          .map((link) => byId.get(link.from === device.id ? link.to : link.from)!)
          .filter((other) => other.y < device.y - 20)
          .map((other) => other.x);
        // Half of the widest state word ("PROVEN DEAD") plus a little air.
        for (const tapX of upperTapXs) {
          expect(Math.abs(geom.labelX - tapX)).toBeGreaterThanOrEqual(48);
        }
        expect(geom.labelX).toBeGreaterThanOrEqual(geom.x1);
        expect(geom.labelX).toBeLessThanOrEqual(geom.x2);
      }
    }
  });

  it('never runs two cables that share no device along the same line', () => {
    // Palette-order network: every type clicked in palette order, then wired.
    let devices: SiteDevice[] = [];
    let links: SiteLink[] = [];
    for (const type of [
      'utility_feed', 'generator', 'solar_inverter', 'ups', 'capacitor_bank',
      'circuit_breaker', 'disconnect', 'tie_switch', 'ats', 'transformer',
      'bus', 'bus', 'circuit_breaker',
    ] as const) {
      const added = addDeviceToDraft(devices, links, type);
      devices = added.devices;
      links = added.links;
    }
    for (const [from, to] of [
      ['UTIL-1', 'CB-1'], ['CB-1', 'BUS-1'], ['GEN-1', 'ATS-1'], ['ATS-1', 'BUS-1'],
      ['SOLAR-1', 'DS-1'], ['DS-1', 'BUS-1'], ['BUS-1', 'TIE-1'], ['TIE-1', 'BUS-2'],
      ['CAP-1', 'BUS-2'], ['UPS-1', 'BUS-2'], ['BUS-2', 'TX-1'], ['BUS-2', 'CB-2'],
    ] as const) {
      const connected = connectDevicesInDraft(devices, links, from, to);
      expect(connected.changed).toBe(true);
      devices = connected.devices;
      links = connected.links;
    }
    const paletteRoutes = routeOrthogonalLinks(
      devices,
      links,
      computeBusGeometries(devices, links),
    );
    expect(paletteRoutes).toHaveLength(12);
    expect(findForeignOverlaps(paletteRoutes)).toEqual([]);

    const hospital = loadHospitalFixture().network;
    expect(
      findForeignOverlaps(
        routeOrthogonalLinks(
          hospital.devices,
          hospital.links,
          computeBusGeometries(hospital.devices, hospital.links),
        ),
      ),
    ).toEqual([]);

    const atsFromTwoBuses = [
      'id,type,name,normal_state',
      'BUS-1,bus,BUS-1,closed', 'BUS-2,bus,BUS-2,closed', 'BUS-3,bus,BUS-3,closed',
      'SRC-4,solar_inverter,SRC-4,closed', 'CB-5,circuit_breaker,CB-5,closed',
      'SRC-6,solar_inverter,SRC-6,closed', 'CB-7,circuit_breaker,CB-7,closed',
      'SRC-8,capacitor_bank,SRC-8,closed', 'CB-9,circuit_breaker,CB-9,closed',
      'TIE-10,tie_switch,TIE-10,open', 'ATS-11,ats,ATS-11,closed', 'BUS-12,bus,BUS-12,closed',
      'F-13,disconnect,F-13,closed', 'LD-14,bus,LD-14,closed', 'TX-15,transformer,TX-15,closed',
      'LV-16,bus,LV-16,closed', 'F-17,circuit_breaker,F-17,closed', 'LD-18,bus,LD-18,closed',
      'TX-19,transformer,TX-19,closed', 'LV-20,bus,LV-20,closed', 'F-21,disconnect,F-21,closed',
      'LD-22,bus,LD-22,closed', 'F-23,circuit_breaker,F-23,closed', 'LD-24,bus,LD-24,closed',
      '',
      'from,to',
      'SRC-4,CB-5', 'CB-5,BUS-1', 'SRC-6,CB-7', 'CB-7,BUS-3', 'SRC-8,CB-9', 'CB-9,BUS-1',
      'BUS-2,TIE-10', 'TIE-10,BUS-3', 'BUS-1,ATS-11', 'BUS-2,ATS-11', 'ATS-11,BUS-12',
      'BUS-3,F-13', 'F-13,LD-14', 'LD-14,TX-15', 'TX-15,LV-16', 'BUS-1,F-17', 'F-17,LD-18',
      'LD-18,TX-19', 'TX-19,LV-20', 'BUS-1,F-21', 'F-21,LD-22', 'BUS-3,F-23', 'F-23,LD-24',
    ].join('\n');
    for (const csv of [atsFromTwoBuses, SAMPLE_NETWORK_CSV]) {
      const parsed = parseNetworkCsv(csv);
      if (!parsed.ok) throw new Error('fixture CSV must parse');
      const result = layoutNetwork({ devices: parsed.devices, links: parsed.links });
      expect(findForeignOverlaps(result.routes)).toEqual([]);
    }
    for (const network of [buildGeneratedRingNetwork(), hospital]) {
      expect(findForeignOverlaps(layoutNetwork(network).routes)).toEqual([]);
    }
  });

  it('routes editor-drawn networks without a cable through a device or along an unrelated cable', () => {
    const editor = () => {
      let devices: SiteDevice[] = [];
      let links: SiteLink[] = [];
      return {
        add(type: SiteDevice['type']): string {
          const added = addDeviceToDraft(devices, links, type);
          devices = added.devices;
          links = added.links;
          return devices[devices.length - 1]!.id;
        },
        connect(from: string, to: string): void {
          const connected = connectDevicesInDraft(devices, links, from, to);
          devices = connected.devices;
          links = connected.links;
        },
        check() {
          const busGeometries = computeBusGeometries(devices, links);
          const routes = routeOrthogonalLinks(devices, links, busGeometries);
          expect(routes).toHaveLength(links.length);
          return {
            through: findLineDeviceIntersections(devices, links, routes, busGeometries),
            foreign: findForeignOverlaps(routes),
          };
        },
      };
    };

    // A three-bus board clicked from the palette and wired the natural way.
    const board = editor();
    for (const type of [
      'bus', 'tie_switch', 'bus', 'generator', 'disconnect', 'circuit_breaker',
      'tie_switch', 'utility_feed', 'transformer', 'bus',
    ] as const) {
      board.add(type);
    }
    for (const [from, to] of [
      ['GEN-1', 'DS-1'], ['DS-1', 'BUS-2'], ['UTIL-1', 'TX-1'], ['TX-1', 'BUS-1'],
      ['BUS-3', 'CB-1'], ['BUS-1', 'TIE-1'], ['TIE-1', 'BUS-2'], ['BUS-2', 'TIE-2'],
      ['TIE-2', 'BUS-3'],
    ] as const) {
      board.connect(from, to);
    }
    expect(board.check()).toEqual({ through: [], foreign: [] });

    // A fixed batch of random drawings: sources behind a switch or transformer,
    // feeders off a bus, and ties between neighbouring buses, placed in a
    // shuffled palette order.
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    const pick = <T,>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)]!;
    const sources = ['utility_feed', 'generator', 'solar_inverter', 'ups', 'capacitor_bank'] as const;
    const switches = ['circuit_breaker', 'disconnect', 'ats'] as const;
    const problems: string[] = [];
    for (let n = 0; n < 150; n += 1) {
      const drawing = editor();
      const busCount = 1 + Math.floor(rnd() * 3);
      const sourceCount = 1 + Math.floor(rnd() * 4);
      const feederCount = Math.floor(rnd() * 4);
      const steps: Array<() => void> = [];
      const buses: string[] = [];
      const fed: Array<[string, string]> = [];
      const feeders: string[] = [];
      const ties: string[] = [];
      for (let k = 0; k < busCount; k += 1) {
        steps.push(() => { buses.push(drawing.add('bus')); });
      }
      for (let k = 0; k < sourceCount; k += 1) {
        steps.push(() => {
          const source = drawing.add(pick(sources));
          fed.push([source, drawing.add(rnd() < 0.2 ? 'transformer' : pick(switches))]);
        });
      }
      for (let k = 0; k < feederCount; k += 1) {
        steps.push(() => { feeders.push(drawing.add(pick(switches))); });
      }
      for (let k = 0; k + 1 < busCount; k += 1) {
        if (rnd() < 0.6) steps.push(() => { ties.push(drawing.add('tie_switch')); });
      }
      for (let k = steps.length - 1; k > 0; k -= 1) {
        const j = Math.floor(rnd() * (k + 1));
        [steps[k], steps[j]] = [steps[j]!, steps[k]!];
      }
      steps.forEach((step) => step());
      for (const [source, sw] of fed) {
        drawing.connect(source, sw);
        drawing.connect(sw, pick(buses));
      }
      for (const feeder of feeders) drawing.connect(pick(buses), feeder);
      ties.forEach((tie, k) => {
        if (buses[k + 1]) {
          drawing.connect(buses[k]!, tie);
          drawing.connect(tie, buses[k + 1]!);
        }
      });
      const result = drawing.check();
      if (result.through.length > 0 || result.foreign.length > 0) {
        problems.push(`#${n} ${JSON.stringify(result)}`);
      }
    }
    expect(problems).toEqual([]);
  });
});
