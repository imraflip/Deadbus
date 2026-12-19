import {
  computeBusGeometries,
  TERMINAL_BUS_HALF_WIDTH,
  type BusGeometry,
} from '../../../../src/engine/layout';
import {
  compareIds,
  isSourceDeviceType,
  isSwitchDeviceType,
  walkNetwork,
  type DeviceType,
  type SwitchState,
  type WalkResult,
} from '../../../../src/engine';
import type { SiteDevice, SiteLink } from '../../../../src/shared/types';

export const GRID_SIZE = 16;

const DEVICE_ID_PREFIX: Readonly<Record<DeviceType, string>> = {
  utility_feed: 'UTIL',
  generator: 'GEN',
  solar_inverter: 'SOLAR',
  ups: 'UPS',
  capacitor_bank: 'CAP',
  circuit_breaker: 'CB',
  disconnect: 'DS',
  tie_switch: 'TIE',
  ats: 'ATS',
  transformer: 'TX',
  bus: 'BUS',
};

const DEVICE_DEFAULT_TITLE: Readonly<Record<DeviceType, string>> = {
  utility_feed: 'Utility Feed',
  generator: 'Generator',
  solar_inverter: 'Solar Inverter',
  ups: 'UPS',
  capacitor_bank: 'Capacitor Bank',
  circuit_breaker: 'Circuit Breaker',
  disconnect: 'Disconnect',
  tie_switch: 'Tie Switch',
  ats: 'Transfer Switch',
  transformer: 'Transformer',
  bus: 'Bus',
};

export interface DraftMutationResult {
  devices: SiteDevice[];
  links: SiteLink[];
  walk: WalkResult;
  changed: boolean;
}

export interface AddDeviceResult extends DraftMutationResult {
  device: SiteDevice;
}

export interface ConnectDevicesResult extends DraftMutationResult {
  link: SiteLink | null;
  reason?: 'self_loop' | 'duplicate' | 'missing_device';
}

export function snapToGrid(value: number): number {
  const snapped = Math.round(value / GRID_SIZE) * GRID_SIZE;
  return snapped === 0 ? 0 : snapped;
}

export function computeDraftWalk(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  lockedDeviceIds: readonly string[] = [],
): WalkResult {
  return walkNetwork({ devices, links }, { lockedDeviceIds });
}

export function defaultSwitchStateForType(type: DeviceType): SwitchState {
  return type === 'tie_switch' ? 'open' : 'closed';
}

/**
 * ATS always closes by itself. A new generator is assumed to auto-start too
 * (the safe side) until the Planner says otherwise.
 */
export function defaultCanSelfCloseForType(type: DeviceType): boolean {
  return type === 'ats' || type === 'generator';
}

export function generateNextDeviceId(
  devices: readonly Pick<SiteDevice, 'id'>[],
  type: DeviceType,
): string {
  const prefix = DEVICE_ID_PREFIX[type];
  const existing = new Set(devices.map((device) => device.id.toUpperCase()));
  let index = 1;
  while (existing.has(`${prefix}-${index}`)) {
    index += 1;
  }
  return `${prefix}-${index}`;
}

export function defaultDeviceName(type: DeviceType, id: string): string {
  return `${DEVICE_DEFAULT_TITLE[type]} ${id}`;
}

export function generateNextLinkId(
  links: readonly Pick<SiteLink, 'id'>[],
  fromId: string,
  toId: string,
): string {
  const [first, second] =
    compareIds(fromId, toId) <= 0 ? [fromId, toId] : [toId, fromId];
  const cleanFirst = first.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'A';
  const cleanSecond = second.replace(/[^A-Za-z0-9]/g, '').toUpperCase() || 'B';
  const base = `L-${cleanFirst}-${cleanSecond}`;
  const existing = new Set(links.map((link) => link.id.toUpperCase()));
  if (!existing.has(base)) {
    return base;
  }
  let suffix = 2;
  while (existing.has(`${base}-${suffix}`)) {
    suffix += 1;
  }
  return `${base}-${suffix}`;
}

interface PlacementBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

// Rows used when a device is added by palette click: sources on top, switches and
// transformers on the drops below them, buses on their own row underneath. A tie
// switch joins two buses side by side, so it goes on the bus row one slot in,
// leaving room for a bus on each side.
const PLACEMENT_ROW_STEP = 96;
const PLACEMENT_TIE_SLOT = 192;
const PLACEMENT_COL_STEP = 32;
const PLACEMENT_CLEARANCE = 16;
const PLACEMENT_LABEL_HALF_WIDTH = 64;

function placementTier(type: DeviceType): number {
  if (isSourceDeviceType(type)) return 0;
  if (type === 'bus' || type === 'tie_switch') return 2;
  return 1;
}

// Approximate drawn footprint of a device, including its ID and state labels.
function footprintFor(
  type: DeviceType,
  x: number,
  y: number,
  bus?: BusGeometry,
): PlacementBox {
  if (type === 'bus') {
    const x1 = bus ? bus.x1 : x - TERMINAL_BUS_HALF_WIDTH;
    const x2 = bus ? bus.x2 : x + TERMINAL_BUS_HALF_WIDTH;
    const labelX = bus ? bus.labelX : x;
    return {
      x1: Math.min(x1, labelX - PLACEMENT_LABEL_HALF_WIDTH),
      x2: Math.max(x2, labelX + PLACEMENT_LABEL_HALF_WIDTH),
      y1: y - 44,
      y2: y + 44,
    };
  }
  if (type === 'tie_switch') {
    return { x1: x - 52, x2: x + 52, y1: y - 40, y2: y + 40 };
  }
  // Glyph centred on (x, y) with the ID and state labels to its right.
  return { x1: x - 24, x2: x + 140, y1: y - 28, y2: y + 28 };
}

function boxesClash(a: PlacementBox, b: PlacementBox): boolean {
  return (
    a.x1 < b.x2 + PLACEMENT_CLEARANCE &&
    b.x1 < a.x2 + PLACEMENT_CLEARANCE &&
    a.y1 < b.y2 + PLACEMENT_CLEARANCE &&
    b.y1 < a.y2 + PLACEMENT_CLEARANCE
  );
}

// The drawn glyph alone (no labels): two of these overlapping means one device
// sits on top of another and a cable could be routed through it.
function glyphBoxFor(
  type: DeviceType,
  x: number,
  y: number,
  bus?: BusGeometry,
): PlacementBox {
  if (type === 'bus') {
    return {
      x1: bus ? bus.x1 : x - TERMINAL_BUS_HALF_WIDTH,
      x2: bus ? bus.x2 : x + TERMINAL_BUS_HALF_WIDTH,
      y1: y - 12,
      y2: y + 12,
    };
  }
  if (type === 'tie_switch') {
    return { x1: x - 52, x2: x + 52, y1: y - 20, y2: y + 20 };
  }
  return { x1: x - 24, x2: x + 24, y1: y - 28, y2: y + 28 };
}

function glyphsOverlap(a: PlacementBox, b: PlacementBox): boolean {
  return a.x1 < b.x2 && b.x1 < a.x2 && a.y1 < b.y2 && b.y1 < a.y2;
}

/**
 * Where a device dropped at (x, y) should land: the same spot when its glyph is
 * clear of every other device, otherwise the nearest grid spot that is clear.
 */
export function settleDropPosition(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  type: DeviceType,
  x: number,
  y: number,
  ignoreDeviceId?: string,
): { x: number; y: number } {
  const others = devices.filter((device) => device.id !== ignoreDeviceId);
  if (others.length === 0) {
    return { x: snapToGrid(x), y: snapToGrid(y) };
  }
  const busGeometries = computeBusGeometries(others, links);
  const occupied = others.map((device) =>
    glyphBoxFor(device.type, device.x, device.y, busGeometries.get(device.id)),
  );
  const clear = (cx: number, cy: number) => {
    const box = glyphBoxFor(type, cx, cy);
    return !occupied.some((other) => glyphsOverlap(box, other));
  };
  const startX = snapToGrid(x);
  const startY = snapToGrid(y);
  if (clear(startX, startY)) {
    return { x: startX, y: startY };
  }
  // Grow square rings outward; within a ring prefer the closest spot.
  for (let ring = 1; ring <= 48; ring += 1) {
    const candidates: { x: number; y: number; d: number }[] = [];
    for (let i = -ring; i <= ring; i += 1) {
      for (const [dx, dy] of [
        [i, -ring],
        [i, ring],
        [-ring, i],
        [ring, i],
      ] as const) {
        const cx = startX + dx * GRID_SIZE;
        const cy = startY + dy * GRID_SIZE;
        candidates.push({ x: cx, y: cy, d: dx * dx + dy * dy });
      }
    }
    candidates.sort((a, b) => a.d - b.d || a.y - b.y || a.x - b.x);
    const hit = candidates.find((candidate) => clear(candidate.x, candidate.y));
    if (hit) {
      return { x: hit.x, y: hit.y };
    }
  }
  return { x: startX, y: startY };
}

export function findFreeGridPosition(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  type: DeviceType,
): { x: number; y: number } {
  const occupied: PlacementBox[] = [];
  if (devices.length > 0) {
    const busGeometries = computeBusGeometries(devices, links);
    for (const device of devices) {
      occupied.push(
        footprintFor(device.type, device.x, device.y, busGeometries.get(device.id)),
      );
    }
  }

  const baseX =
    devices.length === 0 ? 240 : snapToGrid(Math.min(...devices.map((d) => d.x)));
  const baseY =
    devices.length === 0
      ? 144
      : Math.min(144, snapToGrid(Math.min(...devices.map((d) => d.y))));
  const y = baseY + placementTier(type) * PLACEMENT_ROW_STEP;

  // Scan right along the type's row until the device and its labels sit clear of everything drawn.
  const startX = type === 'tie_switch' ? baseX + PLACEMENT_TIE_SLOT : baseX;
  for (let col = 0; col < 400; col += 1) {
    const x = startX + col * PLACEMENT_COL_STEP;
    const box = footprintFor(type, x, y);
    if (!occupied.some((other) => boxesClash(box, other))) {
      return { x, y };
    }
  }

  const maxX = Math.max(...occupied.map((box) => box.x2));
  return { x: snapToGrid(maxX + 128), y };
}

export function addDeviceToDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  type: DeviceType,
  position?: { x: number; y: number },
  lockedDeviceIds: readonly string[] = [],
): AddDeviceResult {
  const id = generateNextDeviceId(devices, type);
  const coords = position
    ? settleDropPosition(devices, links, type, position.x, position.y)
    : findFreeGridPosition(devices, links, type);

  const initialState = defaultSwitchStateForType(type);
  const device: SiteDevice = {
    id,
    type,
    name: defaultDeviceName(type, id),
    x: coords.x,
    y: coords.y,
    normalState: initialState,
    state: initialState,
    canSelfClose: defaultCanSelfCloseForType(type),
    version: 1,
  };

  const nextDevices = [...devices, device];
  const nextLinks = [...links];
  return {
    device,
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed: true,
  };
}

export function moveDeviceInDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  deviceId: string,
  nextX: number,
  nextY: number,
  lockedDeviceIds: readonly string[] = [],
): DraftMutationResult {
  const snappedX = snapToGrid(nextX);
  const snappedY = snapToGrid(nextY);
  let changed = false;

  const nextDevices = devices.map((device) => {
    if (device.id !== deviceId) {
      return device;
    }
    if (device.x === snappedX && device.y === snappedY) {
      return device;
    }
    changed = true;
    return { ...device, x: snappedX, y: snappedY };
  });

  const nextLinks = [...links];
  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed,
  };
}

export function renameDeviceInDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  deviceId: string,
  nextName: string,
  lockedDeviceIds: readonly string[] = [],
): DraftMutationResult {
  let changed = false;
  const nextDevices = devices.map((device) => {
    if (device.id !== deviceId) {
      return device;
    }
    if (device.name === nextName) {
      return device;
    }
    changed = true;
    return { ...device, name: nextName };
  });

  const nextLinks = [...links];
  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed,
  };
}

export function changeDeviceTypeInDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  deviceId: string,
  nextType: DeviceType,
  lockedDeviceIds: readonly string[] = [],
): DraftMutationResult {
  let changed = false;
  const nextDevices = devices.map((device) => {
    if (device.id !== deviceId) {
      return device;
    }
    if (device.type === nextType) {
      return device;
    }
    changed = true;
    const nextState: SwitchState = isSwitchDeviceType(nextType)
      ? isSwitchDeviceType(device.type)
        ? device.state
        : defaultSwitchStateForType(nextType)
      : 'closed';
    const nextCanSelfClose =
      nextType === 'ats'
        ? true
        : nextType === 'generator'
          ? device.type === 'generator'
            ? device.canSelfClose
            : defaultCanSelfCloseForType(nextType)
          : false;
    // A name still at the old type's default follows the new type; a typed name stays.
    const nextName =
      device.name === defaultDeviceName(device.type, device.id)
        ? defaultDeviceName(nextType, device.id)
        : device.name;
    return {
      ...device,
      name: nextName,
      type: nextType,
      state: nextState,
      normalState: nextState,
      canSelfClose: nextCanSelfClose,
    };
  });

  const nextLinks = [...links];
  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed,
  };
}

export function toggleDeviceInDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  deviceId: string,
  explicitState?: SwitchState,
  lockedDeviceIds: readonly string[] = [],
): DraftMutationResult {
  let changed = false;
  const nextDevices = devices.map((device) => {
    if (device.id !== deviceId || !isSwitchDeviceType(device.type)) {
      return device;
    }
    const targetState: SwitchState =
      explicitState ?? (device.state === 'closed' ? 'open' : 'closed');
    if (device.state === targetState) {
      return device;
    }
    changed = true;
    return { ...device, state: targetState };
  });

  const nextLinks = [...links];
  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed,
  };
}

export function setDeviceCanSelfCloseInDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  deviceId: string,
  canSelfClose: boolean,
  lockedDeviceIds: readonly string[] = [],
): DraftMutationResult {
  let changed = false;
  const nextDevices = devices.map((device) => {
    if (device.id !== deviceId) {
      return device;
    }
    const effective = device.type === 'ats' ? true : canSelfClose;
    if (device.canSelfClose === effective) {
      return device;
    }
    changed = true;
    return { ...device, canSelfClose: effective };
  });

  const nextLinks = [...links];
  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed,
  };
}

export function deleteDeviceFromDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  deviceId: string,
  lockedDeviceIds: readonly string[] = [],
): DraftMutationResult {
  const nextDevices = devices.filter((device) => device.id !== deviceId);
  const changed = nextDevices.length !== devices.length;
  const nextLinks = changed
    ? links.filter((link) => link.from !== deviceId && link.to !== deviceId)
    : [...links];

  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed,
  };
}

export function connectDevicesInDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  fromId: string,
  toId: string,
  lockedDeviceIds: readonly string[] = [],
): ConnectDevicesResult {
  if (fromId === toId) {
    return {
      devices: [...devices],
      links: [...links],
      walk: computeDraftWalk(devices, links, lockedDeviceIds),
      changed: false,
      link: null,
      reason: 'self_loop',
    };
  }

  const deviceIds = new Set(devices.map((device) => device.id));
  if (!deviceIds.has(fromId) || !deviceIds.has(toId)) {
    return {
      devices: [...devices],
      links: [...links],
      walk: computeDraftWalk(devices, links, lockedDeviceIds),
      changed: false,
      link: null,
      reason: 'missing_device',
    };
  }

  const duplicate = links.some(
    (link) =>
      (link.from === fromId && link.to === toId) ||
      (link.from === toId && link.to === fromId),
  );
  if (duplicate) {
    return {
      devices: [...devices],
      links: [...links],
      walk: computeDraftWalk(devices, links, lockedDeviceIds),
      changed: false,
      link: null,
      reason: 'duplicate',
    };
  }

  const link: SiteLink = {
    id: generateNextLinkId(links, fromId, toId),
    from: fromId,
    to: toId,
    kind: 'cable',
  };

  const nextDevices = [...devices];
  const nextLinks = [...links, link];
  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed: true,
    link,
  };
}

export function deleteLinkFromDraft(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
  linkId: string,
  lockedDeviceIds: readonly string[] = [],
): DraftMutationResult {
  const nextLinks = links.filter((link) => link.id !== linkId);
  const changed = nextLinks.length !== links.length;
  const nextDevices = [...devices];
  return {
    devices: nextDevices,
    links: nextLinks,
    walk: computeDraftWalk(nextDevices, nextLinks, lockedDeviceIds),
    changed,
  };
}

export function sortDevicesForTabOrder(
  devices: readonly SiteDevice[],
): SiteDevice[] {
  return [...devices].sort((a, b) => {
    const bandA = Math.round(a.y / 64);
    const bandB = Math.round(b.y / 64);
    if (bandA !== bandB) {
      return bandA - bandB;
    }
    if (a.x !== b.x) {
      return a.x - b.x;
    }
    if (a.y !== b.y) {
      return a.y - b.y;
    }
    return compareIds(a.id, b.id);
  });
}
