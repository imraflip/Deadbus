import { asUser, route } from '@forge/api';
import { forgeSqlClient, type SqlExecutor } from '../db/client';
import { ensureSchemaReady } from '../db/migrations';
import type { EnergyState, PlanStep, PlanStepKind } from '../engine';
import type { JiraPermissions } from '../services/auth';
import { appendEvent } from '../services/events';
import { judgeIsolation } from '../services/gate';
import {
  fetchIssuePermissionsAsUser,
  findLivePathsForJob,
  FORMER_USER_NAME,
  getJobReadOnly,
  type IssuePermissionFetcher,
  type NameLookup,
} from '../services/jobs';
import type { IssueMetaLookup } from '../services/siteLocks';
import { makeErrorRef } from '../shared/errors';
import type { GateReason } from '../shared/gateMessage';
import { notDeadStop, type LiveReason, type StepState } from '../shared/readiness';
import type { IssueCallerContext, JobSnapshot } from '../shared/types';

export const FORMAL_RECORD_NOTE =
  'The workflow gate and clearance sheet remain the formal record for this work order.';

const ISSUE_KEY_PATTERN = /^[A-Z][A-Z0-9_]*-\d+$/;
const ACCEPT_JSON = { headers: { Accept: 'application/json' } };

export interface ActionPayload {
  issueKey?: unknown;
  inputs?: {
    issueKey?: unknown;
  };
  context?: {
    issueKey?: unknown;
    cloudId?: unknown;
    moduleKey?: unknown;
    jira?: {
      issueKey?: unknown;
    };
  };
}

export interface ActionContext {
  accountId?: unknown;
  installContext?: unknown;
  principal?: {
    accountId?: unknown;
  };
}

export interface ActionErrorResponse {
  ok: false;
  code: 'MISSING_ISSUE_KEY' | 'INVALID_ISSUE_KEY' | 'NO_ACCESS' | 'INTERNAL_ERROR';
  message: string;
  summary: string;
  ref?: string;
}

export interface NamedDeviceRef {
  deviceId: string;
  name: string;
}

export interface NamedCrewRef {
  name: string;
}

export interface IsDeadSuccessResponse {
  ok: true;
  issueKey: string;
  issueTitle: string | null;
  pass: boolean;
  status: EnergyState | null;
  planCurrent: boolean;
  zone: NamedDeviceRef[];
  reasons: GateReason[];
  nextStep: string;
  crew: NamedCrewRef[];
  formalRecordNote: string;
  summary: string;
}

export type IsDeadResponse = IsDeadSuccessResponse | ActionErrorResponse;

export interface ActionLivePathItem {
  targetId: string;
  targetName: string;
  kind: LiveReason['kind'];
  sourceId: string;
  sourceName: string;
  deviceIds: string[];
  deviceNames: string[];
  pathSummary: string;
  cutPointId: string | null;
  cutPointName: string | null;
  text: string;
}

export interface WhyLiveSuccessResponse {
  ok: true;
  issueKey: string;
  issueTitle: string | null;
  hasNetwork: boolean;
  hasZone: boolean;
  status: EnergyState | null;
  planCurrent: boolean;
  live: boolean;
  primaryReason: LiveReason | null;
  paths: ActionLivePathItem[];
  notDeadStop: string | null;
  nextStep: string;
  summary: string;
}

export type WhyLiveResponse = WhyLiveSuccessResponse | ActionErrorResponse;

export interface ActionCutPoint {
  deviceId: string;
  name: string;
  state: EnergyState;
  open: boolean;
  lockedBy: string[];
}

export interface ActionSwitchingStep {
  index: number;
  kind: PlanStepKind;
  deviceIds: string[];
  text: string;
  offLoad?: boolean;
  state: StepState;
  label: string;
  energy: EnergyState | null;
}

export interface PlanSuccessResponse {
  ok: true;
  issueKey: string;
  issueTitle: string | null;
  hasNetwork: boolean;
  hasZone: boolean;
  status: EnergyState | null;
  planCurrent: boolean;
  zone: NamedDeviceRef[];
  cutPoints: ActionCutPoint[];
  switchingSteps: ActionSwitchingStep[];
  restoreSteps: PlanStep[];
  dischargeDeviceIds: string[];
  groundLocations: NamedDeviceRef[];
  nextStep: string;
  summary: string;
}

export type PlanResponse = PlanSuccessResponse | ActionErrorResponse;

export interface ActionIssueInfo {
  issueId: string;
  issueKey: string;
  projectId: string;
  projectKey: string;
  title: string | null;
}

/** Returns null when the calling user cannot see the work item (401/403/404). */
export type UserIssueReader = (issueKey: string) => Promise<ActionIssueInfo | null>;

export interface ActionDeps {
  db: SqlExecutor;
  ensureReady?: () => Promise<void>;
  readIssueAsUser?: UserIssueReader;
  fetchIssuePermissions?: IssuePermissionFetcher;
  lookupNames?: NameLookup;
  lookupIssues?: IssueMetaLookup;
}

interface JiraIssueResponse {
  id?: unknown;
  key?: unknown;
  fields?: {
    project?: {
      id?: unknown;
      key?: unknown;
    };
    summary?: unknown;
  };
}

function readTrimmed(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function projectKeyFromIssueKey(issueKey: string): string {
  const dash = issueKey.indexOf('-');
  return dash > 0 ? issueKey.slice(0, dash) : issueKey;
}

export function extractActionIssueKey(payload: ActionPayload | undefined): string | null {
  const raw =
    readTrimmed(payload?.issueKey) ??
    readTrimmed(payload?.inputs?.issueKey) ??
    readTrimmed(payload?.context?.jira?.issueKey) ??
    readTrimmed(payload?.context?.issueKey);
  return raw ? raw.toUpperCase() : null;
}

export function extractActionAccountId(context: ActionContext | undefined): string {
  return (
    readTrimmed(context?.principal?.accountId) ??
    readTrimmed(context?.accountId) ??
    ''
  );
}

function missingIssueKeyResponse(): ActionErrorResponse {
  const message =
    'Which work order should I check? Provide a Jira issue key such as DEADBUS-1.';
  return {
    ok: false,
    code: 'MISSING_ISSUE_KEY',
    message,
    summary: message,
  };
}

function invalidIssueKeyResponse(): ActionErrorResponse {
  const message = 'Provide a valid Jira issue key such as DEADBUS-1.';
  return {
    ok: false,
    code: 'INVALID_ISSUE_KEY',
    message,
    summary: message,
  };
}

export function noAccessResponse(projectKey: string): ActionErrorResponse {
  const message = `You don't have access to this work order. Ask a project administrator for Browse projects permission on ${projectKey}.`;
  return {
    ok: false,
    code: 'NO_ACCESS',
    message,
    summary: message,
  };
}

function internalErrorResponse(ref: string): ActionErrorResponse {
  const message = `Deadbus could not check this work order right now. Reference: ${ref}. Try again or open the Deadbus panel on the work order.`;
  return {
    ok: false,
    code: 'INTERNAL_ERROR',
    ref,
    message,
    summary: message,
  };
}

/** Reads issue metadata strictly as the calling user, never as the app. */
export async function fetchIssueAsUser(
  issueKey: string,
): Promise<ActionIssueInfo | null> {
  const response = await asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}?fields=project,summary,status`,
    ACCEPT_JSON,
  );
  if (response.status === 401 || response.status === 403 || response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Jira issue lookup failed with status ${response.status}`);
  }
  const body = (await response.json()) as JiraIssueResponse;
  const issueId = readTrimmed(body.id);
  const projectId = readTrimmed(body.fields?.project?.id);
  if (!issueId || !projectId) {
    throw new Error('Jira returned the work item without its id or project.');
  }
  const resolvedKey = (readTrimmed(body.key) ?? issueKey).toUpperCase();
  const projectKey =
    readTrimmed(body.fields?.project?.key)?.toUpperCase() ??
    projectKeyFromIssueKey(resolvedKey);
  return {
    issueId,
    issueKey: resolvedKey,
    projectId,
    projectKey,
    title: readTrimmed(body.fields?.summary),
  };
}

interface AuthorizedJob {
  issue: ActionIssueInfo;
  snapshot: JobSnapshot;
}

type LoadActionJobResult =
  | { ok: true; data: AuthorizedJob }
  | { ok: false; response: ActionErrorResponse };

async function loadAuthorizedJob(
  deps: ActionDeps,
  payload: ActionPayload | undefined,
  context: ActionContext | undefined,
): Promise<LoadActionJobResult> {
  const issueKey = extractActionIssueKey(payload);
  if (!issueKey) {
    return { ok: false, response: missingIssueKeyResponse() };
  }
  if (!ISSUE_KEY_PATTERN.test(issueKey)) {
    return { ok: false, response: invalidIssueKeyResponse() };
  }

  const readIssue = deps.readIssueAsUser ?? fetchIssueAsUser;
  const issue = await readIssue(issueKey);
  if (!issue) {
    return {
      ok: false,
      response: noAccessResponse(projectKeyFromIssueKey(issueKey)),
    };
  }

  const accountId = extractActionAccountId(context);
  const fetchPermissions = deps.fetchIssuePermissions ?? fetchIssuePermissionsAsUser;
  const permissions: JiraPermissions = await fetchPermissions(
    issue.issueId,
    accountId,
  );
  if (!permissions.browseProjects) {
    return { ok: false, response: noAccessResponse(issue.projectKey) };
  }

  if (deps.ensureReady) {
    await deps.ensureReady();
  }

  const caller: IssueCallerContext = {
    accountId,
    projectId: issue.projectId,
    projectKey: issue.projectKey,
    issueId: issue.issueId,
    issueKey: issue.issueKey,
  };
  const snapshotRes = await getJobReadOnly(
    {
      db: deps.db,
      fetchIssuePermissions: async () => permissions,
      lookupNames: deps.lookupNames,
      lookupIssues: deps.lookupIssues,
    },
    caller,
  );
  if (!snapshotRes.ok) {
    return { ok: false, response: noAccessResponse(issue.projectKey) };
  }
  return { ok: true, data: { issue, snapshot: snapshotRes.data } };
}

async function recordActionError(
  db: SqlExecutor,
  actionKey: string,
  payload: ActionPayload | undefined,
  context: ActionContext | undefined,
  ref: string,
  error: unknown,
): Promise<void> {
  const issueKey = extractActionIssueKey(payload) ?? 'unknown';
  const actor = extractActionAccountId(context) || 'unknown';
  const detail = error instanceof Error ? error.message : String(error);
  try {
    await appendEvent(db, {
      siteId: `action-${issueKey}`,
      kind: 'action_error',
      actor,
      payload: {
        ref,
        actionKey,
        issueKey,
        detail: detail.slice(0, 500),
      },
    });
  } catch {
    // Keep the error response even when the log write fails.
  }
}

function workOrderLabel(issueKey: string, issueTitle: string | null): string {
  return issueTitle ? `${issueKey} (${issueTitle})` : issueKey;
}

function fallbackNextStep(snapshot: JobSnapshot): string {
  if (snapshot.readiness) {
    return snapshot.readiness.nextStep;
  }
  if (snapshot.devices.length === 0) {
    return 'Open Deadbus from the project header to set up the network.';
  }
  return 'Open the Deadbus panel on this work order and choose the work zone.';
}

export async function runIsDead(
  deps: ActionDeps,
  payload: ActionPayload | undefined,
  context: ActionContext | undefined,
): Promise<IsDeadResponse> {
  try {
    const loaded = await loadAuthorizedJob(deps, payload, context);
    if (!loaded.ok) {
      return loaded.response;
    }
    const { issue, snapshot } = loaded.data;
    const verdict = judgeIsolation(snapshot);
    const nameOf = (id: string) =>
      snapshot.devices.find((device) => device.id === id)?.name ?? id;
    const zone: NamedDeviceRef[] = (snapshot.job?.zone?.deviceIds ?? []).map(
      (deviceId) => ({ deviceId, name: nameOf(deviceId) }),
    );
    const crew: NamedCrewRef[] = (snapshot.job?.crew ?? []).map((member) => ({
      name: snapshot.people[member.accountId] ?? FORMER_USER_NAME,
    }));
    const nextStep = fallbackNextStep(snapshot);
    const label = workOrderLabel(issue.issueKey, issue.title);
    const zoneText = zone.map((item) => item.name).join(', ');
    const summary = verdict.ready
      ? `${label} is proven dead and meets every Deadbus isolation gate requirement${zoneText ? ` for ${zoneText}` : ''}. Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`
      : `${label} is not safe to start yet. ${verdict.reasons.map((reason) => reason.text).join(' ')} Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;

    return {
      ok: true,
      issueKey: issue.issueKey,
      issueTitle: issue.title,
      pass: verdict.ready,
      status: snapshot.readiness?.status ?? null,
      planCurrent: snapshot.readiness?.planCurrent ?? false,
      zone,
      reasons: verdict.reasons,
      nextStep,
      crew,
      formalRecordNote: FORMAL_RECORD_NOTE,
      summary,
    };
  } catch (error: unknown) {
    const ref = makeErrorRef();
    await recordActionError(deps.db, 'deadbus-is-dead', payload, context, ref, error);
    return internalErrorResponse(ref);
  }
}

export async function isDead(
  payload: ActionPayload = {},
  context: ActionContext = {},
): Promise<IsDeadResponse> {
  return runIsDead(
    {
      db: forgeSqlClient,
      ensureReady: ensureSchemaReady,
    },
    payload,
    context,
  );
}

export async function runWhyLive(
  deps: ActionDeps,
  payload: ActionPayload | undefined,
  context: ActionContext | undefined,
): Promise<WhyLiveResponse> {
  try {
    const loaded = await loadAuthorizedJob(deps, payload, context);
    if (!loaded.ok) {
      return loaded.response;
    }
    const { issue, snapshot } = loaded.data;
    const hasNetwork = snapshot.devices.length > 0;
    const hasZone =
      snapshot.readiness !== null &&
      snapshot.job?.zone !== null &&
      snapshot.job?.zone !== undefined &&
      snapshot.job?.plan !== null &&
      snapshot.job?.plan !== undefined;
    const status = snapshot.readiness?.status ?? null;
    const planCurrent = snapshot.readiness?.planCurrent ?? false;
    const primaryReason = snapshot.readiness?.live ?? null;
    const nameOf = (id: string) =>
      snapshot.devices.find((device) => device.id === id)?.name ?? id;

    const liveReasons = hasZone ? findLivePathsForJob(snapshot) : [];
    const paths: ActionLivePathItem[] = liveReasons.map((reason) => ({
      targetId: reason.path.targetId,
      targetName: nameOf(reason.path.targetId),
      kind: reason.kind,
      sourceId: reason.path.sourceId,
      sourceName: nameOf(reason.path.sourceId),
      deviceIds: [...reason.path.deviceIds],
      deviceNames: [...reason.path.deviceNames],
      pathSummary: reason.path.summary,
      cutPointId: reason.cutPointId,
      cutPointName: reason.cutPointId ? nameOf(reason.cutPointId) : null,
      text: reason.text,
    }));
    const live = paths.length > 0;
    const stop = snapshot.readiness
      ? notDeadStop(snapshot.readiness.testPoints)
      : null;
    const nextStep = fallbackNextStep(snapshot);
    const label = workOrderLabel(issue.issueKey, issue.title);

    let summary: string;
    if (!hasNetwork) {
      summary = `${label} has no Deadbus network yet. Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    } else if (!hasZone) {
      summary = `${label} has no work zone set yet. Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    } else if (paths.length > 0) {
      const details = paths
        .map((item) => {
          if (item.kind === 'stored') {
            return item.text;
          }
          const cutNote = item.cutPointName
            ? ` Cut point: ${item.cutPointName}.`
            : '';
          return `${item.text} Path: ${item.pathSummary}.${cutNote}`;
        })
        .join(' ');
      const stopNote = stop ? ` ${stop}` : '';
      summary = `${label}: ${details}${stopNote} Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    } else if (status === 'PROVEN_DEAD') {
      summary = `${label} has no live feed into the work zone and is proven dead. Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    } else {
      const stopNote = stop ? ` ${stop}` : '';
      summary = `${label} has no live feed reaching the work zone right now, but it is not proven dead yet.${stopNote} Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    }

    return {
      ok: true,
      issueKey: issue.issueKey,
      issueTitle: issue.title,
      hasNetwork,
      hasZone,
      status,
      planCurrent,
      live,
      primaryReason,
      paths,
      notDeadStop: stop,
      nextStep,
      summary,
    };
  } catch (error: unknown) {
    const ref = makeErrorRef();
    await recordActionError(deps.db, 'deadbus-why-live', payload, context, ref, error);
    return internalErrorResponse(ref);
  }
}

export async function whyLive(
  payload: ActionPayload = {},
  context: ActionContext = {},
): Promise<WhyLiveResponse> {
  return runWhyLive(
    {
      db: forgeSqlClient,
      ensureReady: ensureSchemaReady,
    },
    payload,
    context,
  );
}

export async function runPlan(
  deps: ActionDeps,
  payload: ActionPayload | undefined,
  context: ActionContext | undefined,
): Promise<PlanResponse> {
  try {
    const loaded = await loadAuthorizedJob(deps, payload, context);
    if (!loaded.ok) {
      return loaded.response;
    }
    const { issue, snapshot } = loaded.data;
    const hasNetwork = snapshot.devices.length > 0;
    const jobPlan = snapshot.job?.plan ?? null;
    const jobZone = snapshot.job?.zone ?? null;
    const hasZone = snapshot.readiness !== null && jobPlan !== null && jobZone !== null;
    const status = snapshot.readiness?.status ?? null;
    const planCurrent = snapshot.readiness?.planCurrent ?? false;
    const nameOf = (id: string) =>
      snapshot.devices.find((device) => device.id === id)?.name ?? id;

    const zone: NamedDeviceRef[] = (jobZone?.deviceIds ?? []).map((deviceId) => ({
      deviceId,
      name: nameOf(deviceId),
    }));
    const cutPoints: ActionCutPoint[] = (snapshot.readiness?.cutPoints ?? []).map(
      (point) => ({
        deviceId: point.deviceId,
        name: point.name,
        state: point.state,
        open: point.open,
        lockedBy: point.lockedBy.map(
          (accountId) => snapshot.people[accountId] ?? FORMER_USER_NAME,
        ),
      }),
    );

    const progressByIndex = new Map(
      (snapshot.readiness?.steps ?? []).map((step) => [step.index, step]),
    );
    const switchingSteps: ActionSwitchingStep[] = (jobPlan?.switchingSteps ?? []).map(
      (step) => {
        const progress = progressByIndex.get(step.index);
        return {
          index: step.index,
          kind: step.kind,
          deviceIds: [...step.deviceIds],
          text: step.text,
          ...(step.offLoad !== undefined ? { offLoad: step.offLoad } : {}),
          state: progress?.state ?? 'todo',
          label: progress?.label ?? 'Not done',
          energy: progress?.energy ?? null,
        };
      },
    );
    const restoreSteps: PlanStep[] = (
      snapshot.readiness?.restoreSteps ??
      jobPlan?.restoreSteps ??
      []
    ).map((step) => ({
      ...step,
      deviceIds: [...step.deviceIds],
      ...(step.heldBy && step.heldBy.length > 0 ? { heldBy: [...step.heldBy] } : {}),
    }));
    const dischargeDeviceIds = [...(jobPlan?.dischargeDeviceIds ?? [])];
    const groundLocations: NamedDeviceRef[] = (jobPlan?.groundLocations ?? []).map(
      (deviceId) => ({
        deviceId,
        name: nameOf(deviceId),
      }),
    );

    const nextStep = fallbackNextStep(snapshot);
    const label = workOrderLabel(issue.issueKey, issue.title);

    let summary: string;
    if (!hasNetwork) {
      summary = `${label} has no Deadbus network yet. Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    } else if (!hasZone) {
      summary = `${label} has no work zone or isolation plan yet. Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    } else {
      const zoneNames = zone.map((item) => item.name).join(', ');
      const staleNote = planCurrent
        ? ''
        : ' The network changed after this plan was made; a Planner must save the work zone again.';
      const cutText =
        cutPoints.length > 0
          ? `Cut points (${cutPoints.length}): ${cutPoints
              .map((point) => {
                const lockNote =
                  point.lockedBy.length > 0
                    ? `locked by ${point.lockedBy.join(', ')}`
                    : point.state === 'LOCKED'
                      ? 'locked by another work order'
                      : point.open
                        ? 'open, not locked'
                        : 'closed, not locked';
                return `${point.name} (${lockNote})`;
              })
              .join('; ')}.`
          : 'No cut points are required.';
      const dischargeNote =
        dischargeDeviceIds.length > 0
          ? ` Stored energy discharge required on ${dischargeDeviceIds.map(nameOf).join(', ')}.`
          : '';
      const groundNote =
        groundLocations.length > 0
          ? ` Ground locations: ${groundLocations.map((item) => item.name).join(', ')}.`
          : '';
      const heldSteps = restoreSteps.filter((step) => step.kind === 'hold_open');
      const heldNote =
        heldSteps.length > 0
          ? ` Partial restore holds open: ${heldSteps.map((step) => step.text).join('; ')}.`
          : '';
      const stepsNote = ` Switching order has ${switchingSteps.length} steps and restore order has ${restoreSteps.length} steps.${heldNote}`;
      summary = `${label} plan for ${zoneNames}.${staleNote} ${cutText}${dischargeNote}${groundNote}${stepsNote} Next step: ${nextStep} ${FORMAL_RECORD_NOTE}`;
    }

    return {
      ok: true,
      issueKey: issue.issueKey,
      issueTitle: issue.title,
      hasNetwork,
      hasZone,
      status,
      planCurrent,
      zone,
      cutPoints,
      switchingSteps,
      restoreSteps,
      dischargeDeviceIds,
      groundLocations,
      nextStep,
      summary,
    };
  } catch (error: unknown) {
    const ref = makeErrorRef();
    await recordActionError(deps.db, 'deadbus-plan', payload, context, ref, error);
    return internalErrorResponse(ref);
  }
}

export async function plan(
  payload: ActionPayload = {},
  context: ActionContext = {},
): Promise<PlanResponse> {
  return runPlan(
    {
      db: forgeSqlClient,
      ensureReady: ensureSchemaReady,
    },
    payload,
    context,
  );
}
