import { describe, expect, it } from 'vitest';
import { DEVICE_TYPES, isSourceDeviceType } from '../../src/engine';
import { buildHospitalSeedData } from '../../src/services/seed';
import type { SiteDevice, SiteLink } from '../../src/shared/types';
import {
  addDeviceToDraft,
  defaultDeviceName,
  settleDropPosition,
  changeDeviceTypeInDraft,
  connectDevicesInDraft,
  deleteDeviceFromDraft,
  deleteLinkFromDraft,
  GRID_SIZE,
  moveDeviceInDraft,
  renameDeviceInDraft,
  setDeviceCanSelfCloseInDraft,
  snapToGrid,
  sortDevicesForTabOrder,
  toggleDeviceInDraft,
} from '../../static/network-ui/src/deadbus-network/editorState';

describe('editorState local editing helpers', () => {
  it('snaps coordinates cleanly to 16-unit grid multiples', () => {
    expect(GRID_SIZE).toBe(16);
    expect(snapToGrid(0)).toBe(0);
    expect(snapToGrid(-1)).toBe(0);
    expect(snapToGrid(7)).toBe(0);
    expect(snapToGrid(8)).toBe(16);
    expect(snapToGrid(153)).toBe(160);
    expect(snapToGrid(249)).toBe(256);
  });

  it('places palette clicks in rows by type, with every label clear of other devices', () => {
    let devices: SiteDevice[] = [];
    let links: SiteLink[] = [];
    for (const type of [...DEVICE_TYPES, 'bus' as const]) {
      const added = addDeviceToDraft(devices, links, type);
      devices = added.devices;
      links = added.links;
    }
    const rowOf = (d: SiteDevice): number =>
      d.type === 'bus' || d.type === 'tie_switch' ? 2 : isSourceDeviceType(d.type) ? 0 : 1;
    const rowYs = [0, 1, 2].map(
      (row) => new Set(devices.filter((d) => rowOf(d) === row).map((d) => d.y)),
    );
    for (const ys of rowYs) expect(ys.size).toBe(1);
    const [sourceY, switchY, busY] = rowYs.map((ys) => [...ys][0]!);
    expect(sourceY).toBeLessThan(switchY!);
    expect(switchY).toBeLessThan(busY!);

    // Within a row, a device's glyph and right-hand labels never reach the next device.
    for (const row of [0, 1]) {
      const xs = devices
        .filter((d) => rowOf(d) === row)
        .map((d) => d.x)
        .sort((a, b) => a - b);
      for (let i = 1; i < xs.length; i += 1) {
        expect(xs[i]! - xs[i - 1]!).toBeGreaterThanOrEqual(96);
      }
    }
    // Two buses on the same row keep a visible gap between their bars.
    const buses = devices.filter((d) => d.type === 'bus').sort((a, b) => a.x - b.x);
    expect(buses[1]!.x - buses[0]!.x).toBeGreaterThanOrEqual(2 * 44 + 40);
  });

  it('adds every device type on the 16-unit grid with deterministic unique IDs', () => {
    let devices: SiteDevice[] = [];
    let links: SiteLink[] = [];

    for (const type of DEVICE_TYPES) {
      const added = addDeviceToDraft(devices, links, type);
      expect(added.changed).toBe(true);
      expect(added.device.type).toBe(type);
      expect(added.device.x % GRID_SIZE).toBe(0);
      expect(added.device.y % GRID_SIZE).toBe(0);
      devices = added.devices;
      links = added.links;
    }

    expect(devices).toHaveLength(DEVICE_TYPES.length);
    const ids = new Set(devices.map((d) => d.id));
    expect(ids.size).toBe(DEVICE_TYPES.length);

    // Adding a second circuit breaker produces CB-2 without colliding with CB-1.
    const secondBreaker = addDeviceToDraft(devices, links, 'circuit_breaker', {
      x: 103,
      y: 215,
    });
    expect(secondBreaker.device.id).toBe('CB-2');
    expect(secondBreaker.device.x).toBe(96);
    expect(secondBreaker.device.y).toBe(208);
  });

  it('connects devices with cables, recomputes live energy, and rejects self-loops and duplicates', () => {
    const src = addDeviceToDraft([], [], 'utility_feed', { x: 160, y: 48 });
    const cb = addDeviceToDraft(src.devices, src.links, 'circuit_breaker', {
      x: 160,
      y: 144,
    });
    const bus = addDeviceToDraft(cb.devices, cb.links, 'bus', {
      x: 160,
      y: 240,
    });

    // Self-loop rejected
    const selfLoop = connectDevicesInDraft(
      bus.devices,
      bus.links,
      src.device.id,
      src.device.id,
    );
    expect(selfLoop.changed).toBe(false);
    expect(selfLoop.reason).toBe('self_loop');

    // Connect UTIL-1 -> CB-1 -> BUS-1
    const c1 = connectDevicesInDraft(
      bus.devices,
      bus.links,
      src.device.id,
      cb.device.id,
    );
    expect(c1.changed).toBe(true);
    expect(c1.walk.deviceStates[cb.device.id]).toBe('LIVE');
    expect(c1.walk.deviceStates[bus.device.id]).toBe('DEAD_UNPROVEN');

    // Duplicate undirected pair rejected
    const dup = connectDevicesInDraft(
      c1.devices,
      c1.links,
      cb.device.id,
      src.device.id,
    );
    expect(dup.changed).toBe(false);
    expect(dup.reason).toBe('duplicate');

    const c2 = connectDevicesInDraft(
      c1.devices,
      c1.links,
      cb.device.id,
      bus.device.id,
    );
    expect(c2.changed).toBe(true);
    expect(c2.walk.deviceStates[bus.device.id]).toBe('LIVE');

    // Opening the breaker immediately de-energizes BUS-1
    const opened = toggleDeviceInDraft(c2.devices, c2.links, cb.device.id);
    expect(opened.changed).toBe(true);
    expect(opened.walk.deviceStates[cb.device.id]).toBe('OPEN');
    expect(opened.walk.deviceStates[bus.device.id]).toBe('DEAD_UNPROVEN');

    // Deleting a link drops BUS-1 even when CB-1 closes again
    const closed = toggleDeviceInDraft(
      opened.devices,
      opened.links,
      cb.device.id,
      'closed',
    );
    expect(closed.walk.deviceStates[bus.device.id]).toBe('LIVE');

    const unlinked = deleteLinkFromDraft(
      closed.devices,
      closed.links,
      c2.link!.id,
    );
    expect(unlinked.changed).toBe(true);
    expect(unlinked.links).toHaveLength(1);
    expect(unlinked.walk.deviceStates[bus.device.id]).toBe('DEAD_UNPROVEN');
  });

  it('moves, renames, changes type, sets auto-start, and deletes a device along with its incident links', () => {
    const src = addDeviceToDraft([], [], 'generator', { x: 160, y: 48 });
    const cb = addDeviceToDraft(src.devices, src.links, 'circuit_breaker', {
      x: 160,
      y: 144,
    });
    const bus = addDeviceToDraft(cb.devices, cb.links, 'bus', {
      x: 160,
      y: 240,
    });
    const c1 = connectDevicesInDraft(
      bus.devices,
      bus.links,
      src.device.id,
      cb.device.id,
    );
    const c2 = connectDevicesInDraft(
      c1.devices,
      c1.links,
      cb.device.id,
      bus.device.id,
    );

    const moved = moveDeviceInDraft(c2.devices, c2.links, cb.device.id, 195, 165);
    expect(moved.changed).toBe(true);
    expect(moved.devices.find((d) => d.id === cb.device.id)?.x).toBe(192);
    expect(moved.devices.find((d) => d.id === cb.device.id)?.y).toBe(160);

    const renamed = renameDeviceInDraft(
      moved.devices,
      moved.links,
      cb.device.id,
      'Main Incomer Breaker',
    );
    expect(renamed.changed).toBe(true);
    expect(renamed.devices.find((d) => d.id === cb.device.id)?.name).toBe(
      'Main Incomer Breaker',
    );

    const selfClosing = setDeviceCanSelfCloseInDraft(
      renamed.devices,
      renamed.links,
      src.device.id,
      true,
    );
    expect(selfClosing.devices.find((d) => d.id === src.device.id)?.canSelfClose).toBe(
      true,
    );

    const asAts = changeDeviceTypeInDraft(
      selfClosing.devices,
      selfClosing.links,
      cb.device.id,
      'ats',
    );
    expect(asAts.devices.find((d) => d.id === cb.device.id)?.canSelfClose).toBe(true);

    // Deleting CB-1 removes both incident cables and de-energizes BUS-1
    const deleted = deleteDeviceFromDraft(asAts.devices, asAts.links, cb.device.id);
    expect(deleted.changed).toBe(true);
    expect(deleted.devices.map((d) => d.id)).toEqual([src.device.id, bus.device.id]);
    expect(deleted.links).toHaveLength(0);
    expect(deleted.walk.deviceStates[bus.device.id]).toBe('DEAD_UNPROVEN');
  });

  it('updates switch/self-close defaults and live walk immediately on type and auto-start edits', () => {
    const src = addDeviceToDraft([], [], 'utility_feed', { x: 160, y: 48 });
    const sw = addDeviceToDraft(src.devices, src.links, 'circuit_breaker', {
      x: 160,
      y: 144,
    });
    const bus = addDeviceToDraft(sw.devices, sw.links, 'bus', {
      x: 160,
      y: 240,
    });
    const c1 = connectDevicesInDraft(
      bus.devices,
      bus.links,
      src.device.id,
      sw.device.id,
    );
    const c2 = connectDevicesInDraft(
      c1.devices,
      c1.links,
      sw.device.id,
      bus.device.id,
    );

    // Open breaker drops BUS-1 to DEAD_UNPROVEN
    const opened = toggleDeviceInDraft(c2.devices, c2.links, sw.device.id, 'open');
    expect(opened.walk.deviceStates[bus.device.id]).toBe('DEAD_UNPROVEN');

    // Changing open breaker to ATS forces canSelfClose=true and conducts while unlocked
    const asAts = changeDeviceTypeInDraft(
      opened.devices,
      opened.links,
      sw.device.id,
      'ats',
    );
    expect(asAts.changed).toBe(true);
    expect(asAts.devices.find((d) => d.id === sw.device.id)?.canSelfClose).toBe(true);
    expect(asAts.walk.deviceStates[bus.device.id]).toBe('LIVE');

    // ATS canSelfClose cannot be unchecked
    const atsKeepSelfClose = setDeviceCanSelfCloseInDraft(
      asAts.devices,
      asAts.links,
      sw.device.id,
      false,
    );
    expect(atsKeepSelfClose.changed).toBe(false);
    expect(
      atsKeepSelfClose.devices.find((d) => d.id === sw.device.id)?.canSelfClose,
    ).toBe(true);

    // Changing ATS to disconnect clears canSelfClose and stops conducting while open
    const asDisconnect = changeDeviceTypeInDraft(
      atsKeepSelfClose.devices,
      atsKeepSelfClose.links,
      sw.device.id,
      'disconnect',
    );
    expect(asDisconnect.changed).toBe(true);
    expect(
      asDisconnect.devices.find((d) => d.id === sw.device.id)?.canSelfClose,
    ).toBe(false);
    expect(asDisconnect.walk.deviceStates[bus.device.id]).toBe('DEAD_UNPROVEN');

    // Changing non-switch to tie_switch defaults to open; changing utility_feed to bus de-energizes
    const busToTie = changeDeviceTypeInDraft(
      asDisconnect.devices,
      asDisconnect.links,
      bus.device.id,
      'tie_switch',
    );
    expect(busToTie.devices.find((d) => d.id === bus.device.id)?.state).toBe('open');

    // Generator auto-start flag toggles cleanly and immediately recomputes walk
    const genClosed = addDeviceToDraft([], [], 'generator', { x: 160, y: 48 });
    const genBus = addDeviceToDraft(genClosed.devices, genClosed.links, 'bus', {
      x: 160,
      y: 144,
    });
    const genLinked = connectDevicesInDraft(
      genBus.devices,
      genBus.links,
      genClosed.device.id,
      genBus.device.id,
    );
    const openGenDevices: SiteDevice[] = genLinked.devices.map((d) =>
      d.id === genClosed.device.id ? { ...d, state: 'open' } : d,
    );
    // A new generator is assumed to auto-start (the safe side).
    expect(genClosed.device.canSelfClose).toBe(true);
    expect(
      setDeviceCanSelfCloseInDraft(openGenDevices, genLinked.links, genClosed.device.id, true)
        .changed,
    ).toBe(false);

    const genAutoOff = setDeviceCanSelfCloseInDraft(
      openGenDevices,
      genLinked.links,
      genClosed.device.id,
      false,
    );
    expect(genAutoOff.changed).toBe(true);
    expect(genAutoOff.walk.deviceStates[genBus.device.id]).toBe('DEAD_UNPROVEN');

    const genAutoOn = setDeviceCanSelfCloseInDraft(
      genAutoOff.devices,
      genAutoOff.links,
      genClosed.device.id,
      true,
    );
    expect(genAutoOn.changed).toBe(true);
    expect(genAutoOn.walk.deviceStates[genBus.device.id]).toBe('LIVE');
  });

  it('renames a default-named device when its type changes, but keeps a typed name', () => {
    const added = addDeviceToDraft([], [], 'bus', { x: 160, y: 144 });
    const id = added.device.id;
    expect(added.device.name).toBe(defaultDeviceName('bus', id));
    const retyped = changeDeviceTypeInDraft(added.devices, added.links, id, 'circuit_breaker');
    expect(retyped.devices[0]!.name).toBe(defaultDeviceName('circuit_breaker', id));

    const named = renameDeviceInDraft(retyped.devices, retyped.links, id, 'Main incomer');
    const kept = changeDeviceTypeInDraft(named.devices, named.links, id, 'disconnect');
    expect(kept.devices[0]!.name).toBe('Main incomer');

    // A breaker retyped as a generator starts as auto-start.
    const asGen = changeDeviceTypeInDraft(retyped.devices, retyped.links, id, 'generator');
    expect(asGen.devices[0]!.canSelfClose).toBe(true);
  });

  it('settles a device dropped onto another device to the nearest clear spot', () => {
    const first = addDeviceToDraft([], [], 'circuit_breaker', { x: 320, y: 160 });
    const clearDrop = settleDropPosition(first.devices, first.links, 'disconnect', 640, 160);
    expect(clearDrop).toEqual({ x: 640, y: 160 });

    const onTop = addDeviceToDraft(first.devices, first.links, 'disconnect', { x: 320, y: 160 });
    expect(onTop.device.x !== 320 || onTop.device.y !== 160).toBe(true);
    const a = onTop.devices[0]!;
    const b = onTop.device;
    const overlapX = Math.abs(a.x - b.x) < 48;
    const overlapY = Math.abs(a.y - b.y) < 56;
    expect(overlapX && overlapY).toBe(false);
    // Nearest: within a few grid steps of where it was dropped.
    expect(Math.abs(b.x - 320) + Math.abs(b.y - 160)).toBeLessThanOrEqual(64);

    // Dragging the second device back on top settles it again, ignoring itself.
    const moved = settleDropPosition(onTop.devices, onTop.links, 'disconnect', a.x, a.y, b.id);
    expect(moved.x !== a.x || moved.y !== a.y).toBe(true);
  });

  it('bands Tab reading order by row tolerance so top-row sources tab left-to-right', () => {
    const seed = buildHospitalSeedData();
    const ordered = sortDevicesForTabOrder(seed.devices);
    expect(ordered.slice(0, 4).map((d) => d.id)).toEqual([
      'UTIL-1',
      'CAP-1',
      'GEN-G2',
      'SOLAR-1',
    ]);
  });
});
