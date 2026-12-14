import { asUser, route } from '@forge/api';
import { err, ok, type ErrResult, type Result } from '../shared/result';
import type { CallerContext, UserRole } from '../shared/types';

export interface JiraPermissions {
  administerProjects: boolean;
  editIssues: boolean;
  browseProjects: boolean;
}

export type PermissionChecker = (
  projectId: string,
  accountId: string,
) => Promise<JiraPermissions>;

interface RawResolverContext {
  accountId?: unknown;
  extension?: {
    project?: {
      id?: unknown;
      key?: unknown;
    };
  };
}

interface JiraMyPermissionsResponse {
  permissions?: {
    ADMINISTER_PROJECTS?: { havePermission?: boolean };
    EDIT_ISSUES?: { havePermission?: boolean };
    BROWSE_PROJECTS?: { havePermission?: boolean };
  };
}

export function extractCallerContext(
  rawContext: unknown,
): Result<CallerContext> {
  const ctx = (rawContext ?? {}) as RawResolverContext;
  const accountId =
    typeof ctx.accountId === 'string' && ctx.accountId.trim().length > 0
      ? ctx.accountId.trim()
      : null;
  const projectId =
    typeof ctx.extension?.project?.id === 'string' &&
    ctx.extension.project.id.trim().length > 0
      ? ctx.extension.project.id.trim()
      : null;
  const projectKey =
    typeof ctx.extension?.project?.key === 'string' &&
    ctx.extension.project.key.trim().length > 0
      ? ctx.extension.project.key.trim()
      : null;

  if (!accountId || !projectId) {
    return err(
      'FORBIDDEN',
      'Unable to verify your Jira account and project context.',
    );
  }

  return ok({ accountId, projectId, projectKey });
}

export async function fetchJiraPermissionsAsUser(
  projectId: string,
): Promise<JiraPermissions> {
  const response = await asUser().requestJira(
    route`/rest/api/3/mypermissions?projectId=${projectId}&permissions=ADMINISTER_PROJECTS,EDIT_ISSUES,BROWSE_PROJECTS`,
    {
      headers: {
        Accept: 'application/json',
      },
    },
  );

  if (response.status === 401 || response.status === 403 || response.status === 404) {
    return {
      administerProjects: false,
      editIssues: false,
      browseProjects: false,
    };
  }

  if (!response.ok) {
    throw new Error(`Jira permission check failed with status ${response.status}`);
  }

  const body = (await response.json()) as JiraMyPermissionsResponse;
  const perms = body.permissions ?? {};

  return {
    administerProjects: Boolean(perms.ADMINISTER_PROJECTS?.havePermission),
    editIssues: Boolean(perms.EDIT_ISSUES?.havePermission),
    browseProjects: Boolean(perms.BROWSE_PROJECTS?.havePermission),
  };
}

export function mapPermissionsToRole(
  permissions: JiraPermissions,
): UserRole | null {
  if (permissions.administerProjects) {
    return 'Planner';
  }
  if (permissions.editIssues) {
    return 'Crew';
  }
  if (permissions.browseProjects) {
    return 'Viewer';
  }
  return null;
}

export async function resolveCallerRole(
  caller: CallerContext,
  checkPermissions: PermissionChecker = fetchJiraPermissionsAsUser,
): Promise<Result<UserRole>> {
  const permissions = await checkPermissions(caller.projectId, caller.accountId);
  const role = mapPermissionsToRole(permissions);
  if (!role) {
    return err(
      'FORBIDDEN',
      'You do not have permission to view this project in Deadbus.',
    );
  }
  return ok(role);
}

export function requirePlannerRole(role: UserRole): ErrResult | null {
  if (role !== 'Planner') {
    return err(
      'FORBIDDEN',
      'Only a Planner (project administrator) can edit the network or open switches. Contact a project administrator if you need Planner access.',
    );
  }
  return null;
}
