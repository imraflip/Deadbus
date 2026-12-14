import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildGraph,
  ENERGY_STATE_LABELS,
  findLivePath,
  findLivePathsToZone,
  formatLivePath,
  reconstructLivePath,
  walkNetwork,
  type EnergyState,
  type Network,
  type WalkOptions,
} from '../../src/engine';

interface GoldenFixture {
  name: string;
  description: string;
  network: Network;
  options: WalkOptions;
  expected: {
    activeSourceIds: string[];
    energizedDeviceIds: string[];
    deviceStates: Record<string, EnergyState>;
    linkStates: Record<string, EnergyState>;
    paths: Record<string, string[]>;
  };
}

const GOLDEN_DIR = resolve(process.cwd(), 'tests/engine/golden');
const ENGINE_DIR = resolve(process.cwd(), 'src/engine');

const EXPECTED_FIXTURE_FILES = [
  'ats-locked-open.json',
  'ats-unlocked.json',
  'capacitor-source.json',
  'hospital-substation.json',
  'open-breaker.json',
  'ring-feed.json',
  'single-feed.json',
  'solar-and-ups.json',
  'tie-switch-closed.json',
  'tie-switch-open.json',
  'transformer-bidirectional.json',
];

function loadGoldenFixture(filename: string): GoldenFixture {
  const raw = readFileSync(join(GOLDEN_DIR, filename), 'utf8');
  return JSON.parse(raw) as GoldenFixture;
}

function withDeviceStates(
  network: Network,
  overrides: Record<string, 'open' | 'closed'>,
): Network {
  return {
    devices: network.devices.map((device) => {
      const nextState = overrides[device.id];
      return nextState ? { ...device, state: nextState } : { ...device };
    }),
    links: network.links.map((link) => ({ ...link })),
  };
}

describe('energy engine golden fixtures', () => {
  it('contains all expected golden fixture files', () => {
    const files = readdirSync(GOLDEN_DIR)
      .filter((name) => name.endsWith('.json'))
      .sort();
    expect(files).toEqual(EXPECTED_FIXTURE_FILES);
  });

  for (const filename of EXPECTED_FIXTURE_FILES) {
    it(`matches golden fixture ${filename}`, () => {
      const fixture = loadGoldenFixture(filename);
      const result = walkNetwork(fixture.network, fixture.options);

      expect(result.activeSourceIds).toEqual(fixture.expected.activeSourceIds);
      expect(result.energizedDeviceIds).toEqual(fixture.expected.energizedDeviceIds);
      expect(result.deviceStates).toEqual(fixture.expected.deviceStates);
      expect(result.linkStates).toEqual(fixture.expected.linkStates);

      for (const [targetId, expectedPath] of Object.entries(fixture.expected.paths)) {
        expect(reconstructLivePath(targetId, result)).toEqual(expectedPath);
        const richPath = findLivePath(fixture.network, result, targetId);
        expect(richPath).not.toBeNull();
        expect(richPath?.deviceIds).toEqual(expectedPath);
        expect(richPath?.sourceId).toEqual(expectedPath[0]);
        expect(richPath?.targetId).toEqual(targetId);
        expect(richPath?.linkIds).toHaveLength(expectedPath.length - 1);
      }
    });
  }
});

describe('energy engine edge cases and switching behavior', () => {
  it('keeps ring-fed south bus live if one side opens, and drops it when both sides open', () => {
    const fixture = loadGoldenFixture('ring-feed.json');

    const oneOpen = walkNetwork(withDeviceStates(fixture.network, { 'CB-EAST': 'open' }));
    expect(oneOpen.deviceStates['CB-EAST']).toBe('OPEN');
    expect(oneOpen.deviceStates['BUS-SOUTH']).toBe('LIVE');
    expect(reconstructLivePath('BUS-SOUTH', oneOpen)).toEqual([
      'UTIL-1',
      'BUS-NORTH',
      'CB-WEST',
      'BUS-WEST',
      'BUS-SOUTH',
    ]);

    const bothOpen = walkNetwork(
      withDeviceStates(fixture.network, { 'CB-EAST': 'open', 'CB-WEST': 'open' }),
    );
    expect(bothOpen.deviceStates['CB-EAST']).toBe('OPEN');
    expect(bothOpen.deviceStates['CB-WEST']).toBe('OPEN');
    expect(bothOpen.deviceStates['BUS-SOUTH']).toBe('DEAD_UNPROVEN');
    expect(reconstructLivePath('BUS-SOUTH', bothOpen)).toBeNull();
  });

  it('handles tie switch treatUnlockedTieAsLive option and lock override', () => {
    const fixture = loadGoldenFixture('tie-switch-open.json');

    const safetyModeUnlocked = walkNetwork(fixture.network, {
      treatUnlockedTieAsLive: true,
    });
    expect(safetyModeUnlocked.deviceStates['TIE-1']).toBe('LIVE');
    expect(safetyModeUnlocked.deviceStates['BUS-B']).toBe('LIVE');
    expect(reconstructLivePath('BUS-B', safetyModeUnlocked)).toEqual([
      'UTIL-1',
      'BUS-A',
      'TIE-1',
      'BUS-B',
    ]);

    const safetyModeLocked = walkNetwork(fixture.network, {
      treatUnlockedTieAsLive: true,
      lockedDeviceIds: ['TIE-1'],
    });
    expect(safetyModeLocked.deviceStates['TIE-1']).toBe('LOCKED');
    expect(safetyModeLocked.deviceStates['BUS-B']).toBe('DEAD_UNPROVEN');
    expect(safetyModeLocked.linkStates['L2']).toBe('LIVE');
    expect(safetyModeLocked.linkStates['L3']).toBe('DEAD_UNPROVEN');
  });

  it('conducts forward through a transformer when primary is live and secondary source is isolated', () => {
    const fixture = loadGoldenFixture('transformer-bidirectional.json');
    const forwardNetwork = withDeviceStates(fixture.network, {
      'CB-PRI': 'closed',
      'DS-SOLAR': 'open',
    });

    const walk = walkNetwork(forwardNetwork);
    expect(walk.deviceStates['DS-SOLAR']).toBe('OPEN');
    expect(walk.deviceStates['BUS-SEC']).toBe('LIVE');
    expect(walk.deviceStates['TX-1']).toBe('LIVE');
    expect(reconstructLivePath('BUS-SEC', walk)).toEqual([
      'UTIL-1',
      'CB-PRI',
      'BUS-PRI',
      'TX-1',
      'BUS-SEC',
    ]);
  });

  it('drops Bus A to DEAD? when CB-CAP opens in the capacitor fixture', () => {
    const fixture = loadGoldenFixture('capacitor-source.json');
    const walk = walkNetwork(withDeviceStates(fixture.network, { 'CB-CAP': 'open' }));

    expect(walk.deviceStates['CAP-1']).toBe('LIVE');
    expect(walk.deviceStates['CB-CAP']).toBe('OPEN');
    expect(walk.deviceStates['BUS-A']).toBe('DEAD_UNPROVEN');
    expect(walk.linkStates['L4']).toBe('LIVE');
    expect(walk.linkStates['L3']).toBe('DEAD_UNPROVEN');
    expect(walk.linkStates['L2']).toBe('DEAD_UNPROVEN');
    expect(walk.linkStates['L1']).toBe('LIVE');
  });

  it('handles non-auto-start generators when open vs closed', () => {
    const manualGenNetwork: Network = {
      devices: [
        {
          id: 'GEN-MANUAL',
          type: 'generator',
          name: 'Manual Generator',
          state: 'open',
          canSelfClose: false,
        },
        {
          id: 'BUS-1',
          type: 'bus',
          name: 'Emergency Bus',
          state: 'closed',
          canSelfClose: false,
        },
      ],
      links: [{ id: 'L1', from: 'GEN-MANUAL', to: 'BUS-1', kind: 'cable' }],
    };

    const openResult = walkNetwork(manualGenNetwork);
    expect(openResult.activeSourceIds).toEqual([]);
    expect(openResult.deviceStates['GEN-MANUAL']).toBe('DEAD_UNPROVEN');
    expect(openResult.deviceStates['BUS-1']).toBe('DEAD_UNPROVEN');
    expect(openResult.linkStates['L1']).toBe('DEAD_UNPROVEN');

    const closedResult = walkNetwork(
      withDeviceStates(manualGenNetwork, { 'GEN-MANUAL': 'closed' }),
    );
    expect(closedResult.activeSourceIds).toEqual(['GEN-MANUAL']);
    expect(closedResult.deviceStates['BUS-1']).toBe('LIVE');
    expect(closedResult.linkStates['L1']).toBe('LIVE');
  });

  it('propagates PROVEN_DEAD on isolated devices and cables without overriding LIVE supply cables', () => {
    const fixture = loadGoldenFixture('open-breaker.json');
    const walk = walkNetwork(fixture.network, {
      lockedDeviceIds: ['CB-1'],
      provenDeadIds: ['BUS-1', 'BAY-1'],
    });

    expect(walk.deviceStates['UTIL-1']).toBe('LIVE');
    expect(walk.deviceStates['CB-1']).toBe('LOCKED');
    expect(walk.deviceStates['BUS-1']).toBe('PROVEN_DEAD');
    expect(walk.deviceStates['BAY-1']).toBe('PROVEN_DEAD');
    expect(walk.linkStates['L1']).toBe('LIVE');
    expect(walk.linkStates['L2']).toBe('PROVEN_DEAD');
    expect(walk.linkStates['L3']).toBe('PROVEN_DEAD');
    expect(ENERGY_STATE_LABELS.DEAD_UNPROVEN).toBe('DEAD?');
    expect(ENERGY_STATE_LABELS.PROVEN_DEAD).toBe('PROVEN DEAD');
  });

  it('verifies hospital substation interactions: opening CB-CAP and CB-F3', () => {
    const fixture = loadGoldenFixture('hospital-substation.json');
    expect(fixture.network.devices).toHaveLength(25);
    expect(fixture.network.links).toHaveLength(24);

    const initialWalk = walkNetwork(fixture.network);
    const zonePaths = findLivePathsToZone(fixture.network, initialWalk, ['BAY-3', 'CB-F3']);
    expect(zonePaths.map((p) => p.targetId)).toEqual(['CB-F3', 'BAY-3']);
    expect(zonePaths[1]?.summary).toBe(
      'Generator G2 \u2192 Transfer Switch ATS-1 \u2192 Bus B (Backup & Solar) \u2192 Feeder 3 Breaker CB-F3 \u2192 Feeder 3 Disconnect DS-F3 \u2192 Bay 3',
    );

    const afterCapOpen = walkNetwork(
      withDeviceStates(fixture.network, { 'CB-CAP': 'open' }),
    );
    expect(afterCapOpen.deviceStates['CAP-1']).toBe('LIVE');
    expect(afterCapOpen.deviceStates['CB-CAP']).toBe('OPEN');
    expect(afterCapOpen.deviceStates['BUS-A']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.deviceStates['CB-F1']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.deviceStates['F1']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.deviceStates['CB-F2']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.deviceStates['F2']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.linkStates['L-CAP-CBCAP']).toBe('LIVE');
    expect(afterCapOpen.linkStates['L-CBCAP-BUSA']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.linkStates['L-CBMAIN-BUSA']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.linkStates['L-BUSA-TIE1']).toBe('DEAD_UNPROVEN');
    expect(afterCapOpen.linkStates['L-TIE1-BUSB']).toBe('LIVE');
    expect(afterCapOpen.deviceStates['BAY-3']).toBe('LIVE');

    const afterF3Open = walkNetwork(
      withDeviceStates(fixture.network, { 'CB-F3': 'open' }),
    );
    expect(afterF3Open.deviceStates['CB-F3']).toBe('OPEN');
    expect(afterF3Open.deviceStates['DS-F3']).toBe('DEAD_UNPROVEN');
    expect(afterF3Open.deviceStates['BAY-3']).toBe('DEAD_UNPROVEN');
    expect(afterF3Open.linkStates['L-BUSB-CBF3']).toBe('LIVE');
    expect(afterF3Open.linkStates['L-CBF3-DSF3']).toBe('DEAD_UNPROVEN');
    expect(afterF3Open.linkStates['L-DSF3-BAY3']).toBe('DEAD_UNPROVEN');
    expect(findLivePathsToZone(fixture.network, afterF3Open, ['BAY-3', 'DS-F3'])).toEqual([]);
  });

  it('formats live paths from device maps cleanly', () => {
    const fixture = loadGoldenFixture('single-feed.json');
    const graph = buildGraph(fixture.network);
    const formatted = formatLivePath(['UTIL-1', 'CB-1', 'BUS-1'], graph.deviceById);
    expect(formatted).toBe('Utility Feed \u2192 Main Breaker CB-1 \u2192 Main Bus');
  });
});

describe('energy engine determinism and purity', () => {
  it('returns deep-equal results across 50 repeated runs and shuffled input order', () => {
    const fixture = loadGoldenFixture('hospital-substation.json');
    const baseline = walkNetwork(fixture.network);
    const baselineJson = JSON.stringify(baseline);

    for (let i = 0; i < 50; i += 1) {
      const run = walkNetwork(fixture.network);
      expect(run).toEqual(baseline);
      expect(JSON.stringify(run)).toBe(baselineJson);
    }

    const reversedNetwork: Network = {
      devices: [...fixture.network.devices].reverse(),
      links: [...fixture.network.links].reverse(),
    };
    const reversedRun = walkNetwork(reversedNetwork);
    expect(reversedRun).toEqual(baseline);
    expect(JSON.stringify(reversedRun)).toBe(baselineJson);
  });

  it('has zero @forge/* imports and zero browser global references in src/engine', () => {
    const engineFiles = readdirSync(ENGINE_DIR).filter((name) => name.endsWith('.ts'));
    expect(engineFiles.length).toBeGreaterThanOrEqual(5);

    const forbiddenImport = /\bfrom\s+['"](?:@forge\/|node:|react|@atlaskit\/)/;
    const forbiddenBrowserGlobal =
      /\b(?:window|document|navigator|localStorage|sessionStorage|HTMLElement|SVGElement|fetch)\b/;

    for (const file of engineFiles) {
      const content = readFileSync(join(ENGINE_DIR, file), 'utf8');
      expect(content, `${file} must not import Forge, Node, or UI packages`).not.toMatch(
        forbiddenImport,
      );
      expect(content, `${file} must not reference browser globals`).not.toMatch(
        forbiddenBrowserGlobal,
      );
    }
  });
});
