import { describe, expect, it } from 'vitest';
import { walkNetwork } from '../../src/engine';
import {
  findDeviceOverlaps,
  findLineDeviceIntersections,
  LAYOUT_GRID_SIZE,
  layoutNetwork,
} from '../../src/engine/layout';
import { parseNetworkCsv, SAMPLE_NETWORK_CSV } from '../../src/shared/csv';

describe('CSV network import parser', () => {
  it('parses valid 4-column devices and links CSV including quoted names and CRLF', () => {
    const csv = [
      'id,type,name,normal_state',
      'UTIL-1,utility_feed,"Utility Feed, North",closed',
      'CB-1,circuit_breaker,Main Breaker,open',
      'ATS-1,ats,Backup Transfer Switch,closed',
      'BUS-A,bus,Main Bus A,closed',
      '',
      'from,to',
      'UTIL-1,CB-1',
      'CB-1,BUS-A',
      'ATS-1,BUS-A',
    ].join('\r\n');

    const res = parseNetworkCsv(csv);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.devices).toHaveLength(4);
    expect(res.devices[0]).toMatchObject({
      id: 'UTIL-1',
      type: 'utility_feed',
      name: 'Utility Feed, North',
      normalState: 'closed',
      state: 'closed',
      canSelfClose: false,
    });
    expect(res.devices[1]).toMatchObject({
      id: 'CB-1',
      normalState: 'open',
      state: 'open',
    });
    expect(res.devices[2]).toMatchObject({
      id: 'ATS-1',
      type: 'ats',
      canSelfClose: true,
    });

    expect(res.links).toHaveLength(3);
    expect(res.links.map((l) => [l.from, l.to])).toEqual([
      ['UTIL-1', 'CB-1'],
      ['CB-1', 'BUS-A'],
      ['ATS-1', 'BUS-A'],
    ]);
  });

  it('supports optional can_self_close column and explicit section banners', () => {
    const csv = `
[devices]
id,type,name,normal_state,can_self_close
GEN-1,generator,Generator G1,closed,true
GEN-2,generator,Manual Generator G2,closed,false
BUS-1,bus,Bus 1,closed,false

[links]
from,to
GEN-1,BUS-1
GEN-2,BUS-1
`;

    const res = parseNetworkCsv(csv);
    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.devices.find((d) => d.id === 'GEN-1')?.canSelfClose).toBe(true);
    expect(res.devices.find((d) => d.id === 'GEN-2')?.canSelfClose).toBe(false);
    expect(res.links).toHaveLength(2);
  });

  it('allows an empty links section when the from,to header is present', () => {
    const csv = `id,type,name,normal_state
UTIL-1,utility_feed,Solo Feed,closed

from,to`;

    const res = parseNetworkCsv(csv);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.devices).toHaveLength(1);
    expect(res.links).toEqual([]);
  });

  it('reports row-numbered errors and imports nothing when any row is invalid', () => {
    const csv = [
      'id,type,name,normal_state', // Row 1
      'UTIL-1,utility_feed,Utility Feed,closed', // Row 2
      'CB-1,circuit_breaker,Main Breaker,closed', // Row 3
      'FUSE-1,fuse,Main Fuse,closed', // Row 4: unknown device type
      'CB-1,circuit_breaker,Duplicate Breaker,closed', // Row 5: duplicate ID
      'BUS-A,bus,Main Bus A,tripped', // Row 6: invalid normal_state
      '', // Row 7
      'from,to', // Row 8
      'UTIL-1,BUS-Z', // Row 9: missing target device
      'UTIL-1,UTIL-1', // Row 10: self-link
      'UTIL-1,CB-1', // Row 11: valid
      'CB-1,UTIL-1', // Row 12: duplicate undirected link
    ].join('\n');

    const res = parseNetworkCsv(csv);
    expect(res.ok).toBe(false);
    if (res.ok) return;

    expect('devices' in res).toBe(false);
    expect('links' in res).toBe(false);

    expect(res.errors).toEqual(
      expect.arrayContaining([
        { row: 4, message: 'Unknown device type "fuse".' },
        { row: 5, message: 'Duplicate device ID "CB-1".' },
        {
          row: 6,
          message:
            'Invalid normal_state "tripped" for device "BUS-A". Use "open" or "closed".',
        },
        { row: 9, message: 'Link references missing device "BUS-Z".' },
        { row: 10, message: 'Link cannot connect device "UTIL-1" to itself.' },
        { row: 12, message: 'Duplicate link between "CB-1" and "UTIL-1".' },
      ]),
    );
  });

  it('reports missing headers, empty input, bad column counts, and invalid can_self_close', () => {
    const empty = parseNetworkCsv('   \n  ');
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.errors[0]?.row).toBe(1);
    }

    const missingLinksHeader = parseNetworkCsv(
      'id,type,name,normal_state\nUTIL-1,utility_feed,Utility,closed',
    );
    expect(missingLinksHeader.ok).toBe(false);
    if (!missingLinksHeader.ok) {
      expect(
        missingLinksHeader.errors.some((e) =>
          e.message.includes('Missing links header'),
        ),
      ).toBe(true);
    }

    const badColumnsAndFlags = parseNetworkCsv(
      [
        'id,type,name,normal_state,can_self_close',
        'UTIL-1,utility_feed,Only Three Cols',
        'GEN-1,generator,Gen 1,closed,maybe',
        ',bus,Missing ID,closed,false',
        'from,to',
        'GEN-1',
      ].join('\n'),
    );
    expect(badColumnsAndFlags.ok).toBe(false);
    if (!badColumnsAndFlags.ok) {
      expect(badColumnsAndFlags.errors.map((e) => e.row)).toEqual([2, 3, 4, 6]);
    }
  });

  it('round-trips SAMPLE_NETWORK_CSV through layoutNetwork and walkNetwork cleanly', () => {
    const parsed = parseNetworkCsv(SAMPLE_NETWORK_CSV);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const laidOut = layoutNetwork({
      devices: parsed.devices,
      links: parsed.links,
    });
    const walk = walkNetwork({
      devices: laidOut.devices,
      links: laidOut.links,
    });

    expect(laidOut.devices).toHaveLength(5);
    expect(laidOut.links).toHaveLength(4);
    for (const device of laidOut.devices) {
      expect(device.x % LAYOUT_GRID_SIZE).toBe(0);
      expect(device.y % LAYOUT_GRID_SIZE).toBe(0);
    }
    expect(
      findDeviceOverlaps(laidOut.devices, laidOut.busGeometries, 8),
    ).toEqual([]);
    expect(
      findLineDeviceIntersections(
        laidOut.devices,
        laidOut.links,
        laidOut.routes,
        laidOut.busGeometries,
      ),
    ).toEqual([]);
    expect(walk.deviceStates['F1']).toBe('LIVE');
  });
});
