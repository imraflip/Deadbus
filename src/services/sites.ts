import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../db/client';
import {
  deleteDevicesBySite,
  deleteLinksBySite,
  findDeviceById,
  findSiteByProjectId,
  insertDevicesIgnore,
  insertLinksIgnore,
  insertSiteIgnore,
  listDevicesBySite,
  listLinksBySite,
  touchSiteVersion,
  updateDeviceStateWithVersion,
  updateSiteWithVersion,
} from '../db/queries';
import { DEVICE_TYPES, isSwitchDeviceType, walkNetwork } from '../engine';
import type { DeviceType, SwitchState } from '../engine/types';
import { err, ok, type Result } from '../shared/result';
import type {
  CallerContext,
  SaveSiteDeviceInput,
  SaveSiteLinkInput,
  SaveSiteResult,
  SaveSiteSource,
  SiteDevice,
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

    const updated = await updateSiteWithVersion(
      deps.db,
      site.id,
      seed.name,
      now,
      caller.accountId,
      site.version,
    );
    if (updated === 0) {
      return err('CONFLICT', CONFLICT_MESSAGE);
    }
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

const DEVICE_TYPE_SET: ReadonlySet<string> = new Set(DEVICE_TYPES);
const GRID_STEP = 16;

function isValidSwitchState(value: unknown): value is SwitchState {
  return value === 'open' || value === 'closed';
}

function isValidDeviceType(value: unknown): value is DeviceType {
  return typeof value === 'string' && DEVICE_TYPE_SET.has(value);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isGridAlignedInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    value % GRID_STEP === 0
  );
}

interface ValidatedSaveSitePayload {
  name: string;
  version: number;
  devices: SaveSiteDeviceInput[];
  links: SaveSiteLinkInput[];
  source: SaveSiteSource;
}

function validateSaveSiteInput(
  rawInput: unknown,
): Result<ValidatedSaveSitePayload> {
  if (!isPlainObject(rawInput)) {
    return err('VALIDATION_ERROR', 'A valid site payload is required.');
  }

  const name = typeof rawInput.name === 'string' ? rawInput.name.trim() : '';
  if (name.length === 0 || name.length > 128) {
    return err(
      'VALIDATION_ERROR',
      'Site name must be between 1 and 128 characters.',
    );
  }

  const version = rawInput.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return err('VALIDATION_ERROR', 'A valid site version is required.');
  }

  const rawSource = rawInput.source;
  let source: SaveSiteSource = 'editor';
  if (rawSource !== undefined) {
    if (rawSource !== 'editor' && rawSource !== 'csv_import') {
      return err(
        'VALIDATION_ERROR',
        'Save source must be editor or csv_import.',
      );
    }
    source = rawSource;
  }

  if (!Array.isArray(rawInput.devices)) {
    return err('VALIDATION_ERROR', 'Devices must be a list.');
  }
  if (!Array.isArray(rawInput.links)) {
    return err('VALIDATION_ERROR', 'Links must be a list.');
  }

  const seenDeviceIds = new Set<string>();
  const deviceIdSet = new Set<string>();
  const devices: SaveSiteDeviceInput[] = [];

  for (let i = 0; i < rawInput.devices.length; i += 1) {
    const rawDevice = rawInput.devices[i];
    if (!isPlainObject(rawDevice)) {
      return err('VALIDATION_ERROR', `Device entry ${i + 1} is invalid.`);
    }

    const id = typeof rawDevice.id === 'string' ? rawDevice.id.trim() : '';
    if (id.length === 0 || id.length > 64) {
      return err(
        'VALIDATION_ERROR',
        `Device entry ${i + 1} requires an ID between 1 and 64 characters.`,
      );
    }

    const idKey = id.toUpperCase();
    if (seenDeviceIds.has(idKey)) {
      return err('VALIDATION_ERROR', `Duplicate device ID "${id}".`);
    }
    seenDeviceIds.add(idKey);
    deviceIdSet.add(id);

    if (!isValidDeviceType(rawDevice.type)) {
      return err(
        'VALIDATION_ERROR',
        `Device "${id}" has an unknown type.`,
      );
    }

    const deviceName =
      typeof rawDevice.name === 'string' ? rawDevice.name.trim() : '';
    if (deviceName.length === 0 || deviceName.length > 128) {
      return err(
        'VALIDATION_ERROR',
        `Device "${id}" requires a name between 1 and 128 characters.`,
      );
    }

    if (
      !isGridAlignedInteger(rawDevice.x) ||
      !isGridAlignedInteger(rawDevice.y)
    ) {
      return err(
        'VALIDATION_ERROR',
        `Device "${id}" coordinates must be integers on the 16-unit grid.`,
      );
    }

    if (!isValidSwitchState(rawDevice.normalState)) {
      return err(
        'VALIDATION_ERROR',
        `Device "${id}" normal state must be open or closed.`,
      );
    }
    if (!isValidSwitchState(rawDevice.state)) {
      return err(
        'VALIDATION_ERROR',
        `Device "${id}" state must be open or closed.`,
      );
    }

    if (typeof rawDevice.canSelfClose !== 'boolean') {
      return err(
        'VALIDATION_ERROR',
        `Device "${id}" auto-start flag must be true or false.`,
      );
    }

    devices.push({
      id,
      type: rawDevice.type,
      name: deviceName,
      x: rawDevice.x === 0 ? 0 : rawDevice.x,
      y: rawDevice.y === 0 ? 0 : rawDevice.y,
      normalState: rawDevice.normalState,
      state: rawDevice.state,
      canSelfClose: rawDevice.type === 'ats' ? true : rawDevice.canSelfClose,
    });
  }

  const seenLinkIds = new Set<string>();
  const seenLinkPairs = new Set<string>();
  const links: SaveSiteLinkInput[] = [];

  for (let i = 0; i < rawInput.links.length; i += 1) {
    const rawLink = rawInput.links[i];
    if (!isPlainObject(rawLink)) {
      return err('VALIDATION_ERROR', `Link entry ${i + 1} is invalid.`);
    }

    const id = typeof rawLink.id === 'string' ? rawLink.id.trim() : '';
    if (id.length === 0 || id.length > 64) {
      return err(
        'VALIDATION_ERROR',
        `Link entry ${i + 1} requires an ID between 1 and 64 characters.`,
      );
    }

    const linkIdKey = id.toUpperCase();
    if (seenLinkIds.has(linkIdKey)) {
      return err('VALIDATION_ERROR', `Duplicate link ID "${id}".`);
    }
    seenLinkIds.add(linkIdKey);

    if (rawLink.kind !== 'cable') {
      return err(
        'VALIDATION_ERROR',
        `Link "${id}" must have kind "cable".`,
      );
    }

    const from = typeof rawLink.from === 'string' ? rawLink.from.trim() : '';
    const to = typeof rawLink.to === 'string' ? rawLink.to.trim() : '';
    if (!deviceIdSet.has(from) || !deviceIdSet.has(to)) {
      return err(
        'VALIDATION_ERROR',
        `Link "${id}" references a device that is not in the network.`,
      );
    }
    if (from === to) {
      return err(
        'VALIDATION_ERROR',
        `Link "${id}" cannot connect device "${from}" to itself.`,
      );
    }

    const pairKey = from < to ? `${from}\0${to}` : `${to}\0${from}`;
    if (seenLinkPairs.has(pairKey)) {
      return err(
        'VALIDATION_ERROR',
        `Duplicate cable between "${from}" and "${to}".`,
      );
    }
    seenLinkPairs.add(pairKey);

    links.push({
      id,
      from,
      to,
      kind: 'cable',
    });
  }

  return ok({
    name,
    version,
    devices,
    links,
    source,
  });
}

export async function saveSite(
  deps: SiteServiceDeps,
  caller: CallerContext,
  rawInput: unknown,
): Promise<Result<SaveSiteResult>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }

  const plannerErr = requirePlannerRole(roleRes.data);
  if (plannerErr) {
    return plannerErr;
  }

  const validatedRes = validateSaveSiteInput(rawInput);
  if (!validatedRes.ok) {
    return validatedRes;
  }
  const validated = validatedRes.data;

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    return err(
      'NOT_FOUND',
      'No substation network exists for this project yet.',
    );
  }

  const now = getNow(deps);
  const updated = await updateSiteWithVersion(
    deps.db,
    site.id,
    validated.name,
    now,
    caller.accountId,
    validated.version,
  );
  if (updated === 0) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const nextVersion = site.version + 1;
  const devicesToInsert: SiteDevice[] = validated.devices.map((device) => ({
    ...device,
    version: nextVersion,
  }));

  await deleteLinksBySite(deps.db, site.id);
  await deleteDevicesBySite(deps.db, site.id);
  await insertDevicesIgnore(deps.db, site.id, devicesToInsert);
  await insertLinksIgnore(deps.db, site.id, validated.links);

  const [updatedSite, devices, links] = await Promise.all([
    findSiteByProjectId(deps.db, caller.projectId),
    listDevicesBySite(deps.db, site.id),
    listLinksBySite(deps.db, site.id),
  ]);

  if (!updatedSite) {
    return err('INTERNAL_ERROR', 'Unable to reload saved site.');
  }

  const walk = walkNetwork({ devices, links });
  const eventKind =
    validated.source === 'csv_import' ? 'site_imported' : 'site_saved';

  await appendEvent(deps.db, {
    id: getNextId(deps),
    siteId: site.id,
    kind: eventKind,
    actor: caller.accountId,
    at: now,
    payload: {
      siteName: updatedSite.name,
      previousVersion: validated.version,
      nextVersion: updatedSite.version,
      deviceCount: devices.length,
      linkCount: links.length,
      source: validated.source,
    },
  });

  return ok({
    site: updatedSite,
    devices,
    links,
    walk,
  });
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

  if (device.state === nextState) {
    if (device.version !== version) {
      return err('CONFLICT', CONFLICT_MESSAGE);
    }
    const [devices, links] = await Promise.all([
      listDevicesBySite(deps.db, site.id),
      listLinksBySite(deps.db, site.id),
    ]);
    const walk = walkNetwork({ devices, links });
    return ok({
      site,
      device,
      devices,
      links,
      walk,
    });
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
