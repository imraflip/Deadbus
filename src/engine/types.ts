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

export interface Zone {
  deviceIds: readonly string[];
  linkIds?: readonly string[];
}

export interface PlanInput {
  network: Network;
  zone: Zone;
  lockedDeviceIds?: readonly string[];
}

export interface CutResult {
  feasible: boolean;
  flow: number;
  cutDeviceIds: string[];
  alreadyLockedIds: string[];
}

export const PLAN_INFEASIBLE_REASONS = [
  'CONTINUOUS_SOURCE_IN_ZONE',
  'NO_VALID_CUT',
  'EMPTY_ZONE',
  'UNKNOWN_ZONE_ITEM',
  'SELF_CHECK_FAILED',
] as const;

export type PlanInfeasibleReason = (typeof PLAN_INFEASIBLE_REASONS)[number];

export interface PlanInfeasible {
  ok: false;
  reason: PlanInfeasibleReason;
  deviceId: string | null;
  message: string;
  path?: LivePath;
}

export interface CutPoint {
  deviceId: string;
  name: string;
  type: SwitchDeviceType;
  hops: number;
  mandatory: boolean;
}

export interface PlanZone {
  deviceIds: string[];
  linkIds: string[];
}

export interface IsolationCut {
  ok: true;
  zone: PlanZone;
  cutPoints: CutPoint[];
  alreadyLocked: string[];
  dischargeDeviceIds: string[];
}

export type IsolationCutResult = IsolationCut | PlanInfeasible;

export const CUT_TYPE_RANK: Readonly<Record<SwitchDeviceType, number>> = {
  circuit_breaker: 0,
  disconnect: 1,
  tie_switch: 2,
  ats: 3,
};

export const CONTINUOUS_SOURCE_TYPES = ['utility_feed', 'generator', 'solar_inverter'] as const;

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

export const PLAN_STEP_KINDS = [
  'open',
  'lock',
  'discharge',
  'test',
  'ground',
  'remove_ground',
  'remove_lock',
  'close',
  'hold_open',
] as const;

export type PlanStepKind = (typeof PLAN_STEP_KINDS)[number];

export interface PlanStep {
  index: number;
  kind: PlanStepKind;
  deviceIds: string[];
  text: string;
  offLoad?: boolean;
  heldBy?: string[];
}

export interface IsolationPlan {
  ok: true;
  zone: PlanZone;
  cutPoints: CutPoint[];
  alreadyLocked: string[];
  switchingSteps: PlanStep[];
  restoreSteps: PlanStep[];
  dischargeDeviceIds: string[];
  groundLocations: string[];
}

export type IsolationPlanResult = IsolationPlan | PlanInfeasible;
