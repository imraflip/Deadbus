import type {
  DeviceType,
  EnergyState,
  IsolationPlan,
  LinkKind,
  NetworkDevice,
  NetworkLink,
  PlanStepKind,
  SwitchState,
  WalkResult,
} from '../engine/types';
import type { GateVerdict } from './gateMessage';
import type { Readiness } from './readiness';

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

/** An active lock on a device, with metadata for the Jira work item that holds it. */
export interface SiteDeviceLock {
  lockId: string;
  jobId: string;
  jobVersion: number;
  issueId: string;
  issueKey: string | null;
  issueSummary: string | null;
  deviceId: string;
  accountId: string;
  appliedAt: string;
  orphaned: boolean;
}

/** Active lock held by another work order on the same site. */
export type CrossJobLock = SiteDeviceLock;

/** A work order on this site that references devices in its zone, plan or active locks. */
export interface SiteDeviceJob {
  jobId: string;
  issueId: string;
  issueKey: string | null;
  issueSummary: string | null;
  deviceIds: string[];
  orphaned: boolean;
}

export interface SiteSnapshot {
  site: SiteRecord | null;
  devices: SiteDevice[];
  links: SiteLink[];
  walk: WalkResult | null;
  /** Active locks across all work orders on this site. */
  activeLocks: SiteDeviceLock[];
  /** Work orders referencing devices on this site. */
  deviceJobs: SiteDeviceJob[];
  /** Display names by account id for everyone holding an active lock on this site. */
  people: Record<string, string>;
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
  activeLocks: SiteDeviceLock[];
  deviceJobs: SiteDeviceJob[];
  people: Record<string, string>;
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
  activeLocks: SiteDeviceLock[];
  deviceJobs: SiteDeviceJob[];
  people: Record<string, string>;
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

/** The caller plus the work item the panel is open on, both from the Forge context. */
export interface IssueCallerContext extends CallerContext {
  issueId: string;
  issueKey: string | null;
}

export interface JobZone {
  deviceIds: string[];
  linkIds: string[];
  savedAt: string;
  savedBy: string;
}

export interface CrewMember {
  accountId: string;
  joinedAt: string;
}

export interface JobRecord {
  id: string;
  siteId: string;
  issueId: string;
  zone: JobZone | null;
  crew: CrewMember[];
  plan: IsolationPlan | null;
  planHash: string | null;
  version: number;
}

export interface LockRecord {
  id: string;
  jobId: string;
  deviceId: string;
  accountId: string;
  appliedAt: string;
  removedAt: string | null;
  removedBy: string | null;
  removalReason: string | null;
}

export type DeadTestResult = 'dead' | 'not_dead';

export interface DeadTestRecord {
  id: string;
  jobId: string;
  accountId: string;
  location: string;
  result: DeadTestResult;
  recordedAt: string;
}

export interface GroundRecord {
  id: string;
  jobId: string;
  location: string;
  appliedBy: string;
  appliedAt: string;
  removedBy: string | null;
  removedAt: string | null;
}

export interface JobSnapshot {
  site: SiteRecord | null;
  devices: SiteDevice[];
  links: SiteLink[];
  /** Null when no row exists yet: no network, or a Viewer opened the panel first. */
  job: JobRecord | null;
  locks: LockRecord[];
  /** Active locks held by other work orders on this site (shown read-only). */
  otherJobLocks: CrossJobLock[];
  tests: DeadTestRecord[];
  grounds: GroundRecord[];
  /** Energy states for the diagram, with all active site locks applied. Null without a network. */
  walk: WalkResult | null;
  /** Null until a work zone is saved. */
  readiness: Readiness | null;
  /** What the work gate would decide right now. Every resolver adds it before replying. */
  isolationGate?: GateVerdict;
  /** What the Re-energize gate would decide once the work is marked Work complete. */
  restoreGate?: GateVerdict;
  /** The work item's Jira status, or null when Jira could not be read. */
  issueStatus?: string | null;
  /** Display names by account id, for everyone named in this snapshot. */
  people: Record<string, string>;
  role: UserRole;
  accountId: string;
  issueId: string;
  issueKey: string | null;
}

export interface JobEventLog {
  /** Newest first, at most JOB_LOG_LIMIT entries. */
  events: EventRecord[];
  /** How many entries the work order has in all. */
  total: number;
  /** Display names by account id, for everyone named in these entries. */
  people: Record<string, string>;
}

export interface SetZoneInput {
  deviceIds: string[];
  version: number;
}

/** Joining or leaving the crew: the caller always acts for themselves. */
export interface CrewChangeInput {
  version: number;
}

export interface ApplyLockInput {
  deviceId: string;
  version: number;
}

export interface RemoveLockInput {
  lockId: string;
  version: number;
  /** Required when a Planner removes another person's lock. */
  reason?: string;
}

export interface RemoveSiteLockInput {
  lockId: string;
  /** Expected `jobs.version` for the owning work order. */
  version: number;
  /** Required written reason for removing an orphaned lock. */
  reason: string;
}

export interface RecordTestInput {
  /** A device in the work zone. */
  location: string;
  result: DeadTestResult;
  version: number;
}

export interface ApplyGroundInput {
  /** One of the plan's ground locations. */
  location: string;
  version: number;
}

export interface RemoveGroundInput {
  groundId: string;
  version: number;
}

/** What the demo setup adds once it has its project, in order. */
export type DemoStep =
  | 'workflow'
  | 'assign_workflow'
  | 'network'
  | 'bay_3_work_order'
  | 'ups_work_order';

/** Which Deadbus work gates are on the demo workflow. */
export interface DemoGates {
  isolation: boolean;
  restore: boolean;
}

export interface DemoWorkOrder {
  issueKey: string;
  summary: string;
}

/** One call does a part of the setup. Call again until `done`. */
export interface DemoSetupResult {
  done: boolean;
  /** The step the next call starts with. Null when done. */
  step: DemoStep | null;
  /** Without a Jira administrator the demo goes into the project that is open. */
  target: 'demo_project' | 'current_project';
  projectKey: string | null;
  /** Page path of the Deadbus page in the target project. */
  pagePath: string | null;
  workOrders: DemoWorkOrder[];
  /** Null when there is no demo workflow. */
  gates: DemoGates | null;
}

export const LOCK_REASON_MAX_LENGTH = 500;
export const JOB_LOG_LIMIT = 200;

export interface ConfluenceSpace {
  id: string;
  key: string;
  name: string;
}

export type ConfluenceConnectionStatus =
  | 'connected'
  | 'not_connected'
  | 'no_permission'
  | 'unavailable';

export interface ConfluenceSpacesResult {
  status: ConfluenceConnectionStatus;
  spaces: ConfluenceSpace[];
  message: string | null;
}

export type ClearanceSheetDiagramMode = 'attachment' | 'table';

export interface ClearanceSheetPageRef {
  pageId: string;
  spaceId: string;
  spaceKey: string | null;
  spaceName: string | null;
  title: string;
  version: number;
  webUrl: string;
  diagramMode: ClearanceSheetDiagramMode;
  savedAt: string;
  savedBy: string;
}

export interface GenerateClearanceSheetInput {
  spaceId?: string;
  /** Expected `jobs.version` to detect concurrent changes before writing. */
  version: number;
}

export interface ClearanceSheetZoneDevice {
  deviceId: string;
  name: string;
}

export interface ClearanceSheetEnergyRow {
  deviceId: string;
  name: string;
  type: DeviceType;
  typeLabel: string;
  state: EnergyState;
  stateLabel: string;
  lineStyleCue: string;
  activeLockCount: number;
  inZone: boolean;
  isCutPoint: boolean;
}

export interface ClearanceSheetLockEntry {
  lockId: string;
  deviceId: string;
  deviceName: string;
  ownerName: string;
  appliedAt: string;
  removedAt: string | null;
  removedByName: string | null;
  removalReason: string | null;
  active: boolean;
}

export type CutPointOpenStatus = 'event' | 'initial_open' | 'closed';

export interface ClearanceSheetCutPoint {
  stepIndex: number;
  deviceId: string;
  name: string;
  type: DeviceType;
  typeLabel: string;
  switchState: SwitchState;
  energyState: EnergyState;
  energyStateLabel: string;
  openStepText: string | null;
  lockStepText: string;
  openedStatus: CutPointOpenStatus;
  openedBy: string | null;
  openedAt: string | null;
  openedSummary: string;
  locks: ClearanceSheetLockEntry[];
}

export interface ClearanceSheetPlanStep {
  index: number;
  kind: PlanStepKind;
  deviceIds: string[];
  text: string;
  statusLabel?: string;
  heldBy?: string[];
}

export interface ClearanceSheetDischargeStep {
  stepIndex: number;
  deviceIds: string[];
  text: string;
}

export type ClearanceSheetTestValidity = 'current' | 'outdated' | 'superseded';

export interface ClearanceSheetTestEntry {
  testId: string;
  locationId: string;
  locationName: string;
  result: DeadTestResult;
  resultLabel: 'DEAD' | 'NOT DEAD';
  validity: ClearanceSheetTestValidity;
  validityLabel: string;
  testerName: string;
  recordedAt: string;
}

export interface ClearanceSheetGroundEntry {
  groundId: string;
  locationId: string;
  locationName: string;
  appliedByName: string;
  appliedAt: string;
  removedByName: string | null;
  removedAt: string | null;
  active: boolean;
}

export interface ClearanceSheetSupervisorRemoval {
  lockId: string;
  deviceId: string;
  deviceName: string;
  lockOwnerName: string;
  removedByName: string;
  removedAt: string;
  reason: string;
}

export interface ClearanceSheetData {
  title: string;
  issueKey: string;
  issueTitle: string | null;
  siteName: string;
  generatedAt: string;
  status: EnergyState;
  statusLabel: string;
  statusSummary: string;
  ready: boolean;
  planCurrent: boolean;
  diagramMode: ClearanceSheetDiagramMode;
  zoneDevices: ClearanceSheetZoneDevice[];
  energyTable: ClearanceSheetEnergyRow[];
  switchingSteps: ClearanceSheetPlanStep[];
  cutPoints: ClearanceSheetCutPoint[];
  dischargeSteps: ClearanceSheetDischargeStep[];
  tests: ClearanceSheetTestEntry[];
  grounds: ClearanceSheetGroundEntry[];
  supervisorRemovals: ClearanceSheetSupervisorRemoval[];
  restoreSteps: ClearanceSheetPlanStep[];
  disclaimer: string;
}

export interface ClearanceSheetSnapshot {
  role: UserRole;
  hasNetwork: boolean;
  hasZone: boolean;
  /** Current `jobs.version`, or null when the work order has no zone yet. */
  jobVersion: number | null;
  sheet: ClearanceSheetData | null;
  page: ClearanceSheetPageRef | null;
}

export interface GenerateClearanceSheetResult {
  action: 'created' | 'updated';
  /** Updated `jobs.version` after saving the clearance sheet reference. */
  jobVersion: number;
  page: ClearanceSheetPageRef;
  sheet: ClearanceSheetData;
}
