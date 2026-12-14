import { useEffect } from 'react';
import type { EnergyState } from '../../../../../src/engine';
import {
  ENERGY_STYLE_MAP,
  LEGEND_ORDER,
  LOCK_GLYPH_SHACKLE_PATH,
} from './energyStyles';

interface EnergyLegendProps {
  open: boolean;
  onClose: () => void;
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

export function EnergyLegend({ open, onClose }: EnergyLegendProps) {
  useEffect(() => {
    if (!open) {
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [open, onClose]);

  if (!open) {
    return null;
  }

  return (
    <section
      className="db-legend-panel"
      aria-label="Energy state legend"
      data-testid="energy-legend"
    >
      <div className="db-legend-header">
        <h2 className="db-legend-title">Legend</h2>
        <button
          type="button"
          className="db-btn db-btn-subtle"
          onClick={onClose}
        >
          Close
        </button>
      </div>
      <ul className="db-legend-list">
        {LEGEND_ORDER.map((state) => {
          const spec = ENERGY_STYLE_MAP[state];
          return (
            <li key={state} className="db-legend-item">
              <LegendSwatch state={state} />
              <span className="db-legend-style">{spec.styleWords}</span>
              <span className={`db-pill ${spec.badgeClass}`}>{spec.label}</span>
              <span className="db-legend-desc">{spec.description}</span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}
