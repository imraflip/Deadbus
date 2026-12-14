import {
  ENERGY_STATE_LABELS,
  isSelfClosingDevice,
  isSwitchDeviceType,
  type DeviceType,
  type EnergyState,
  type NetworkDevice,
} from '../../../../../src/engine';

export interface EnergyStyleSpec {
  state: EnergyState;
  label: string;
  styleWords: string;
  description: string;
  lineClass: string;
  busClass: string;
  deviceClass: string;
  stateTextClass: string;
  badgeClass: string;
  isDoubleLine: boolean;
  showLockGlyph: boolean;
}

export const ENERGY_STYLE_MAP: Readonly<Record<EnergyState, EnergyStyleSpec>> = {
  LIVE: {
    state: 'LIVE',
    label: ENERGY_STATE_LABELS.LIVE,
    styleWords: 'Amber, solid thick',
    description: 'Energized from at least one source.',
    lineClass: 'db-cable-live',
    busClass: 'db-bus-live',
    deviceClass: 'db-glyph-live',
    stateTextClass: 'db-state-live',
    badgeClass: 'db-pill-live',
    isDoubleLine: false,
    showLockGlyph: false,
  },
  LOCKED: {
    state: 'LOCKED',
    label: ENERGY_STATE_LABELS.LOCKED,
    styleWords: 'Teal, solid thin + lock glyph',
    description: 'Isolated and locked open.',
    lineClass: 'db-cable-locked',
    busClass: 'db-bus-locked',
    deviceClass: 'db-glyph-locked',
    stateTextClass: 'db-state-safe',
    badgeClass: 'db-pill-safe',
    isDoubleLine: false,
    showLockGlyph: true,
  },
  OPEN: {
    state: 'OPEN',
    label: ENERGY_STATE_LABELS.OPEN,
    styleWords: 'Grey, dashed outline',
    description: 'Open, not locked.',
    lineClass: 'db-cable-open',
    busClass: 'db-bus-open',
    deviceClass: 'db-glyph-open',
    stateTextClass: 'db-state-neutral',
    badgeClass: 'db-pill-neutral',
    isDoubleLine: false,
    showLockGlyph: false,
  },
  DEAD_UNPROVEN: {
    state: 'DEAD_UNPROVEN',
    label: ENERGY_STATE_LABELS.DEAD_UNPROVEN,
    styleWords: 'Grey, solid thin',
    description: 'De-energized, not yet proven dead.',
    lineClass: 'db-cable-dead',
    busClass: 'db-bus-dead',
    deviceClass: 'db-glyph-dead',
    stateTextClass: 'db-state-neutral',
    badgeClass: 'db-pill-neutral',
    isDoubleLine: false,
    showLockGlyph: false,
  },
  PROVEN_DEAD: {
    state: 'PROVEN_DEAD',
    label: ENERGY_STATE_LABELS.PROVEN_DEAD,
    styleWords: 'Teal, double line',
    description: 'Tested for dead and verified.',
    lineClass: 'db-cable-proven',
    busClass: 'db-bus-proven',
    deviceClass: 'db-glyph-proven',
    stateTextClass: 'db-state-safe',
    badgeClass: 'db-pill-safe',
    isDoubleLine: true,
    showLockGlyph: false,
  },
};

export const LEGEND_ORDER: readonly EnergyState[] = [
  'LIVE',
  'LOCKED',
  'OPEN',
  'DEAD_UNPROVEN',
  'PROVEN_DEAD',
];

export const DEVICE_TYPE_LABELS: Readonly<Record<DeviceType, string>> = {
  utility_feed: 'utility feed',
  generator: 'generator',
  solar_inverter: 'solar inverter',
  ups: 'UPS',
  capacitor_bank: 'capacitor bank',
  circuit_breaker: 'circuit breaker',
  disconnect: 'disconnect',
  tie_switch: 'tie switch',
  ats: 'automatic transfer switch',
  transformer: 'transformer',
  bus: 'bus',
};

/**
 * Canonical single-line SVG glyph paths in local device coordinates (centered at 0, 0).
 * Recorded in DESIGN.md as part of the frozen visual baseline.
 */
export const GLYPH_PATHS: Readonly<Record<DeviceType, string>> = {
  utility_feed: 'M -14 -14 H 14 V 4 L 0 16 L -14 4 Z',
  generator: 'M -15 0 A 15 15 0 1 0 15 0 A 15 15 0 1 0 -15 0',
  solar_inverter: 'M -14 -14 H 14 V 14 H -14 Z M -14 14 L 14 -14',
  ups: 'M -15 -13 H 15 V 13 H -15 Z',
  capacitor_bank: 'M -14 -14 H 14 V 14 H -14 Z M 0 -14 V -4 M -8 -4 H 8 M -8 4 H 8 M 0 4 V 14',
  circuit_breaker: 'M -14 -14 H 14 V 14 H -14 Z',
  disconnect: 'M 0 -16 V -9 M 0 9 V 16',
  tie_switch: 'M -16 -12 H 16 V 12 H -16 Z',
  ats: 'M -15 -14 H 15 V 14 H -15 Z',
  transformer:
    'M -10 -5 A 10 10 0 1 0 10 -5 A 10 10 0 1 0 -10 -5 M -10 5 A 10 10 0 1 0 10 5 A 10 10 0 1 0 -10 5',
  bus: 'M -48 0 H 48',
};

export const LOCK_GLYPH_SHACKLE_PATH = 'M -3.5 0 V -3 A 3.5 3.5 0 0 1 3.5 -3 V 0';

export function buildDeviceAriaLabel(
  device: NetworkDevice,
  energyState: EnergyState,
  lockCount = 0,
): string {
  const parts: string[] = [device.name, DEVICE_TYPE_LABELS[device.type]];

  if (isSwitchDeviceType(device.type)) {
    parts.push(device.state);
    if (lockCount > 0) {
      parts.push(`locked by ${lockCount}`);
    } else if (device.state === 'open') {
      parts.push('not locked');
    }
  } else if (isSelfClosingDevice(device)) {
    parts.push('auto-start');
  }

  parts.push(ENERGY_STATE_LABELS[energyState]);
  return parts.join(', ');
}
