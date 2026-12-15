import type {
  DeviceType,
  IsolationPlan,
  LinkKind,
  NetworkDevice,
  NetworkLink,
  SwitchState,
  WalkResult,
} from '../engine/types';

export type UserRole = 'Planner' | 'Crew' | 'Viewer';

export interface CallerContext {
  accountId: string;
  projectId: string;
  projectKey: string | null;
}

export interface SiteRecord {
  id: string;
  projectId: string;
  name: string;
  version: number;
  updatedAt: string;
  updatedBy: string;
}

export interface SiteDevice extends NetworkDevice {
  id: string;
  type: DeviceType;
  name: string;
  x: number;
  y: number;
  normalState: SwitchState;
  state: SwitchState;
  canSelfClose: boolean;
  version: number;
}

export interface SiteLink extends NetworkLink {
  id: string;
  from: string;
  to: string;
  kind: LinkKind;
}

export interface SiteSnapshot {
  site: SiteRecord | null;
  devices: SiteDevice[];
  links: SiteLink[];
  walk: WalkResult | null;
  role: UserRole;
  accountId: string;
  projectId: string;
  projectKey: string | null;
}

export interface ToggleDeviceInput {
  deviceId: string;
  nextState: SwitchState;
  version: number;
}

export interface ToggleDeviceResult {
  site: SiteRecord;
  device: SiteDevice;
  devices: SiteDevice[];
  links: SiteLink[];
  walk: WalkResult;
}

export type SaveSiteSource = 'editor' | 'csv_import';

export interface SaveSiteDeviceInput {
  id: string;
  type: DeviceType;
  name: string;
  x: number;
  y: number;
  normalState: SwitchState;
  state: SwitchState;
  canSelfClose: boolean;
}

export interface SaveSiteLinkInput {
  id: string;
  from: string;
  to: string;
  kind: LinkKind;
}

export interface SaveSiteInput {
  name: string;
  version: number;
  devices: SaveSiteDeviceInput[];
  links: SaveSiteLinkInput[];
  source?: SaveSiteSource;
}

export interface SaveSiteResult {
  site: SiteRecord;
  devices: SiteDevice[];
  links: SiteLink[];
  walk: WalkResult;
}

export interface EventRecord {
  id: string;
  siteId: string;
  jobId: string | null;
  kind: string;
  actor: string;
  at: string;
  payload: Record<string, unknown>;
}

export interface PlanIsolationInput {
  zoneDeviceIds: string[];
  zoneLinkIds?: string[];
}

export interface PlanIsolationResult {
  siteId: string;
  siteVersion: number;
  plan: IsolationPlan;
}
