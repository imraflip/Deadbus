import { randomUUID } from 'node:crypto';
import { asUser, route, type Route } from '@forge/api';
import type { SqlExecutor } from '../db/client';
import {
  DEMO_RESET_EVENT,
  deleteDevicesBySite,
  deleteGroundsByJobs,
  deleteJobsBySite,
  deleteLinksBySite,
  deleteLocksByJobs,
  deleteTestsByJobs,
  findSiteByProjectId,
  insertDevicesIgnore,
  insertLinksIgnore,
  insertSiteIgnore,
  resetSiteRecord,
} from '../db/queries';
import { err, ok, type Result } from '../shared/result';
import type {
  CallerContext,
  DemoWorkOrder,
  IssueCallerContext,
  SiteSnapshot,
} from '../shared/types';
import {
  resolveCallerRole,
  type JiraPermissions,
  type PermissionChecker,
} from './auth';
import { appendEvent, getSiteEvents, recordInternalError } from './events';
import { getJob, setZone, type JobServiceDeps } from './jobs';
import { buildHospitalSeedData, DEMO_PROJECT_NAME } from './seed';
import { listJobsBySite } from './siteLocks';
import { getSite, type SiteServiceDeps } from './sites';

const WORK_ORDER_EVENT = 'demo_work_order_created';
const PLANNED_STATUS = 'Planned';
const SEARCH_PAGE_SIZE = 100;

/** The two work orders the demo starts with, each with its seeded work zone. */
const SEEDED_WORK_ORDERS: readonly { summary: string; zone: string }[] = [
  { summary: 'Bay 3 breaker replacement', zone: 'CB-F3' },
  { summary: 'Theatre UPS service', zone: 'UPS-1' },
];

const NOT_PLANNER_MESSAGE =
  'Only a Planner (project administrator) can reset the demo. Contact a project administrator if you need Planner access.';
const NOT_DEMO_MESSAGE = `Reset demo works only in the ${DEMO_PROJECT_NAME} project. Open ${DEMO_PROJECT_NAME} to reset it.`;

export interface ResetJiraReply {
  status: number;
  body: unknown;
}

export type ResetJiraRequest = (
  method: 'GET' | 'POST' | 'DELETE',
  path: Route,
  body?: unknown,
) => Promise<ResetJiraReply>;

export interface ResetDemoDeps {
  db: SqlExecutor;
  jira?: ResetJiraRequest;
  checkPermissions?: PermissionChecker;
  jobs?: Omit<JobServiceDeps, 'db' | 'now' | 'fetchIssuePermissions'>;
  site?: Omit<SiteServiceDeps, 'db' | 'checkPermissions'>;
  /** Milliseconds since the epoch. */
  clock?: () => number;
  generateId?: () => string;
}

export interface CanResetDemoResult {
  canReset: boolean;
}

export interface ResetDemoResult {
  snapshot: SiteSnapshot;
  workOrders: DemoWorkOrder[];
}

/** Always the caller, never the app: the reset must not do what the caller could not. */
const requestJiraAsUser: ResetJiraRequest = async (method, path, body) => {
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

function isSuccess(reply: ResetJiraReply): boolean {
  return reply.status >= 200 && reply.status < 300;
}

interface JiraProjectBody {
  name?: string;
  issueTypes?: { id: string; name: string; subtask?: boolean }[];
}

interface Access {
  role: 'Planner' | 'Crew' | 'Viewer';
  project: JiraProjectBody | null;
}

/** The caller's role and, for a Planner only, the project as Jira shows it to them. */
async function readAccess(
  deps: ResetDemoDeps,
  caller: CallerContext,
): Promise<Result<Access>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }
  if (roleRes.data !== 'Planner') {
    return ok({ role: roleRes.data, project: null });
  }
  const jira = deps.jira ?? requestJiraAsUser;
  const reply = await jira('GET', route`/rest/api/3/project/${caller.projectId}`);
  if (reply.status === 401 || reply.status === 403 || reply.status === 404) {
    return ok({ role: roleRes.data, project: null });
  }
  if (!isSuccess(reply)) {
    throw new Error(`Jira could not read the project: status ${reply.status}`);
  }
  return ok({ role: roleRes.data, project: (reply.body ?? {}) as JiraProjectBody });
}

function isDemoProject(project: JiraProjectBody | null): boolean {
  return project?.name === DEMO_PROJECT_NAME;
}

/** Whether to offer Reset demo. Other projects get false, never an error. */
export async function canResetDemo(
  deps: ResetDemoDeps,
  caller: CallerContext,
): Promise<Result<CanResetDemoResult>> {
  const access = await readAccess(deps, caller);
  if (!access.ok) {
    return access;
  }
  return ok({
    canReset: access.data.role === 'Planner' && isDemoProject(access.data.project),
  });
}

const PLANNER_PERMISSIONS: JiraPermissions = {
  administerProjects: true,
  editIssues: true,
  browseProjects: true,
};

interface FoundIssue {
  id: string;
  key: string;
  summary: string;
  status: string;
  /** Deadbus created or adopted this work order and logged it. Only these are ever deleted. */
  recorded?: boolean;
}

interface IssueBody {
  id: string;
  key: string;
  fields?: {
    summary?: string;
    status?: { name?: string };
    project?: { id?: string };
  };
}

function toFound(issue: IssueBody): FoundIssue {
  return {
    id: String(issue.id),
    key: String(issue.key),
    summary: issue.fields?.summary ?? '',
    status: issue.fields?.status?.name ?? '',
  };
}

/**
 * The project's seeded work orders, newest first. Work orders Deadbus created
 * itself are read directly too, because the search index lags behind.
 */
async function findSeededIssues(
  jira: ResetJiraRequest,
  caller: CallerContext,
  recordedIds: readonly string[],
): Promise<FoundIssue[]> {
  const summaries = new Set(SEEDED_WORK_ORDERS.map((order) => order.summary));
  const reply = await jira('POST', route`/rest/api/3/search/jql`, {
    jql: `project = ${caller.projectId} ORDER BY created DESC`,
    fields: ['summary', 'status'],
    maxResults: SEARCH_PAGE_SIZE,
  });
  if (!isSuccess(reply)) {
    throw new Error(`Jira could not search work items: status ${reply.status}`);
  }
  const searched = (((reply.body ?? {}) as { issues?: IssueBody[] }).issues ?? []).map(
    toFound,
  );
  const missing: FoundIssue[] = [];
  for (const issueId of recordedIds) {
    if (searched.some((issue) => issue.id === issueId)) {
      continue;
    }
    const direct = await jira(
      'GET',
      route`/rest/api/3/issue/${issueId}?fields=summary,status,project`,
    );
    if (!isSuccess(direct)) {
      continue;
    }
    const body = direct.body as IssueBody;
    if (body.fields?.project?.id === caller.projectId) {
      missing.push(toFound(body));
    }
  }
  // Issues the search has not caught up with are the newest ones.
  const recorded = new Set(recordedIds);
  return [...missing.reverse(), ...searched]
    .filter((issue) => summaries.has(issue.summary))
    .map((issue) => ({ ...issue, recorded: recorded.has(issue.id) }));
}

async function createWorkOrder(
  jira: ResetJiraRequest,
  caller: CallerContext,
  project: JiraProjectBody,
  summary: string,
): Promise<FoundIssue> {
  const types = (project.issueTypes ?? []).filter((type) => !type.subtask);
  const type = types.find((item) => item.name === 'Task') ?? types[0];
  if (!type) {
    throw new Error(`${DEMO_PROJECT_NAME} has no work type for a work order.`);
  }
  const reply = await jira('POST', route`/rest/api/3/issue`, {
    fields: {
      project: { id: caller.projectId },
      issuetype: { id: type.id },
      summary,
    },
  });
  if (!isSuccess(reply)) {
    throw new Error(`Jira could not create the work order: status ${reply.status}`);
  }
  const created = reply.body as { id: string; key: string };
  return {
    id: String(created.id),
    key: String(created.key),
    summary,
    status: PLANNED_STATUS,
  };
}

function unwrap<T>(result: Result<T>): T {
  if (!result.ok) {
    throw new Error(`${result.code}: ${result.message}`);
  }
  return result.data;
}

/**
 * Wipes the Deadbus Demo project's network, work zones, locks, test-for-dead
 * records and grounds, then restores the hospital substation and its two
 * seeded work orders. Only a Planner of Deadbus Demo can run it, and no other
 * project's data is read or changed. The event log is never edited: a
 * `demo_reset` entry marks where the restored demo's history begins.
 */
export async function resetDemo(
  deps: ResetDemoDeps,
  caller: CallerContext,
): Promise<Result<ResetDemoResult>> {
  const access = await readAccess(deps, caller);
  if (!access.ok) {
    return access;
  }
  if (access.data.role !== 'Planner') {
    return err('FORBIDDEN', NOT_PLANNER_MESSAGE);
  }
  const project = access.data.project;
  if (!project || !isDemoProject(project)) {
    return err('FORBIDDEN', NOT_DEMO_MESSAGE);
  }

  const jira = deps.jira ?? requestJiraAsUser;
  const clock = deps.clock ?? Date.now;
  const nextId = deps.generateId ?? randomUUID;
  const seed = buildHospitalSeedData();

  let site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    await insertSiteIgnore(deps.db, {
      id: nextId(),
      projectId: caller.projectId,
      name: seed.name,
      version: 1,
      updatedAt: new Date(clock()).toISOString(),
      updatedBy: caller.accountId,
    });
    site = await findSiteByProjectId(deps.db, caller.projectId);
    if (!site) {
      throw new Error('The demo site is missing after it was created.');
    }
  }
  const siteId = site.id;

  // Work orders recorded since the last reset; read before the new marker hides them.
  const currentLog = await getSiteEvents(deps.db, siteId);
  const recordedIds = currentLog
    .filter((event) => event.kind === WORK_ORDER_EVENT)
    .map((event) => String(event.payload.issueId));

  // Read Jira before changing anything: if Jira does not answer, nothing is reset.
  let issues: FoundIssue[];
  try {
    issues = await findSeededIssues(jira, caller, recordedIds);
  } catch (error: unknown) {
    return recordInternalError(deps.db, {
      siteId,
      actor: caller.accountId,
      action: 'resetDemo',
      message:
        'Jira did not answer, so nothing was reset. Wait a moment, then select Reset demo again.',
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  try {
    return ok(await rebuildDemo(deps, caller, project, siteId, currentLog, issues, jira, clock, nextId, seed));
  } catch (error: unknown) {
    return recordInternalError(deps.db, {
      siteId,
      actor: caller.accountId,
      action: 'resetDemo',
      message:
        'Reset demo stopped part-way because Jira or the database did not answer. Select Reset demo again to finish; it starts over from the beginning.',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
}

/** The writes of a reset, once every read has succeeded. */
async function rebuildDemo(
  deps: ResetDemoDeps,
  caller: CallerContext,
  project: JiraProjectBody,
  siteId: string,
  currentLog: Awaited<ReturnType<typeof getSiteEvents>>,
  issues: FoundIssue[],
  jira: ResetJiraRequest,
  clock: () => number,
  nextId: () => string,
  seed: ReturnType<typeof buildHospitalSeedData>,
): Promise<ResetDemoResult> {
  const jobIds = (await listJobsBySite(deps.db, siteId)).map((job) => job.id);
  const removed = {
    locks: await deleteLocksByJobs(deps.db, jobIds),
    tests: await deleteTestsByJobs(deps.db, jobIds),
    grounds: await deleteGroundsByJobs(deps.db, jobIds),
    jobs: await deleteJobsBySite(deps.db, siteId),
    devices: await deleteDevicesBySite(deps.db, siteId),
    links: await deleteLinksBySite(deps.db, siteId),
  };

  // The marker goes after everything already logged, so no old entry outlives it.
  const newestLogged = currentLog.reduce(
    (latest, event) => Math.max(latest, Date.parse(event.at) || 0),
    0,
  );
  const resetAt = new Date(Math.max(clock(), newestLogged + 1)).toISOString();
  await appendEvent(deps.db, {
    id: nextId(),
    siteId,
    kind: DEMO_RESET_EVENT,
    actor: caller.accountId,
    at: resetAt,
    payload: { projectId: caller.projectId, removed },
  });

  // Every later entry is stamped strictly after the marker.
  let lastStamp = Date.parse(resetAt);
  const stamp = (): string => {
    lastStamp = Math.max(clock(), lastStamp + 1);
    return new Date(lastStamp).toISOString();
  };

  await insertDevicesIgnore(deps.db, siteId, seed.devices);
  await insertLinksIgnore(deps.db, siteId, seed.links);
  const seededAt = stamp();
  await resetSiteRecord(deps.db, siteId, seed.name, seededAt, caller.accountId);
  await appendEvent(deps.db, {
    id: nextId(),
    siteId,
    kind: 'site_seeded',
    actor: caller.accountId,
    at: seededAt,
    payload: {
      template: 'hospital-substation',
      deviceCount: seed.devices.length,
      linkCount: seed.links.length,
    },
  });

  const jobDeps: JobServiceDeps = {
    lookupNames: async () => ({}),
    ...deps.jobs,
    db: deps.db,
    now: stamp,
    fetchIssuePermissions: async () => PLANNER_PERMISSIONS,
  };
  const workOrders: DemoWorkOrder[] = [];
  for (const order of SEEDED_WORK_ORDERS) {
    const matches = issues.filter((issue) => issue.summary === order.summary);
    let issue = matches.find((item) => item.status === PLANNED_STATUS) ?? null;
    if (!issue) {
      // The workflow only moves forward, so a used work order is replaced. Only
      // work orders Deadbus logged are deleted; a person's item with the same title stays.
      for (const used of matches.filter((item) => item.recorded)) {
        await jira('DELETE', route`/rest/api/3/issue/${used.id}`);
      }
      issue = await createWorkOrder(jira, caller, project, order.summary);
    }
    await appendEvent(deps.db, {
      id: nextId(),
      siteId,
      kind: WORK_ORDER_EVENT,
      actor: caller.accountId,
      at: stamp(),
      payload: { summary: order.summary, issueId: issue.id, issueKey: issue.key },
    });

    const issueCaller: IssueCallerContext = {
      ...caller,
      issueId: issue.id,
      issueKey: issue.key,
    };
    const { job } = unwrap(await getJob(jobDeps, issueCaller));
    if (!job) {
      throw new Error('The work order row is missing after the reset.');
    }
    unwrap(
      await setZone(jobDeps, issueCaller, {
        deviceIds: [order.zone],
        version: job.version,
      }),
    );
    workOrders.push({ issueKey: issue.key, summary: order.summary });
  }

  const snapshot = unwrap(
    await getSite(
      { ...deps.site, db: deps.db, checkPermissions: async () => PLANNER_PERMISSIONS },
      caller,
    ),
  );
  return { snapshot, workOrders };
}
