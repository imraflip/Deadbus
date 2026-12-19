import { useEffect, useRef, type PointerEvent as ReactPointerEvent } from 'react';
import type { DeviceType, NetworkDevice } from '../../../../src/engine';
import { DeviceGlyph } from '../shared/diagram/DeviceGlyph';

export interface PaletteDragState {
  type: DeviceType;
  clientX: number;
  clientY: number;
}

interface PaletteItemSpec {
  type: DeviceType;
  label: string;
  description: string;
}

interface PaletteGroupSpec {
  title: string;
  items: readonly PaletteItemSpec[];
}

const PALETTE_GROUPS: readonly PaletteGroupSpec[] = [
  {
    title: 'Sources',
    items: [
      {
        type: 'utility_feed',
        label: 'Utility feed',
        description: 'Utility supply feed (always live)',
      },
      {
        type: 'generator',
        label: 'Generator',
        description: 'Backup generator (auto-start counts as able to close by itself)',
      },
      {
        type: 'solar_inverter',
        label: 'Solar inverter',
        description: 'Solar inverter source (can back-feed through transformers)',
      },
      {
        type: 'ups',
        label: 'UPS',
        description: 'Uninterruptible power supply (keeps feeding after its input opens)',
      },
      {
        type: 'capacitor_bank',
        label: 'Capacitor bank',
        description: 'Stored-energy capacitor bank (requires a discharge step)',
      },
    ],
  },
  {
    title: 'Switches',
    items: [
      {
        type: 'circuit_breaker',
        label: 'Circuit breaker',
        description: 'Can interrupt load; opened before disconnects',
      },
      {
        type: 'disconnect',
        label: 'Disconnect',
        description: 'Isolating switch; never opened under load',
      },
      {
        type: 'tie_switch',
        label: 'Tie switch',
        description: 'Joins two buses; counts as a cut point only when locked open',
      },
      {
        type: 'ats',
        label: 'ATS',
        description: 'Automatic transfer switch (counts as closed unless locked open)',
      },
    ],
  },
  {
    title: 'Passive',
    items: [
      {
        type: 'transformer',
        label: 'Transformer',
        description: 'Passes energy both ways (back-feed)',
      },
      {
        type: 'bus',
        label: 'Bus',
        description: 'Electrical junction bar',
      },
    ],
  },
];

interface DevicePaletteProps {
  disabled: boolean;
  connectMode: boolean;
  draggingType: DeviceType | null;
  onAddDevice: (type: DeviceType) => void;
  onToggleConnectMode: () => void;
  onDragUpdate: (drag: PaletteDragState | null) => void;
  onDragDrop: (drag: PaletteDragState) => void;
}

function PaletteGlyphIcon({ type }: { type: DeviceType }) {
  if (type === 'bus') {
    return (
      <svg
        className="db-palette-icon"
        viewBox="-20 -20 40 40"
        width={18}
        height={18}
        aria-hidden="true"
      >
        <line x1={-16} y1={0} x2={16} y2={0} className="db-bus-dead" />
      </svg>
    );
  }

  const previewDevice: NetworkDevice = {
    id: 'PREVIEW',
    type,
    name: type,
    state: type === 'tie_switch' ? 'open' : 'closed',
  };

  return (
    <svg
      className="db-palette-icon"
      viewBox="-20 -20 40 40"
      width={18}
      height={18}
      aria-hidden="true"
    >
      <DeviceGlyph device={previewDevice} energyState="DEAD_UNPROVEN" />
    </svg>
  );
}

function CableConnectIcon() {
  return (
    <svg
      className="db-palette-icon"
      viewBox="-20 -20 40 40"
      width={18}
      height={18}
      aria-hidden="true"
    >
      <path d="M -14 10 H 0 V -10 H 14" className="db-cable-dead" />
      <circle cx={-14} cy={10} r={3} className="db-glyph-contact" />
      <circle cx={14} cy={-10} r={3} className="db-glyph-contact" />
    </svg>
  );
}

export function DevicePalette({
  disabled,
  connectMode,
  draggingType,
  onAddDevice,
  onToggleConnectMode,
  onDragUpdate,
  onDragDrop,
}: DevicePaletteProps) {
  const dragSessionRef = useRef<{
    type: DeviceType;
    startX: number;
    startY: number;
    active: boolean;
  } | null>(null);
  const suppressClickRef = useRef<boolean>(false);

  useEffect(() => {
    const handlePointerMove = (event: globalThis.PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session) {
        return;
      }
      const dx = event.clientX - session.startX;
      const dy = event.clientY - session.startY;
      if (!session.active && Math.hypot(dx, dy) >= 6) {
        session.active = true;
      }
      if (session.active) {
        onDragUpdate({
          type: session.type,
          clientX: event.clientX,
          clientY: event.clientY,
        });
      }
    };

    const handlePointerUp = (event: globalThis.PointerEvent) => {
      const session = dragSessionRef.current;
      if (!session) {
        return;
      }
      dragSessionRef.current = null;
      if (session.active) {
        suppressClickRef.current = true;
        onDragDrop({
          type: session.type,
          clientX: event.clientX,
          clientY: event.clientY,
        });
        onDragUpdate(null);
      }
    };

    const handleKeyDown = (event: globalThis.KeyboardEvent) => {
      if (event.key === 'Escape' && dragSessionRef.current) {
        dragSessionRef.current = null;
        onDragUpdate(null);
      }
    };

    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerUp);
    window.addEventListener('pointercancel', handlePointerUp);
    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerUp);
      window.removeEventListener('pointercancel', handlePointerUp);
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [onDragDrop, onDragUpdate]);

  const handleItemPointerDown = (
    event: ReactPointerEvent<HTMLButtonElement>,
    type: DeviceType,
  ) => {
    if (disabled || event.button !== 0) {
      return;
    }
    suppressClickRef.current = false;
    dragSessionRef.current = {
      type,
      startX: event.clientX,
      startY: event.clientY,
      active: false,
    };
  };

  const handleItemClick = (type: DeviceType) => {
    if (suppressClickRef.current) {
      suppressClickRef.current = false;
      return;
    }
    onAddDevice(type);
  };

  return (
    <aside
      className="db-palette"
      aria-label="Device palette"
      data-testid="device-palette"
    >
      <div className="db-panel-header">
        <h2 className="db-panel-title">Add device</h2>
      </div>

      <div className="db-palette-body">
        {PALETTE_GROUPS.map((group) => (
          <div key={group.title} className="db-palette-group">
            <h3 className="db-palette-group-title">{group.title}</h3>
            <div className="db-palette-list">
              {group.items.map((item) => {
                const isDragging = draggingType === item.type;
                return (
                  <button
                    key={item.type}
                    type="button"
                    className={`db-palette-item${
                      isDragging ? ' db-palette-item-dragging' : ''
                    }`}
                    disabled={disabled}
                    title={item.description}
                    data-dragging={isDragging ? 'true' : undefined}
                    data-testid={`palette-item-${item.type}`}
                    onPointerDown={(event) => handleItemPointerDown(event, item.type)}
                    onClick={() => handleItemClick(item.type)}
                  >
                    <PaletteGlyphIcon type={item.type} />
                    <span className="db-palette-label">{item.label}</span>
                  </button>
                );
              })}

              {group.title === 'Passive' ? (
                <button
                  type="button"
                  className={`db-palette-item${
                    connectMode ? ' db-palette-item-active' : ''
                  }`}
                  disabled={disabled}
                  title="Connect two devices with a passive cable"
                  aria-pressed={connectMode}
                  data-testid="palette-connect-cable"
                  onClick={onToggleConnectMode}
                >
                  <CableConnectIcon />
                  <span className="db-palette-label">Cable (connect)</span>
                </button>
              ) : null}
            </div>
          </div>
        ))}
      </div>
    </aside>
  );
}
