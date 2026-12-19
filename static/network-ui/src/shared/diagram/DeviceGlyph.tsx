import type { EnergyState, NetworkDevice } from '../../../../../src/engine';
import {
  ENERGY_STYLE_MAP,
  GLYPH_PATHS,
  LOCK_GLYPH_SHACKLE_PATH,
} from './energyStyles';

interface DeviceGlyphProps {
  device: NetworkDevice;
  energyState: EnergyState;
  /** The diagram draws its badges beside the state label instead. */
  showBadges?: boolean;
}

export function LockBadge({ x, y }: { x: number; y: number }) {
  return (
    <g transform={`translate(${x}, ${y})`} aria-hidden="true">
      <circle cx={0} cy={1} r={8.5} className="db-lock-badge-bg" />
      <path d={LOCK_GLYPH_SHACKLE_PATH} className="db-lock-shackle" />
      <rect x={-5} y={0} width={10} height={7} rx={1.5} className="db-lock-body" />
    </g>
  );
}

export function QuestionBadge({ x, y }: { x: number; y: number }) {
  return (
    <g
      transform={`translate(${x}, ${y})`}
      className="db-dead-q-badge"
      aria-hidden="true"
    >
      <circle cx={0} cy={1} r={8.5} className="db-dead-q-bg" />
      <text x={0} y={5} textAnchor="middle" className="db-dead-q-text">
        ?
      </text>
    </g>
  );
}

export function DeviceGlyph({ device, energyState, showBadges = true }: DeviceGlyphProps) {
  const style = ENERGY_STYLE_MAP[energyState];
  const isClosed = device.state === 'closed';

  const renderShape = () => {
    switch (device.type) {
      case 'utility_feed':
        return (
          <>
            <path d={GLYPH_PATHS.utility_feed} className={style.deviceClass} />
            <path
              d="M -7 -5 Q -3.5 -10 0 -5 T 7 -5"
              className="db-glyph-detail"
            />
            <line x1={-6} y1={1} x2={6} y2={1} className="db-glyph-detail" />
          </>
        );

      case 'generator':
        return (
          <>
            <circle cx={0} cy={0} r={15} className={style.deviceClass} />
            <text
              x={0}
              y={5}
              textAnchor="middle"
              className="db-glyph-letter"
            >
              G
            </text>
          </>
        );

      case 'solar_inverter':
        return (
          <>
            <rect
              x={-14}
              y={-14}
              width={28}
              height={28}
              rx={2}
              className={style.deviceClass}
            />
            <line x1={-14} y1={14} x2={14} y2={-14} className="db-glyph-detail" />
            <line x1={-10} y1={-7} x2={-3} y2={-7} className="db-glyph-detail" />
            <line x1={-10} y1={-3} x2={-3} y2={-3} className="db-glyph-detail" />
            <path d="M 2 7 Q 5 3 8 7 T 12 7" className="db-glyph-detail" />
          </>
        );

      case 'ups':
        return (
          <>
            <rect
              x={-15}
              y={-13}
              width={30}
              height={26}
              rx={3}
              className={style.deviceClass}
            />
            <line x1={-8} y1={-6} x2={-8} y2={6} className="db-glyph-detail" />
            <line x1={-4} y1={-3} x2={-4} y2={3} className="db-glyph-detail" />
            <path d="M 1 0 Q 4 -5 7 0 T 11 0" className="db-glyph-detail" />
          </>
        );

      case 'capacitor_bank':
        return (
          <>
            <rect
              x={-14}
              y={-14}
              width={28}
              height={28}
              rx={3}
              className={style.deviceClass}
            />
            <line x1={0} y1={-14} x2={0} y2={-4} className="db-glyph-detail" />
            <line x1={-8} y1={-4} x2={8} y2={-4} className="db-glyph-detail-bold" />
            <line x1={-8} y1={4} x2={8} y2={4} className="db-glyph-detail-bold" />
            <line x1={0} y1={4} x2={0} y2={14} className="db-glyph-detail" />
          </>
        );

      case 'circuit_breaker':
        return (
          <>
            <rect
              x={-14}
              y={-14}
              width={28}
              height={28}
              rx={3}
              className={style.deviceClass}
            />
            {isClosed ? (
              <>
                <line x1={-6} y1={-6} x2={6} y2={6} className="db-glyph-detail-bold" />
                <line x1={6} y1={-6} x2={-6} y2={6} className="db-glyph-detail-bold" />
              </>
            ) : (
              <>
                <line x1={0} y1={-14} x2={0} y2={-5} className="db-glyph-detail" />
                <line x1={0} y1={5} x2={0} y2={14} className="db-glyph-detail" />
                <line x1={0} y1={5} x2={-7} y2={-4} className="db-glyph-detail-bold" />
              </>
            )}
          </>
        );

      case 'disconnect':
        return (
          <>
            <rect
              x={-14}
              y={-15}
              width={28}
              height={30}
              rx={14}
              className={style.deviceClass}
            />
            <line x1={0} y1={-15} x2={0} y2={-8} className="db-glyph-detail" />
            <line x1={0} y1={8} x2={0} y2={15} className="db-glyph-detail" />
            <circle cx={0} cy={-8} r={2} className="db-glyph-contact" />
            <circle cx={0} cy={8} r={2} className="db-glyph-contact" />
            {isClosed ? (
              <line x1={0} y1={-8} x2={0} y2={8} className="db-glyph-detail-bold" />
            ) : (
              <line x1={0} y1={8} x2={-9} y2={-6} className="db-glyph-detail-bold" />
            )}
          </>
        );

      case 'tie_switch':
        return (
          <>
            <rect
              x={-16}
              y={-12}
              width={32}
              height={24}
              rx={4}
              className={style.deviceClass}
            />
            <circle cx={-8} cy={0} r={2} className="db-glyph-contact" />
            <circle cx={8} cy={0} r={2} className="db-glyph-contact" />
            {isClosed ? (
              <line x1={-8} y1={0} x2={8} y2={0} className="db-glyph-detail-bold" />
            ) : (
              <line x1={-8} y1={0} x2={5} y2={-8} className="db-glyph-detail-bold" />
            )}
          </>
        );

      case 'ats':
        return (
          <>
            <rect
              x={-15}
              y={-14}
              width={30}
              height={28}
              rx={3}
              className={style.deviceClass}
            />
            <circle cx={-7} cy={-7} r={2} className="db-glyph-contact" />
            <circle cx={7} cy={-7} r={2} className="db-glyph-contact" />
            <circle cx={0} cy={8} r={2} className="db-glyph-contact" />
            {isClosed ? (
              <line x1={0} y1={8} x2={-7} y2={-7} className="db-glyph-detail-bold" />
            ) : (
              <line x1={0} y1={8} x2={0} y2={-5} className="db-glyph-detail-bold" />
            )}
          </>
        );

      case 'transformer':
        return (
          <>
            <circle cx={0} cy={-5} r={10} className={style.deviceClass} />
            <circle cx={0} cy={5} r={10} className={style.deviceClass} />
          </>
        );

      case 'bus':
        return null;
    }
  };

  return (
    <g aria-hidden="true">
      {renderShape()}
      {style.isDoubleLine && device.type !== 'bus' ? (
        <rect
          x={-18}
          y={-18}
          width={36}
          height={36}
          rx={5}
          className="db-glyph-proven-outer"
        />
      ) : null}
      {showBadges && style.showLockGlyph ? <LockBadge x={-15} y={-14} /> : null}
      {showBadges && energyState === 'DEAD_UNPROVEN' && device.type !== 'bus' ? (
        <QuestionBadge x={-15} y={-14} />
      ) : null}
    </g>
  );
}
