import type { EnergyState } from '../../../../src/engine';
import { ENERGY_STYLE_MAP } from '../shared/diagram/energyStyles';

export function EnergyPill({ state }: { state: EnergyState }) {
  const spec = ENERGY_STYLE_MAP[state];
  return (
    <span className={`db-pill ${spec.badgeClass}`} data-energy-state={state}>
      {spec.label}
    </span>
  );
}
