import { useEffect, useRef, type RefObject } from 'react';
import type { EnergyState } from '../../../../../src/engine';
import { LockInlineIcon } from '../DeadbusMark';
import {
  ENERGY_STYLE_MAP,
  LEGEND_ORDER,
  LOCK_GLYPH_SHACKLE_PATH,
} from './energyStyles';

interface EnergyLegendProps {
  open: boolean;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLButtonElement>;
}

function LegendSwatch({ state }: { state: EnergyState }) {
  const spec = ENERGY_STYLE_MAP[state];
  return (
    <svg
      className="db-legend-swatch"
      viewBox="0 0 56 22"
      width={56}
      height={22}
      aria-hidden="true"
    >
      {spec.isDoubleLine ? (
        <>
          <line x1={4} y1={8.5} x2={52} y2={8.5} className={spec.lineClass} />
          <line x1={4} y1={13.5} x2={52} y2={13.5} className={spec.lineClass} />
        </>
      ) : (
        <line x1={4} y1={11} x2={52} y2={11} className={spec.lineClass} />
      )}
      {spec.showLockGlyph ? (
        <g transform="translate(28, 10)">
          <circle cx={0} cy={1} r={8} className="db-lock-badge-bg" />
          <path d={LOCK_GLYPH_SHACKLE_PATH} className="db-lock-shackle" />
          <rect x={-4.5} y={0} width={9} height={6.5} rx={1.5} className="db-lock-body" />
        </g>
      ) : null}
    </svg>
  );
}

export function EnergyLegend({
  open,
  onClose,
  returnFocusRef,
}: EnergyLegendProps) {
  const closeBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (open) {
      wasOpenRef.current = true;
      closeBtnRef.current?.focus();
    } else if (wasOpenRef.current) {
      wasOpenRef.current = false;
      returnFocusRef?.current?.focus();
    }
  }, [open, returnFocusRef]);

  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <section
      id="db-energy-legend"
      className="db-legend-panel"
      aria-label="Energy state legend"
      data-testid="energy-legend"
    >
      <div className="db-legend-header">
        <h2 className="db-legend-title">Legend</h2>
        <button
          ref={closeBtnRef}
          type="button"
          className="db-btn db-btn-subtle db-btn-compact"
          onClick={onClose}
          data-testid="legend-close-btn"
        >
          Close
        </button>
      </div>
      <ul className="db-legend-list">
        {LEGEND_ORDER.map((state) => {
          const spec = ENERGY_STYLE_MAP[state];
          return (
            <li key={state} className="db-legend-item">
              <div className="db-legend-item-top">
                <LegendSwatch state={state} />
                <span
                  className={`db-pill ${spec.badgeClass}`}
                  data-energy-state={state}
                >
                  {spec.showLockGlyph ? <LockInlineIcon size={10} /> : null}
                  <span>{spec.label}</span>
                </span>
              </div>
              <span className="db-legend-style">{spec.styleWords}</span>
              <span className="db-legend-desc">{spec.description}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
