import { buildGraph } from './graph';
import {
  compareIds,
  isSourceDeviceType,
  type NetworkDevice,
  type NetworkLink,
} from './types';

export const LAYOUT_GRID_SIZE = 16;
export const DEVICE_HALF_SIZE = 16;
export const TERMINAL_BUS_HALF_WIDTH = 44;
export const BUS_TAP_MARGIN = 24;

const COL_STEP = 160;
const ROW_STEP = 96;
const COMPONENT_GAP = 192;
const ORIGIN_X = 64;
const ORIGIN_Y = 64;
const BUS_HALF_HEIGHT = 8;
const BUS_SAME_ROW_TOLERANCE = 20;
const BUS_NEIGHBOR_CLEARANCE = 40;
const ROUTER_OBSTACLE_MARGIN = 4;
const ROUTER_BEND_PENALTY = 24;
const ROUTER_SHARED_PENALTY = 16;
// Cost of running along a cable between other devices, used only when no
// route exists without it. Large enough that any clear detour wins.
const ROUTER_FOREIGN_PENALTY = 100000;
// Minimum gap between cables that share no device.
const ROUTER_CABLE_CLEARANCE = 8;

export interface Point {
  x: number;
  y: number;
}

export interface BoundingBox {
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

export interface BusGeometry {
  x1: number;
  x2: number;
  y: number;
  labelX: number;
  labelAbove: boolean;
}

export interface PositionedDevice extends NetworkDevice {
  x: number;
  y: number;
}

export interface RoutedLink {
  linkId: string;
  from: string;
  to: string;
  points: Point[];
}

export interface DeviceOverlap {
  deviceA: string;
  deviceB: string;
}

export interface LineDeviceIntersection {
  linkId: string;
  deviceId: string;
  segmentIndex: number;
}

export interface LayoutResult<
  TDevice extends NetworkDevice = NetworkDevice,
  TLink extends NetworkLink = NetworkLink,
> {
  devices: Array<TDevice & { x: number; y: number }>;
  links: TLink[];
  busGeometries: Map<string, BusGeometry>;
  routes: RoutedLink[];
}

export function snapToLayoutGrid(value: number): number {
  const snapped = Math.round(value / LAYOUT_GRID_SIZE) * LAYOUT_GRID_SIZE;
  return snapped === 0 ? 0 : snapped;
}

function snapOutwardLow(value: number, step = 8): number {
  const snapped = Math.floor(value / step) * step;
  return snapped === 0 ? 0 : snapped;
}

function snapOutwardHigh(value: number, step = 8): number {
  const snapped = Math.ceil(value / step) * step;
  return snapped === 0 ? 0 : snapped;
}

// Diagram-unit width needed above a bus bar for its ID and widest state word
// ("PROVEN DEAD"), with headroom for labels scaled up when a large diagram is fitted.
const BUS_LABEL_CHAR_WIDTH = 0.66;
const BUS_LABEL_ID_FONT = 12.4;
const BUS_LABEL_STATE_FONT = 11.4;
const BUS_LABEL_WIDEST_STATE_CHARS = 11;
const BUS_LABEL_SCALE_HEADROOM = 1.25;
const BUS_LABEL_PADDING = 8;

function estimateBusLabelClearWidth(id: string): number {
  const textWidth = Math.max(
    id.length * BUS_LABEL_ID_FONT,
    BUS_LABEL_WIDEST_STATE_CHARS * BUS_LABEL_STATE_FONT,
  ) * BUS_LABEL_CHAR_WIDTH;
  return Math.ceil(textWidth * BUS_LABEL_SCALE_HEADROOM) + 2 * BUS_LABEL_PADDING;
}

export function computeBusGeometries<TDevice extends PositionedDevice>(
  devices: readonly TDevice[],
  links: readonly NetworkLink[],
): Map<string, BusGeometry> {
  const byId = new Map<string, TDevice>();
  for (const device of devices) {
    byId.set(device.id, device);
  }

  const neighbors = new Map<string, TDevice[]>();
  for (const link of links) {
    const a = byId.get(link.from);
    const b = byId.get(link.to);
    if (!a || !b) continue;
    const listA = neighbors.get(a.id) ?? [];
    listA.push(b);
    neighbors.set(a.id, listA);
    const listB = neighbors.get(b.id) ?? [];
    listB.push(a);
    neighbors.set(b.id, listB);
  }

  const map = new Map<string, BusGeometry>();

  for (const device of devices) {
    if (device.type !== 'bus') continue;
    const linked = neighbors.get(device.id) ?? [];
    const verticalNeighbors = linked.filter(
      (n) => Math.abs(n.y - device.y) > BUS_SAME_ROW_TOLERANCE,
    );

    // Clamp horizontal bar expansion so a bus never stretches into another device on the same row.
    let leftLimit = Number.NEGATIVE_INFINITY;
    let rightLimit = Number.POSITIVE_INFINITY;
    for (const other of devices) {
      if (other.id === device.id) continue;
      if (Math.abs(other.y - device.y) > BUS_SAME_ROW_TOLERANCE) continue;
      if (other.type === 'bus') {
        const midpoint = (other.x + device.x) / 2;
        if (other.x < device.x) {
          leftLimit = Math.max(leftLimit, midpoint + BUS_NEIGHBOR_CLEARANCE / 2);
        } else if (other.x > device.x) {
          rightLimit = Math.min(rightLimit, midpoint - BUS_NEIGHBOR_CLEARANCE / 2);
        }
      } else {
        if (other.x < device.x) {
          leftLimit = Math.max(
            leftLimit,
            other.x + DEVICE_HALF_SIZE + BUS_NEIGHBOR_CLEARANCE,
          );
        } else if (other.x > device.x) {
          rightLimit = Math.min(
            rightLimit,
            other.x - DEVICE_HALF_SIZE - BUS_NEIGHBOR_CLEARANCE,
          );
        }
      }
    }

    let x1 = device.x - TERMINAL_BUS_HALF_WIDTH;
    let x2 = device.x + TERMINAL_BUS_HALF_WIDTH;

    if (verticalNeighbors.length > 1) {
      const xs = verticalNeighbors
        .map((n) => n.x)
        .filter((x) => x >= leftLimit && x <= rightLimit);
      if (xs.length > 0) {
        x1 = Math.min(x1, Math.min(...xs) - BUS_TAP_MARGIN);
        x2 = Math.max(x2, Math.max(...xs) + BUS_TAP_MARGIN);
      }
    }

    if (Number.isFinite(leftLimit)) {
      x1 = Math.max(x1, Math.min(device.x - 16, leftLimit));
    }
    if (Number.isFinite(rightLimit)) {
      x2 = Math.min(x2, Math.max(device.x + 16, rightLimit));
    }

    const upperTaps = verticalNeighbors
      .filter((n) => n.y < device.y)
      .map((n) => Math.max(x1 + 8, Math.min(x2 - 8, n.x)))
      .sort((a, b) => a - b);
    const lowerTaps = verticalNeighbors
      .filter((n) => n.y > device.y)
      .map((n) => Math.max(x1 + 8, Math.min(x2 - 8, n.x)))
      .sort((a, b) => a - b);

    const hasLowerTaps = lowerTaps.length > 0;
    let labelX = device.x;
    if (hasLowerTaps && upperTaps.length > 0) {
      // The label sits above the bar between the upper drops. Widen the bar at
      // an end when no gap between drops is wide enough to keep the label text
      // clear of every vertical cable.
      const need = estimateBusLabelClearWidth(device.id);
      const firstTap = upperTaps[0]!;
      const lastTap = upperTaps[upperTaps.length - 1]!;
      let widestInner = 0;
      for (let i = 0; i < upperTaps.length - 1; i += 1) {
        widestInner = Math.max(widestInner, upperTaps[i + 1]! - upperTaps[i]!);
      }
      if (
        widestInner < need &&
        x2 - lastTap < need &&
        firstTap - x1 < need
      ) {
        const grownX2 = Math.min(rightLimit, snapOutwardHigh(lastTap + need));
        const grownX1 = Math.max(leftLimit, snapOutwardLow(firstTap - need));
        if (grownX2 - lastTap >= firstTap - grownX1) {
          x2 = Math.max(x2, grownX2);
        } else {
          x1 = Math.min(x1, grownX1);
        }
      }
    }
    if (hasLowerTaps) {
      const boundaries = [x1, ...upperTaps, x2];
      let bestGap = -1;
      for (let i = 0; i < boundaries.length - 1; i += 1) {
        const left = boundaries[i]!;
        const right = boundaries[i + 1]!;
        const gap = right - left;
        if (gap > bestGap) {
          bestGap = gap;
          labelX = (left + right) / 2;
        }
      }
    }

    map.set(device.id, {
      x1,
      x2,
      y: device.y,
      labelX,
      labelAbove: hasLowerTaps,
    });
  }

  return map;
}

export function getDeviceBoundingBox(
  device: PositionedDevice,
  busGeometries: ReadonlyMap<string, BusGeometry>,
): BoundingBox {
  if (device.type === 'bus') {
    const geom = busGeometries.get(device.id);
    const x1 = geom ? geom.x1 : device.x - TERMINAL_BUS_HALF_WIDTH;
    const x2 = geom ? geom.x2 : device.x + TERMINAL_BUS_HALF_WIDTH;
    const y = geom ? geom.y : device.y;
    return {
      x1,
      y1: y - BUS_HALF_HEIGHT,
      x2,
      y2: y + BUS_HALF_HEIGHT,
    };
  }

  return {
    x1: device.x - DEVICE_HALF_SIZE,
    y1: device.y - DEVICE_HALF_SIZE,
    x2: device.x + DEVICE_HALF_SIZE,
    y2: device.y + DEVICE_HALF_SIZE,
  };
}

// Areas of the ID and state words drawn beside a device (to the right of a glyph,
// above and below a tie switch, above or below a bus bar). Cables passing a device
// they do not connect to keep out of them.
const SIDE_LABEL_OFFSET = 22;

function getLabelBoxes(
  device: PositionedDevice,
  busGeometries: ReadonlyMap<string, BusGeometry>,
): BoundingBox[] {
  const idWidth = Math.ceil(device.id.length * BUS_LABEL_ID_FONT * BUS_LABEL_CHAR_WIDTH);
  const textWidth = Math.ceil(
    Math.max(
      device.id.length * BUS_LABEL_ID_FONT,
      BUS_LABEL_WIDEST_STATE_CHARS * BUS_LABEL_STATE_FONT,
    ) * BUS_LABEL_CHAR_WIDTH,
  );
  if (device.type === 'bus') {
    const geom = busGeometries.get(device.id);
    if (!geom) return [];
    const half = textWidth / 2;
    return [
      geom.labelAbove
        ? { x1: geom.labelX - half, y1: geom.y - 38, x2: geom.labelX + half, y2: geom.y - 12 }
        : { x1: geom.labelX - half, y1: geom.y + 10, x2: geom.labelX + half, y2: geom.y + 36 },
    ];
  }
  if (device.type === 'tie_switch') {
    return [
      { x1: device.x - idWidth / 2, y1: device.y - 31, x2: device.x + idWidth / 2, y2: device.y - 18 },
      { x1: device.x - textWidth / 2, y1: device.y + 19, x2: device.x + textWidth / 2, y2: device.y + 31 },
    ];
  }
  return [
    {
      x1: device.x + DEVICE_HALF_SIZE,
      y1: device.y - DEVICE_HALF_SIZE,
      x2: device.x + SIDE_LABEL_OFFSET + textWidth,
      y2: device.y + DEVICE_HALF_SIZE,
    },
  ];
}

function expandBox(box: BoundingBox, margin: number): BoundingBox {
  return {
    x1: box.x1 - margin,
    y1: box.y1 - margin,
    x2: box.x2 + margin,
    y2: box.y2 + margin,
  };
}

function boxesOverlap(a: BoundingBox, b: BoundingBox, padding = 0): boolean {
  return (
    a.x1 - padding < b.x2 &&
    a.x2 + padding > b.x1 &&
    a.y1 - padding < b.y2 &&
    a.y2 + padding > b.y1
  );
}

export function findDeviceOverlaps(
  devices: readonly PositionedDevice[],
  busGeometries: ReadonlyMap<string, BusGeometry>,
  padding = 0,
): DeviceOverlap[] {
  const sorted = [...devices].sort((a, b) => compareIds(a.id, b.id));
  const boxes = sorted.map((d) => ({
    id: d.id,
    box: getDeviceBoundingBox(d, busGeometries),
  }));

  const overlaps: DeviceOverlap[] = [];
  for (let i = 0; i < boxes.length; i += 1) {
    const a = boxes[i]!;
    for (let j = i + 1; j < boxes.length; j += 1) {
      const b = boxes[j]!;
      if (boxesOverlap(a.box, b.box, padding)) {
        overlaps.push({ deviceA: a.id, deviceB: b.id });
      }
    }
  }
  return overlaps;
}

export function segmentIntersectsBox(
  a: Point,
  b: Point,
  box: BoundingBox,
): boolean {
  if (a.x === b.x) {
    const minY = Math.min(a.y, b.y);
    const maxY = Math.max(a.y, b.y);
    return a.x >= box.x1 && a.x <= box.x2 && maxY >= box.y1 && minY <= box.y2;
  }
  if (a.y === b.y) {
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    return a.y >= box.y1 && a.y <= box.y2 && maxX >= box.x1 && minX <= box.x2;
  }

  // Liang-Barsky clip test for any non-axis-aligned segment fallback.
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const p = [-dx, dx, -dy, dy];
  const q = [a.x - box.x1, box.x2 - a.x, a.y - box.y1, box.y2 - a.y];
  let t0 = 0;
  let t1 = 1;
  for (let i = 0; i < 4; i += 1) {
    const pi = p[i]!;
    const qi = q[i]!;
    if (pi === 0) {
      if (qi < 0) return false;
    } else {
      const t = qi / pi;
      if (pi < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 <= t1;
}

export function findLineDeviceIntersections(
  devices: readonly PositionedDevice[],
  links: readonly NetworkLink[],
  routes: readonly RoutedLink[],
  busGeometries: ReadonlyMap<string, BusGeometry>,
): LineDeviceIntersection[] {
  const linkById = new Map<string, NetworkLink>();
  for (const link of links) {
    linkById.set(link.id, link);
  }

  const deviceBoxes = devices.map((device) => ({
    id: device.id,
    box: getDeviceBoundingBox(device, busGeometries),
  }));

  const intersections: LineDeviceIntersection[] = [];
  for (const route of routes) {
    const link = linkById.get(route.linkId);
    const fromId = link ? link.from : route.from;
    const toId = link ? link.to : route.to;

    for (let i = 0; i < route.points.length - 1; i += 1) {
      const p1 = route.points[i]!;
      const p2 = route.points[i + 1]!;
      for (const entry of deviceBoxes) {
        if (entry.id === fromId || entry.id === toId) continue;
        if (segmentIntersectsBox(p1, p2, entry.box)) {
          intersections.push({
            linkId: route.linkId,
            deviceId: entry.id,
            segmentIndex: i,
          });
        }
      }
    }
  }

  return intersections;
}

export function getEndpointOnDevice(
  device: PositionedDevice,
  other: PositionedDevice,
  busGeometries: ReadonlyMap<string, BusGeometry>,
): Point {
  if (device.type === 'bus') {
    const geom = busGeometries.get(device.id);
    if (!geom) {
      return { x: device.x, y: device.y };
    }
    if (Math.abs(other.y - geom.y) <= BUS_SAME_ROW_TOLERANCE) {
      return {
        x: other.x < device.x ? geom.x1 : geom.x2,
        y: geom.y,
      };
    }
    const clampedX = Math.max(geom.x1 + 8, Math.min(geom.x2 - 8, other.x));
    return { x: clampedX, y: geom.y };
  }

  const dx = other.x - device.x;
  const dy = other.y - device.y;
  if (other.type === 'bus' && Math.abs(dy) > BUS_SAME_ROW_TOLERANCE) {
    return {
      x: device.x,
      y: device.y + (dy >= 0 ? DEVICE_HALF_SIZE : -DEVICE_HALF_SIZE),
    };
  }
  if (Math.abs(dy) >= Math.abs(dx)) {
    return {
      x: device.x,
      y: device.y + (dy >= 0 ? DEVICE_HALF_SIZE : -DEVICE_HALF_SIZE),
    };
  }
  return {
    x: device.x + (dx >= 0 ? DEVICE_HALF_SIZE : -DEVICE_HALF_SIZE),
    y: device.y,
  };
}

function simplifyOrthogonalPoints(points: readonly Point[]): Point[] {
  const deduped: Point[] = [];
  for (const pt of points) {
    const prev = deduped[deduped.length - 1];
    if (!prev || prev.x !== pt.x || prev.y !== pt.y) {
      deduped.push({ x: pt.x, y: pt.y });
    }
  }

  if (deduped.length <= 2) {
    return deduped;
  }

  const simplified: Point[] = [deduped[0]!];
  for (let i = 1; i < deduped.length - 1; i += 1) {
    const prev = simplified[simplified.length - 1]!;
    const curr = deduped[i]!;
    const next = deduped[i + 1]!;
    const collinearX = prev.x === curr.x && curr.x === next.x;
    const collinearY = prev.y === curr.y && curr.y === next.y;
    if (!collinearX && !collinearY) {
      simplified.push(curr);
    }
  }
  simplified.push(deduped[deduped.length - 1]!);
  return simplified;
}

function pathHitsAnyObstacle(
  points: readonly Point[],
  obstacles: readonly BoundingBox[],
): boolean {
  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    for (const box of obstacles) {
      if (segmentIntersectsBox(a, b, box)) {
        return true;
      }
    }
  }
  return false;
}

function pathCutsOwnDeviceInterior(
  points: readonly Point[],
  fromDevice: PositionedDevice,
  toDevice: PositionedDevice,
  busGeometries: ReadonlyMap<string, BusGeometry>,
): boolean {
  const fromRaw = getDeviceBoundingBox(fromDevice, busGeometries);
  const toRaw = getDeviceBoundingBox(toDevice, busGeometries);
  const fromInner: BoundingBox = {
    x1: fromRaw.x1 + 2,
    y1: fromRaw.y1 + 2,
    x2: fromRaw.x2 - 2,
    y2: fromRaw.y2 - 2,
  };
  const toInner: BoundingBox = {
    x1: toRaw.x1 + 2,
    y1: toRaw.y1 + 2,
    x2: toRaw.x2 - 2,
    y2: toRaw.y2 - 2,
  };

  for (let i = 0; i < points.length - 1; i += 1) {
    const a = points[i]!;
    const b = points[i + 1]!;
    // Skip checking bus endpoints on their own bar segment since taps start on y = bus.y.
    if (fromDevice.type !== 'bus' && segmentIntersectsBox(a, b, fromInner)) {
      return true;
    }
    if (toDevice.type !== 'bus' && segmentIntersectsBox(a, b, toInner)) {
      return true;
    }
  }
  return false;
}

interface PortStub {
  port: Point;
  stub: Point;
}

function getCandidatePortStubs(
  device: PositionedDevice,
  other: PositionedDevice,
  busGeometries: ReadonlyMap<string, BusGeometry>,
): PortStub[] {
  const candidates: PortStub[] = [];
  const defaultPort = getEndpointOnDevice(device, other, busGeometries);

  if (device.type === 'bus') {
    const geom = busGeometries.get(device.id) ?? {
      x1: device.x - TERMINAL_BUS_HALF_WIDTH,
      x2: device.x + TERMINAL_BUS_HALF_WIDTH,
      y: device.y,
      labelX: device.x,
      labelAbove: false,
    };
    const tapX = Math.max(geom.x1 + 8, Math.min(geom.x2 - 8, other.x));
    const preferDown = other.y >= geom.y;
    const primaryDy = preferDown ? 16 : -16;
    const altDy = -primaryDy;

    if (Math.abs(other.y - geom.y) <= BUS_SAME_ROW_TOLERANCE) {
      const sideX = other.x < device.x ? geom.x1 : geom.x2;
      const sideDx = other.x < device.x ? -16 : 16;
      candidates.push({
        port: { x: sideX, y: geom.y },
        stub: { x: sideX + sideDx, y: geom.y },
      });
    }
    candidates.push(
      { port: { x: tapX, y: geom.y }, stub: { x: tapX, y: geom.y + primaryDy } },
      { port: { x: tapX, y: geom.y }, stub: { x: tapX, y: geom.y + altDy } },
      { port: { x: geom.x1, y: geom.y }, stub: { x: geom.x1 - 16, y: geom.y } },
      { port: { x: geom.x2, y: geom.y }, stub: { x: geom.x2 + 16, y: geom.y } },
    );
    return candidates;
  }

  const dirs: Array<{ dx: number; dy: number }> = [
    { dx: 0, dy: other.y >= device.y ? 1 : -1 },
    { dx: other.x >= device.x ? 1 : -1, dy: 0 },
    { dx: 0, dy: other.y >= device.y ? -1 : 1 },
    { dx: other.x >= device.x ? -1 : 1, dy: 0 },
  ];

  const defaultDx = Math.sign(defaultPort.x - device.x);
  const defaultDy = Math.sign(defaultPort.y - device.y);
  if (defaultDx !== 0 || defaultDy !== 0) {
    candidates.push({
      port: defaultPort,
      stub: {
        x: defaultPort.x + defaultDx * 16,
        y: defaultPort.y + defaultDy * 16,
      },
    });
  }

  for (const dir of dirs) {
    if (dir.dx === defaultDx && dir.dy === defaultDy) continue;
    const port: Point = {
      x: device.x + dir.dx * DEVICE_HALF_SIZE,
      y: device.y + dir.dy * DEVICE_HALF_SIZE,
    };
    candidates.push({
      port,
      stub: { x: port.x + dir.dx * 16, y: port.y + dir.dy * 16 },
    });
  }

  return candidates;
}

function pointInsideAnyBox(pt: Point, boxes: readonly BoundingBox[]): boolean {
  for (const box of boxes) {
    if (pt.x >= box.x1 && pt.x <= box.x2 && pt.y >= box.y1 && pt.y <= box.y2) {
      return true;
    }
  }
  return false;
}

function makeSegmentKey(a: Point, b: Point): string {
  if (a.x < b.x || (a.x === b.x && a.y <= b.y)) {
    return `${a.x},${a.y}|${b.x},${b.y}`;
  }
  return `${b.x},${b.y}|${a.x},${a.y}`;
}

interface RoutedSegment {
  a: Point;
  b: Point;
  from: string;
  to: string;
}

// True when p1-p2 runs along (collinear, with positive shared length) a segment
// of an already routed cable that shares no device with this cable. Such a
// shared line would read as a conductor joining unrelated devices.
function overlapsForeignCable(
  p1: Point,
  p2: Point,
  from: string,
  to: string,
  routed: readonly RoutedSegment[],
): boolean {
  const horizontal = p1.y === p2.y;
  const vertical = p1.x === p2.x;
  if (horizontal === vertical) return false;
  for (const seg of routed) {
    if (seg.from === from || seg.from === to || seg.to === from || seg.to === to) {
      continue;
    }
    // Parallel runs closer than ROUTER_CABLE_CLEARANCE, or end to end with a
    // smaller gap, also read as one conductor on screen.
    if (
      horizontal &&
      seg.a.y === seg.b.y &&
      Math.abs(seg.a.y - p1.y) < ROUTER_CABLE_CLEARANCE
    ) {
      const lo = Math.max(Math.min(p1.x, p2.x), Math.min(seg.a.x, seg.b.x));
      const hi = Math.min(Math.max(p1.x, p2.x), Math.max(seg.a.x, seg.b.x));
      if (hi > lo - ROUTER_CABLE_CLEARANCE) return true;
    } else if (
      vertical &&
      seg.a.x === seg.b.x &&
      Math.abs(seg.a.x - p1.x) < ROUTER_CABLE_CLEARANCE
    ) {
      const lo = Math.max(Math.min(p1.y, p2.y), Math.min(seg.a.y, seg.b.y));
      const hi = Math.min(Math.max(p1.y, p2.y), Math.max(seg.a.y, seg.b.y));
      if (hi > lo - ROUTER_CABLE_CLEARANCE) return true;
    }
  }
  return false;
}

function pathOverlapsForeignCable(
  points: readonly Point[],
  from: string,
  to: string,
  routed: readonly RoutedSegment[],
): boolean {
  for (let i = 0; i < points.length - 1; i += 1) {
    if (overlapsForeignCable(points[i]!, points[i + 1]!, from, to, routed)) {
      return true;
    }
  }
  return false;
}

function routeWithChannelGraph(
  fromDevice: PositionedDevice,
  toDevice: PositionedDevice,
  busGeometries: ReadonlyMap<string, BusGeometry>,
  obstacleBoxes: readonly BoundingBox[],
  allBoxes: readonly BoundingBox[],
  usedSegments: ReadonlySet<string>,
  routedSegments: readonly RoutedSegment[],
  linkIndex: number,
): Point[] | null {
  const fromCandidates = getCandidatePortStubs(fromDevice, toDevice, busGeometries);
  const toCandidates = getCandidatePortStubs(toDevice, fromDevice, busGeometries);

  const pickStub = (candidates: readonly PortStub[]): PortStub => {
    for (const c of candidates) {
      if (
        !pointInsideAnyBox(c.stub, obstacleBoxes) &&
        !pathHitsAnyObstacle([c.port, c.stub], obstacleBoxes)
      ) {
        return c;
      }
    }
    return candidates[0]!;
  };

  const fromInner =
    fromDevice.type === 'bus'
      ? null
      : expandBox(getDeviceBoundingBox(fromDevice, busGeometries), -2);
  const toInner =
    toDevice.type === 'bus'
      ? null
      : expandBox(getDeviceBoundingBox(toDevice, busGeometries), -2);

  const blockedBoxes: BoundingBox[] = [...obstacleBoxes];
  if (fromInner) blockedBoxes.push(fromInner);
  if (toInner) blockedBoxes.push(toInner);

  const stubUsable = (c: PortStub): boolean =>
    !pointInsideAnyBox(c.stub, obstacleBoxes) &&
    !pathHitsAnyObstacle([c.port, c.stub], obstacleBoxes);

  const preferredStart = pickStub(fromCandidates);
  const preferredEnd = pickStub(toCandidates);
  const startOptions = [
    preferredStart,
    ...fromCandidates.filter((c) => c !== preferredStart && stubUsable(c)),
  ];
  const endOptions = [
    preferredEnd,
    ...toCandidates.filter((c) => c !== preferredEnd && stubUsable(c)),
  ];

  // Search order: the preferred ports with foreign cables blocked, then every
  // other usable port pair with foreign cables blocked, then the same pairs with
  // foreign overlap allowed at a large cost. Devices and labels stay blocked in
  // every attempt, so a route returned here never crosses a device.
  for (const foreignPenalty of [null, ROUTER_FOREIGN_PENALTY]) {
    for (const startPair of startOptions) {
      for (const endPair of endOptions) {
        const found = searchChannelPair(
          startPair,
          endPair,
          foreignPenalty,
          blockedBoxes,
          allBoxes,
          usedSegments,
          routedSegments,
          fromDevice.id,
          toDevice.id,
          linkIndex,
        );
        if (found) return found;
      }
    }
  }
  return null;
}

function searchChannelPair(
  startPair: PortStub,
  endPair: PortStub,
  foreignPenalty: number | null,
  blockedBoxes: readonly BoundingBox[],
  allBoxes: readonly BoundingBox[],
  usedSegments: ReadonlySet<string>,
  routedSegments: readonly RoutedSegment[],
  fromId: string,
  toId: string,
  linkIndex: number,
): Point[] | null {
  for (const box of blockedBoxes) {
    if (segmentIntersectsBox(startPair.port, startPair.stub, box)) return null;
    if (segmentIntersectsBox(endPair.stub, endPair.port, box)) return null;
  }
  if (
    foreignPenalty === null &&
    pathOverlapsForeignCable(
      [startPair.port, startPair.stub],
      fromId,
      toId,
      routedSegments,
    )
  ) {
    return null;
  }
  if (
    foreignPenalty === null &&
    pathOverlapsForeignCable([endPair.stub, endPair.port], fromId, toId, routedSegments)
  ) {
    return null;
  }

  let minX = Math.min(startPair.stub.x, endPair.stub.x);
  let maxX = Math.max(startPair.stub.x, endPair.stub.x);
  let minY = Math.min(startPair.stub.y, endPair.stub.y);
  let maxY = Math.max(startPair.stub.y, endPair.stub.y);
  for (const box of allBoxes) {
    minX = Math.min(minX, box.x1);
    maxX = Math.max(maxX, box.x2);
    minY = Math.min(minY, box.y1);
    maxY = Math.max(maxY, box.y2);
  }

  const stagger = (linkIndex % 4) * 16;
  const xSet = new Set<number>([
    startPair.stub.x,
    endPair.stub.x,
    snapOutwardLow(minX - 48 - stagger, 16),
    snapOutwardHigh(maxX + 48 + stagger, 16),
  ]);
  const ySet = new Set<number>([
    startPair.stub.y,
    endPair.stub.y,
    snapOutwardLow(minY - 48 - stagger, 16),
    snapOutwardHigh(maxY + 48 + stagger, 16),
  ]);

  for (const box of allBoxes) {
    xSet.add(snapOutwardLow(box.x1 - 12, 8));
    xSet.add(snapOutwardHigh(box.x2 + 12, 8));
    ySet.add(snapOutwardLow(box.y1 - 12, 8));
    ySet.add(snapOutwardHigh(box.y2 + 12, 8));
  }

  const xs = [...xSet].sort((a, b) => a - b);
  const ys = [...ySet].sort((a, b) => a - b);

  // Add midpoints between consecutive gaps wide enough for clean centered routing channels.
  const midXs: number[] = [];
  for (let i = 0; i < xs.length - 1; i += 1) {
    if (xs[i + 1]! - xs[i]! >= 48) {
      midXs.push(snapToLayoutGrid((xs[i]! + xs[i + 1]!) / 2));
    }
  }
  const midYs: number[] = [];
  for (let i = 0; i < ys.length - 1; i += 1) {
    if (ys[i + 1]! - ys[i]! >= 48) {
      midYs.push(snapToLayoutGrid((ys[i]! + ys[i + 1]!) / 2));
    }
  }
  for (const mx of midXs) xSet.add(mx);
  for (const my of midYs) ySet.add(my);

  const gridX = [...xSet].sort((a, b) => a - b);
  const gridY = [...ySet].sort((a, b) => a - b);
  const nx = gridX.length;
  const ny = gridY.length;

  const startXi = gridX.indexOf(startPair.stub.x);
  const startYi = gridY.indexOf(startPair.stub.y);
  const endXi = gridX.indexOf(endPair.stub.x);
  const endYi = gridY.indexOf(endPair.stub.y);

  const segClear = (p1: Point, p2: Point): boolean => {
    for (const box of blockedBoxes) {
      if (segmentIntersectsBox(p1, p2, box)) {
        return false;
      }
    }
    return true;
  };

  // State index: ((yi * nx + xi) * 2 + dir), dir: 0 = horizontal, 1 = vertical.
  const totalStates = nx * ny * 2;
  const dist = new Float64Array(totalStates);
  dist.fill(Number.POSITIVE_INFINITY);
  const parent = new Int32Array(totalStates);
  parent.fill(-1);
  const visited = new Uint8Array(totalStates);

  // Simple binary min-heap for deterministic fast Dijkstra.
  const heapState: number[] = [];
  const heapCost: number[] = [];

  const pushHeap = (state: number, cost: number) => {
    heapState.push(state);
    heapCost.push(cost);
    let idx = heapState.length - 1;
    while (idx > 0) {
      const parentIdx = (idx - 1) >> 1;
      if (heapCost[parentIdx]! <= heapCost[idx]!) break;
      const tmpS = heapState[parentIdx]!;
      const tmpC = heapCost[parentIdx]!;
      heapState[parentIdx] = heapState[idx]!;
      heapCost[parentIdx] = heapCost[idx]!;
      heapState[idx] = tmpS;
      heapCost[idx] = tmpC;
      idx = parentIdx;
    }
  };

  const popHeap = (): number => {
    const top = heapState[0]!;
    const lastS = heapState.pop()!;
    const lastC = heapCost.pop()!;
    if (heapState.length > 0) {
      heapState[0] = lastS;
      heapCost[0] = lastC;
      let idx = 0;
      const len = heapState.length;
      while (true) {
        const left = idx * 2 + 1;
        const right = left + 1;
        let smallest = idx;
        if (left < len && heapCost[left]! < heapCost[smallest]!) {
          smallest = left;
        }
        if (right < len && heapCost[right]! < heapCost[smallest]!) {
          smallest = right;
        }
        if (smallest === idx) break;
        const tmpS = heapState[idx]!;
        const tmpC = heapCost[idx]!;
        heapState[idx] = heapState[smallest]!;
        heapCost[idx] = heapCost[smallest]!;
        heapState[smallest] = tmpS;
        heapCost[smallest] = tmpC;
        idx = smallest;
      }
    }
    return top;
  };

  const initDir = startPair.port.x === startPair.stub.x ? 1 : 0;
  const startState0 = (startYi * nx + startXi) * 2 + initDir;
  const startState1 = (startYi * nx + startXi) * 2 + (1 - initDir);
  dist[startState0] = 0;
  pushHeap(startState0, 0);
  dist[startState1] = ROUTER_BEND_PENALTY;
  pushHeap(startState1, ROUTER_BEND_PENALTY);

  let goalState = -1;
  while (heapState.length > 0) {
    const state = popHeap();
    if (visited[state]) continue;
    visited[state] = 1;

    const dir = state & 1;
    const cell = state >> 1;
    const xi = cell % nx;
    const yi = (cell - xi) / nx;

    if (xi === endXi && yi === endYi) {
      goalState = state;
      break;
    }

    const currCost = dist[state]!;
    const currPt: Point = { x: gridX[xi]!, y: gridY[yi]! };

    const tryStep = (nxi: number, nyi: number, nextDir: number) => {
      if (nxi < 0 || nxi >= nx || nyi < 0 || nyi >= ny) return;
      const nextState = (nyi * nx + nxi) * 2 + nextDir;
      if (visited[nextState]) return;
      const nextPt: Point = { x: gridX[nxi]!, y: gridY[nyi]! };
      if (!segClear(currPt, nextPt)) return;
      let foreign = 0;
      if (overlapsForeignCable(currPt, nextPt, fromId, toId, routedSegments)) {
        if (foreignPenalty === null) return;
        foreign = foreignPenalty;
      }

      const stepLen =
        Math.abs(nextPt.x - currPt.x) + Math.abs(nextPt.y - currPt.y);
      const bend = nextDir === dir ? 0 : ROUTER_BEND_PENALTY;
      const overlap = usedSegments.has(makeSegmentKey(currPt, nextPt))
        ? ROUTER_SHARED_PENALTY
        : 0;
      const nextCost = currCost + stepLen + bend + overlap + foreign;
      if (nextCost < dist[nextState]!) {
        dist[nextState] = nextCost;
        parent[nextState] = state;
        pushHeap(nextState, nextCost);
      }
    };

    tryStep(xi - 1, yi, 0);
    tryStep(xi + 1, yi, 0);
    tryStep(xi, yi - 1, 1);
    tryStep(xi, yi + 1, 1);
  }

  if (goalState === -1) return null;

  const gridPoints: Point[] = [];
  let cursor = goalState;
  while (cursor !== -1) {
    const cell = cursor >> 1;
    const xi = cell % nx;
    const yi = (cell - xi) / nx;
    gridPoints.push({ x: gridX[xi]!, y: gridY[yi]! });
    cursor = parent[cursor]!;
  }
  gridPoints.reverse();

  return simplifyOrthogonalPoints([
    startPair.port,
    startPair.stub,
    ...gridPoints,
    endPair.stub,
    endPair.port,
  ]);
}

export function routeOrthogonalLinks<TDevice extends PositionedDevice>(
  devices: readonly TDevice[],
  links: readonly NetworkLink[],
  busGeometries: ReadonlyMap<string, BusGeometry>,
): RoutedLink[] {
  const byId = new Map<string, TDevice>();
  for (const device of devices) {
    byId.set(device.id, device);
  }

  const rawBoxById = new Map<string, BoundingBox>();
  const paddedBoxById = new Map<string, BoundingBox>();
  const allPaddedBoxes: BoundingBox[] = [];
  for (const device of devices) {
    const raw = getDeviceBoundingBox(device, busGeometries);
    const padded = expandBox(raw, ROUTER_OBSTACLE_MARGIN);
    rawBoxById.set(device.id, raw);
    paddedBoxById.set(device.id, padded);
    allPaddedBoxes.push(padded);
  }

  const sortedLinks = [...links].sort((a, b) => compareIds(a.id, b.id));
  const usedSegments = new Set<string>();
  const routedSegments: RoutedSegment[] = [];
  const routeById = new Map<string, RoutedLink>();

  for (let idx = 0; idx < sortedLinks.length; idx += 1) {
    const link = sortedLinks[idx]!;
    const fromDevice = byId.get(link.from);
    const toDevice = byId.get(link.to);
    if (!fromDevice || !toDevice) continue;

    const obstacles: BoundingBox[] = [];
    for (const device of devices) {
      if (device.id === link.from || device.id === link.to) continue;
      obstacles.push(paddedBoxById.get(device.id)!);
      for (const labelBox of getLabelBoxes(device, busGeometries)) {
        obstacles.push(expandBox(labelBox, ROUTER_OBSTACLE_MARGIN));
      }
    }

    const start = getEndpointOnDevice(fromDevice, toDevice, busGeometries);
    const end = getEndpointOnDevice(toDevice, fromDevice, busGeometries);

    const simpleCandidates: Point[][] = [];
    if (start.x === end.x || start.y === end.y) {
      simpleCandidates.push([start, end]);
    } else {
      const midY = snapToLayoutGrid((start.y + end.y) / 2);
      const midX = snapToLayoutGrid((start.x + end.x) / 2);
      simpleCandidates.push(
        simplifyOrthogonalPoints([
          start,
          { x: start.x, y: midY },
          { x: end.x, y: midY },
          end,
        ]),
        simplifyOrthogonalPoints([
          start,
          { x: midX, y: start.y },
          { x: midX, y: end.y },
          end,
        ]),
        simplifyOrthogonalPoints([start, { x: start.x, y: end.y }, end]),
        simplifyOrthogonalPoints([start, { x: end.x, y: start.y }, end]),
      );
    }

    let chosen: Point[] | null = null;
    for (const candidate of simpleCandidates) {
      if (
        !pathHitsAnyObstacle(candidate, obstacles) &&
        !pathCutsOwnDeviceInterior(candidate, fromDevice, toDevice, busGeometries) &&
        !pathOverlapsForeignCable(candidate, link.from, link.to, routedSegments)
      ) {
        chosen = candidate;
        break;
      }
    }

    if (!chosen) {
      chosen = routeWithChannelGraph(
        fromDevice,
        toDevice,
        busGeometries,
        obstacles,
        allPaddedBoxes,
        usedSegments,
        routedSegments,
        idx,
      );
    }

    if (!chosen) {
      // Both ends are walled in by other devices. Prefer a direct path that
      // stays clear of devices; the channel search above covers every lane
      // around the drawing, so this is reached only when none exists.
      chosen =
        simpleCandidates.find(
          (candidate) =>
            !pathHitsAnyObstacle(candidate, obstacles) &&
            !pathCutsOwnDeviceInterior(candidate, fromDevice, toDevice, busGeometries),
        ) ?? simpleCandidates[0]!;
    }

    for (let i = 0; i < chosen.length - 1; i += 1) {
      usedSegments.add(makeSegmentKey(chosen[i]!, chosen[i + 1]!));
      routedSegments.push({
        a: chosen[i]!,
        b: chosen[i + 1]!,
        from: link.from,
        to: link.to,
      });
    }

    routeById.set(link.id, {
      linkId: link.id,
      from: link.from,
      to: link.to,
      points: chosen,
    });
  }

  // Return routes in input link order for rendering convenience, deterministically computed.
  const routes: RoutedLink[] = [];
  for (const link of links) {
    const route = routeById.get(link.id);
    if (route) {
      routes.push(route);
    }
  }
  return routes;
}

interface ComponentPlacement {
  coords: Map<string, Point>;
  width: number;
}

function layoutConnectedComponent(
  compIds: readonly string[],
  deviceById: ReadonlyMap<string, NetworkDevice>,
  adjacency: ReadonlyMap<string, readonly string[]>,
): ComponentPlacement {
  const compSet = new Set(compIds);
  const neighborsOf = (id: string): readonly string[] =>
    (adjacency.get(id) ?? []).filter((n) => compSet.has(n));

  if (compIds.length === 1) {
    const coords = new Map<string, Point>();
    coords.set(compIds[0]!, { x: 0, y: 0 });
    return { coords, width: COL_STEP };
  }

  const sources = compIds.filter((id) =>
    isSourceDeviceType(deviceById.get(id)!.type),
  );
  const mainBuses = compIds.filter(
    (id) =>
      deviceById.get(id)!.type === 'bus' && neighborsOf(id).length >= 2,
  );
  const mainBusSet = new Set(mainBuses);

  // Tie switches connecting two distinct main buses sit horizontally between them.
  const tieBridgeMap = new Map<string, [string, string]>();
  for (const id of compIds) {
    const device = deviceById.get(id)!;
    if (device.type !== 'tie_switch') continue;
    const nbrs = neighborsOf(id);
    if (
      nbrs.length === 2 &&
      mainBusSet.has(nbrs[0]!) &&
      mainBusSet.has(nbrs[1]!) &&
      nbrs[0] !== nbrs[1]
    ) {
      const pair: [string, string] =
        compareIds(nbrs[0]!, nbrs[1]!) <= 0
          ? [nbrs[0]!, nbrs[1]!]
          : [nbrs[1]!, nbrs[0]!];
      tieBridgeMap.set(id, pair);
    }
  }

  // Step 1: Deterministic vertical tier assignment.
  const tierById = new Map<string, number>();

  if (sources.length > 0) {
    // Every source starts at tier 0 (top of the diagram).
    const queue: string[] = [];
    for (const s of sources) {
      tierById.set(s, 0);
      queue.push(s);
    }

    // First pass: traverse from sources without crossing main buses or tie bridges
    // to determine source-side chain depths reaching primary main buses.
    const sourceChainDepth = new Map<string, number>();
    const busMaxSourceDepth = new Map<string, number>();
    for (const s of sources) {
      sourceChainDepth.set(s, 0);
    }

    // BFS over non-bus, non-tie nodes to get shortest distance from sources.
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++]!;
      const d = sourceChainDepth.get(u)!;
      if (mainBusSet.has(u)) continue;

      for (const v of neighborsOf(u)) {
        if (tieBridgeMap.has(v)) continue;
        if (mainBusSet.has(v)) {
          const candidate = d + 1;
          const prev = busMaxSourceDepth.get(v) ?? 0;
          if (candidate > prev) {
            busMaxSourceDepth.set(v, candidate);
          }
          continue;
        }
        if (!sourceChainDepth.has(v)) {
          sourceChainDepth.set(v, d + 1);
          queue.push(v);
        }
      }
    }

    // Assign tiers to source-side intermediate nodes (only those on a path leading to a bus,
    // or all source-reached nodes first, then adjust buses).
    for (const [id, depth] of sourceChainDepth.entries()) {
      tierById.set(id, depth);
    }

    // Assign primary main buses their deepest source-chain tier.
    for (const [busId, depth] of busMaxSourceDepth.entries()) {
      tierById.set(busId, Math.max(2, depth));
    }

    // Align main buses joined by tie switches onto one shared horizontal bus tier.
    let changed = true;
    while (changed) {
      changed = false;
      for (const [tieId, [b1, b2]] of tieBridgeMap.entries()) {
        const t1 = tierById.get(b1);
        const t2 = tierById.get(b2);
        if (t1 !== undefined && t2 !== undefined) {
          const shared = Math.max(t1, t2);
          if (t1 !== shared) {
            tierById.set(b1, shared);
            changed = true;
          }
          if (t2 !== shared) {
            tierById.set(b2, shared);
            changed = true;
          }
          if (tierById.get(tieId) !== shared) {
            tierById.set(tieId, shared);
            changed = true;
          }
        } else if (t1 !== undefined && t2 === undefined) {
          tierById.set(b2, t1);
          tierById.set(tieId, t1);
          changed = true;
        } else if (t2 !== undefined && t1 === undefined) {
          tierById.set(b1, t2);
          tierById.set(tieId, t2);
          changed = true;
        }
      }
    }

    // Assign tiers to all remaining nodes (load feeders, secondary buses, etc.) via tiered BFS.
    const remainingQueue = [...tierById.keys()].sort((a, b) => {
      const diff = tierById.get(a)! - tierById.get(b)!;
      return diff !== 0 ? diff : compareIds(a, b);
    });
    let rHead = 0;
    while (rHead < remainingQueue.length) {
      const u = remainingQueue[rHead++]!;
      const uTier = tierById.get(u)!;
      for (const v of neighborsOf(u)) {
        if (!tierById.has(v)) {
          tierById.set(v, uTier + 1);
          remainingQueue.push(v);
        }
      }
    }

    // Align any remaining secondary tie bridges between two main buses on the same tier.
    for (const [tieId, [b1, b2]] of tieBridgeMap.entries()) {
      const t1 = tierById.get(b1)!;
      const t2 = tierById.get(b2)!;
      if (t1 === t2) {
        tierById.set(tieId, t1);
      }
    }
  } else {
    // Source-less component: start from lowest-ID main bus, bus, or device.
    const root =
      mainBuses[0] ??
      compIds.find((id) => deviceById.get(id)!.type === 'bus') ??
      compIds[0]!;
    tierById.set(root, 0);
    const queue: string[] = [root];
    let head = 0;
    while (head < queue.length) {
      const u = queue[head++]!;
      const uTier = tierById.get(u)!;
      for (const v of neighborsOf(u)) {
        if (tieBridgeMap.has(v)) {
          const [b1, b2] = tieBridgeMap.get(v)!;
          const otherBus = b1 === u ? b2 : b1;
          if (!tierById.has(v)) {
            tierById.set(v, uTier);
          }
          if (!tierById.has(otherBus)) {
            tierById.set(otherBus, uTier);
            queue.push(otherBus);
          }
          continue;
        }
        if (!tierById.has(v)) {
          tierById.set(v, uTier + 1);
          queue.push(v);
        }
      }
    }
  }

  // Step 2: Horizontal column placement.
  const coords = new Map<string, Point>();
  const primaryBusTier =
    mainBuses.length > 0
      ? Math.min(...mainBuses.map((id) => tierById.get(id)!))
      : -1;
  const primaryBuses = mainBuses
    .filter((id) => tierById.get(id) === primaryBusTier)
    .sort(compareIds);

  if (primaryBuses.length > 0) {
    // Order primary buses so tie-linked buses sit adjacent with their tie switch between them.
    const tieAdj = new Map<string, Array<{ bus: string; tie: string }>>();
    for (const b of primaryBuses) {
      tieAdj.set(b, []);
    }
    for (const [tieId, [b1, b2]] of tieBridgeMap.entries()) {
      if (
        tierById.get(b1) === primaryBusTier &&
        tierById.get(b2) === primaryBusTier &&
        tierById.get(tieId) === primaryBusTier
      ) {
        tieAdj.get(b1)!.push({ bus: b2, tie: tieId });
        tieAdj.get(b2)!.push({ bus: b1, tie: tieId });
      }
    }
    for (const list of tieAdj.values()) {
      list.sort((a, b) => compareIds(a.bus, b.bus));
    }

    const orderedRowItems: Array<{ kind: 'bus' | 'tie'; id: string }> = [];
    const visitedBus = new Set<string>();
    // Start chains from degree <= 1 endpoints first so A -- TIE -- B orders naturally.
    const chainStarts = [
      ...primaryBuses.filter((b) => tieAdj.get(b)!.length <= 1),
      ...primaryBuses.filter((b) => tieAdj.get(b)!.length > 1),
    ];

    for (const startBus of chainStarts) {
      if (visitedBus.has(startBus)) continue;
      let curr: string | null = startBus;
      while (curr !== null && !visitedBus.has(curr)) {
        visitedBus.add(curr);
        orderedRowItems.push({ kind: 'bus', id: curr });
        const nextEdge: { bus: string; tie: string } | undefined = tieAdj
          .get(curr)!
          .find((edge) => !visitedBus.has(edge.bus));
        if (nextEdge) {
          orderedRowItems.push({ kind: 'tie', id: nextEdge.tie });
          curr = nextEdge.bus;
        } else {
          curr = null;
        }
      }
    }

    const primaryRowSet = new Set(orderedRowItems.map((item) => item.id));
    const claimedNodes = new Set<string>(primaryRowSet);

    // Collect vertical drops above and below each primary bus.
    const collectBranchChains = (
      busId: string,
      direction: 'up' | 'down',
    ): string[][] => {
      const seeds = neighborsOf(busId)
        .filter((n) => {
          if (claimedNodes.has(n)) return false;
          const nTier = tierById.get(n)!;
          return direction === 'up'
            ? nTier < primaryBusTier
            : nTier > primaryBusTier;
        })
        .sort(compareIds);

      const chains: string[][] = [];
      for (const seed of seeds) {
        if (claimedNodes.has(seed)) continue;
        const chain: string[] = [seed];
        claimedNodes.add(seed);

        let curr = seed;
        while (true) {
          const currTier = tierById.get(curr)!;
          const nextCandidates = neighborsOf(curr)
            .filter((n) => {
              if (claimedNodes.has(n)) return false;
              const nTier = tierById.get(n)!;
              return direction === 'up' ? nTier < currTier : nTier > currTier;
            })
            .sort(compareIds);
          if (nextCandidates.length === 0) break;
          // Follow primary single-line vertical drop.
          const next = nextCandidates[0]!;
          chain.push(next);
          claimedNodes.add(next);
          curr = next;
        }
        chains.push(chain);
      }
      return chains;
    };

    let nextSlot = 0;
    const busSlotRanges = new Map<string, { start: number; end: number }>();

    for (const item of orderedRowItems) {
      if (item.kind === 'tie') {
        coords.set(item.id, {
          x: nextSlot * COL_STEP,
          y: primaryBusTier * ROW_STEP,
        });
        nextSlot += 1;
        continue;
      }

      const busId = item.id;
      const upperChains = collectBranchChains(busId, 'up');
      const lowerChains = collectBranchChains(busId, 'down');
      const spanSlots = Math.max(upperChains.length, lowerChains.length, 1);
      const startSlot = nextSlot;
      const endSlot = startSlot + spanSlots - 1;
      busSlotRanges.set(busId, { start: startSlot, end: endSlot });

      const busCenterX = snapToLayoutGrid(
        ((startSlot + endSlot) / 2) * COL_STEP,
      );
      coords.set(busId, {
        x: busCenterX,
        y: primaryBusTier * ROW_STEP,
      });

      // Place upper source chains cleanly centered over this bus's allocated slots.
      const upperOffset = (spanSlots - upperChains.length) / 2;
      for (let i = 0; i < upperChains.length; i += 1) {
        const x = snapToLayoutGrid((startSlot + upperOffset + i) * COL_STEP);
        for (const nodeId of upperChains[i]!) {
          coords.set(nodeId, { x, y: tierById.get(nodeId)! * ROW_STEP });
        }
      }

      // Place lower feeder drops cleanly centered below this bus's allocated slots.
      const lowerOffset = (spanSlots - lowerChains.length) / 2;
      for (let i = 0; i < lowerChains.length; i += 1) {
        const x = snapToLayoutGrid((startSlot + lowerOffset + i) * COL_STEP);
        for (const nodeId of lowerChains[i]!) {
          coords.set(nodeId, { x, y: tierById.get(nodeId)! * ROW_STEP });
        }
      }

      nextSlot = endSlot + 1;
    }

    // Place any remaining unplaced devices (e.g. side branches like UPS-1 -> CB-UPS-OUT -> BUS-OT,
    // or extra ring edges/buses) tier-by-tier near the barycenter of their placed neighbors.
    const unplaced = compIds.filter((id) => !coords.has(id));
    if (unplaced.length > 0) {
      const byTier = new Map<number, string[]>();
      for (const id of unplaced) {
        const t = tierById.get(id)!;
        const list = byTier.get(t) ?? [];
        list.push(id);
        byTier.set(t, list);
      }

      const tiers = [...byTier.keys()].sort((a, b) => a - b);
      for (const t of tiers) {
        const y = t * ROW_STEP;
        const nodes = byTier.get(t)!;

        const preferredX = (id: string): number => {
          const placedNbrs = neighborsOf(id).filter((n) => coords.has(n));
          if (placedNbrs.length === 0) {
            return nextSlot * COL_STEP;
          }
          const avg =
            placedNbrs.reduce((sum, n) => sum + coords.get(n)!.x, 0) /
            placedNbrs.length;
          return snapToLayoutGrid(avg);
        };

        nodes.sort((a, b) => {
          const diff = preferredX(a) - preferredX(b);
          return diff !== 0 ? diff : compareIds(a, b);
        });

        for (const id of nodes) {
          const desired = preferredX(id);
          const x = findFreeRowX(id, y, desired, coords, deviceById);
          coords.set(id, { x, y });
        }
      }
    }
  } else {
    // Component with no main buses: clean top-down layered layout.
    const byTier = new Map<number, string[]>();
    for (const id of compIds) {
      const t = tierById.get(id)!;
      const list = byTier.get(t) ?? [];
      list.push(id);
      byTier.set(t, list);
    }

    const tiers = [...byTier.keys()].sort((a, b) => a - b);
    for (const t of tiers) {
      const y = t * ROW_STEP;
      const nodes = byTier.get(t)!;
      if (t === tiers[0]) {
        nodes.sort(compareIds);
        for (let i = 0; i < nodes.length; i += 1) {
          coords.set(nodes[i]!, { x: i * COL_STEP, y });
        }
      } else {
        const preferredX = (id: string): number => {
          const placedNbrs = neighborsOf(id).filter((n) => coords.has(n));
          if (placedNbrs.length === 0) return 0;
          const avg =
            placedNbrs.reduce((sum, n) => sum + coords.get(n)!.x, 0) /
            placedNbrs.length;
          return snapToLayoutGrid(avg);
        };
        nodes.sort((a, b) => {
          const diff = preferredX(a) - preferredX(b);
          return diff !== 0 ? diff : compareIds(a, b);
        });
        for (const id of nodes) {
          const x = findFreeRowX(id, y, preferredX(id), coords, deviceById);
          coords.set(id, { x, y });
        }
      }
    }
  }

  // Normalize component so its leftmost device sits at x = 0 and topmost at y = 0.
  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  for (const pt of coords.values()) {
    minX = Math.min(minX, pt.x);
    maxX = Math.max(maxX, pt.x);
    minY = Math.min(minY, pt.y);
  }
  const shiftX = -minX;
  const shiftY = -minY;
  for (const [id, pt] of coords.entries()) {
    coords.set(id, {
      x: snapToLayoutGrid(pt.x + shiftX),
      y: snapToLayoutGrid(pt.y + shiftY),
    });
  }

  const width = Math.max(COL_STEP, snapToLayoutGrid(maxX - minX + COL_STEP));
  return { coords, width };
}

function findFreeRowX(
  id: string,
  y: number,
  desiredX: number,
  coords: ReadonlyMap<string, Point>,
  deviceById: ReadonlyMap<string, NetworkDevice>,
): number {
  const isBus = deviceById.get(id)?.type === 'bus';
  const ownHalf = isBus ? TERMINAL_BUS_HALF_WIDTH : DEVICE_HALF_SIZE;

  const isClear = (candidateX: number): boolean => {
    for (const [otherId, pt] of coords.entries()) {
      if (Math.abs(pt.y - y) > BUS_SAME_ROW_TOLERANCE) continue;
      const otherIsBus = deviceById.get(otherId)?.type === 'bus';
      const otherHalf = otherIsBus ? TERMINAL_BUS_HALF_WIDTH : DEVICE_HALF_SIZE;
      const minGap = Math.max(COL_STEP, ownHalf + otherHalf + 64);
      if (Math.abs(pt.x - candidateX) < minGap) {
        return false;
      }
    }
    return true;
  };

  const base = snapToLayoutGrid(desiredX);
  if (isClear(base)) {
    return base;
  }

  // Prefer stepping right first, then alternating left/right in COL_STEP increments.
  for (let step = 1; step <= 64; step += 1) {
    const right = snapToLayoutGrid(base + step * COL_STEP);
    if (isClear(right)) {
      return right;
    }
    const left = snapToLayoutGrid(base - step * COL_STEP);
    if (left >= 0 && isClear(left)) {
      return left;
    }
  }
  return snapToLayoutGrid(base + 65 * COL_STEP);
}

function resolveAnyRemainingOverlaps<TDevice extends PositionedDevice>(
  devices: TDevice[],
  links: readonly NetworkLink[],
): Map<string, BusGeometry> {
  let busGeometries = computeBusGeometries(devices, links);
  for (let pass = 0; pass < 8; pass += 1) {
    const overlaps = findDeviceOverlaps(devices, busGeometries, 16);
    if (overlaps.length === 0) {
      break;
    }
    const byId = new Map<string, TDevice>();
    for (const d of devices) {
      byId.set(d.id, d);
    }
    const overlap = overlaps[0]!;
    const a = byId.get(overlap.deviceA)!;
    const b = byId.get(overlap.deviceB)!;
    const right = a.x <= b.x ? b : a;
    const left = right === b ? a : b;
    const boxLeft = getDeviceBoundingBox(left, busGeometries);
    const boxRight = getDeviceBoundingBox(right, busGeometries);
    const needed = Math.ceil((boxLeft.x2 - boxRight.x1 + 32) / LAYOUT_GRID_SIZE) * LAYOUT_GRID_SIZE;
    const delta = Math.max(LAYOUT_GRID_SIZE * 2, needed);
    // Shift the right-hand device and everything to its right on the same row.
    for (const d of devices) {
      if (
        Math.abs(d.y - right.y) <= BUS_SAME_ROW_TOLERANCE &&
        d.x >= right.x &&
        d.id !== left.id
      ) {
        d.x = snapToLayoutGrid(d.x + delta);
      }
    }
    busGeometries = computeBusGeometries(devices, links);
  }
  return busGeometries;
}

export function layoutNetwork<
  TDevice extends NetworkDevice = NetworkDevice,
  TLink extends NetworkLink = NetworkLink,
>(network: {
  devices: readonly TDevice[];
  links: readonly TLink[];
}): LayoutResult<TDevice, TLink> {
  const graph = buildGraph(network);
  if (graph.deviceIds.length === 0) {
    return {
      devices: [],
      links: [],
      busGeometries: new Map(),
      routes: [],
    };
  }

  const origDeviceById = new Map<string, TDevice>();
  for (const device of network.devices) {
    if (!origDeviceById.has(device.id)) {
      origDeviceById.set(device.id, device);
    }
  }

  const origLinkById = new Map<string, TLink>();
  for (const link of network.links) {
    if (!origLinkById.has(link.id)) {
      origLinkById.set(link.id, link);
    }
  }

  // Partition graph into deterministic connected components.
  const visited = new Set<string>();
  const components: string[][] = [];
  for (const id of graph.deviceIds) {
    if (visited.has(id)) continue;
    const comp: string[] = [];
    const queue: string[] = [id];
    visited.add(id);
    let head = 0;
    while (head < queue.length) {
      const curr = queue[head++]!;
      comp.push(curr);
      for (const next of graph.adjacency.get(curr) ?? []) {
        if (!visited.has(next)) {
          visited.add(next);
          queue.push(next);
        }
      }
    }
    comp.sort(compareIds);
    components.push(comp);
  }

  components.sort((a, b) => compareIds(a[0]!, b[0]!));

  // Lay out each connected component independently, then pack side-by-side.
  const finalCoords = new Map<string, Point>();
  let offsetX = ORIGIN_X;

  for (const comp of components) {
    const placement = layoutConnectedComponent(
      comp,
      graph.deviceById,
      graph.adjacency,
    );
    for (const [id, pt] of placement.coords.entries()) {
      finalCoords.set(id, {
        x: snapToLayoutGrid(pt.x + offsetX),
        y: snapToLayoutGrid(pt.y + ORIGIN_Y),
      });
    }
    offsetX = snapToLayoutGrid(offsetX + placement.width + COMPONENT_GAP);
  }

  const positionedDevices: Array<TDevice & { x: number; y: number }> =
    graph.deviceIds.map((id) => {
      const original = origDeviceById.get(id)!;
      const pt = finalCoords.get(id)!;
      return {
        ...original,
        x: pt.x,
        y: pt.y,
      };
    });

  const canonicalLinks: TLink[] = graph.linkIds
    .map((id) => origLinkById.get(id)!)
    .filter(
      (link) =>
        origDeviceById.has(link.from) &&
        origDeviceById.has(link.to) &&
        link.from !== link.to,
    );

  const busGeometries = resolveAnyRemainingOverlaps(
    positionedDevices,
    canonicalLinks,
  );
  const routes = routeOrthogonalLinks(
    positionedDevices,
    canonicalLinks,
    busGeometries,
  );

  return {
    devices: positionedDevices,
    links: canonicalLinks,
    busGeometries,
    routes,
  };
}
