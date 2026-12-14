export const SOURCE_DEVICE_TYPES = [
  'utility_feed',
  'generator',
  'solar_inverter',
  'ups',
  'capacitor_bank',
] as const;

export const SWITCH_DEVICE_TYPES = [
  'circuit_breaker',
  'disconnect',
  'tie_switch',
  'ats',
] as const;

export const PASSIVE_DEVICE_TYPES = ['transformer', 'bus'] as const;

export const DEVICE_TYPES = [
  ...SOURCE_DEVICE_TYPES,
  ...SWITCH_DEVICE_TYPES,
  ...PASSIVE_DEVICE_TYPES,
] as const;

export const SERVICEABLE_SOURCE_TYPES = ['ups', 'capacitor_bank'] as const;

export type SourceDeviceType = (typeof SOURCE_DEVICE_TYPES)[number];
export type SwitchDeviceType = (typeof SWITCH_DEVICE_TYPES)[number];
export type PassiveDeviceType = (typeof PASSIVE_DEVICE_TYPES)[number];
export type DeviceType = (typeof DEVICE_TYPES)[number];

export type SwitchState = 'open' | 'closed';

export type LinkKind = 'cable';

export type EnergyState =
  | 'LIVE'
  | 'LOCKED'
  | 'OPEN'
  | 'DEAD_UNPROVEN'
  | 'PROVEN_DEAD';

export const ENERGY_STATE_LABELS: Readonly<Record<EnergyState, string>> = {
  LIVE: 'LIVE',
  LOCKED: 'LOCKED',
  OPEN: 'OPEN',
  DEAD_UNPROVEN: 'DEAD?',
  PROVEN_DEAD: 'PROVEN DEAD',
};

export interface NetworkDevice {
  id: string;
  type: DeviceType;
  name: string;
  state: SwitchState;
  canSelfClose?: boolean;
  normalState?: SwitchState;
  x?: number;
  y?: number;
}

export interface NetworkLink {
  id: string;
  from: string;
  to: string;
  kind: LinkKind;
}

export interface Network {
  devices: readonly NetworkDevice[];
  links: readonly NetworkLink[];
}

export interface NetworkGraph {
  deviceIds: readonly string[];
  deviceById: ReadonlyMap<string, NetworkDevice>;
  linkIds: readonly string[];
  linkById: ReadonlyMap<string, NetworkLink>;
  adjacency: ReadonlyMap<string, readonly string[]>;
  linksBetween: ReadonlyMap<string, readonly string[]>;
}

export interface WalkOptions {
  lockedDeviceIds?: ReadonlySet<string> | readonly string[];
  provenDeadIds?: ReadonlySet<string> | readonly string[];
  treatUnlockedTieAsLive?: boolean;
}

export interface WalkResult {
  energizedDeviceIds: string[];
  activeSourceIds: string[];
  deviceStates: Record<string, EnergyState>;
  linkStates: Record<string, EnergyState>;
  parentByDevice: Record<string, string | null>;
  sourceByDevice: Record<string, string>;
}

export interface LivePath {
  sourceId: string;
  targetId: string;
  deviceIds: string[];
  linkIds: string[];
  deviceNames: string[];
  summary: string;
}

const SOURCE_TYPE_SET: ReadonlySet<string> = new Set(SOURCE_DEVICE_TYPES);
const SWITCH_TYPE_SET: ReadonlySet<string> = new Set(SWITCH_DEVICE_TYPES);
const SERVICEABLE_SOURCE_SET: ReadonlySet<string> = new Set(SERVICEABLE_SOURCE_TYPES);

export function isSourceDeviceType(type: DeviceType): type is SourceDeviceType {
  return SOURCE_TYPE_SET.has(type);
}

export function isSwitchDeviceType(type: DeviceType): type is SwitchDeviceType {
  return SWITCH_TYPE_SET.has(type);
}

export function isServiceableSourceType(type: DeviceType): boolean {
  return SERVICEABLE_SOURCE_SET.has(type);
}

export function isSelfClosingDevice(
  device: Pick<NetworkDevice, 'type' | 'canSelfClose'>,
): boolean {
  return device.type === 'ats' || device.canSelfClose === true;
}

export function compareIds(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  if (a > b) {
    return 1;
  }
  return 0;
}
