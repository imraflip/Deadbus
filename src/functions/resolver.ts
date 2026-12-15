import Resolver from '@forge/resolver';
import { forgeSqlClient } from '../db/client';
import { ensureSchemaReady } from '../db/migrations';
import { findSiteByProjectId } from '../db/queries';
import { extractCallerContext } from '../services/auth';
import { appendEvent } from '../services/events';
import { planIsolationForCaller } from '../services/plan';
import {
  createBlankSite,
  getSite,
  saveSite,
  seedDemo,
  toggleDevice,
} from '../services/sites';
import { makeErrorRef } from '../shared/errors';
import { err, type Result } from '../shared/result';
import type {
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
    return await fn(callerRes.data);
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

resolver.define('getSite', async (req): Promise<Result<SiteSnapshot>> => {
  return runSiteAction('getSite', req.context, (caller) =>
    getSite({ db: forgeSqlClient }, caller),
  );
});

resolver.define('seedDemo', async (req): Promise<Result<SiteSnapshot>> => {
  return runSiteAction('seedDemo', req.context, (caller) =>
    seedDemo({ db: forgeSqlClient }, caller),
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

resolver.define('planIsolation', async (req): Promise<Result<PlanIsolationResult>> => {
  return runSiteAction('planIsolation', req.context, (caller) =>
    planIsolationForCaller({ db: forgeSqlClient }, caller, req.payload),
  );
});

export const handler = resolver.getDefinitions();
