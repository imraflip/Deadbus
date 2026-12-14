import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../db/client';
import {
  findDeviceById,
  findSiteByProjectId,
  insertDevicesIgnore,
  insertLinksIgnore,
  insertSiteIgnore,
  listDevicesBySite,
  listLinksBySite,
  touchSiteVersion,
  updateDeviceStateWithVersion,
  updateSiteMetadata,
} from '../db/queries';
import { isSwitchDeviceType, walkNetwork } from '../engine';
import type { SwitchState } from '../engine/types';
import { err, ok, type Result } from '../shared/result';
import type {
  CallerContext,
  SiteRecord,
  SiteSnapshot,
  ToggleDeviceResult,
  UserRole,
} from '../shared/types';
import {
  requirePlannerRole,
  resolveCallerRole,
  type PermissionChecker,
} from './auth';
import { appendEvent } from './events';
import { buildHospitalSeedData } from './seed';

export interface SiteServiceDeps {
  db: SqlExecutor;
  checkPermissions?: PermissionChecker;
  now?: () => string;
  generateId?: () => string;
}

const CONFLICT_MESSAGE =
  'Someone else saved this a moment ago. Reload to see their changes.';

function getNow(deps: SiteServiceDeps): string {
  return deps.now ? deps.now() : new Date().toISOString();
}

function getNextId(deps: SiteServiceDeps): string {
  return deps.generateId ? deps.generateId() : randomUUID();
}

async function buildSiteSnapshot(
  db: SqlExecutor,
  caller: CallerContext,
  role: UserRole,
  site: SiteRecord | null,
): Promise<SiteSnapshot> {
  if (!site) {
    return {
      site: null,
      devices: [],
      links: [],
      walk: null,
      role,
      accountId: caller.accountId,
      projectId: caller.projectId,
      projectKey: caller.projectKey,
    };
  }

  const [devices, links] = await Promise.all([
    listDevicesBySite(db, site.id),
    listLinksBySite(db, site.id),
  ]);
  const walk = walkNetwork({ devices, links });

  return {
    site,
    devices,
    links,
    walk,
    role,
    accountId: caller.accountId,
    projectId: caller.projectId,
    projectKey: caller.projectKey,
  };
}

export async function getSite(
  deps: SiteServiceDeps,
  caller: CallerContext,
): Promise<Result<SiteSnapshot>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  const snapshot = await buildSiteSnapshot(deps.db, caller, roleRes.data, site);
  return ok(snapshot);
}

export async function createBlankSite(
  deps: SiteServiceDeps,
  caller: CallerContext,
): Promise<Result<SiteSnapshot>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }

  const plannerErr = requirePlannerRole(roleRes.data);
  if (plannerErr) {
    return plannerErr;
  }

  const existing = await findSiteByProjectId(deps.db, caller.projectId);
  if (existing) {
    const snapshot = await buildSiteSnapshot(
      deps.db,
      caller,
      roleRes.data,
      existing,
    );
    return ok(snapshot);
  }

  const now = getNow(deps);
  const siteId = getNextId(deps);
  const siteName = caller.projectKey
    ? `${caller.projectKey} Substation`
    : 'Substation Network';

  const inserted = await insertSiteIgnore(deps.db, {
    id: siteId,
    projectId: caller.projectId,
    name: siteName,
    version: 1,
    updatedAt: now,
    updatedBy: caller.accountId,
  });

  const savedSite = await findSiteByProjectId(deps.db, caller.projectId);
  if (!savedSite) {
    return err('INTERNAL_ERROR', 'Unable to load the created site.');
  }

  if (inserted > 0) {
    await appendEvent(deps.db, {
      id: getNextId(deps),
      siteId: savedSite.id,
      kind: 'site_created_blank',
      actor: caller.accountId,
      at: now,
      payload: {
        projectId: caller.projectId,
        projectKey: caller.projectKey,
        name: savedSite.name,
      },
    });
  }

  const snapshot = await buildSiteSnapshot(
    deps.db,
    caller,
    roleRes.data,
    savedSite,
  );
  return ok(snapshot);
}

export async function seedDemo(
  deps: SiteServiceDeps,
  caller: CallerContext,
): Promise<Result<SiteSnapshot>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }

  const plannerErr = requirePlannerRole(roleRes.data);
  if (plannerErr) {
    return plannerErr;
  }

  const now = getNow(deps);
  const seed = buildHospitalSeedData();

  let site = await findSiteByProjectId(deps.db, caller.projectId);
  if (site) {
    const existingDevices = await listDevicesBySite(deps.db, site.id);
    if (existingDevices.length > 0) {
      const snapshot = await buildSiteSnapshot(
        deps.db,
        caller,
        roleRes.data,
        site,
      );
      return ok(snapshot);
    }

    await updateSiteMetadata(
      deps.db,
      site.id,
      seed.name,
      now,
      caller.accountId,
    );
  } else {
    await insertSiteIgnore(deps.db, {
      id: getNextId(deps),
      projectId: caller.projectId,
      name: seed.name,
      version: 1,
      updatedAt: now,
      updatedBy: caller.accountId,
    });
  }

  site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    return err('INTERNAL_ERROR', 'Unable to initialize the substation site.');
  }

  const insertedDevices = await insertDevicesIgnore(
    deps.db,
    site.id,
    seed.devices,
  );
  const insertedLinks = await insertLinksIgnore(deps.db, site.id, seed.links);

  if (insertedDevices > 0 || insertedLinks > 0) {
    await appendEvent(deps.db, {
      id: getNextId(deps),
      siteId: site.id,
      kind: 'site_seeded',
      actor: caller.accountId,
      at: now,
      payload: {
        template: 'hospital-substation',
        deviceCount: seed.devices.length,
        linkCount: seed.links.length,
      },
    });
  }

  const snapshot = await buildSiteSnapshot(deps.db, caller, roleRes.data, site);
  return ok(snapshot);
}

function isValidSwitchState(value: unknown): value is SwitchState {
  return value === 'open' || value === 'closed';
}

export async function toggleDevice(
  deps: SiteServiceDeps,
  caller: CallerContext,
  rawInput: unknown,
): Promise<Result<ToggleDeviceResult>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }

  const plannerErr = requirePlannerRole(roleRes.data);
  if (plannerErr) {
    return plannerErr;
  }

  const input = (rawInput ?? {}) as Record<string, unknown>;
  const deviceId =
    typeof input.deviceId === 'string' ? input.deviceId.trim() : '';
  const nextState = input.nextState;
  const version = input.version;

  if (deviceId.length === 0) {
    return err('VALIDATION_ERROR', 'A device ID is required.');
  }
  if (!isValidSwitchState(nextState)) {
    return err('VALIDATION_ERROR', 'Device state must be open or closed.');
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return err('VALIDATION_ERROR', 'A valid device version is required.');
  }

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    return err(
      'NOT_FOUND',
      'No substation network exists for this project yet.',
    );
  }

  const device = await findDeviceById(deps.db, site.id, deviceId);
  if (!device) {
    return err('NOT_FOUND', `Device ${deviceId} was not found.`);
  }

  if (!isSwitchDeviceType(device.type)) {
    return err(
      'VALIDATION_ERROR',
      `${device.name} is not a switch and cannot be opened or closed.`,
    );
  }

  const affected = await updateDeviceStateWithVersion(
    deps.db,
    site.id,
    device.id,
    nextState,
    version,
  );
  if (affected === 0) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const now = getNow(deps);
  await touchSiteVersion(deps.db, site.id, now, caller.accountId);

  const [updatedSite, devices, links] = await Promise.all([
    findSiteByProjectId(deps.db, caller.projectId),
    listDevicesBySite(deps.db, site.id),
    listLinksBySite(deps.db, site.id),
  ]);

  const updatedDevice = devices.find((item) => item.id === device.id);
  if (!updatedSite || !updatedDevice) {
    return err('INTERNAL_ERROR', 'Unable to reload updated device state.');
  }

  const walk = walkNetwork({ devices, links });

  await appendEvent(deps.db, {
    id: getNextId(deps),
    siteId: site.id,
    kind: 'device_toggled',
    actor: caller.accountId,
    at: now,
    payload: {
      deviceId: device.id,
      deviceName: device.name,
      previousState: device.state,
      nextState: updatedDevice.state,
      previousVersion: version,
      nextVersion: updatedDevice.version,
    },
  });

  return ok({
    site: updatedSite,
    device: updatedDevice,
    devices,
    links,
    walk,
  });
}
