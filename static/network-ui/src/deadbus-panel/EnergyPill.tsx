import type { EnergyState } from '../../../../src/engine';
import { LockInlineIcon } from '../shared/DeadbusMark';
import { ENERGY_STYLE_MAP } from '../shared/diagram/energyStyles';

export function EnergyPill({ state }: { state: EnergyState }) {
  const spec = ENERGY_STYLE_MAP[state];
  return (
    <span
      className={`db-pill ${spec.badgeClass}`}
      data-energy-state={state}
      title={`${spec.label}: ${spec.description}`}
    >
      {spec.showLockGlyph ? <LockInlineIcon size={10} /> : null}
      <span>{spec.label}</span>
    </span>
  );
}
