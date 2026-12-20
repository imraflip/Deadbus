import {
  useCallback,
  useEffect,
  useId,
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
  type DeviceType,
  type EnergyState,
  type LivePath,
  type NetworkDevice,
  type WalkResult,
} from '../../../../../src/engine';
import {
  computeBusGeometries,
  routeOrthogonalLinks,
  TERMINAL_BUS_HALF_WIDTH,
  type BusGeometry,
  type Point,
  type RoutedLink,
} from '../../../../../src/engine/layout';
import type { SiteDevice, SiteLink, UserRole } from '../../../../../src/shared/types';
import type { PaletteDragState } from '../../deadbus-network/DevicePalette';
import {
  GRID_SIZE,
  snapToGrid,
  sortDevicesForTabOrder,
} from '../../deadbus-network/editorState';
import { LockInlineIcon } from '../DeadbusMark';
import { DeviceGlyph, LockBadge, QuestionBadge } from './DeviceGlyph';
import { backFeedNote } from './backFeed';
import {
  buildDeviceAriaLabel,
  DEVICE_TYPE_LABELS,
  ENERGY_STYLE_MAP,
} from './energyStyles';

export interface PaletteDropRequest {
  id: number;
  type: DeviceType;
  clientX: number;
  clientY: number;
}

interface DiagramCanvasProps {
  siteName: string;
  devices: readonly SiteDevice[];
  links: readonly SiteLink[];
  walk: WalkResult;
  role: UserRole;
  canEdit: boolean;
  pendingDeviceId: string | null;
  selectedDeviceId: string | null;
  selectedLinkId: string | null;
  connectMode: boolean;
  connectFromId: string | null;
  paletteDrag: PaletteDragState | null;
  paletteDropRequest: PaletteDropRequest | null;
  onSelectDevice: (deviceId: string | null) => void;
  onSelectLink: (linkId: string | null) => void;
  onToggleSwitch: (device: SiteDevice) => void;
  onMoveDevice: (deviceId: string, x: number, y: number) => void;
  /** Called once when a pointer drag of a device ends, so the editor can settle overlaps. */
  onDeviceDragEnd?: (deviceId: string) => void;
  onDeleteDevice: (deviceId: string) => void;
  onDeleteLink: (linkId: string) => void;
  onConnectDevice: (device: SiteDevice) => void;
  onExitConnectMode: () => void;
  onDropPaletteDevice: (type: DeviceType, x: number, y: number) => void;
  onFocusInspector?: () => void;
  /**
   * edit: the network editor, where a click on a switch toggles it.
   * select: a click on a device calls onPickDevice and never switches anything.
   * view: a click only shows the device's details.
   */
  mode?: DiagramMode;
  onPickDevice?: (device: SiteDevice) => void;
  zoneDeviceIds?: readonly string[];
  highlightPath?: Pick<LivePath, 'deviceIds' | 'linkIds'> | null;
  lockCounts?: Readonly<Record<string, number>>;
}

export type DiagramMode = 'edit' | 'select' | 'view';

const NO_IDS: readonly string[] = [];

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

const MIN_ZOOM = 0.5;
const MAX_ZOOM = 2.6;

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
  routes: readonly RoutedLink[],
): ViewBox {
  if (devices.length === 0) {
    return { x: 0, y: 0, width: 800, height: 480 };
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
      minY = Math.min(minY, device.y - 44);
      maxY = Math.max(maxY, device.y + 56);
    } else {
      minX = Math.min(minX, device.x - 40);
      maxX = Math.max(maxX, device.x + 156);
      minY = Math.min(minY, device.y - 44);
      maxY = Math.max(maxY, device.y + 52);
    }
  }

  for (const route of routes) {
    for (const pt of route.points) {
      minX = Math.min(minX, pt.x - 16);
      maxX = Math.max(maxX, pt.x + 16);
      minY = Math.min(minY, pt.y - 16);
      maxY = Math.max(maxY, pt.y + 16);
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

function clientToSvgPoint(
  svg: SVGSVGElement,
  viewBox: ViewBox,
  clientX: number,
  clientY: number,
): Point | null {
  const rect = svg.getBoundingClientRect();
  if (
    rect.width === 0 ||
    rect.height === 0 ||
    clientX < rect.left ||
    clientX > rect.right ||
    clientY < rect.top ||
    clientY > rect.bottom
  ) {
    return null;
  }

  const ctm = svg.getScreenCTM();
  if (ctm) {
    const pt = svg.createSVGPoint();
    pt.x = clientX;
    pt.y = clientY;
    const transformed = pt.matrixTransform(ctm.inverse());
    return { x: transformed.x, y: transformed.y };
  }

  const scale = Math.min(rect.width / viewBox.width, rect.height / viewBox.height);
  const renderedWidth = viewBox.width * scale;
  const renderedHeight = viewBox.height * scale;
  const offsetX = (rect.width - renderedWidth) / 2;
  const offsetY = (rect.height - renderedHeight) / 2;
  return {
    x: viewBox.x + (clientX - rect.left - offsetX) / scale,
    y: viewBox.y + (clientY - rect.top - offsetY) / scale,
  };
}

export function DiagramCanvas({
  siteName,
  devices,
  links,
  walk,
  role,
  canEdit,
  pendingDeviceId,
  selectedDeviceId,
  selectedLinkId,
  connectMode,
  connectFromId,
  paletteDrag,
  paletteDropRequest,
  onSelectDevice,
  onSelectLink,
  onToggleSwitch,
  onMoveDevice,
  onDeviceDragEnd,
  onDeleteDevice,
  onDeleteLink,
  onConnectDevice,
  onExitConnectMode,
  onDropPaletteDevice,
  onFocusInspector,
  mode = 'edit',
  onPickDevice,
  zoneDeviceIds = NO_IDS,
  highlightPath = null,
  lockCounts,
}: DiagramCanvasProps) {
  const isEditor = mode === 'edit';
  const diagramUid = useId();
  const titleId = `${diagramUid}-title`;
  const descId = `${diagramUid}-desc`;
  const gridPatternId = `${diagramUid}-grid-16`;
  const zoneIds = useMemo(() => new Set(zoneDeviceIds), [zoneDeviceIds]);
  const pathDeviceIds = useMemo(
    () => new Set(highlightPath?.deviceIds),
    [highlightPath],
  );
  const pathLinkIds = useMemo(
    () => new Set(highlightPath?.linkIds),
    [highlightPath],
  );
  // Cache bus geometry and cable routes by device/link layout coordinates so
  // toggling a switch or renaming a device recolours without re-routing cables.
  const geometryKey = useMemo(
    () =>
      `${devices.map((d) => `${d.id}:${d.type}:${d.x},${d.y}`).join('|')}#${links
        .map((l) => `${l.id}:${l.from}>${l.to}`)
        .join('|')}`,
    [devices, links],
  );
  const geometryCacheRef = useRef<{
    key: string;
    busGeometries: Map<string, BusGeometry>;
    routedLinks: RoutedLink[];
  } | null>(null);
  const { busGeometries, routedLinks } = useMemo(() => {
    if (geometryCacheRef.current?.key === geometryKey) {
      return geometryCacheRef.current;
    }
    const nextBusGeometries = computeBusGeometries(devices, links);
    const nextRoutedLinks = routeOrthogonalLinks(
      devices,
      links,
      nextBusGeometries,
    );
    const entry = {
      key: geometryKey,
      busGeometries: nextBusGeometries,
      routedLinks: nextRoutedLinks,
    };
    geometryCacheRef.current = entry;
    return entry;
  }, [geometryKey, devices, links]);
  const computedBounds = useMemo(() => {
    const bounds = computeContentBounds(devices, busGeometries, routedLinks);
    // Labels grow further in a narrow panel, so they need more room on the right.
    return isEditor ? bounds : { ...bounds, width: bounds.width + 24 };
  }, [devices, busGeometries, routedLinks, isEditor]);

  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<Point>({ x: 0, y: 0 });
  const [isPanning, setIsPanning] = useState<boolean>(false);
  const [draggingDeviceId, setDraggingDeviceId] = useState<string | null>(null);
  const [frozenBounds, setFrozenBounds] = useState<ViewBox | null>(null);
  const [stageSize, setStageSize] = useState<{ width: number; height: number }>({
    width: 720,
    height: 420,
  });

  const panOriginRef = useRef<{
    clientX: number;
    clientY: number;
    panX: number;
    panY: number;
  } | null>(null);

  const deviceDragRef = useRef<{
    deviceId: string;
    startClientX: number;
    startClientY: number;
    originX: number;
    originY: number;
    lastSnappedX: number;
    lastSnappedY: number;
    active: boolean;
  } | null>(null);

  const suppressClickRef = useRef<boolean>(false);
  const lastHandledDropIdRef = useRef<number>(0);
  const svgRef = useRef<SVGSVGElement | null>(null);

  const baseBounds = frozenBounds ?? computedBounds;

  // Observe rendered diagram dimensions to counter-scale SVG labels for readability.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return undefined;

    const measure = () => {
      const rect = svg.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        setStageSize((prev) =>
          Math.abs(prev.width - rect.width) < 1 &&
          Math.abs(prev.height - rect.height) < 1
            ? prev
            : { width: rect.width, height: rect.height },
        );
      }
    };

    measure();
    if (typeof ResizeObserver !== 'undefined') {
      const observer = new ResizeObserver(measure);
      observer.observe(svg);
      return () => observer.disconnect();
    }
    return undefined;
  }, []);

  const deviceById = useMemo(() => {
    const map = new Map<string, SiteDevice>();
    for (const d of devices) {
      map.set(d.id, d);
    }
    return map;
  }, [devices]);

  const linkById = useMemo(() => {
    const map = new Map<string, SiteLink>();
    for (const link of links) {
      map.set(link.id, link);
    }
    return map;
  }, [links]);

  const orderedDevices = useMemo(
    () => sortDevicesForTabOrder(devices),
    [devices],
  );

  const cableRoutes = useMemo<CableRoute[]>(() => {
    const routes: CableRoute[] = [];
    for (const routed of routedLinks) {
      const link = linkById.get(routed.linkId);
      if (!link) continue;
      const energyState = walk.linkStates[link.id] ?? 'DEAD_UNPROVEN';
      routes.push({
        link,
        points: routed.points,
        energyState,
      });
    }
    return routes;
  }, [routedLinks, linkById, walk.linkStates]);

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

  // Keep SVG text readable (>= 11.5 CSS px) when fitted into the 3-column workbench.
  const effectiveScale = useMemo(() => {
    if (
      stageSize.width <= 0 ||
      stageSize.height <= 0 ||
      viewBox.width <= 0 ||
      viewBox.height <= 0
    ) {
      return 1;
    }
    return Math.min(
      stageSize.width / viewBox.width,
      stageSize.height / viewBox.height,
    );
  }, [stageSize.width, stageSize.height, viewBox.width, viewBox.height]);

  const labelScale = useMemo(() => {
    // The work order panel can be much narrower than the editor.
    // Labels on neighbouring devices collide above about 1.9 in the narrow panel.
    const maxScale = isEditor ? 1.85 : 1.9;
    if (effectiveScale <= 0.15) {
      return maxScale;
    }
    return Math.max(1, Math.min(maxScale, 1 / effectiveScale));
  }, [effectiveScale, isEditor]);

  const idFontSize = Number((12.4 * labelScale).toFixed(1));
  const stateFontSize = Number((11.4 * labelScale).toFixed(1));
  // Lock and "?" badges sit just after the state label, clear of glyphs, cables and focus rings.
  const badgeScale = 0.8 * labelScale;
  const badgeGap = 4 * labelScale;
  const badgeWidth = 17 * badgeScale;
  const estimateStateWidth = (label: string) => label.length * stateFontSize * 0.66;
  // Room for a side label before the next device to its right in the same row.
  const sideLabelRoom = useMemo(() => {
    const room = new Map<string, number>();
    for (const device of devices) {
      let nearest = Number.POSITIVE_INFINITY;
      for (const other of devices) {
        if (other.id !== device.id && other.x > device.x && Math.abs(other.y - device.y) < 48) {
          nearest = Math.min(nearest, other.x - device.x);
        }
      }
      room.set(device.id, nearest - 22 - 24);
    }
    return room;
  }, [devices]);
  const sideStateLineStep = 12 * labelScale;
  // A two-word state such as PROVEN DEAD goes on two lines when one line would reach the next device.
  const sideStateLines = (deviceId: string, label: string): string[] => {
    const space = label.indexOf(' ');
    const room = sideLabelRoom.get(deviceId) ?? Number.POSITIVE_INFINITY;
    return space > 0 && estimateStateWidth(label) > room
      ? [label.slice(0, space), label.slice(space + 1)]
      : [label];
  };
  // The lock badge is drawn in the label layer. The "?" badge stays inside the device node,
  // because it only shows while that node is hovered, focused or selected.
  const renderStateBadge = (
    kind: 'lock' | 'question',
    x: number,
    stateY: number,
  ) => {
    const y = stateY - stateFontSize * 0.36 - 0.5 * badgeScale;
    return (
      <g transform={`translate(${x}, ${y}) scale(${badgeScale})`}>
        {kind === 'lock' ? <LockBadge x={0} y={0} /> : <QuestionBadge x={0} y={0} />}
      </g>
    );
  };

  // Compute snapped preview ghost position while dragging from the DevicePalette.
  const dragGhost = useMemo<{ type: DeviceType; x: number; y: number } | null>(() => {
    if (!paletteDrag || !svgRef.current) {
      return null;
    }
    const pt = clientToSvgPoint(
      svgRef.current,
      viewBox,
      paletteDrag.clientX,
      paletteDrag.clientY,
    );
    if (!pt) {
      return null;
    }
    return {
      type: paletteDrag.type,
      x: snapToGrid(pt.x),
      y: snapToGrid(pt.y),
    };
  }, [paletteDrag, viewBox]);

  // Handle completed pointer-drag drop from DevicePalette onto the SVG canvas.
  useEffect(() => {
    if (
      !paletteDropRequest ||
      paletteDropRequest.id === lastHandledDropIdRef.current ||
      !svgRef.current
    ) {
      return;
    }
    lastHandledDropIdRef.current = paletteDropRequest.id;
    const pt = clientToSvgPoint(
      svgRef.current,
      viewBox,
      paletteDropRequest.clientX,
      paletteDropRequest.clientY,
    );
    if (pt) {
      onDropPaletteDevice(
        paletteDropRequest.type,
        snapToGrid(pt.x),
        snapToGrid(pt.y),
      );
    }
  }, [paletteDropRequest, viewBox, onDropPaletteDevice]);

  // Window-level pointer listeners for dragging devices on the 16-unit grid.
  useEffect(() => {
    const handleWindowPointerMove = (event: globalThis.PointerEvent) => {
      const drag = deviceDragRef.current;
      const svg = svgRef.current;
      if (!drag || !svg) {
        return;
      }

      const dxClient = event.clientX - drag.startClientX;
      const dyClient = event.clientY - drag.startClientY;
      if (!drag.active && Math.hypot(dxClient, dyClient) < 6) {
        return;
      }

      if (!drag.active) {
        drag.active = true;
        setDraggingDeviceId(drag.deviceId);
        setFrozenBounds(computedBounds);
      }

      const rect = svg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) {
        return;
      }
      const scale = Math.min(
        rect.width / viewBox.width,
        rect.height / viewBox.height,
      );
      if (scale <= 0) {
        return;
      }

      const nextX = snapToGrid(drag.originX + dxClient / scale);
      const nextY = snapToGrid(drag.originY + dyClient / scale);
      if (nextX !== drag.lastSnappedX || nextY !== drag.lastSnappedY) {
        drag.lastSnappedX = nextX;
        drag.lastSnappedY = nextY;
        onMoveDevice(drag.deviceId, nextX, nextY);
      }
    };

    const handleWindowPointerUp = () => {
      const drag = deviceDragRef.current;
      if (!drag) {
        return;
      }
      deviceDragRef.current = null;
      if (drag.active) {
        suppressClickRef.current = true;
        setDraggingDeviceId(null);
        setFrozenBounds(null);
        onDeviceDragEnd?.(drag.deviceId);
      }
    };

    window.addEventListener('pointermove', handleWindowPointerMove);
    window.addEventListener('pointerup', handleWindowPointerUp);
    window.addEventListener('pointercancel', handleWindowPointerUp);
    return () => {
      window.removeEventListener('pointermove', handleWindowPointerMove);
      window.removeEventListener('pointerup', handleWindowPointerUp);
      window.removeEventListener('pointercancel', handleWindowPointerUp);
    };
  }, [computedBounds, viewBox.width, viewBox.height, onMoveDevice, onDeviceDragEnd]);

  // Global keyboard shortcuts for Escape and Delete/Backspace when not typing in an input.
  useEffect(() => {
    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      const isEditableField =
        target !== null &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable);

      if (event.key === 'Escape') {
        if (connectMode) {
          onExitConnectMode();
        } else if (!isEditableField) {
          onSelectDevice(null);
          onSelectLink(null);
        }
        return;
      }

      if (
        !isEditableField &&
        canEdit &&
        (event.key === 'Delete' || event.key === 'Backspace')
      ) {
        if (selectedDeviceId) {
          event.preventDefault();
          onDeleteDevice(selectedDeviceId);
        } else if (selectedLinkId) {
          event.preventDefault();
          onDeleteLink(selectedLinkId);
        }
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [
    canEdit,
    connectMode,
    selectedDeviceId,
    selectedLinkId,
    onDeleteDevice,
    onDeleteLink,
    onExitConnectMode,
    onSelectDevice,
    onSelectLink,
  ]);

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

  // Attached natively with passive: false so wheel zoom can prevent scrolling;
  // full-page editor zooms on wheel, while embedded issue panel requires Ctrl/Cmd+wheel.
  useEffect(() => {
    const svg = svgRef.current;
    if (!svg) return undefined;
    const handleWheel = (event: globalThis.WheelEvent) => {
      if (!isEditor && !event.ctrlKey && !event.metaKey) {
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
  }, [isEditor]);

  const handleCanvasPointerDown = useCallback(
    (event: PointerEvent<SVGSVGElement>) => {
      const target = event.target as Element | null;
      if (
        target &&
        (target.closest('[data-device-id]') || target.closest('[data-link-id]'))
      ) {
        return;
      }
      onSelectDevice(null);
      onSelectLink(null);
      setIsPanning(true);
      panOriginRef.current = {
        clientX: event.clientX,
        clientY: event.clientY,
        panX: pan.x,
        panY: pan.y,
      };
      event.currentTarget.setPointerCapture(event.pointerId);
    },
    [pan.x, pan.y, onSelectDevice, onSelectLink],
  );

  const handleCanvasPointerMove = useCallback(
    (event: PointerEvent<SVGSVGElement>) => {
      const origin = panOriginRef.current;
      const svg = svgRef.current;
      if (!origin || !svg) return;
      const rect = svg.getBoundingClientRect();
      if (rect.width === 0 || rect.height === 0) return;

      const scale = Math.min(
        rect.width / viewBox.width,
        rect.height / viewBox.height,
      );
      if (scale <= 0) return;
      const dx = (event.clientX - origin.clientX) / scale;
      const dy = (event.clientY - origin.clientY) / scale;
      setPan({ x: origin.panX + dx, y: origin.panY + dy });
    },
    [viewBox.width, viewBox.height],
  );

  const handleCanvasPointerUp = useCallback((event: PointerEvent<SVGSVGElement>) => {
    if (panOriginRef.current) {
      panOriginRef.current = null;
      setIsPanning(false);
      if (event.currentTarget.hasPointerCapture(event.pointerId)) {
        event.currentTarget.releasePointerCapture(event.pointerId);
      }
    }
  }, []);

  const handleDevicePointerDown = useCallback(
    (event: PointerEvent<SVGGElement>, device: SiteDevice) => {
      if (!canEdit || connectMode || event.button !== 0) {
        return;
      }
      event.stopPropagation();
      suppressClickRef.current = false;
      deviceDragRef.current = {
        deviceId: device.id,
        startClientX: event.clientX,
        startClientY: event.clientY,
        originX: device.x,
        originY: device.y,
        lastSnappedX: device.x,
        lastSnappedY: device.y,
        active: false,
      };
    },
    [canEdit, connectMode],
  );

  const handleDeviceActivate = useCallback(
    (device: SiteDevice) => {
      if (suppressClickRef.current) {
        suppressClickRef.current = false;
        return;
      }
      if (connectMode && canEdit) {
        onConnectDevice(device);
        return;
      }
      onSelectLink(null);
      onSelectDevice(device.id);
      if (mode === 'select') {
        onPickDevice?.(device);
      } else if (mode === 'edit' && isSwitchDeviceType(device.type)) {
        onToggleSwitch(device);
      }
    },
    [
      canEdit,
      connectMode,
      mode,
      onConnectDevice,
      onPickDevice,
      onSelectDevice,
      onSelectLink,
      onToggleSwitch,
    ],
  );

  const handleDeviceKeyDown = useCallback(
    (event: KeyboardEvent<SVGGElement>, device: SiteDevice) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        if (connectMode) {
          onExitConnectMode();
        } else {
          onSelectDevice(null);
        }
        return;
      }

      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        if (connectMode && canEdit) {
          onConnectDevice(device);
          return;
        }
        onSelectLink(null);
        onSelectDevice(device.id);
        if (mode === 'select') {
          onPickDevice?.(device);
        } else if (mode === 'edit') {
          onFocusInspector?.();
        }
        return;
      }

      if (event.key === ' ') {
        event.preventDefault();
        event.stopPropagation();
        if (connectMode && canEdit) {
          onConnectDevice(device);
          return;
        }
        onSelectLink(null);
        onSelectDevice(device.id);
        if (mode === 'select') {
          onPickDevice?.(device);
        } else if (mode === 'edit' && isSwitchDeviceType(device.type)) {
          onToggleSwitch(device);
        }
        return;
      }

      if (!canEdit) {
        return;
      }

      if (
        event.key === 'ArrowUp' ||
        event.key === 'ArrowDown' ||
        event.key === 'ArrowLeft' ||
        event.key === 'ArrowRight'
      ) {
        event.preventDefault();
        event.stopPropagation();
        const dx =
          event.key === 'ArrowLeft'
            ? -GRID_SIZE
            : event.key === 'ArrowRight'
              ? GRID_SIZE
              : 0;
        const dy =
          event.key === 'ArrowUp'
            ? -GRID_SIZE
            : event.key === 'ArrowDown'
              ? GRID_SIZE
              : 0;
        onMoveDevice(device.id, device.x + dx, device.y + dy);
        return;
      }

      if (event.key === 'Delete' || event.key === 'Backspace') {
        event.preventDefault();
        event.stopPropagation();
        onDeleteDevice(device.id);
      }
    },
    [
      canEdit,
      connectMode,
      mode,
      onConnectDevice,
      onDeleteDevice,
      onExitConnectMode,
      onFocusInspector,
      onMoveDevice,
      onPickDevice,
      onSelectDevice,
      onSelectLink,
      onToggleSwitch,
    ],
  );

  const handleLinkClick = useCallback(
    (event: React.MouseEvent<SVGGElement>, link: SiteLink) => {
      event.stopPropagation();
      if (connectMode) {
        return;
      }
      onSelectDevice(null);
      onSelectLink(link.id);
    },
    [connectMode, onSelectDevice, onSelectLink],
  );

  const handleLinkKeyDown = useCallback(
    (event: KeyboardEvent<SVGGElement>, link: SiteLink) => {
      if (event.key === 'Escape') {
        event.stopPropagation();
        onSelectLink(null);
        return;
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        event.stopPropagation();
        onSelectDevice(null);
        onSelectLink(link.id);
        onFocusInspector?.();
        return;
      }
      if (canEdit && (event.key === 'Delete' || event.key === 'Backspace')) {
        event.preventDefault();
        event.stopPropagation();
        onDeleteLink(link.id);
      }
    },
    [canEdit, onDeleteLink, onFocusInspector, onSelectDevice, onSelectLink],
  );

  const selectedDevice = selectedDeviceId
    ? deviceById.get(selectedDeviceId) ?? null
    : null;
  const selectedLink = selectedLinkId ? linkById.get(selectedLinkId) ?? null : null;

  const selectedLivePath = useMemo(() => {
    if (!selectedDevice) return null;
    return findLivePath({ devices, links }, walk, selectedDevice.id);
  }, [selectedDevice, devices, links, walk]);

  const liveCount = walk.energizedDeviceIds.length;
  const totalCount = devices.length;

  const ghostPreviewDevice: NetworkDevice | null = dragGhost
    ? {
        id: 'NEW',
        type: dragGhost.type,
        name: DEVICE_TYPE_LABELS[dragGhost.type],
        state: dragGhost.type === 'tie_switch' ? 'open' : 'closed',
      }
    : null;

  return (
    <div className="db-canvas-frame">
      <div className="db-canvas-header">
        <div className="db-canvas-header-left">
          {connectMode ? (
            <div className="db-connect-pill" role="status" data-testid="connect-mode-banner">
              <span>
                {connectFromId
                  ? `Connect cable from ${connectFromId}: click target device`
                  : 'Connect cable: click first device, then target device'}
              </span>
              <button
                type="button"
                className="db-btn db-btn-subtle db-btn-compact"
                onClick={onExitConnectMode}
                data-testid="cancel-connect-btn"
              >
                Cancel
              </button>
            </div>
          ) : (
            <span className="db-canvas-summary" data-testid="canvas-summary">
              {totalCount} devices · {links.length} cables · {liveCount} energized
            </span>
          )}
        </div>

        <div
          className="db-zoom-controls"
          role="group"
          aria-label="Diagram zoom controls"
        >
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

      <div className="db-canvas-stage">
        <svg
          ref={svgRef}
          role="graphics-document"
          className={`db-diagram-svg${isPanning ? ' db-diagram-svg-dragging' : ''}${
            connectMode ? ' db-diagram-svg-connect' : ''
          }`}
          viewBox={`${viewBox.x} ${viewBox.y} ${viewBox.width} ${viewBox.height}`}
          preserveAspectRatio="xMidYMid meet"
          aria-labelledby={`${titleId} ${descId}`}
          onPointerDown={handleCanvasPointerDown}
          onPointerMove={handleCanvasPointerMove}
          onPointerUp={handleCanvasPointerUp}
          onPointerCancel={handleCanvasPointerUp}
          data-testid="single-line-diagram"
        >
          <title id={titleId}>{siteName} single-line diagram</title>
          <desc id={descId}>
            Interactive electrical single-line diagram showing {totalCount} devices,{' '}
            {liveCount} energized.{' '}
            {mode === 'edit'
              ? 'Tab between devices, press Enter to open the inspector, press Space on a switch to toggle it, press Escape to clear selection, or use arrow keys to move a device on the 16-unit grid.'
              : mode === 'select'
                ? 'Tab between devices and press Space or Enter to add a device to the work zone or remove it.'
                : 'Tab between devices to read their state.'}
          </desc>

          <defs>
            <pattern
              id={gridPatternId}
              width={16}
              height={16}
              patternUnits="userSpaceOnUse"
            >
              <path d="M 16 0 L 0 0 0 16" className="db-grid-line" />
            </pattern>
          </defs>

          {/* Subtle 16-unit engineering grid */}
          <rect
            x={viewBox.x - 320}
            y={viewBox.y - 320}
            width={viewBox.width + 640}
            height={viewBox.height + 640}
            fill={`url(#${gridPatternId})`}
            pointerEvents="none"
          />

          {/* Orthogonal cables */}
          <g className="db-layer-cables">
            {cableRoutes.map(({ link, points, energyState }) => {
              const spec = ENERGY_STYLE_MAP[energyState];
              const isSelected = selectedLinkId === link.id;
              const pathD = pointsToSvgPath(points);
              return (
                <g
                  key={link.id}
                  tabIndex={isEditor ? 0 : undefined}
                  role={isEditor ? 'button' : undefined}
                  aria-hidden={isEditor ? undefined : true}
                  aria-label={
                    isEditor
                      ? `Cable from ${link.from} to ${link.to}, ${spec.label}`
                      : undefined
                  }
                  className={`db-cable-group${
                    isSelected ? ' db-cable-selected' : ''
                  }${isEditor ? '' : ' db-cable-static'}`}
                  data-link-id={link.id}
                  data-energy-state={energyState}
                  data-on-path={pathLinkIds.has(link.id) || undefined}
                  onClick={isEditor ? (e) => handleLinkClick(e, link) : undefined}
                  onFocus={
                    isEditor
                      ? () => {
                          onSelectDevice(null);
                          onSelectLink(link.id);
                        }
                      : undefined
                  }
                  onKeyDown={
                    isEditor ? (e) => handleLinkKeyDown(e, link) : undefined
                  }
                >
                  <title>
                    Cable {link.from} to {link.to} ({spec.label})
                  </title>
                  {isEditor ? <path d={pathD} className="db-cable-hit" /> : null}
                  {pathLinkIds.has(link.id) ? (
                    <path d={pathD} className="db-path-halo" />
                  ) : null}
                  {isSelected ? (
                    <path d={pathD} className="db-cable-focus-outline" />
                  ) : null}
                  {spec.isDoubleLine ? (
                    <>
                      <path
                        d={pointsToSvgPath(points, -2.5)}
                        className={spec.lineClass}
                      />
                      <path
                        d={pointsToSvgPath(points, 2.5)}
                        className={spec.lineClass}
                      />
                    </>
                  ) : (
                    <path d={pathD} className={spec.lineClass} />
                  )}
                </g>
              );
            })}
          </g>

          {/* Devices and buses in row-banded reading order */}
          <g className="db-layer-devices">
            {orderedDevices.map((device) => {
              const energyState = walk.deviceStates[device.id] ?? 'DEAD_UNPROVEN';
              const spec = ENERGY_STYLE_MAP[energyState];
              const isSwitch = isSwitchDeviceType(device.type);
              const isSelected = selectedDeviceId === device.id;
              const isConnectSource = connectMode && connectFromId === device.id;
              const isPending = pendingDeviceId === device.id;
              const isDraggingThis = draggingDeviceId === device.id;
              const lockCount = lockCounts?.[device.id] ?? 0;
              const inZone = zoneIds.has(device.id);
              const onPath = pathDeviceIds.has(device.id);
              const ariaLabel = `${buildDeviceAriaLabel(device, energyState, lockCount)}${
                inZone ? ', in the work zone' : ''
              }`;
              const stateLabel =
                energyState === 'LOCKED' && lockCount > 1
                  ? `${spec.label} (${lockCount})`
                  : spec.label;
              const nodeRole =
                mode === 'select' || (isEditor && isSwitch) ? 'button' : 'group';
              const pressed =
                mode === 'select'
                  ? inZone
                  : isEditor && isSwitch
                    ? device.state === 'closed'
                    : undefined;

              if (device.type === 'bus') {
                const geom = busGeometries.get(device.id) ?? {
                  x1: device.x - TERMINAL_BUS_HALF_WIDTH,
                  x2: device.x + TERMINAL_BUS_HALF_WIDTH,
                  y: device.y,
                  labelX: device.x,
                  labelAbove: false,
                };
                const barWidth = geom.x2 - geom.x1;
                // Device ID always sits above the energy state, as on every other device.
                const labelY = geom.labelAbove
                  ? geom.y - 12 - 15 * labelScale
                  : geom.y + 12 + 8 * labelScale;
                const stateY = labelY + 13 * labelScale;

                return (
                  <g
                    key={device.id}
                    tabIndex={0}
                    role={nodeRole}
                    aria-label={ariaLabel}
                    aria-pressed={pressed}
                    data-in-zone={inZone || undefined}
                    data-on-path={onPath || undefined}
                    className={`db-device-node${
                      isSelected ? ' db-device-selected' : ''
                    }${isConnectSource ? ' db-device-connect-source' : ''}${
                      isDraggingThis ? ' db-device-dragging' : ''
                    }`}
                    data-device-id={device.id}
                    data-device-type={device.type}
                    data-energy-state={energyState}
                    onPointerDown={(e) => handleDevicePointerDown(e, device)}
                    onClick={() => handleDeviceActivate(device)}
                    onFocus={() => {
                      if (!connectMode) {
                        onSelectLink(null);
                        onSelectDevice(device.id);
                      }
                    }}
                    onKeyDown={(e) => handleDeviceKeyDown(e, device)}
                  >
                    <title>
                      {energyState === 'DEAD_UNPROVEN'
                        ? `${device.name} (${spec.label} - de-energized, not yet proven dead)`
                        : `${device.name} (${spec.label})`}
                    </title>
                    <rect
                      x={geom.x1 - 4}
                      y={geom.y - 10}
                      width={barWidth + 8}
                      height={20}
                      rx={4}
                      className="db-focus-ring"
                    />
                    {onPath ? (
                      <line
                        x1={geom.x1}
                        y1={geom.y}
                        x2={geom.x2}
                        y2={geom.y}
                        className="db-path-halo"
                      />
                    ) : null}
                    {inZone ? (
                      <rect
                        x={geom.x1 - 14}
                        y={Math.min(geom.y, labelY - 13 * labelScale) - 14}
                        width={barWidth + 28}
                        height={
                          Math.max(geom.y, stateY) -
                          Math.min(geom.y, labelY - 13 * labelScale) +
                          34
                        }
                        rx={10}
                        className="db-zone-outline"
                      />
                    ) : null}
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
                    {energyState === 'DEAD_UNPROVEN' ? (
                      <g
                        transform={`translate(${geom.x2 + 4 + badgeGap + badgeWidth / 2}, ${
                          geom.y - 0.5 * badgeScale
                        }) scale(${badgeScale})`}
                      >
                        <QuestionBadge x={0} y={0} />
                      </g>
                    ) : null}
                  </g>
                );
              }

              const isHorizontalSwitch = device.type === 'tie_switch';
              const sideIdY = -Math.round(2 * labelScale);
              const sideStateY = Math.round(13 * labelScale);
              const tieIdY = -Math.round(16 + 4 * labelScale);
              const tieStateY = Math.round(18 + 11 * labelScale);
              const stateLines = isHorizontalSwitch
                ? [stateLabel]
                : sideStateLines(device.id, stateLabel);
              const lastStateLine = stateLines[stateLines.length - 1] ?? stateLabel;
              const lastStateY = sideStateY + (stateLines.length - 1) * sideStateLineStep;
              const outlineTop = Math.min(-29, sideIdY - idFontSize - 2);
              const outlineBottom = Math.max(29, lastStateY + 9);
              // Estimated, so the zone outline goes around the labels, not through them.
              const hasStateBadge =
                spec.showLockGlyph || energyState === 'DEAD_UNPROVEN';
              const labelWidth = Math.max(
                44,
                device.id.length * idFontSize * 0.68,
                ...stateLines.map((line) => line.length * stateFontSize * 0.72),
                lastStateLine.length * stateFontSize * 0.72 +
                  (hasStateBadge ? badgeGap + badgeWidth : 0),
              );

              return (
                <g
                  key={device.id}
                  transform={`translate(${device.x}, ${device.y})`}
                  tabIndex={0}
                  role={nodeRole}
                  aria-label={ariaLabel}
                  aria-pressed={pressed}
                  data-in-zone={inZone || undefined}
                  data-on-path={onPath || undefined}
                  aria-disabled={isSwitch && isPending ? true : undefined}
                  className={`db-device-node${isSwitch ? ' db-device-switch' : ''}${
                    isSelected ? ' db-device-selected' : ''
                  }${isConnectSource ? ' db-device-connect-source' : ''}${
                    isPending ? ' db-device-pending' : ''
                  }${isDraggingThis ? ' db-device-dragging' : ''}`}
                  data-device-id={device.id}
                  data-device-type={device.type}
                  data-switch-state={device.state}
                  data-energy-state={energyState}
                  onPointerDown={(e) => handleDevicePointerDown(e, device)}
                  onClick={() => handleDeviceActivate(device)}
                  onFocus={() => {
                    if (!connectMode) {
                      onSelectLink(null);
                      onSelectDevice(device.id);
                    }
                  }}
                  onKeyDown={(e) => handleDeviceKeyDown(e, device)}
                >
                  <title>
                    {energyState === 'DEAD_UNPROVEN'
                      ? `${device.name} (${spec.label} - de-energized, not yet proven dead)`
                      : `${device.name} (${spec.label})`}
                  </title>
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
                  {onPath ? (
                    <rect
                      x={-20}
                      y={-20}
                      width={40}
                      height={40}
                      rx={8}
                      className="db-path-halo"
                    />
                  ) : null}
                  {inZone ? (
                    <rect
                      x={isHorizontalSwitch ? -labelWidth / 2 - 8 : -29}
                      y={isHorizontalSwitch ? tieIdY - idFontSize - 6 : outlineTop}
                      width={isHorizontalSwitch ? labelWidth + 16 : 59 + labelWidth}
                      height={
                        isHorizontalSwitch
                          ? tieStateY - tieIdY + idFontSize + 14
                          : outlineBottom - outlineTop
                      }
                      rx={12}
                      className="db-zone-outline"
                    />
                  ) : null}
                  <DeviceGlyph
                    device={device}
                    energyState={energyState}
                    showBadges={false}
                  />
                  {energyState === 'DEAD_UNPROVEN'
                    ? renderStateBadge(
                        'question',
                        isHorizontalSwitch
                          ? estimateStateWidth(stateLabel) / 2 + badgeGap + badgeWidth / 2
                          : 22 + estimateStateWidth(lastStateLine) + badgeGap + badgeWidth / 2,
                        isHorizontalSwitch ? tieStateY : lastStateY,
                      )
                    : null}
                </g>
              );
            })}
          </g>

          {/* Visual ID and energy-state labels rendered above glyphs; spoken via each node's aria-label */}
          <g className="db-layer-labels" aria-hidden="true" pointerEvents="none">
            {orderedDevices.map((device) => {
              const energyState = walk.deviceStates[device.id] ?? 'DEAD_UNPROVEN';
              const spec = ENERGY_STYLE_MAP[energyState];
              const lockCount = lockCounts?.[device.id] ?? 0;
              const stateLabel =
                energyState === 'LOCKED' && lockCount > 1
                  ? `${spec.label} (${lockCount})`
                  : spec.label;

              if (device.type === 'bus') {
                const geom = busGeometries.get(device.id) ?? {
                  x1: device.x - TERMINAL_BUS_HALF_WIDTH,
                  x2: device.x + TERMINAL_BUS_HALF_WIDTH,
                  y: device.y,
                  labelX: device.x,
                  labelAbove: false,
                };
                // Device ID always sits above the energy state, as on every other device.
                const labelY = geom.labelAbove
                  ? geom.y - 12 - 15 * labelScale
                  : geom.y + 12 + 8 * labelScale;
                const stateY = labelY + 13 * labelScale;

                return (
                  <g key={`label-${device.id}`}>
                    <text
                      x={geom.labelX}
                      y={labelY}
                      textAnchor="middle"
                      fontSize={idFontSize}
                      className="db-node-id"
                    >
                      {device.id}
                    </text>
                    <text
                      x={geom.labelX}
                      y={stateY}
                      textAnchor="middle"
                      fontSize={stateFontSize}
                      className={spec.stateTextClass}
                    >
                      {stateLabel}
                    </text>
                    {spec.showLockGlyph
                      ? renderStateBadge(
                          'lock',
                          geom.labelX +
                            estimateStateWidth(stateLabel) / 2 +
                            badgeGap +
                            badgeWidth / 2,
                          stateY,
                        )
                      : null}
                  </g>
                );
              }

              const isHorizontalSwitch = device.type === 'tie_switch';
              const sideIdY = -Math.round(2 * labelScale);
              const sideStateY = Math.round(13 * labelScale);
              const tieIdY = -Math.round(16 + 4 * labelScale);
              const tieStateY = Math.round(18 + 11 * labelScale);
              const stateLines = sideStateLines(device.id, stateLabel);
              const lastStateLine = stateLines[stateLines.length - 1] ?? stateLabel;
              const lastStateY = sideStateY + (stateLines.length - 1) * sideStateLineStep;

              return (
                <g
                  key={`label-${device.id}`}
                  transform={`translate(${device.x}, ${device.y})`}
                >
                  {isHorizontalSwitch ? (
                    <>
                      <text
                        x={0}
                        y={tieIdY}
                        textAnchor="middle"
                        fontSize={idFontSize}
                        className="db-node-id"
                      >
                        {device.id}
                      </text>
                      <text
                        x={0}
                        y={tieStateY}
                        textAnchor="middle"
                        fontSize={stateFontSize}
                        className={spec.stateTextClass}
                      >
                        {stateLabel}
                      </text>
                      {spec.showLockGlyph
                        ? renderStateBadge(
                            'lock',
                            estimateStateWidth(stateLabel) / 2 + badgeGap + badgeWidth / 2,
                            tieStateY,
                          )
                        : null}
                    </>
                  ) : (
                    <>
                      <text
                        x={22}
                        y={sideIdY}
                        textAnchor="start"
                        fontSize={idFontSize}
                        className="db-node-id"
                      >
                        {device.id}
                      </text>
                      <text
                        x={22}
                        y={sideStateY}
                        textAnchor="start"
                        fontSize={stateFontSize}
                        className={spec.stateTextClass}
                      >
                        {stateLines.map((line, index) => (
                          <tspan
                            key={index}
                            x={22}
                            y={sideStateY + index * sideStateLineStep}
                          >
                            {index < stateLines.length - 1 ? `${line} ` : line}
                          </tspan>
                        ))}
                      </text>
                      {spec.showLockGlyph
                        ? renderStateBadge(
                            'lock',
                            22 + estimateStateWidth(lastStateLine) + badgeGap + badgeWidth / 2,
                            lastStateY,
                          )
                        : null}
                    </>
                  )}
                </g>
              );
            })}
          </g>

          {/* Snapped 16-unit grid ghost preview when dragging from the palette */}
          {dragGhost && ghostPreviewDevice ? (
            <g
              transform={`translate(${dragGhost.x}, ${dragGhost.y})`}
              className="db-drag-ghost"
              pointerEvents="none"
              data-testid="palette-drag-ghost"
            >
              <rect
                x={dragGhost.type === 'bus' ? -52 : -22}
                y={-22}
                width={dragGhost.type === 'bus' ? 104 : 44}
                height={44}
                rx={6}
                className="db-drag-ghost-box"
              />
              {dragGhost.type === 'bus' ? (
                <line x1={-44} y1={0} x2={44} y2={0} className="db-bus-dead" />
              ) : (
                <DeviceGlyph
                  device={ghostPreviewDevice}
                  energyState="DEAD_UNPROVEN"
                />
              )}
              <text
                x={0}
                y={36}
                textAnchor="middle"
                fontSize={stateFontSize}
                className="db-state-neutral"
              >
                {dragGhost.x}, {dragGhost.y}
              </text>
            </g>
          ) : null}
        </svg>

        {totalCount === 0 && !dragGhost ? (
          <div className="db-empty-canvas-overlay">
            <div
              className="db-empty-canvas-hint"
              role="status"
              data-testid="empty-canvas-hint"
            >
              <p className="db-empty-canvas-title">{siteName}</p>
              <p className="db-empty-canvas-body">
                {role === 'Planner'
                  ? 'This site has no devices yet. Pick a device from the palette to place it on the grid, or use Import CSV.'
                  : 'This site has no devices yet. Only a Planner (project administrator) can add devices to the network.'}
              </p>
            </div>
          </div>
        ) : null}
      </div>

      <div
        className="db-canvas-footer"
        aria-live="polite"
        data-testid="diagram-selection-bar"
      >
        {selectedDevice ? (
          <span>
            <strong>{selectedDevice.name}</strong> (
            {DEVICE_TYPE_LABELS[selectedDevice.type]})
            {' · '}
            <span
              className={`db-pill ${
                ENERGY_STYLE_MAP[
                  walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'
                ].badgeClass
              }`}
              data-energy-state={walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'}
              title={`${
                ENERGY_STYLE_MAP[
                  walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'
                ].label
              }: ${
                ENERGY_STYLE_MAP[
                  walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'
                ].description
              }`}
            >
              {ENERGY_STYLE_MAP[
                walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'
              ].showLockGlyph ? (
                <LockInlineIcon size={10} />
              ) : null}
              <span>
                {
                  ENERGY_STATE_LABELS[
                    walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'
                  ]
                }
              </span>
            </span>
            {selectedLivePath && selectedLivePath.deviceIds.length > 1
              ? ` · Live path: ${selectedLivePath.summary}${backFeedNote(selectedLivePath.deviceIds, devices)}`
              : ''}
            {mode === 'select'
              ? ` · ${
                  zoneIds.has(selectedDevice.id)
                    ? 'In the work zone. Click or press Space to remove it.'
                    : 'Click or press Space to add it to the work zone.'
                }`
              : ''}
            {mode === 'view' && zoneIds.has(selectedDevice.id)
              ? ' · In the work zone.'
              : ''}
            {isEditor && isSwitchDeviceType(selectedDevice.type)
              ? role === 'Planner'
                ? ` · Currently ${selectedDevice.state}. Click or press Space to ${
                    selectedDevice.state === 'closed' ? 'open' : 'close'
                  }, Enter to inspect.`
                : ` · Currently ${selectedDevice.state}. Read-only for ${role}.`
              : ''}
          </span>
        ) : mode === 'select' ? (
          <span>
            {zoneIds.size === 0
              ? 'No equipment chosen yet.'
              : `${zoneIds.size} chosen. The dashed outline marks the work zone.`}
          </span>
        ) : mode === 'view' ? (
          <span>
            {liveCount} of {totalCount} devices energized.
            {zoneIds.size > 0 ? ' The dashed outline marks the work zone.' : ''}
          </span>
        ) : selectedLink ? (
          <span>
            <strong>Cable {selectedLink.id}</strong> ({selectedLink.from} to{' '}
            {selectedLink.to})
            {canEdit ? ' · Press Delete to remove this cable.' : ''}
          </span>
        ) : totalCount === 0 ? (
          <span>
            {role === 'Planner'
              ? '0 devices on this site. Pick a device from the palette to place it on the grid.'
              : '0 devices on this site. Read-only view. Only a Planner (project administrator) can edit the network or open switches.'}
          </span>
        ) : (
          <span>
            {liveCount} of {totalCount} devices energized.{' '}
            {role === 'Planner'
              ? 'Drag devices to move, click switches to toggle, or drag empty canvas to pan.'
              : 'Read-only view. Only a Planner (project administrator) can edit the network or open switches.'}
          </span>
        )}
      </div>
    </div>
  );
}
