import { asApp, asUser, route } from '@forge/api';
import type { SqlExecutor } from '../db/client';
import {
  findJobByIssue,
  findSiteByProjectId,
  listDevicesBySite,
  listGroundsByJob,
  listLocksByJob,
} from '../db/queries';
import { compareIds } from '../engine';
import {
  buildGateMessage,
  joinNames,
  NO_ACCESS_MESSAGE,
  type GateReason,
  type GateType,
  type GateVerdict,
  type MergedReasons,
} from '../shared/gateMessage';
import { activeGrounds, activeLocks, evaluateJob } from '../shared/readiness';
import type { JobSnapshot } from '../shared/types';
import { readJobStatus, resolvePeople, type NameLookup } from './jobs';
import {
  buildActivePeerJobs,
  collectPeerIssueIds,
  fetchIssueMetaAsApp,
  findJobByIssueId,
  resolveIssueMeta,
  type IssueMetaLookup,
} from './siteLocks';

/** The work order status that says the work is finished. */
export const WORK_COMPLETE_STATUS = 'Work complete';
const USER_LOOKUP_BATCH = 50;

export interface GateIssue {
  projectId: string;
  /** The status the work order is leaving. */
  status: string;
  summary: string | null;
}

/** Returns null when the app may not see the work item. */
export type GateIssueReader = (issueId: string) => Promise<GateIssue | null>;

export interface GateDeps {
  db: SqlExecutor;
  readIssue?: GateIssueReader;
  lookupNames?: NameLookup;
  lookupIssues?: IssueMetaLookup;
}

export interface GateRequest {
  issueId: string;
  gate: GateType;
}

export interface GateOutcome {
  pass: boolean;
  /** Why not, as Jira shows it. Null when the transition may go ahead. */
  message: string | null;
}

/** What a verdict is read from. The panel's snapshot has all of it. */
export type GateFacts = Pick<
  JobSnapshot,
  'devices' | 'job' | 'locks' | 'grounds' | 'readiness' | 'people'
>;

const ACCEPT_JSON = { headers: { Accept: 'application/json' } };

interface JiraIssueBody {
  fields?: {
    project?: { id?: string };
    status?: { name?: string };
    summary?: string;
  };
}

/** A validator may run without a user session, so the app itself reads Jira. */
async function readIssueAsApp(issueId: string): Promise<GateIssue | null> {
  const response = await asApp().requestJira(
    route`/rest/api/3/issue/${issueId}?fields=project,status,summary`,
    ACCEPT_JSON,
  );
  if ([401, 403, 404].includes(response.status)) {
    return null;
  }
  if (!response.ok) {
    throw new Error(`Jira work item read failed with status ${response.status}`);
  }
  const { fields } = (await response.json()) as JiraIssueBody;
  if (!fields?.project?.id || !fields.status?.name) {
    throw new Error('Jira returned the work item without its project or status.');
  }
  return {
    projectId: fields.project.id,
    status: fields.status.name,
    summary: fields.summary?.trim() || null,
  };
}

const lookupNamesAsApp: NameLookup = async (accountIds) => {
  const names: Record<string, string> = {};
  for (let i = 0; i < accountIds.length; i += USER_LOOKUP_BATCH) {
    const batch = accountIds.slice(i, i + USER_LOOKUP_BATCH);
    const query = new URLSearchParams({ maxResults: String(batch.length) });
    for (const accountId of batch) {
      query.append('accountId', accountId);
    }
    const response = await asApp().requestJira(
      route`/rest/api/3/user/bulk?${query}`,
      ACCEPT_JSON,
    );
    if (!response.ok) {
      throw new Error(`Jira user lookup failed with status ${response.status}`);
    }
    const body = (await response.json()) as {
      values?: { accountId?: string; displayName?: string }[];
    };
    for (const { accountId, displayName } of body.values ?? []) {
      if (accountId && displayName) {
        names[accountId] = displayName;
      }
    }
  }
  return names;
};

function verdictOf(gate: GateType, reasons: GateReason[]): GateVerdict {
  return { gate, ready: reasons.length === 0, reasons };
}

const nameIn = ({ devices }: Pick<GateFacts, 'devices'>, id: string) =>
  devices.find((device) => device.id === id)?.name ?? id;

/** The one verdict on "Ready to work". The panel shows it and the gate enforces it. */
export function judgeIsolation(facts: GateFacts): GateVerdict {
  if (facts.devices.length === 0) {
    return verdictOf('isolation', [
      {
        code: 'NO_NETWORK',
        text: 'This project has no Deadbus network. A Planner must set up the network first.',
      },
    ]);
  }
  if (!facts.readiness) {
    return verdictOf('isolation', [
      {
        code: 'NO_ZONE',
        text: 'No work zone is set. A Planner must choose the work zone first.',
      },
    ]);
  }
  return verdictOf(
    'isolation',
    facts.readiness.missing.map(({ code, text }) => ({ code, text })),
  );
}

function mergedIsolation({ job, readiness, people, ...facts }: GateFacts): MergedReasons {
  if (!job?.plan || !readiness) {
    return {};
  }
  const { cutPoints, testPoints } = readiness;
  const planned = new Set(cutPoints.map((point) => point.deviceId));
  const behind = job.crew.filter((member) =>
    cutPoints.some((point) => !point.lockedBy.includes(member.accountId)),
  );
  const strayLocks = new Set(
    activeLocks(facts.locks)
      .map((lock) => lock.deviceId)
      .filter((id) => !planned.has(id)),
  );
  const strayGrounds = new Set(
    activeGrounds(facts.grounds)
      .map((ground) => ground.location)
      .filter((id) => !job.plan!.groundLocations.includes(id)),
  );
  const named = (ids: Iterable<string>) =>
    joinNames([...ids].map((id) => nameIn(facts, id)));
  const notDead = testPoints.filter((point) => point.status === 'not_dead');
  const untested = testPoints.filter(
    (point) => point.status === 'missing' || point.status === 'outdated',
  );

  return {
    CREW_LOCKS: `${joinNames(
      behind.map((member) => people[member.accountId] ?? 'Former user'),
    )} have not locked every cut point.`,
    LOCK_OUTSIDE_PLAN: `${named(strayLocks)} are locked for this work order but are not in the plan. Remove those locks.`,
    GROUND_OUTSIDE_PLAN: `${named(strayGrounds)} are grounded for this work order but are not in the plan. Remove those grounds.`,
    DEAD_TEST: [
      notDead.length > 0
        ? `The last test at ${joinNames(notDead.map((point) => point.name))} was not dead. Find the source and test again.`
        : '',
      untested.length > 0
        ? `Test for dead is still needed at ${joinNames(untested.map((point) => point.name))}.`
        : '',
    ]
      .filter(Boolean)
      .join(' '),
  };
}

function locksByPerson(facts: Pick<GateFacts, 'locks'>): Map<string, string[]> {
  const held = new Map<string, string[]>();
  for (const { accountId, deviceId } of activeLocks(facts.locks)) {
    held.set(accountId, [...(held.get(accountId) ?? []), deviceId]);
  }
  return held;
}

/** The verdict on "Re-energize": the work is done and nothing is left on. */
export function judgeRestore(
  facts: Pick<GateFacts, 'devices' | 'locks' | 'grounds' | 'people'>,
  status: string,
): GateVerdict {
  const reasons: GateReason[] = [];
  if (status.trim().toLowerCase() !== WORK_COMPLETE_STATUS.toLowerCase()) {
    reasons.push({
      code: 'NOT_COMPLETE',
      text: `The work is not marked ${WORK_COMPLETE_STATUS}. The status is ${status}.`,
    });
  }
  const grounded = new Set(activeGrounds(facts.grounds).map((item) => item.location));
  if (grounded.size > 0) {
    reasons.push({
      code: 'GROUNDS_ON',
      text: `Grounds are still on at ${joinNames([...grounded].map((id) => nameIn(facts, id)))}.`,
    });
  }
  for (const [accountId, deviceIds] of locksByPerson(facts)) {
    reasons.push({
      code: 'LOCKS_ON',
      text: `${facts.people[accountId] ?? 'Former user'} still has a lock on ${[...deviceIds].sort(compareIds).join(', ')}.`,
    });
  }
  return verdictOf('restore', reasons);
}

function mergedRestore({ locks, people }: GateFacts): MergedReasons {
  const held = locksByPerson({ locks });
  return {
    LOCKS_ON: `${joinNames(
      [...held.keys()].map((id) => people[id] ?? 'Former user'),
    )} still have locks on ${[...new Set([...held.values()].flat())]
      .sort(compareIds)
      .join(', ')}.`,
  };
}

/** Adds the gate's own verdict to what the panel gets. */
export function withIsolationGate(snapshot: JobSnapshot): JobSnapshot {
  return { ...snapshot, isolationGate: judgeIsolation(snapshot) };
}

/**
 * Adds both gates' verdicts and the Jira status, so the panel can guide each
 * stage of the workflow. The restore verdict is judged as if the work were
 * marked Work complete: the panel shows what still stands in the way.
 */
export function withGates(snapshot: JobSnapshot, issueStatus: string | null): JobSnapshot {
  return {
    ...withIsolationGate(snapshot),
    restoreGate: judgeRestore(snapshot, WORK_COMPLETE_STATUS),
    issueStatus,
  };
}

/** The work item's status as the caller sees it, or null when Jira cannot say. */
export async function readIssueStatusAsUser(issueId: string): Promise<string | null> {
  try {
    const response = await asUser().requestJira(
      route`/rest/api/3/issue/${issueId}?fields=status`,
      ACCEPT_JSON,
    );
    if (!response.ok) {
      return null;
    }
    const { fields } = (await response.json()) as JiraIssueBody;
    return fields?.status?.name?.trim() || null;
  } catch {
    // The panel still works without the status; it guides from the isolation side.
    return null;
  }
}

/** Reads the stored records now and reruns the checks. Nothing from a browser is used. */
async function loadFacts(
  deps: GateDeps,
  issueId: string,
  projectId: string,
  gate: GateType,
): Promise<GateFacts> {
  const nothing: GateFacts = {
    devices: [],
    job: null,
    locks: [],
    grounds: [],
    readiness: null,
    people: {},
  };
  const site = await findSiteByProjectId(deps.db, projectId);
  const job = site ? await findJobByIssue(deps.db, site.id, issueId) : null;

  // If a work item with active locks or grounds was moved to another project,
  // still find its job row by issue_id so the restore gate blocks re-energize.
  if (!job && gate === 'restore') {
    const movedJob = await findJobByIssueId(deps.db, issueId);
    if (movedJob) {
      const [devices, locks, grounds] = await Promise.all([
        listDevicesBySite(deps.db, movedJob.siteId),
        listLocksByJob(deps.db, movedJob.id),
        listGroundsByJob(deps.db, movedJob.id),
      ]);
      const accountIds = activeLocks(locks).map((lock) => lock.accountId);
      const people =
        accountIds.length > 0
          ? await resolvePeople(accountIds, deps.lookupNames ?? lookupNamesAsApp)
          : {};
      return {
        devices,
        job: movedJob,
        locks,
        grounds,
        readiness: null,
        people,
      };
    }
  }

  if (!site) {
    return nothing;
  }
  if (!job) {
    return { ...nothing, devices: await listDevicesBySite(deps.db, site.id) };
  }
  const { state, status } = await readJobStatus(deps.db, site, job);
  const accountIds = [
    ...job.crew.map((member) => member.accountId),
    ...activeLocks(state.locks).map((lock) => lock.accountId),
  ];
  const peerIssueIds = collectPeerIssueIds(
    state.otherJobs,
    state.otherActiveLocks,
    state.otherActiveGrounds,
  );
  const [people, peerIssueMeta] = await Promise.all([
    accountIds.length > 0
      ? resolvePeople(accountIds, deps.lookupNames ?? lookupNamesAsApp)
      : Promise.resolve<Record<string, string>>({}),
    peerIssueIds.length > 0
      ? resolveIssueMeta(peerIssueIds, deps.lookupIssues ?? fetchIssueMetaAsApp)
      : Promise.resolve({}),
  ]);
  const peerJobs = buildActivePeerJobs(
    state.otherJobs,
    state.otherActiveLocks,
    state.otherActiveGrounds,
    peerIssueMeta,
  );
  return {
    ...state,
    job,
    people,
    // Evaluated again with the names and peer jobs, which the reasons and partial restore quote.
    readiness:
      status && job.zone && job.plan
        ? evaluateJob({
            ...state,
            zone: job.zone,
            plan: job.plan,
            planCurrent: status.readiness.planCurrent,
            crew: job.crew,
            people,
            peerJobs,
          }).readiness
        : null,
  };
}

export async function checkGate(
  deps: GateDeps,
  { issueId, gate }: GateRequest,
): Promise<GateOutcome> {
  const issue = await (deps.readIssue ?? readIssueAsApp)(issueId);
  if (!issue) {
    return { pass: false, message: NO_ACCESS_MESSAGE };
  }
  const facts = await loadFacts(deps, issueId, issue.projectId, gate);
  const verdict =
    gate === 'isolation' ? judgeIsolation(facts) : judgeRestore(facts, issue.status);
  if (verdict.ready) {
    return { pass: true, message: null };
  }
  const merged = gate === 'isolation' ? mergedIsolation(facts) : mergedRestore(facts);
  return { pass: false, message: buildGateMessage(issue.summary, verdict, merged) };
}
