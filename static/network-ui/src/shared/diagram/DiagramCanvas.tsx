import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type PointerEvent,
} from 'react';
import {
  ENERGY_STATE_LABELS,
  findLivePath,
  isSwitchDeviceType,
  type EnergyState,
  type WalkResult,
} from '../../../../../src/engine';
import type { SiteDevice, SiteLink, UserRole } from '../../../../../src/shared/types';
import { DeviceGlyph, LockBadge } from './DeviceGlyph';
import {
  buildDeviceAriaLabel,
  DEVICE_TYPE_LABELS,
  ENERGY_STYLE_MAP,
} from './energyStyles';

interface DiagramCanvasProps {
  siteName: string;
  devices: readonly SiteDevice[];
  links: readonly SiteLink[];
  walk: WalkResult;
  role: UserRole;
  pendingDeviceId: string | null;
  onToggleSwitch: (device: SiteDevice) => void;
}

interface BusGeometry {
  x1: number;
  x2: number;
  y: number;
  labelX: number;
  labelAbove: boolean;
}

interface Point {
  x: number;
  y: number;
}

interface CableRoute {
  link: SiteLink;
  points: readonly Point[];
  energyState: EnergyState;
}

interface ViewBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

const DEVICE_HALF_SIZE = 16;
const TERMINAL_BUS_HALF_WIDTH = 44;
const BUS_TAP_MARGIN = 24;
const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.6;

function computeBusGeometries(
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
): Map<string, BusGeometry> {
  const byId = new Map<string, SiteDevice>();
  for (const device of devices) {
    byId.set(device.id, device);
  }

  const neighbors = new Map<string, SiteDevice[]>();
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
    const verticalNeighbors = linked.filter((n) => Math.abs(n.y - device.y) > 20);
    const upperTaps = verticalNeighbors
      .filter((n) => n.y < device.y)
      .map((n) => n.x)
      .sort((a, b) => a - b);
    const lowerTaps = verticalNeighbors
      .filter((n) => n.y > device.y)
      .map((n) => n.x)
      .sort((a, b) => a - b);

    let x1 = device.x - TERMINAL_BUS_HALF_WIDTH;
    let x2 = device.x + TERMINAL_BUS_HALF_WIDTH;

    if (verticalNeighbors.length > 1) {
      const xs = verticalNeighbors.map((n) => n.x);
      x1 = Math.min(x1, Math.min(...xs) - BUS_TAP_MARGIN);
      x2 = Math.max(x2, Math.max(...xs) + BUS_TAP_MARGIN);
    }

    // Find the clearest spot for the bus label: below for terminal buses (no lower taps),
    // or centered in the widest gap between upper vertical drops for main buses.
    const hasLowerTaps = lowerTaps.length > 0;
    let labelX = device.x;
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

function getEndpointOnDevice(
  device: SiteDevice,
  other: SiteDevice,
  busGeometries: ReadonlyMap<string, BusGeometry>,
): Point {
  if (device.type === 'bus') {
    const geom = busGeometries.get(device.id);
    if (!geom) {
      return { x: device.x, y: device.y };
    }
    if (Math.abs(other.y - geom.y) <= 20) {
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
  // Drops into or out of a horizontal bus bar always connect vertically.
  if (other.type === 'bus' && Math.abs(dy) > 20) {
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

function buildOrthogonalPath(start: Point, end: Point): Point[] {
  if (start.x === end.x || start.y === end.y) {
    return [start, end];
  }
  const midY = Math.round(((start.y + end.y) / 2) / 16) * 16;
  return [start, { x: start.x, y: midY }, { x: end.x, y: midY }, end];
}

function pointsToSvgPath(points: readonly Point[], offset = 0): string {
  if (points.length < 2) {
    return '';
  }

  const first = points[0]!;
  const last = points[points.length - 1]!;
  if (offset === 0) {
    return points
      .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`)
      .join(' ');
  }

  // Offset perpendicular to primary segment orientation for PROVEN DEAD double-line rendering.
  const isHorizontal = Math.abs(last.x - first.x) > Math.abs(last.y - first.y);
  return points
    .map((pt, idx) => {
      const ox = isHorizontal ? pt.x : pt.x + offset;
      const oy = isHorizontal ? pt.y + offset : pt.y;
      return `${idx === 0 ? 'M' : 'L'} ${ox} ${oy}`;
    })
    .join(' ');
}

function computeContentBounds(
  devices: readonly SiteDevice[],
  busGeometries: ReadonlyMap<string, BusGeometry>,
): ViewBox {
  if (devices.length === 0) {
    return { x: 0, y: 0, width: 960, height: 540 };
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const device of devices) {
    if (device.type === 'bus') {
      const geom = busGeometries.get(device.id);
      const left = geom ? geom.x1 : device.x - 48;
      const right = geom ? geom.x2 : device.x + 48;
      minX = Math.min(minX, left - 24);
      maxX = Math.max(maxX, right + 24);
      minY = Math.min(minY, device.y - 36);
      maxY = Math.max(maxY, device.y + 48);
    } else {
      minX = Math.min(minX, device.x - 40);
      maxX = Math.max(maxX, device.x + 128);
      minY = Math.min(minY, device.y - 40);
      maxY = Math.max(maxY, device.y + 44);
    }
  }

  const padding = 24;
  return {
    x: minX - padding,
    y: minY - padding,
    width: Math.max(640, maxX - minX + padding * 2),
    height: Math.max(400, maxY - minY + padding * 2),
  };
}

export function DiagramCanvas({
  siteName,
  devices,
  links,
  walk,
  role,
  pendingDeviceId,
  onToggleSwitch,
}: DiagramCanvasProps) {
  const busGeometries = useMemo(
    () => computeBusGeometries(devices, links),
    [devices, links],
  );
  const baseBounds = useMemo(
    () => computeContentBounds(devices, busGeometries),
    [devices, busGeometries],
  );

  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const dragOriginRef = useRef<{
    clientX: number;
    clientY: number;
    panX: number;
    panY: number;
  } | null>(null);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const deviceById = useMemo(() => {
    const map = new Map<string, SiteDevice>();
    for (const d of devices) {
      map.set(d.id, d);
    }
    return map;
  }, [devices]);

  // Sort devices in natural top-to-bottom, left-to-right reading order for Tab navigation.
  const orderedDevices = useMemo(
    () =>
      [...devices].sort((a, b) => {
        if (a.y !== b.y) return a.y - b.y;
        if (a.x !== b.x) return a.x - b.x;
        return a.id.localeCompare(b.id);
      }),
    [devices],
  );

  const cableRoutes = useMemo<CableRoute[]>(() => {
    const routes: CableRoute[] = [];
    for (const link of links) {
      const fromDevice = deviceById.get(link.from);
      const toDevice = deviceById.get(link.to);
      if (!fromDevice || !toDevice) continue;
      const start = getEndpointOnDevice(fromDevice, toDevice, busGeometries);
      const end = getEndpointOnDevice(toDevice, fromDevice, busGeometries);
      const energyState = walk.linkStates[link.id] ?? 'DEAD_UNPROVEN';
      routes.push({
        link,
        points: buildOrthogonalPath(start, end),
        energyState,
      });
    }
    return routes;
  }, [links, deviceById, busGeometries, walk.linkStates]);

  const viewBox = useMemo<ViewBox>(() => {
    const width = baseBounds.width / zoom;
    const height = baseBounds.height / zoom;
    const centerX = baseBounds.x + baseBounds.width / 2 - pan.x;
    const centerY = baseBounds.y + baseBounds.height / 2 - pan.y;
    return {
      x: centerX - width / 2,
      y: centerY - height / 2,
      width,
      height,
    };
  }, [baseBounds, zoom, pan]);

  const handleZoomIn = useCallback(() => {
    setZoom((prev) => Math.min(MAX_ZOOM, Number((prev * 1.2).toFixed(2))));
  }, []);

  const handleZoomOut = useCallback(() => {
    setZoom((prev) => Math.max(MIN_ZOOM, Number((prev / 1.2).toFixed(2))));
  }, []);

  const handleFit = useCallback(() => {
    setZoom(1);
    setPan({ x: 0, y: 0 });
  }, []);

  // Attached natively with passive: false so Ctrl/Cmd+wheel can stop the page zoom;
  // React's onWheel is passive and cannot call preventDefault.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return undefined;
    const handleWheel = (event: globalThis.WheelEvent) => {
      if (!event.ctrlKey && !event.metaKey) {
        return;
      }
      event.preventDefault();
      const factor = event.deltaY < 0 ? 1.12 : 1 / 1.12;
      setZoom((prev) =>
        Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, Number((prev * factor).toFixed(2)))),
      );
    };
    svg.addEventListener('wheel', handleWheel, { passive: false });
    return () => svg.removeEventListener('wheel', handleWheel);
  }, []);

  const handlePointerDown = useCallback(
    (event: PointerEvent<SVGSVGElement>) => {
      const target = event.target as Element | null;
      if (target && target.closest('[data-device-id]')) {
        return;
      }
      setSelectedDeviceId(null);
      setIsDragging(true);
      dragOriginRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        panX: pan.x,
        panY: pan.y,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [pan.x, pan.y],
  );

  const handlePointerMove = useCallback(
    (event: PointerEvent<SVGSVGElement>) => {
      const origin = dragOriginRef.current;
      const svg = svgRef.current;
      if (!origin || !svg) return;
      const rect = svg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const scaleX = viewBox.width / rect.width;
      const scaleY = viewBox.height / rect.height;
      const dx = (event.clientX - origin.clientX) * scaleX;
      const dy = (event.clientY - origin.clientY) * scaleY;
      setPan({ x: origin.panX + dx, y: origin.panY + dy });
    },
    [viewBox.width, viewBox.height],
  );

  const handlePointerUp = useCallback((event: PointerEvent<SVGSVGElement>) => {
    if (dragOriginRef.current) {
      dragOriginRef.current = null;
      setIsDragging(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    }
  }, []);

  const handleDeviceActivate = useCallback(
    (device: SiteDevice) => {
      setSelectedDeviceId(device.id);
      if (isSwitchDeviceType(device.type)) {
        onToggleSwitch(device);
      }
    },
    [onToggleSwitch],
  );

  const handleDeviceKeyDown = useCallback(
    (event: KeyboardEvent<SVGGElement>, device: SiteDevice) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        setSelectedDeviceId(null);
        return;
      }
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        handleDeviceActivate(device);
      }
    },
    [handleDeviceActivate],
  );

  const selectedDevice = selectedDeviceId
    ? deviceById.get(selectedDeviceId) ?? null
    : null;
  const selectedLivePath = useMemo(() => {
    if (!selectedDevice) return null;
    return findLivePath({ devices, links }, walk, selectedDevice.id);
  }, [selectedDevice, devices, links, walk]);

  const liveCount = walk.energizedDeviceIds.length;
  const totalCount = devices.length;

  return (
    <div className="db-canvas-frame">
      <div
        className="db-canvas-stage"
        style={{
          aspectRatio: `${baseBounds.width} / ${baseBounds.height}`,
          minWidth: `${baseBounds.width}px`,
        }}
      >
        <svg
          ref={svgRef}
          className={`db-diagram-svg${isDragging ? ' db-diagram-svg-dragging' : ''}`}
          viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
          aria-labelledby="db-diagram-title db-diagram-desc"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={handlePointerUp}
          onPointerCancel={handlePointerUp}
          data-testid="single-line-diagram"
        >
          <title id="db-diagram-title">{siteName} single-line diagram</title>
          <desc id="db-diagram-desc">
            Interactive electrical single-line diagram showing {totalCount} devices, {liveCount}{' '}
            energized. Tab between devices and press Space or Enter on a switch to toggle it.
          </desc>

          <defs>
            <pattern
              id="db-grid-16"
              width={16}
              height={16}
              patternUnits="userSpaceOnUse"
            >
              <path
                d="M 16 0 L 0 0 0 16"
                className="db-grid-line"
              />
            </pattern>
          </defs>

          {/* Subtle 16-unit engineering grid */}
          <rect
            x={viewBox.x - 160}
            y={viewBox.y - 160}
            width={viewBox.width + 320}
            height={viewBox.height + 320}
            fill="url(#db-grid-16)"
            pointerEvents="none"
          />

          {/* Orthogonal cables */}
          <g className="db-layer-cables">
            {cableRoutes.map(({ link, points, energyState }) => {
              const spec = ENERGY_STYLE_MAP[energyState];
              if (spec.isDoubleLine) {
                return (
                  <g
                    key={link.id}
                    data-link-id={link.id}
                    data-energy-state={energyState}
                  >
                    <path
                      d={pointsToSvgPath(points, -2.5)}
                      className={spec.lineClass}
                    />
                    <path
                      d={pointsToSvgPath(points, 2.5)}
                      className={spec.lineClass}
                    />
                  </g>
                );
              }
              return (
                <path
                  key={link.id}
                  d={pointsToSvgPath(points)}
                  className={spec.lineClass}
                  data-link-id={link.id}
                  data-energy-state={energyState}
                />
              );
            })}
          </g>

          {/* Devices & buses in reading order */}
          <g className="db-layer-devices">
            {orderedDevices.map((device) => {
              const energyState = walk.deviceStates[device.id] ?? 'DEAD_UNPROVEN';
              const spec = ENERGY_STYLE_MAP[energyState];
              const isSwitch = isSwitchDeviceType(device.type);
              const isSelected = selectedDeviceId === device.id;
              const isPending = pendingDeviceId === device.id;
              const ariaLabel = buildDeviceAriaLabel(device, energyState);

              if (device.type === 'bus') {
                const geom = busGeometries.get(device.id) ?? {
                  x1: device.x - TERMINAL_BUS_HALF_WIDTH,
                  x2: device.x + TERMINAL_BUS_HALF_WIDTH,
                  y: device.y,
                  labelX: device.x,
                  labelAbove: false,
                };
                const barWidth = geom.x2 - geom.x1;
                const labelY = geom.labelAbove ? geom.y - 14 : geom.y + 20;
                const stateY = geom.labelAbove ? geom.y - 28 : geom.y + 34;

                return (
                  <g
                    key={device.id}
                    tabIndex={0}
                    role="group"
                    aria-label={ariaLabel}
                    className={`db-device-node${isSelected ? ' db-device-selected' : ''}`}
                    data-device-id={device.id}
                    data-device-type={device.type}
                    data-energy-state={energyState}
                    onClick={() => handleDeviceActivate(device)}
                    onFocus={() => setSelectedDeviceId(device.id)}
                    onKeyDown={(e) => handleDeviceKeyDown(e, device)}
                  >
                    {/* Generous focus/hit outline for the bus bar */}
                    <rect
                      x={geom.x1 - 4}
                      y={geom.y - 10}
                      width={barWidth + 8}
                      height={20}
                      rx={4}
                      className="db-focus-ring"
                    />
                    {spec.isDoubleLine ? (
                      <>
                        <line
                          x1={geom.x1}
                          y1={geom.y - 2.5}
                          x2={geom.x2}
                          y2={geom.y - 2.5}
                          className={spec.busClass}
                        />
                        <line
                          x1={geom.x1}
                          y1={geom.y + 2.5}
                          x2={geom.x2}
                          y2={geom.y + 2.5}
                          className={spec.busClass}
                        />
                      </>
                    ) : (
                      <line
                        x1={geom.x1}
                        y1={geom.y}
                        x2={geom.x2}
                        y2={geom.y}
                        className={spec.busClass}
                      />
                    )}
                    {spec.showLockGlyph ? (
                      <LockBadge x={geom.x2 - 8} y={geom.y - 12} />
                    ) : null}
                    <text
                      x={geom.labelX}
                      y={labelY}
                      textAnchor="middle"
                      className="db-node-id"
                    >
                      {device.id}
                    </text>
                    <text
                      x={geom.labelX}
                      y={stateY}
                      textAnchor="middle"
                      className={spec.stateTextClass}
                    >
                      {spec.label}
                    </text>
                  </g>
                );
              }

              const isHorizontalSwitch = device.type === 'tie_switch';

              return (
                <g
                  key={device.id}
                  transform={`translate(${device.x}, ${device.y})`}
                  tabIndex={0}
                  role={isSwitch ? 'button' : 'group'}
                  aria-label={ariaLabel}
                  aria-pressed={isSwitch ? device.state === 'closed' : undefined}
                  aria-disabled={isSwitch && isPending ? true : undefined}
                  className={`db-device-node${isSwitch ? ' db-device-switch' : ''}${
                    isSelected ? ' db-device-selected' : ''
                  }${isPending ? ' db-device-pending' : ''}`}
                  data-device-id={device.id}
                  data-device-type={device.type}
                  data-switch-state={device.state}
                  data-energy-state={energyState}
                  onClick={() => handleDeviceActivate(device)}
                  onFocus={() => setSelectedDeviceId(device.id)}
                  onKeyDown={(e) => handleDeviceKeyDown(e, device)}
                >
                  <rect
                    x={isHorizontalSwitch ? -24 : -20}
                    y={isHorizontalSwitch ? -32 : -20}
                    width={isHorizontalSwitch ? 48 : 96}
                    height={isHorizontalSwitch ? 64 : 40}
                    rx={6}
                    className="db-hit-area"
                  />
                  <rect
                    x={-20}
                    y={-20}
                    width={40}
                    height={40}
                    rx={6}
                    className="db-focus-ring"
                  />
                  <DeviceGlyph device={device} energyState={energyState} />
                  {isHorizontalSwitch ? (
                    <>
                      <text
                        x={0}
                        y={-20}
                        textAnchor="middle"
                        className="db-node-id"
                      >
                        {device.id}
                      </text>
                      <text
                        x={0}
                        y={28}
                        textAnchor="middle"
                        className={spec.stateTextClass}
                      >
                        {spec.label}
                      </text>
                    </>
                  ) : (
                    <>
                      <text
                        x={22}
                        y={-2}
                        textAnchor="start"
                        className="db-node-id"
                      >
                        {device.id}
                      </text>
                      <text
                        x={22}
                        y={12}
                        textAnchor="start"
                        className={spec.stateTextClass}
                      >
                        {spec.label}
                      </text>
                    </>
                  )}
                </g>
              );
            })}
          </g>
        </svg>

        <div className="db-zoom-controls" role="group" aria-label="Diagram zoom controls">
          <button
            type="button"
            className="db-btn db-btn-subtle db-zoom-btn"
            onClick={handleZoomOut}
            aria-label="Zoom out"
          >
            -
          </button>
          <button
            type="button"
            className="db-btn db-btn-subtle db-zoom-btn"
            onClick={handleZoomIn}
            aria-label="Zoom in"
          >
            +
          </button>
          <button
            type="button"
            className="db-btn db-btn-subtle db-zoom-btn"
            onClick={handleFit}
          >
            Fit
          </button>
        </div>
      </div>

      <div className="db-canvas-footer" aria-live="polite" data-testid="diagram-selection-bar">
        {selectedDevice ? (
          <span>
            <strong>{selectedDevice.name}</strong> ({DEVICE_TYPE_LABELS[selectedDevice.type]})
            {' · '}
            <span
              className={`db-pill ${
                ENERGY_STYLE_MAP[walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN']
                  .badgeClass
              }`}
            >
              {ENERGY_STATE_LABELS[walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN']}
            </span>
            {selectedLivePath && selectedLivePath.deviceIds.length > 1
              ? ` · Live path: ${selectedLivePath.summary}`
              : ''}
            {isSwitchDeviceType(selectedDevice.type)
              ? role === 'Planner'
                ? ` · Currently ${selectedDevice.state}. Click or press Space to ${
                    selectedDevice.state === 'closed' ? 'open' : 'close'
                  }.`
                : ` · Currently ${selectedDevice.state}. Read-only for ${role}.`
              : ''}
          </span>
        ) : (
          <span>
            {liveCount} of {totalCount} devices energized.{' '}
            {role === 'Planner'
              ? 'Click any switch to open or close it, or drag the canvas to pan.'
              : 'Read-only view. Only a Planner (project administrator) can open or close switches.'}
          </span>
        )}
      </div>
    </div>
  );
}
