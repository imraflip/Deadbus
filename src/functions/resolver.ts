import Resolver from '@forge/resolver';
import { forgeSqlClient } from '../db/client';
import { ensureSchemaReady } from '../db/migrations';
import { findSiteByProjectId } from '../db/queries';
import { extractCallerContext } from '../services/auth';
import { listSpacesForCaller } from '../services/confluence';
import { appendEvent, wasInternalErrorLogged } from '../services/events';
import { readIssueStatusAsUser, withGates } from '../services/gate';
import { extractIssueCaller, getJob, getJobEvents, setZone } from '../services/jobs';
import { applyLock, joinCrew, leaveCrew, removeLock } from '../services/locks';
import { planIsolationForCaller } from '../services/plan';
import {
  canResetDemo,
  resetDemo,
  type CanResetDemoResult,
  type ResetDemoResult,
} from '../services/reset';
import { setupDemo } from '../services/seed';
import { generateClearanceSheet, getClearanceSheet } from '../services/sheet';
import {
  createBlankSite,
  getSite,
  removeSiteLock,
  saveSite,
  seedDemo,
  toggleDevice,
} from '../services/sites';
import { applyGround, recordTest, removeGround } from '../services/tests';
import { makeErrorRef } from '../shared/errors';
import { err, ok, type Result } from '../shared/result';
import type {
  ClearanceSheetSnapshot,
  ConfluenceSpacesResult,
  DemoSetupResult,
  GenerateClearanceSheetResult,
  IssueCallerContext,
  JobEventLog,
  JobSnapshot,
  PlanIsolationResult,
  SaveSiteResult,
  SiteSnapshot,
  ToggleDeviceResult,
} from '../shared/types';

const resolver = new Resolver();

async function recordUnexpectedError(
  projectId: string,
  actor: string,
  action: string,
  ref: string,
  error: unknown,
): Promise<void> {
  try {
    let siteId = projectId;
    try {
      const site = await findSiteByProjectId(forgeSqlClient, projectId);
      if (site) {
        siteId = site.id;
      }
    } catch {
      // Fall back to projectId if the site lookup itself fails.
    }
    const detail = error instanceof Error ? error.message : String(error);
    await appendEvent(forgeSqlClient, {
      siteId,
      kind: 'resolver_error',
      actor,
      payload: {
        action,
        ref,
        detail: detail.slice(0, 500),
      },
    });
  } catch {
    // Best-effort error event recording; do not mask the typed error result.
  }
}

async function runSiteAction<T>(
  actionName: string,
  rawContext: unknown,
  fn: (caller: { accountId: string; projectId: string; projectKey: string | null }) => Promise<Result<T>>,
): Promise<Result<T>> {
  const callerRes = extractCallerContext(rawContext);
  if (!callerRes.ok) {
    return callerRes;
  }

  try {
    await ensureSchemaReady();
    const result = await fn(callerRes.data);
    if (!result.ok && result.code === 'INTERNAL_ERROR') {
      const ref = result.ref ?? makeErrorRef();
      if (!wasInternalErrorLogged(result)) {
        await recordUnexpectedError(
          callerRes.data.projectId,
          callerRes.data.accountId,
          actionName,
          ref,
          result.message,
        );
      }
      return result.ref ? result : err('INTERNAL_ERROR', result.message, ref);
    }
    return result;
  } catch (error: unknown) {
    const ref = makeErrorRef();
    await recordUnexpectedError(
      callerRes.data.projectId,
      callerRes.data.accountId,
      actionName,
      ref,
      error,
    );
    return err(
      'INTERNAL_ERROR',
      'Something went wrong while contacting Deadbus. Reload and try again.',
      ref,
    );
  }
}

async function runJobAction<T>(
  actionName: string,
  rawContext: unknown,
  fn: (caller: IssueCallerContext) => Promise<Result<T>>,
): Promise<Result<T>> {
  return runSiteAction(actionName, rawContext, async (caller) => {
    const issueCaller = extractIssueCaller(rawContext, caller);
    return issueCaller.ok ? fn(issueCaller.data) : issueCaller;
  });
}

/** For every action that returns the work order. */
async function runSnapshotAction(
  actionName: string,
  rawContext: unknown,
  fn: (caller: IssueCallerContext) => Promise<Result<JobSnapshot>>,
): Promise<Result<JobSnapshot>> {
  const res = await runJobAction(actionName, rawContext, fn);
  if (!res.ok) {
    return res;
  }
  return ok(withGates(res.data, await readIssueStatusAsUser(res.data.issueId)));
}

resolver.define('getSite', async (req): Promise<Result<SiteSnapshot>> => {
  return runSiteAction('getSite', req.context, (caller) =>
    getSite({ db: forgeSqlClient }, caller),
  );
});

resolver.define('setupDemo', async (req): Promise<Result<DemoSetupResult>> => {
  return runSiteAction('setupDemo', req.context, (caller) =>
    setupDemo(
      {
        db: forgeSqlClient,
        seedNetwork: (target) => seedDemo({ db: forgeSqlClient }, target),
      },
      caller,
    ),
  );
});

resolver.define('canResetDemo', async (req): Promise<Result<CanResetDemoResult>> => {
  return runSiteAction('canResetDemo', req.context, (caller) =>
    canResetDemo({ db: forgeSqlClient }, caller),
  );
});

resolver.define('resetDemo', async (req): Promise<Result<ResetDemoResult>> => {
  return runSiteAction('resetDemo', req.context, (caller) =>
    resetDemo({ db: forgeSqlClient }, caller),
  );
});

resolver.define('createBlankSite', async (req): Promise<Result<SiteSnapshot>> => {
  return runSiteAction('createBlankSite', req.context, (caller) =>
    createBlankSite({ db: forgeSqlClient }, caller),
  );
});

resolver.define('toggleDevice', async (req): Promise<Result<ToggleDeviceResult>> => {
  return runSiteAction('toggleDevice', req.context, (caller) =>
    toggleDevice({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('saveSite', async (req): Promise<Result<SaveSiteResult>> => {
  return runSiteAction('saveSite', req.context, (caller) =>
    saveSite({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('removeSiteLock', async (req): Promise<Result<SiteSnapshot>> => {
  return runSiteAction('removeSiteLock', req.context, (caller) =>
    removeSiteLock({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('planIsolation', async (req): Promise<Result<PlanIsolationResult>> => {
  return runSiteAction('planIsolation', req.context, (caller) =>
    planIsolationForCaller({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('getJob', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('getJob', req.context, (caller) =>
    getJob({ db: forgeSqlClient }, caller),
  );
});

resolver.define('getJobEvents', async (req): Promise<Result<JobEventLog>> => {
  return runJobAction('getJobEvents', req.context, (caller) =>
    getJobEvents({ db: forgeSqlClient }, caller),
  );
});

resolver.define('setZone', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('setZone', req.context, (caller) =>
    setZone({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('joinCrew', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('joinCrew', req.context, (caller) =>
    joinCrew({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('leaveCrew', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('leaveCrew', req.context, (caller) =>
    leaveCrew({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('applyLock', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('applyLock', req.context, (caller) =>
    applyLock({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('removeLock', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('removeLock', req.context, (caller) =>
    removeLock({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('recordTest', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('recordTest', req.context, (caller) =>
    recordTest({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('applyGround', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('applyGround', req.context, (caller) =>
    applyGround({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('removeGround', async (req): Promise<Result<JobSnapshot>> => {
  return runSnapshotAction('removeGround', req.context, (caller) =>
    removeGround({ db: forgeSqlClient }, caller, req.payload),
  );
});

resolver.define('listConfluenceSpaces', async (req): Promise<Result<ConfluenceSpacesResult>> => {
  return runJobAction('listConfluenceSpaces', req.context, (caller) =>
    listSpacesForCaller({}, caller),
  );
});

resolver.define('getClearanceSheet', async (req): Promise<Result<ClearanceSheetSnapshot>> => {
  return runJobAction('getClearanceSheet', req.context, (caller) =>
    getClearanceSheet({ db: forgeSqlClient }, caller),
  );
});

resolver.define('generateClearanceSheet', async (req): Promise<Result<GenerateClearanceSheetResult>> => {
  return runJobAction('generateClearanceSheet', req.context, (caller) =>
    generateClearanceSheet({ db: forgeSqlClient }, caller, req.payload),
  );
});

export const handler = resolver.getDefinitions();
