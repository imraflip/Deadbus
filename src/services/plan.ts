import type { SqlExecutor } from '../db/client';
import {
  findSiteByProjectId,
  listDevicesBySite,
  listLinksBySite,
} from '../db/queries';
import { planIsolation } from '../engine';
import { err, errWithDetail, ok, type Result } from '../shared/result';
import type { CallerContext, PlanIsolationResult } from '../shared/types';
import { resolveCallerRole, type PermissionChecker } from './auth';
import { recordInternalError } from './events';
import {
  listActiveLocksForJobs,
  listJobsBySite,
  openLockedSwitchIds,
} from './siteLocks';

export interface PlanServiceDeps {
  db: SqlExecutor;
  checkPermissions?: PermissionChecker;
}

interface ParsedZone {
  deviceIds: string[];
  linkIds: string[];
}

const NO_SITE_MESSAGE =
  'This project has no Deadbus network yet. Open the Deadbus page to set one up.';

function readIdList(
  value: unknown,
  label: string,
): Result<string[]> {
  if (!Array.isArray(value)) {
    return err('VALIDATION_ERROR', `The ${label} list is missing. Choose the equipment to work on.`);
  }
  const ids: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string' || item.trim().length === 0) {
      return err(
        'VALIDATION_ERROR',
        `The ${label} list has an empty or invalid entry. Choose equipment from the diagram.`,
      );
    }
    ids.push(item.trim());
  }
  return ok(ids);
}

function parseZonePayload(payload: unknown): Result<ParsedZone> {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) {
    return err('VALIDATION_ERROR', 'The work zone is missing. Choose the equipment to work on.');
  }
  const raw = payload as { zoneDeviceIds?: unknown; zoneLinkIds?: unknown };
  const devices = readIdList(raw.zoneDeviceIds, 'work zone equipment');
  if (!devices.ok) {
    return devices;
  }
  let linkIds: string[] = [];
  if (raw.zoneLinkIds !== undefined) {
    const links = readIdList(raw.zoneLinkIds, 'work zone cable');
    if (!links.ok) {
      return links;
    }
    linkIds = links.data;
  }
  return ok({ deviceIds: devices.data, linkIds });
}

/**
 * Plans isolation of a work zone on the caller's stored site. Read-only: it
 * writes nothing. Any role that can browse the project may plan. Locks are
 * never taken from the payload.
 */
export async function planIsolationForCaller(
  deps: PlanServiceDeps,
  caller: CallerContext,
  payload: unknown,
): Promise<Result<PlanIsolationResult>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }

  const parsed = parseZonePayload(payload);
  if (!parsed.ok) {
    return parsed;
  }

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    return err('NOT_FOUND', NO_SITE_MESSAGE);
  }

  const [devices, links, siteJobs] = await Promise.all([
    listDevicesBySite(deps.db, site.id),
    listLinksBySite(deps.db, site.id),
    listJobsBySite(deps.db, site.id),
  ]);

  const { deviceIds, linkIds } = parsed.data;
  if (deviceIds.length + linkIds.length > devices.length + links.length) {
    return err(
      'VALIDATION_ERROR',
      'The work zone lists more items than this site has. Choose equipment from the diagram.',
    );
  }

  const knownDevices = new Set(devices.map((device) => device.id));
  const knownLinks = new Set(links.map((link) => link.id));
  const unknownDevice = deviceIds.find((id) => !knownDevices.has(id));
  if (unknownDevice !== undefined) {
    return err(
      'VALIDATION_ERROR',
      `${unknownDevice} is not on this site's network. Choose equipment from the diagram.`,
    );
  }
  const unknownLink = linkIds.find((id) => !knownLinks.has(id));
  if (unknownLink !== undefined) {
    return err(
      'VALIDATION_ERROR',
      `Cable ${unknownLink} is not on this site's network. Choose a cable from the diagram.`,
    );
  }

  const activeSiteLocks =
    siteJobs.length > 0
      ? await listActiveLocksForJobs(
          deps.db,
          siteJobs.map((job) => job.id),
        )
      : [];
  const preferredCutIds = openLockedSwitchIds(devices, activeSiteLocks);

  const result = planIsolation(
    { devices, links },
    { deviceIds: [...new Set(deviceIds)], linkIds: [...new Set(linkIds)] },
    { lockedDeviceIds: [], preferredCutIds },
  );

  if (result.ok) {
    return ok({ siteId: site.id, siteVersion: site.version, plan: result });
  }

  switch (result.reason) {
    case 'CONTINUOUS_SOURCE_IN_ZONE':
    case 'NO_VALID_CUT':
      return errWithDetail('INFEASIBLE', result.message, {
        reason: result.reason,
        deviceId: result.deviceId,
        ...(result.path ? { path: result.path } : {}),
      });
    case 'EMPTY_ZONE':
    case 'UNKNOWN_ZONE_ITEM':
      return err('VALIDATION_ERROR', result.message);
    case 'SELF_CHECK_FAILED':
    default:
      return recordInternalError(deps.db, {
        siteId: site.id,
        actor: caller.accountId,
        action: 'planIsolation',
        message: result.message,
      });
  }
}
