import { randomUUID } from 'node:crypto';
import { asUser, getAppContext, route, type Route } from '@forge/api';
import type { SqlExecutor } from '../db/client';
import { findSiteByProjectId } from '../db/queries';
import { err, ok, type ErrorCode, type Result } from '../shared/result';
import type {
  CallerContext,
  DemoGates,
  DemoSetupResult,
  DemoStep,
  DemoWorkOrder,
  IssueCallerContext,
  SiteDevice,
  SiteLink,
  SiteSnapshot,
} from '../shared/types';
import {
  fetchJiraPermissionsAsUser,
  requirePlannerRole,
  resolveCallerRole,
  type PermissionChecker,
} from './auth';
import { appendEvent, getSiteEvents } from './events';
import { getJob, setZone, type JobServiceDeps } from './jobs';

export const HOSPITAL_SUBSTATION_NAME = 'Hospital Substation';

const HOSPITAL_DEVICES_TEMPLATE: readonly SiteDevice[] = [
  {
    id: 'UTIL-1',
    type: 'utility_feed',
    name: 'Utility Feed',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 160,
    y: 48,
    version: 1,
  },
  {
    id: 'CB-MAIN',
    type: 'circuit_breaker',
    name: 'Main Breaker CB-MAIN',
    normalState: 'closed',
    state: 'open',
    canSelfClose: false,
    x: 160,
    y: 144,
    version: 1,
  },
  {
    id: 'BUS-A',
    type: 'bus',
    name: 'Bus A (Utility)',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 224,
    y: 240,
    version: 1,
  },
  {
    id: 'CAP-1',
    type: 'capacitor_bank',
    name: 'Capacitor Bank CAP-1',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 320,
    y: 48,
    version: 1,
  },
  {
    id: 'CB-CAP',
    type: 'circuit_breaker',
    name: 'Capacitor Breaker CB-CAP',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 320,
    y: 144,
    version: 1,
  },
  {
    id: 'CB-F1',
    type: 'circuit_breaker',
    name: 'Feeder 1 Breaker CB-F1',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 128,
    y: 352,
    version: 1,
  },
  {
    id: 'F1',
    type: 'bus',
    name: 'Feeder F1',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 128,
    y: 464,
    version: 1,
  },
  {
    id: 'CB-F2',
    type: 'circuit_breaker',
    name: 'Feeder 2 Breaker CB-F2',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 288,
    y: 352,
    version: 1,
  },
  {
    id: 'F2',
    type: 'bus',
    name: 'Feeder F2',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 288,
    y: 464,
    version: 1,
  },
  {
    id: 'TIE-1',
    type: 'tie_switch',
    name: 'Bus Tie TIE-1',
    normalState: 'open',
    state: 'open',
    canSelfClose: false,
    x: 448,
    y: 240,
    version: 1,
  },
  {
    id: 'BUS-B',
    type: 'bus',
    name: 'Bus B (Backup & Solar)',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 704,
    y: 240,
    version: 1,
  },
  {
    id: 'GEN-G2',
    type: 'generator',
    name: 'Generator G2',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: true,
    x: 576,
    y: 48,
    version: 1,
  },
  {
    id: 'ATS-1',
    type: 'ats',
    name: 'Transfer Switch ATS-1',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: true,
    x: 576,
    y: 144,
    version: 1,
  },
  {
    id: 'SOLAR-1',
    type: 'solar_inverter',
    name: 'Solar Inverter SOLAR-1',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 800,
    y: 32,
    version: 1,
  },
  {
    id: 'DS-SOLAR',
    type: 'disconnect',
    name: 'Solar Disconnect DS-SOLAR',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 800,
    y: 112,
    version: 1,
  },
  {
    id: 'TX-1',
    type: 'transformer',
    name: 'Transformer TX-1',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 800,
    y: 176,
    version: 1,
  },
  {
    id: 'CB-F3',
    type: 'circuit_breaker',
    name: 'Feeder 3 Breaker CB-F3',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 560,
    y: 352,
    version: 1,
  },
  {
    id: 'DS-F3',
    type: 'disconnect',
    name: 'Feeder 3 Disconnect DS-F3',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 560,
    y: 432,
    version: 1,
  },
  {
    id: 'BAY-3',
    type: 'bus',
    name: 'Bay 3',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 560,
    y: 512,
    version: 1,
  },
  {
    id: 'CB-F4',
    type: 'circuit_breaker',
    name: 'Feeder 4 Breaker CB-F4',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 704,
    y: 352,
    version: 1,
  },
  {
    id: 'F4',
    type: 'bus',
    name: 'Feeder F4',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 704,
    y: 464,
    version: 1,
  },
  {
    id: 'CB-UPS-IN',
    type: 'circuit_breaker',
    name: 'UPS Input Breaker CB-UPS-IN',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 864,
    y: 352,
    version: 1,
  },
  {
    id: 'UPS-1',
    type: 'ups',
    name: 'Operating Theatre UPS-1',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 864,
    y: 432,
    version: 1,
  },
  {
    id: 'CB-UPS-OUT',
    type: 'circuit_breaker',
    name: 'UPS Output Breaker CB-UPS-OUT',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 864,
    y: 512,
    version: 1,
  },
  {
    id: 'BUS-OT',
    type: 'bus',
    name: 'Operating Theatre Board',
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
    x: 864,
    y: 592,
    version: 1,
  },
];

const HOSPITAL_LINKS_TEMPLATE: readonly SiteLink[] = [
  { id: 'L-UTIL-CBMAIN', from: 'UTIL-1', to: 'CB-MAIN', kind: 'cable' },
  { id: 'L-CBMAIN-BUSA', from: 'CB-MAIN', to: 'BUS-A', kind: 'cable' },
  { id: 'L-CAP-CBCAP', from: 'CAP-1', to: 'CB-CAP', kind: 'cable' },
  { id: 'L-CBCAP-BUSA', from: 'CB-CAP', to: 'BUS-A', kind: 'cable' },
  { id: 'L-BUSA-CBF1', from: 'BUS-A', to: 'CB-F1', kind: 'cable' },
  { id: 'L-CBF1-F1', from: 'CB-F1', to: 'F1', kind: 'cable' },
  { id: 'L-BUSA-CBF2', from: 'BUS-A', to: 'CB-F2', kind: 'cable' },
  { id: 'L-CBF2-F2', from: 'CB-F2', to: 'F2', kind: 'cable' },
  { id: 'L-BUSA-TIE1', from: 'BUS-A', to: 'TIE-1', kind: 'cable' },
  { id: 'L-TIE1-BUSB', from: 'TIE-1', to: 'BUS-B', kind: 'cable' },
  { id: 'L-GEN-ATS1', from: 'GEN-G2', to: 'ATS-1', kind: 'cable' },
  { id: 'L-ATS1-BUSB', from: 'ATS-1', to: 'BUS-B', kind: 'cable' },
  { id: 'L-SOLAR-DSSOLAR', from: 'SOLAR-1', to: 'DS-SOLAR', kind: 'cable' },
  { id: 'L-DSSOLAR-TX1', from: 'DS-SOLAR', to: 'TX-1', kind: 'cable' },
  { id: 'L-TX1-BUSB', from: 'TX-1', to: 'BUS-B', kind: 'cable' },
  { id: 'L-BUSB-CBF3', from: 'BUS-B', to: 'CB-F3', kind: 'cable' },
  { id: 'L-CBF3-DSF3', from: 'CB-F3', to: 'DS-F3', kind: 'cable' },
  { id: 'L-DSF3-BAY3', from: 'DS-F3', to: 'BAY-3', kind: 'cable' },
  { id: 'L-BUSB-CBF4', from: 'BUS-B', to: 'CB-F4', kind: 'cable' },
  { id: 'L-CBF4-F4', from: 'CB-F4', to: 'F4', kind: 'cable' },
  { id: 'L-BUSB-CBUPSIN', from: 'BUS-B', to: 'CB-UPS-IN', kind: 'cable' },
  { id: 'L-CBUPSIN-UPS1', from: 'CB-UPS-IN', to: 'UPS-1', kind: 'cable' },
  { id: 'L-UPS1-CBUPSOUT', from: 'UPS-1', to: 'CB-UPS-OUT', kind: 'cable' },
  { id: 'L-CBUPSOUT-BUSOT', from: 'CB-UPS-OUT', to: 'BUS-OT', kind: 'cable' },
];

export interface HospitalSeedData {
  name: string;
  devices: SiteDevice[];
  links: SiteLink[];
}

export function buildHospitalSeedData(): HospitalSeedData {
  return {
    name: HOSPITAL_SUBSTATION_NAME,
    devices: HOSPITAL_DEVICES_TEMPLATE.map((device) => ({ ...device })),
    links: HOSPITAL_LINKS_TEMPLATE.map((link) => ({ ...link })),
  };
}

export const DEMO_PROJECT_NAME = 'Deadbus Demo';
export const DEMO_WORKFLOW_NAME = 'Deadbus work order';
export const DEMO_SCHEME_NAME = 'Deadbus work order scheme';
const DEMO_PROJECT_KEYS = ['DEADBUS', 'DEADBUS2', 'DEADBUS3', 'DEADBUS4', 'DEADBUS5'];
const DEMO_PROJECT_TEMPLATE =
  'com.pyxis.greenhopper.jira:gh-simplified-kanban-classic';
const WORK_ORDER_EVENT = 'demo_work_order_created';
const GATE_RULE_KEY = 'forge:expression-validator';
const GATE_MODULE_KEY = 'deadbus-gate';
/** Resolver calls end at 25 s, so no new step starts after this long. */
const SETUP_BUDGET_MS = 15_000;
const PAGE_SIZE = 50;
const ROLE_CHECKS = 8;
const ROLE_CHECK_PAUSE_MS = 1_000;

type GateName = keyof DemoGates;
type StatusCategory = 'TODO' | 'IN_PROGRESS' | 'DONE';

/** The work order lifecycle. Each status is reached only from the one before it. */
const LIFECYCLE: readonly {
  name: string;
  category: StatusCategory;
  gate?: GateName;
}[] = [
  { name: 'Planned', category: 'TODO' },
  { name: 'Isolating', category: 'IN_PROGRESS' },
  { name: 'Ready to work', category: 'IN_PROGRESS', gate: 'isolation' },
  { name: 'In progress', category: 'IN_PROGRESS' },
  { name: 'Work complete', category: 'IN_PROGRESS' },
  { name: 'Re-energize', category: 'IN_PROGRESS', gate: 'restore' },
  { name: 'Done', category: 'DONE' },
];

const DEMO_WORK_ORDERS: readonly {
  step: DemoStep;
  summary: string;
  zone: string;
}[] = [
  { step: 'bay_3_work_order', summary: 'Bay 3 breaker replacement', zone: 'CB-F3' },
  { step: 'ups_work_order', summary: 'Theatre UPS service', zone: 'UPS-1' },
];

export interface JiraReply {
  status: number;
  body: unknown;
}

export type JiraRequest = (
  method: 'GET' | 'POST' | 'PUT',
  path: Route,
  body?: unknown,
) => Promise<JiraReply>;

export interface DemoSetupDeps {
  db: SqlExecutor;
  /** Puts the hospital network into a project, or leaves the one it has alone. */
  seedNetwork: (caller: CallerContext) => Promise<Result<SiteSnapshot>>;
  jira?: JiraRequest;
  checkPermissions?: PermissionChecker;
  jobs?: Omit<JobServiceDeps, 'db'>;
  app?: () => { appId: string; environmentId: string };
  clock?: () => number;
  wait?: (ms: number) => Promise<void>;
}

const waitMs = (ms: number) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

/** Always the caller, never the app: the setup must not do what the caller could not. */
const requestJiraAsUser: JiraRequest = async (method, path, body) => {
  const response = await asUser().requestJira(path, {
    method,
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  try {
    return { status: response.status, body: text ? JSON.parse(text) : null };
  } catch {
    return { status: response.status, body: null };
  }
};

function readAppIds(): { appId: string; environmentId: string } {
  const { appAri, environmentAri } = getAppContext();
  return { appId: appAri.appId, environmentId: environmentAri.environmentId };
}

/** A reason to stop that the person can act on. */
class SetupStop extends Error {
  constructor(
    readonly code: ErrorCode,
    message: string,
  ) {
    super(message);
  }
}

interface JiraErrorBody {
  errorMessages?: string[];
  errors?: Record<string, string>;
}

function isSuccess(reply: JiraReply): boolean {
  return reply.status >= 200 && reply.status < 300;
}

function jiraReasons(reply: JiraReply): string {
  const body = (reply.body ?? {}) as JiraErrorBody;
  return [...(body.errorMessages ?? []), ...Object.values(body.errors ?? {})]
    .join(' ')
    .slice(0, 300);
}

/** Returns the body, or stops with what Jira said and the one next step. */
function expectSuccess<T>(reply: JiraReply, action: string): T {
  if (isSuccess(reply)) {
    return reply.body as T;
  }
  const reasons = jiraReasons(reply);
  if (reply.status === 401 || reply.status === 403) {
    throw new SetupStop(
      'FORBIDDEN',
      `Jira did not let you ${action}. Ask a Jira administrator to run the setup.`,
    );
  }
  if (reply.status === 400 || reply.status === 409) {
    throw new SetupStop(
      'VALIDATION_ERROR',
      `Jira could not ${action}.${reasons ? ` Jira says: ${reasons}` : ''} Select Retry to continue the setup.`,
    );
  }
  throw new Error(
    `Jira could not ${action}: status ${reply.status}${reasons ? `, ${reasons}` : ''}`,
  );
}

async function listAll<T>(
  jira: JiraRequest,
  pageAt: (startAt: number) => Route,
  action: string,
): Promise<T[]> {
  const items: T[] = [];
  for (;;) {
    const page = expectSuccess<{ values?: T[]; isLast?: boolean }>(
      await jira('GET', pageAt(items.length)),
      action,
    );
    const values = page.values ?? [];
    items.push(...values);
    if (page.isLast !== false || values.length === 0) {
      return items;
    }
  }
}

async function isJiraAdministrator(jira: JiraRequest): Promise<boolean> {
  const body = expectSuccess<{
    permissions?: { ADMINISTER?: { havePermission?: boolean } };
  }>(
    await jira('GET', route`/rest/api/3/mypermissions?permissions=ADMINISTER`),
    'check your permissions',
  );
  return body.permissions?.ADMINISTER?.havePermission === true;
}

interface JiraProject {
  id: string | number;
  key: string;
  name: string;
  projectTypeKey?: string;
  style?: string;
  lead?: { accountId?: string };
}

async function findDemoProject(jira: JiraRequest): Promise<JiraProject | null> {
  const projects = await listAll<JiraProject>(
    jira,
    (startAt) =>
      route`/rest/api/3/project/search?query=${DEMO_PROJECT_NAME}&expand=lead&startAt=${startAt}&maxResults=${PAGE_SIZE}`,
    'search projects',
  );
  return projects.find((project) => project.name === DEMO_PROJECT_NAME) ?? null;
}

/** False when Jira does not let the caller create projects. */
async function createDemoProject(
  jira: JiraRequest,
  accountId: string,
): Promise<boolean> {
  for (const key of DEMO_PROJECT_KEYS) {
    const reply = await jira('POST', route`/rest/api/3/project`, {
      key,
      name: DEMO_PROJECT_NAME,
      projectTypeKey: 'software',
      projectTemplateKey: DEMO_PROJECT_TEMPLATE,
      leadAccountId: accountId,
    });
    if (reply.status === 401 || reply.status === 403) {
      return false;
    }
    const taken = ((reply.body ?? {}) as JiraErrorBody).errors ?? {};
    if (reply.status === 400 && taken.projectName) {
      throw new SetupStop(
        'VALIDATION_ERROR',
        `The project name ${DEMO_PROJECT_NAME} is taken, possibly by a project in the Jira trash. Restore, rename or permanently delete that project, then select Retry.`,
      );
    }
    if (reply.status === 400 && taken.projectKey) {
      continue;
    }
    expectSuccess(reply, `create the ${DEMO_PROJECT_NAME} project`);
    return true;
  }
  throw new SetupStop(
    'VALIDATION_ERROR',
    `The project keys ${DEMO_PROJECT_KEYS.join(', ')} are all taken. Free one of them, then select Retry.`,
  );
}

interface WorkflowRule {
  ruleKey?: string;
  parameters?: { key?: string; config?: string; id?: string };
}

interface JiraStatus {
  id: string;
  name: string;
  description?: string;
  statusCategory: StatusCategory;
  scope?: { type?: string };
}

interface JiraWorkflow {
  name: string;
  scope?: { type?: string };
  transitions?: { toStatusReference?: string; validators?: WorkflowRule[] }[];
}

interface WorkflowPage {
  isLast?: boolean;
  statuses?: { statusReference: string; name: string }[];
  values?: JiraWorkflow[];
}

async function findDemoGates(
  jira: JiraRequest,
  extensionKey: string,
): Promise<DemoGates | null> {
  for (let startAt = 0; ; startAt += PAGE_SIZE) {
    const page = expectSuccess<WorkflowPage>(
      await jira(
        'GET',
        route`/rest/api/3/workflows/search?queryString=${DEMO_WORKFLOW_NAME}&expand=values.transitions&startAt=${startAt}&maxResults=${PAGE_SIZE}`,
      ),
      'read workflows',
    );
    const workflow = page.values?.find(
      (item) => item.name === DEMO_WORKFLOW_NAME && item.scope?.type !== 'PROJECT',
    );
    if (workflow) {
      return readGates(workflow, page.statuses ?? [], extensionKey);
    }
    if (page.isLast !== false) {
      return null;
    }
  }
}

function configuredGate(config: string | undefined): unknown {
  try {
    return (JSON.parse(config ?? '') as { gate?: unknown } | null)?.gate;
  } catch {
    return null;
  }
}

function readGates(
  workflow: JiraWorkflow,
  statuses: readonly { statusReference: string; name: string }[],
  extensionKey: string,
): DemoGates {
  const hasGate = (gate: GateName): boolean => {
    const name = LIFECYCLE.find((status) => status.gate === gate)!.name;
    const reference = statuses.find((status) => status.name === name)?.statusReference;
    const into = (workflow.transitions ?? []).filter(
      (transition) => transition.toStatusReference === reference,
    );
    return (
      into.length > 0 &&
      into.every((transition) =>
        transition.validators?.some(
          (rule) =>
            rule.parameters?.key === extensionKey &&
            configuredGate(rule.parameters.config) === gate,
        ),
      )
    );
  };
  return { isolation: hasGate('isolation'), restore: hasGate('restore') };
}

function buildWorkflow(
  existing: readonly JiraStatus[],
  extensionKey: string,
  withGates: boolean,
) {
  const statuses = LIFECYCLE.map(({ name, category }) => {
    const reusable = existing.filter(
      (status) =>
        status.scope?.type !== 'PROJECT' &&
        status.name.toLowerCase() === name.toLowerCase(),
    );
    const match = reusable.find((status) => status.name === name) ?? reusable[0];
    return match
      ? {
          id: match.id,
          name: match.name,
          description: match.description ?? '',
          statusCategory: match.statusCategory,
          statusReference: match.id,
        }
      : {
          name,
          description: '',
          statusCategory: category,
          statusReference: randomUUID(),
        };
  });
  const gateRule = (gate: GateName) => ({
    ruleKey: GATE_RULE_KEY,
    parameters: {
      key: extensionKey,
      config: JSON.stringify({ gate }),
      id: randomUUID(),
    },
  });
  return {
    scope: { type: 'GLOBAL' },
    statuses,
    workflows: [
      {
        name: DEMO_WORKFLOW_NAME,
        description:
          'Holds a work order until its work zone is isolated, locked, tested for dead and grounded.',
        startPointLayout: { x: -160, y: 0 },
        statuses: statuses.map((status, index) => ({
          statusReference: status.statusReference,
          layout: { x: index * 200, y: 0 },
          properties: {},
        })),
        transitions: LIFECYCLE.map(({ name, gate }, index) => ({
          id: index === 0 ? '1' : String(index * 10 + 1),
          name: index === 0 ? 'Create' : name,
          description: '',
          type: index === 0 ? 'INITIAL' : 'DIRECTED',
          links:
            index === 0
              ? []
              : [
                  {
                    fromStatusReference: statuses[index - 1]!.statusReference,
                    fromPort: 0,
                    toPort: 1,
                  },
                ],
          toStatusReference: statuses[index]!.statusReference,
          actions: [],
          triggers: [],
          properties: {},
          validators: gate && withGates ? [gateRule(gate)] : [],
        })),
      },
    ],
  };
}

async function createDemoWorkflow(
  jira: JiraRequest,
  extensionKey: string,
): Promise<DemoGates> {
  const statuses = await listAll<JiraStatus>(
    jira,
    (startAt) =>
      route`/rest/api/3/statuses/search?startAt=${startAt}&maxResults=${PAGE_SIZE}`,
    'read statuses',
  );
  const path = route`/rest/api/3/workflows/create`;
  const gated = await jira('POST', path, buildWorkflow(statuses, extensionKey, true));
  if (gated.status !== 400) {
    expectSuccess(gated, 'create the work order workflow');
    return { isolation: true, restore: true };
  }
  // Jira may refuse the gate rules. The workflow is still useful, and the gates
  // can be added by hand.
  expectSuccess(
    await jira('POST', path, buildWorkflow(statuses, extensionKey, false)),
    'create the work order workflow',
  );
  return { isolation: false, restore: false };
}

interface WorkflowScheme {
  id?: number;
  defaultWorkflow?: string;
  issueTypeMappings?: Record<string, string>;
}

function usesOnlyDemoWorkflow(scheme: WorkflowScheme | undefined): boolean {
  return (
    scheme?.defaultWorkflow === DEMO_WORKFLOW_NAME &&
    Object.values(scheme.issueTypeMappings ?? {}).every(
      (name) => name === DEMO_WORKFLOW_NAME,
    )
  );
}

/** Returns true when the workflow had to be assigned. */
async function assignDemoWorkflow(
  jira: JiraRequest,
  projectId: string,
): Promise<boolean> {
  const assigned = expectSuccess<{ values?: { workflowScheme?: WorkflowScheme }[] }>(
    await jira('GET', route`/rest/api/3/workflowscheme/project?projectId=${projectId}`),
    'read the project workflow',
  );
  if (usesOnlyDemoWorkflow(assigned.values?.[0]?.workflowScheme)) {
    return false;
  }

  const schemes = await listAll<WorkflowScheme>(
    jira,
    (startAt) =>
      route`/rest/api/3/workflowscheme?startAt=${startAt}&maxResults=${PAGE_SIZE}`,
    'read workflow schemes',
  );
  const scheme =
    schemes.find(usesOnlyDemoWorkflow) ??
    expectSuccess<WorkflowScheme>(
      await jira('POST', route`/rest/api/3/workflowscheme`, {
        name: DEMO_SCHEME_NAME,
        description: 'Deadbus work orders.',
        defaultWorkflow: DEMO_WORKFLOW_NAME,
      }),
      'create the workflow scheme',
    );

  const reply = await jira('PUT', route`/rest/api/3/workflowscheme/project`, {
    projectId,
    workflowSchemeId: String(scheme.id),
  });
  if (reply.status === 400) {
    // Jira changes the scheme this way only while a project has no work items.
    throw new SetupStop(
      'VALIDATION_ERROR',
      `${DEMO_PROJECT_NAME} already has work items under another workflow, so it was left as it is. Rename that project, then select Retry to create a new one.`,
    );
  }
  expectSuccess(reply, `assign the workflow to ${DEMO_PROJECT_NAME}`);
  return true;
}

interface SetupTarget extends CallerContext {
  projectKey: string;
}

interface FoundIssue {
  id: string;
  key: string;
}

interface IssueBody extends FoundIssue {
  fields?: { summary?: string; project?: { id?: string } };
}

/** Deadbus's own record first. The search index lags behind, so it only backs that up. */
async function findWorkOrder(
  deps: DemoSetupDeps,
  jira: JiraRequest,
  target: SetupTarget,
  siteId: string,
  summary: string,
): Promise<FoundIssue | null> {
  const recorded = (await getSiteEvents(deps.db, siteId)).filter(
    (event) => event.kind === WORK_ORDER_EVENT && event.payload.summary === summary,
  );
  for (const event of recorded.reverse()) {
    const reply = await jira(
      'GET',
      route`/rest/api/3/issue/${String(event.payload.issueId)}?fields=project,summary`,
    );
    if (reply.status === 404) {
      continue;
    }
    const issue = expectSuccess<IssueBody>(reply, 'read the demo work orders');
    if (issue.fields?.project?.id === target.projectId) {
      return { id: issue.id, key: issue.key };
    }
  }

  const search = expectSuccess<{ issues?: IssueBody[] }>(
    await jira('POST', route`/rest/api/3/search/jql`, {
      jql: `project = ${target.projectId} AND summary ~ "\\"${summary}\\"" ORDER BY created ASC`,
      fields: ['summary'],
      maxResults: PAGE_SIZE,
    }),
    'search work items',
  );
  const match = search.issues?.find((issue) => issue.fields?.summary === summary);
  return match ? { id: match.id, key: match.key } : null;
}

async function createWorkOrder(
  jira: JiraRequest,
  target: SetupTarget,
  summary: string,
): Promise<FoundIssue> {
  const project = expectSuccess<{
    issueTypes?: { id: string; name: string; subtask?: boolean }[];
  }>(
    await jira('GET', route`/rest/api/3/project/${target.projectId}`),
    'read the project',
  );
  const types = (project.issueTypes ?? []).filter((type) => !type.subtask);
  const type = types.find((item) => item.name === 'Task') ?? types[0];
  if (!type) {
    throw new SetupStop(
      'VALIDATION_ERROR',
      `${target.projectKey} has no work type for a work order. Add one in the project settings, then select Retry.`,
    );
  }
  return expectSuccess<FoundIssue>(
    await jira('POST', route`/rest/api/3/issue`, {
      fields: {
        project: { id: target.projectId },
        issuetype: { id: type.id },
        summary,
      },
    }),
    `create the work order "${summary}"`,
  );
}

function unwrap<T>(result: Result<T>): T {
  if (result.ok) {
    return result.data;
  }
  if (result.ref) {
    throw new Error(`${result.message} (${result.ref})`);
  }
  throw new SetupStop(result.code, result.message);
}

/** Returns true when the work order or its work zone had to be added. */
async function ensureWorkOrder(
  deps: DemoSetupDeps,
  jira: JiraRequest,
  target: SetupTarget,
  order: (typeof DEMO_WORK_ORDERS)[number],
  found: DemoWorkOrder[],
): Promise<boolean> {
  const site = await findSiteByProjectId(deps.db, target.projectId);
  if (!site) {
    throw new Error('The demo network is missing after it was seeded.');
  }
  let changed = false;
  let issue = await findWorkOrder(deps, jira, target, site.id, order.summary);
  if (!issue) {
    issue = await createWorkOrder(jira, target, order.summary);
    await appendEvent(deps.db, {
      siteId: site.id,
      kind: WORK_ORDER_EVENT,
      actor: target.accountId,
      payload: { summary: order.summary, issueId: issue.id, issueKey: issue.key },
    });
    changed = true;
  }

  const issueCaller: IssueCallerContext = {
    ...target,
    issueId: issue.id,
    issueKey: issue.key,
  };
  const jobDeps: JobServiceDeps = { ...deps.jobs, db: deps.db };
  const { job } = unwrap(await getJob(jobDeps, issueCaller));
  if (job && !job.zone) {
    unwrap(
      await setZone(jobDeps, issueCaller, {
        deviceIds: [order.zone],
        version: job.version,
      }),
    );
    changed = true;
  }
  found.push({ issueKey: issue.key, summary: order.summary });
  return changed;
}

/**
 * Sets up the hospital demo one change per call, so the screen can name each
 * step and no call runs long. Every step looks first and adds only what is
 * missing, so running it again, or after it stopped halfway, is safe.
 */
export async function setupDemo(
  deps: DemoSetupDeps,
  caller: CallerContext,
): Promise<Result<DemoSetupResult>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }
  const plannerErr = requirePlannerRole(roleRes.data);
  if (plannerErr) {
    return plannerErr;
  }
  try {
    return ok(await runSetup(deps, caller));
  } catch (error: unknown) {
    if (error instanceof SetupStop) {
      return err(error.code, error.message);
    }
    throw error;
  }
}

async function runSetup(
  deps: DemoSetupDeps,
  caller: CallerContext,
): Promise<DemoSetupResult> {
  const jira = deps.jira ?? requestJiraAsUser;
  const clock = deps.clock ?? Date.now;
  const startedAt = clock();
  const { appId, environmentId } = (deps.app ?? readAppIds)();
  const extensionKey = `ari:cloud:ecosystem::extension/${appId}/${environmentId}/static/${GATE_MODULE_KEY}`;

  const result: DemoSetupResult = {
    done: false,
    step: null,
    target: 'demo_project',
    projectKey: null,
    pagePath: null,
    workOrders: [],
    gates: null,
  };

  let demo: JiraProject | null = null;
  if (await isJiraAdministrator(jira)) {
    demo = await findDemoProject(jira);
    if (!demo && (await createDemoProject(jira, caller.accountId))) {
      return { ...result, step: 'workflow' };
    }
  }
  if (demo) {
    await openDemoProject(deps, jira, caller, demo);
  } else {
    result.target = 'current_project';
  }

  const target: SetupTarget = {
    accountId: caller.accountId,
    projectId: demo ? String(demo.id) : caller.projectId,
    projectKey: demo?.key ?? caller.projectKey ?? 'This project',
  };
  result.projectKey = demo?.key ?? caller.projectKey;
  result.pagePath = result.projectKey
    ? `/jira/software/projects/${result.projectKey}/apps/${appId}/${environmentId}`
    : null;

  const steps: { step: DemoStep; run: () => Promise<boolean> }[] = [
    {
      step: 'network',
      run: async () => {
        const before = await findSiteByProjectId(deps.db, target.projectId);
        const after = unwrap(await deps.seedNetwork(target));
        return before?.version !== after.site?.version;
      },
    },
    ...DEMO_WORK_ORDERS.map((order) => ({
      step: order.step,
      run: () => ensureWorkOrder(deps, jira, target, order, result.workOrders),
    })),
  ];
  if (demo) {
    steps.unshift(
      {
        step: 'workflow',
        run: async () => {
          result.gates = await findDemoGates(jira, extensionKey);
          if (result.gates) {
            return false;
          }
          result.gates = await createDemoWorkflow(jira, extensionKey);
          return true;
        },
      },
      {
        step: 'assign_workflow',
        run: () => assignDemoWorkflow(jira, target.projectId),
      },
    );
  }

  for (const [index, { step, run }] of steps.entries()) {
    if (clock() - startedAt >= SETUP_BUDGET_MS) {
      return { ...result, step };
    }
    const changed = await run();
    const next = steps[index + 1];
    if (changed && next) {
      return { ...result, step: next.step };
    }
  }
  return { ...result, done: true, step: null };
}

/**
 * Jira does not make the person who creates a project through its API an
 * administrator of it, so a lead who is not one yet is added here.
 */
async function addProjectAdministrator(
  jira: JiraRequest,
  projectId: string,
  accountId: string,
): Promise<void> {
  const roles = expectSuccess<Record<string, string>>(
    await jira('GET', route`/rest/api/3/project/${projectId}/role`),
    'read the project roles',
  );
  const roleId = /\/role\/(\d+)$/.exec(roles.Administrators ?? '')?.[1];
  if (!roleId) {
    return;
  }
  const reply = await jira(
    'POST',
    route`/rest/api/3/project/${projectId}/role/${roleId}`,
    { user: [accountId] },
  );
  // Jira answers 400 when the person already has the role.
  if (reply.status !== 400) {
    expectSuccess(reply, `make you an administrator of ${DEMO_PROJECT_NAME}`);
  }
}

/** A project that only shares the demo's name must not be changed. */
async function openDemoProject(
  deps: DemoSetupDeps,
  jira: JiraRequest,
  caller: CallerContext,
  project: JiraProject,
): Promise<void> {
  if (project.projectTypeKey !== 'software' || project.style !== 'classic') {
    throw new SetupStop(
      'VALIDATION_ERROR',
      `The project ${DEMO_PROJECT_NAME} (${project.key}) is not a company-managed software project, so it was left as it is. Rename it, then select Retry to create a new one.`,
    );
  }
  const checkPermissions = deps.checkPermissions ?? fetchJiraPermissionsAsUser;
  const projectId = String(project.id);
  const administers = async () =>
    (await checkPermissions(projectId, caller.accountId)).administerProjects;
  if (await administers()) {
    return;
  }
  if (project.lead?.accountId === caller.accountId) {
    await addProjectAdministrator(jira, projectId, caller.accountId);
    // The new role takes a moment to reach Jira's permission checks.
    for (let attempt = 0; attempt < ROLE_CHECKS; attempt += 1) {
      if (await administers()) {
        return;
      }
      await (deps.wait ?? waitMs)(ROLE_CHECK_PAUSE_MS);
    }
  }
  throw new SetupStop(
    'FORBIDDEN',
    `You do not administer the project ${DEMO_PROJECT_NAME} (${project.key}). Ask its administrator to add you to the Administrators role, then run the setup again.`,
  );
}
