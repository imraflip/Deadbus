import {
  insertDevicesIgnore,
  insertLinksIgnore,
  insertSiteIgnore,
} from '../../src/db/queries';
import type { JiraPermissions } from '../../src/services/auth';
import type { JobServiceDeps } from '../../src/services/jobs';
import { buildHospitalSeedData } from '../../src/services/seed';
import type { IssueCallerContext } from '../../src/shared/types';
import { FakeSql } from './fakeSql';

const PERMISSIONS: Record<string, JiraPermissions> = {
  'acc-planner': { administerProjects: true, editIssues: true, browseProjects: true },
  'acc-crew': { administerProjects: false, editIssues: true, browseProjects: true },
  'acc-ben': { administerProjects: false, editIssues: true, browseProjects: true },
  'acc-viewer': { administerProjects: false, editIssues: false, browseProjects: true },
};
const NO_ACCESS: JiraPermissions = {
  administerProjects: false,
  editIssues: false,
  browseProjects: false,
};
export const NAMES: Record<string, string> = {
  'acc-planner': 'Pat Lee',
  'acc-crew': 'Ana Silva',
  'acc-ben': 'Ben Sato',
  'acc-viewer': 'Vic Roe',
};

export function caller(accountId: string, issueId = '10001'): IssueCallerContext {
  return {
    accountId,
    projectId: 'proj-1',
    projectKey: 'PLAT',
    issueId,
    issueKey: 'PLAT-1',
  };
}

/** A seeded hospital site with one Planner, two Crew members and one Viewer. */
export async function setup({ withSite = true } = {}) {
  const db = new FakeSql();
  if (withSite) {
    const seed = buildHospitalSeedData();
    await insertSiteIgnore(db, {
      id: 'site-1',
      projectId: 'proj-1',
      name: 'Hospital Substation',
      version: 1,
      updatedAt: '2026-12-15T00:00:00.000Z',
      updatedBy: 'acc-planner',
    });
    await insertDevicesIgnore(db, 'site-1', seed.devices);
    await insertLinksIgnore(db, 'site-1', seed.links);
  }
  db.history.length = 0;
  let nextId = 0;
  const checkedIssues: string[] = [];
  const deps: JobServiceDeps = {
    db,
    fetchIssuePermissions: async (issueId, accountId) => {
      checkedIssues.push(issueId);
      return PERMISSIONS[accountId] ?? NO_ACCESS;
    },
    lookupNames: async () => NAMES,
    generateId: () => `job-${++nextId}`,
    now: () => '2026-12-15T02:00:00.000Z',
  };
  return { db, deps, checkedIssues };
}
