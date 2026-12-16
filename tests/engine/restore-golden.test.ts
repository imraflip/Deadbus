import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  formatHoldOpenText,
  planIsolation,
  planPartialRestore,
  verifyPartialRestore,
  type HeldOpenSwitch,
  type Network,
  type PeerJob,
  type PlanStep,
  type SwitchState,
  type Zone,
} from '../../src/engine';

interface RestoreGoldenStep {
  kind: PlanStep['kind'];
  deviceIds: string[];
  text: string;
  heldBy?: string[];
}

interface RestoreGoldenFixture {
  name: string;
  description: string;
  switchOverridesAtPlan: Record<string, SwitchState>;
  jobAZone: Zone;
  peerJobs: PeerJob[];
  expected: {
    closedDeviceIds: string[];
    heldOpen: HeldOpenSwitch[];
    steps: RestoreGoldenStep[];
  };
}

const HOSPITAL: Network = (
  JSON.parse(
    readFileSync(
      resolve(process.cwd(), 'tests/engine/golden/hospital-substation.json'),
      'utf8',
    ),
  ) as { network: Network }
).network;

const GOLDEN_DIR = resolve(process.cwd(), 'tests/engine/golden/restore');

function networkWithOverrides(overrides: Record<string, SwitchState>): Network {
  return {
    devices: HOSPITAL.devices.map((device) =>
      overrides[device.id]
        ? { ...device, state: overrides[device.id]! }
        : { ...device },
    ),
    links: HOSPITAL.links.map((link) => ({ ...link })),
  };
}

const FIXTURES: RestoreGoldenFixture[] = readdirSync(GOLDEN_DIR)
  .filter((file) => file.endsWith('.json'))
  .sort()
  .map(
    (file) =>
      JSON.parse(
        readFileSync(resolve(GOLDEN_DIR, file), 'utf8'),
      ) as RestoreGoldenFixture,
  );

describe('partial restore golden cases on hospital substation', () => {
  it('loads all four hospital-seed partial restore fixtures', () => {
    expect(FIXTURES.map((fixture) => fixture.name)).toEqual([
      'bay3-restore-after-ups-done',
      'bay3-restore-while-cbf4-open-unlocked',
      'bay3-restore-while-ups-locked',
      'busa-restore-while-bay3-holds-tie',
    ]);
  });

  for (const fixture of FIXTURES) {
    it(`${fixture.name}: ${fixture.description}`, () => {
      const networkAtPlan = networkWithOverrides(fixture.switchOverridesAtPlan);
      const basePlan = planIsolation(networkAtPlan, fixture.jobAZone, {
        lockedDeviceIds: [],
      });
      expect(basePlan.ok).toBe(true);
      if (!basePlan.ok) return;

      // Simulate Job A at restore time: all cut points opened.
      const restoreStateOverrides: Record<string, SwitchState> = {
        ...fixture.switchOverridesAtPlan,
      };
      for (const point of basePlan.cutPoints) {
        restoreStateOverrides[point.deviceId] = 'open';
      }
      for (const peer of fixture.peerJobs) {
        for (const id of peer.lockedDeviceIds ?? []) {
          restoreStateOverrides[id] = 'open';
        }
      }
      const restoreNetwork = networkWithOverrides(restoreStateOverrides);

      const result = planPartialRestore({
        network: restoreNetwork,
        restoreSteps: basePlan.restoreSteps,
        peerJobs: fixture.peerJobs,
      });

      expect(result.closedDeviceIds).toEqual(fixture.expected.closedDeviceIds);
      expect(result.heldOpen).toEqual(fixture.expected.heldOpen);
      expect(result.steps).toEqual(
        fixture.expected.steps.map((step, index) => ({
          index: index + 1,
          ...step,
        })),
      );

      // Pure invariant check: applying all non-held closes never energizes any peer zone.
      const check = verifyPartialRestore(restoreNetwork, result, fixture.peerJobs);
      expect(check).toEqual({ safe: true, violations: [] });

      // Determinism check: identical output on repeat run.
      const repeat = planPartialRestore({
        network: restoreNetwork,
        restoreSteps: basePlan.restoreSteps,
        peerJobs: fixture.peerJobs,
      });
      expect(repeat).toEqual(result);
    });
  }
});

describe('partial restore edge cases and safety invariant', () => {
  it('holds every BUS-B feed switch even when peer Job B has no cutPointIds or locks yet', () => {
    const network = networkWithOverrides({ 'TIE-1': 'closed' });
    const basePlan = planIsolation(network, { deviceIds: ['CB-F3'] });
    expect(basePlan.ok).toBe(true);
    if (!basePlan.ok) return;

    const peer: PeerJob = {
      jobId: 'job-b',
      label: 'DEADBUS-2',
      zone: { deviceIds: ['CB-F4'] },
      cutPointIds: [],
      lockedDeviceIds: [],
    };
    const result = planPartialRestore({
      network,
      restoreSteps: basePlan.restoreSteps,
      peerJobs: [peer],
    });
    expect(result.closedDeviceIds).toEqual([]);
    expect(result.heldOpen.map((item) => item.deviceId)).toEqual([
      'DS-SOLAR',
      'TIE-1',
      'ATS-1',
      'CB-UPS-IN',
    ]);
    expect(verifyPartialRestore(network, result, [peer])).toEqual({
      safe: true,
      violations: [],
    });
  });

  it('names multiple peer jobs and groups orphaned locks cleanly', () => {
    expect(formatHoldOpenText('CB-UPS-IN', ['DEADBUS-2'])).toBe(
      'Leave CB-UPS-IN open: DEADBUS-2 still needs it',
    );
    expect(formatHoldOpenText('CB-UPS-IN', ['DEADBUS-3', 'DEADBUS-2'])).toBe(
      'Leave CB-UPS-IN open: DEADBUS-2 and DEADBUS-3 still need it',
    );
    expect(
      formatHoldOpenText('CB-UPS-IN', ['DEADBUS-4', 'DEADBUS-2', 'DEADBUS-3']),
    ).toBe('Leave CB-UPS-IN open: DEADBUS-2, DEADBUS-3 and DEADBUS-4 still need it');
    expect(
      formatHoldOpenText('CB-UPS-IN', ['a deleted work item (orphaned)']),
    ).toBe('Leave CB-UPS-IN open: a deleted work item (orphaned) still needs it');
    expect(
      formatHoldOpenText('CB-UPS-IN', [
        'a deleted work item (orphaned)',
        'a deleted work item (orphaned)',
      ]),
    ).toBe(
      'Leave CB-UPS-IN open: 2 deleted work items (orphaned) still need it',
    );
  });

  it('does not falsely hold an unrelated radial feeder switch on BUS-A while Job B works on F2', () => {
    const network = networkWithOverrides({ 'CB-MAIN': 'closed' });
    const basePlan = planIsolation(network, { deviceIds: ['F1'] });
    expect(basePlan.ok).toBe(true);
    if (!basePlan.ok) return;

    const peer: PeerJob = {
      jobId: 'job-f2',
      label: 'DEADBUS-9',
      zone: { deviceIds: ['F2'] },
      cutPointIds: ['CB-F2'],
      lockedDeviceIds: [],
    };
    const result = planPartialRestore({
      network,
      restoreSteps: basePlan.restoreSteps,
      peerJobs: [peer],
    });
    expect(result.closedDeviceIds).toEqual(['CB-F1']);
    expect(result.heldOpen).toEqual([]);
    expect(verifyPartialRestore(network, result, [peer])).toEqual({
      safe: true,
      violations: [],
    });
  });

  it('protects a peer job whose zone is a cable link', () => {
    const basePlan = planIsolation(HOSPITAL, { deviceIds: ['CB-F3'] });
    expect(basePlan.ok).toBe(true);
    if (!basePlan.ok) return;

    const peer: PeerJob = {
      jobId: 'job-cable',
      label: 'DEADBUS-7',
      zone: { deviceIds: [], linkIds: ['L-BUSB-CBF4'] },
      cutPointIds: [],
      lockedDeviceIds: [],
    };
    const result = planPartialRestore({
      network: HOSPITAL,
      restoreSteps: basePlan.restoreSteps,
      peerJobs: [peer],
    });
    expect(result.closedDeviceIds).toEqual([]);
    expect(result.heldOpen.map((item) => item.deviceId)).toEqual([
      'DS-SOLAR',
      'ATS-1',
      'CB-UPS-IN',
    ]);
    expect(verifyPartialRestore(HOSPITAL, result, [peer])).toEqual({
      safe: true,
      violations: [],
    });
  });

  it('verifyPartialRestore flags an unsafe manual restore that closes a peer-locked or zone-energizing switch', () => {
    const peerLocked: PeerJob = {
      jobId: 'job-b',
      label: 'DEADBUS-2',
      zone: { deviceIds: ['UPS-1'] },
      cutPointIds: ['CB-UPS-IN', 'CB-UPS-OUT'],
      lockedDeviceIds: ['CB-UPS-IN'],
    };
    const badLocked = verifyPartialRestore(
      HOSPITAL,
      {
        steps: [
          {
            index: 1,
            kind: 'close',
            deviceIds: ['CB-UPS-IN'],
            text: 'Close UPS Input Breaker CB-UPS-IN',
          },
        ],
        heldOpen: [],
        closedDeviceIds: ['CB-UPS-IN'],
      },
      [peerLocked],
    );
    expect(badLocked.safe).toBe(false);
    expect(badLocked.violations).toContainEqual({
      peerJobId: 'job-b',
      peerLabel: 'DEADBUS-2',
      deviceId: 'CB-UPS-IN',
      reason: 'locked_by_peer',
    });

    const peerUnprotected: PeerJob = {
      jobId: 'job-c',
      label: 'DEADBUS-3',
      zone: { deviceIds: ['CB-F4'] },
      cutPointIds: [],
      lockedDeviceIds: [],
    };
    const badEnergize = verifyPartialRestore(
      HOSPITAL,
      {
        steps: [
          {
            index: 1,
            kind: 'close',
            deviceIds: ['ATS-1'],
            text: 'Close Transfer Switch ATS-1',
          },
        ],
        heldOpen: [],
        closedDeviceIds: ['ATS-1'],
      },
      [peerUnprotected],
    );
    expect(badEnergize.safe).toBe(false);
    expect(badEnergize.violations.some((v) => v.reason === 'energizes_peer_zone')).toBe(
      true,
    );
  });
});
