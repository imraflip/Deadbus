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
  markLockRemoved,
  restoreSiteVersion,
  touchSiteVersion,
  updateDeviceStateWithVersion,
  updateJobCrewWithVersion,
  updateSiteWithVersion,
} from '../db/queries';
import {
  compareIds,
  DEVICE_TYPES,
  isServiceableSourceType,
  isSwitchDeviceType,
  walkNetwork,
} from '../engine';
import type { DeviceType, Network, SwitchState } from '../engine/types';
import { formatLockedDeviceRefusal } from '../shared/lockMessage';
import { err, ok, type Result } from '../shared/result';
import {
  LOCK_REASON_MAX_LENGTH,
  type CallerContext,
  type SaveSiteDeviceInput,
  type SaveSiteLinkInput,
  type SaveSiteResult,
  type SaveSiteSource,
  type SiteDevice,
  type SiteDeviceJob,
  type SiteDeviceLock,
  type SiteRecord,
  type SiteSnapshot,
  type ToggleDeviceResult,
  type UserRole,
} from '../shared/types';
import {
  requirePlannerRole,
  resolveCallerRole,
  type PermissionChecker,
} from './auth';
import { appendEvent, recordInternalError, recordJobEvent } from './events';
import { resolvePeople, type NameLookup } from './jobs';
import { buildHospitalSeedData } from './seed';
import {
  buildSiteDeviceJobs,
  buildSiteDeviceLocks,
  listActiveGroundsForJobs,
  listActiveLocksForJobs,
  listJobsBySite,
  listLocksForJobs,
  lockedSwitchIdsForWalk,
  resolveIssueMeta,
  type IssueMetaLookup,
} from './siteLocks';

export interface SiteServiceDeps {
  db: SqlExecutor;
  checkPermissions?: PermissionChecker;
  lookupNames?: NameLookup;
  lookupIssues?: IssueMetaLookup;
  now?: () => string;
  generateId?: () => string;
}

const CONFLICT_MESSAGE =
  'Someone else saved this a moment ago. Reload to see their changes.';
const DEVICE_INSERT_BATCH_SIZE = 50;
const LINK_INSERT_BATCH_SIZE = 100;

async function insertDevicesInBatches(
  db: SqlExecutor,
  siteId: string,
  devices: readonly SiteDevice[],
): Promise<number> {
  let total = 0;
  for (let i = 0; i < devices.length; i += DEVICE_INSERT_BATCH_SIZE) {
    total += await insertDevicesIgnore(
      db,
      siteId,
      devices.slice(i, i + DEVICE_INSERT_BATCH_SIZE),
    );
  }
  return total;
}

async function insertLinksInBatches(
  db: SqlExecutor,
  siteId: string,
  links: readonly SaveSiteLinkInput[],
): Promise<number> {
  let total = 0;
  for (let i = 0; i < links.length; i += LINK_INSERT_BATCH_SIZE) {
    total += await insertLinksIgnore(
      db,
      siteId,
      links.slice(i, i + LINK_INSERT_BATCH_SIZE),
    );
  }
  return total;
}

function getNow(deps: SiteServiceDeps): string {
  return deps.now ? deps.now() : new Date().toISOString();
}

function getNextId(deps: SiteServiceDeps): string {
  return deps.generateId ? deps.generateId() : randomUUID();
}

interface SiteLockOverlay {
  activeLocks: SiteDeviceLock[];
  deviceJobs: SiteDeviceJob[];
  people: Record<string, string>;
  lockedSwitchIds: string[];
}

async function loadActiveLockGuard(
  deps: SiteServiceDeps,
  siteId: string,
  deviceId?: string,
): Promise<{ activeLocks: SiteDeviceLock[]; people: Record<string, string> }> {
  const jobs = await listJobsBySite(deps.db, siteId);
  if (jobs.length === 0) {
    return { activeLocks: [], people: {} };
  }
  const rawActiveLocks = await listActiveLocksForJobs(
    deps.db,
    jobs.map((job) => job.id),
  );
  const relevantLocks = deviceId
    ? rawActiveLocks.filter((lock) => lock.deviceId === deviceId)
    : rawActiveLocks;
  if (relevantLocks.length === 0) {
    return { activeLocks: [], people: {} };
  }
  const lockedJobIds = new Set(relevantLocks.map((lock) => lock.jobId));
  const lockedIssueIds = jobs
    .filter((job) => lockedJobIds.has(job.id))
    .map((job) => job.issueId);
  const issueMeta = await resolveIssueMeta(lockedIssueIds, deps.lookupIssues);
  const activeLocks = buildSiteDeviceLocks(jobs, relevantLocks, issueMeta);
  const accountIds = [...new Set(activeLocks.map((lock) => lock.accountId))];
  const people =
    accountIds.length > 0
      ? await resolvePeople(accountIds, deps.lookupNames)
      : {};
  return { activeLocks, people };
}

/** Grounded points that energy reaches: the device itself or a terminal it shares with a cable. */
function energizedGrounds(
  network: Network,
  locations: readonly string[],
  lockedIds: readonly string[],
): Set<string> {
  // A grounded UPS or capacitor has been discharged: it is not a source.
  const grounded = new Set(locations);
  const discharged: Network = {
    links: network.links,
    devices: network.devices.map((device) =>
      grounded.has(device.id) && isServiceableSourceType(device.type)
        ? { ...device, type: 'bus' as const }
        : device,
    ),
  };
  const energized = new Set(
    walkNetwork(discharged, { lockedDeviceIds: lockedIds }).energizedDeviceIds,
  );
  return new Set(
    locations.filter(
      (id) =>
        energized.has(id) ||
        network.links.some(
          (link) =>
            (link.from === id && energized.has(link.to)) ||
            (link.to === id && energized.has(link.from)),
        ),
    ),
  );
}

/**
 * Why a change to the network would put energy onto an applied ground or leave
 * a ground on a device that no longer exists. Null when no ground is affected.
 */
async function findGroundRefusal(
  deps: SiteServiceDeps,
  siteId: string,
  before: Network,
  after: Network,
  action: string,
): Promise<string | null> {
  const jobs = await listJobsBySite(deps.db, siteId);
  if (jobs.length === 0) {
    return null;
  }
  const jobIds = jobs.map((job) => job.id);
  const grounds = await listActiveGroundsForJobs(deps.db, jobIds);
  if (grounds.length === 0) {
    return null;
  }
  const locks = await listActiveLocksForJobs(deps.db, jobIds);
  const locations = [...new Set(grounds.map((ground) => ground.location))].sort(
    compareIds,
  );
  const nameOf = (id: string) =>
    before.devices.find((device) => device.id === id)?.name ?? id;
  const names = (ids: readonly string[]) => ids.map(nameOf).join(', ');

  const removed = locations.filter(
    (id) => !after.devices.some((device) => device.id === id),
  );
  if (removed.length > 0) {
    return `Grounds are on at ${names(removed)}. Remove those grounds before ${action} takes the device out of the network.`;
  }
  const liveBefore = energizedGrounds(
    before,
    locations,
    lockedSwitchIdsForWalk(before.devices, locks),
  );
  const newlyLive = [
    ...energizedGrounds(after, locations, lockedSwitchIdsForWalk(after.devices, locks)),
  ].filter((id) => !liveBefore.has(id));
  return newlyLive.length > 0
    ? `${action.charAt(0).toUpperCase()}${action.slice(1)} would put energy onto the grounds at ${names(newlyLive)}. Remove the grounds first, then follow the restore order.`
    : null;
}

async function loadSiteOverlay(
  deps: SiteServiceDeps,
  siteId: string,
  devices: readonly SiteDevice[],
): Promise<SiteLockOverlay> {
  const jobs = await listJobsBySite(deps.db, siteId);
  if (jobs.length === 0) {
    return { activeLocks: [], deviceJobs: [], people: {}, lockedSwitchIds: [] };
  }
  const rawActiveLocks = await listActiveLocksForJobs(
    deps.db,
    jobs.map((job) => job.id),
  );
  const lockedJobIds = new Set(rawActiveLocks.map((lock) => lock.jobId));
  const relevantIssueIds = jobs
    .filter(
      (job) =>
        job.zone !== null || job.plan !== null || lockedJobIds.has(job.id),
    )
    .map((job) => job.issueId);

  const issueMeta = await resolveIssueMeta(relevantIssueIds, deps.lookupIssues);
  const activeLocks = buildSiteDeviceLocks(jobs, rawActiveLocks, issueMeta);
  const deviceJobs = buildSiteDeviceJobs(jobs, rawActiveLocks, issueMeta);
  const accountIds = [...new Set(activeLocks.map((lock) => lock.accountId))];
  const people =
    accountIds.length > 0
      ? await resolvePeople(accountIds, deps.lookupNames)
      : {};
  const lockedSwitchIds = lockedSwitchIdsForWalk(devices, rawActiveLocks);

  return { activeLocks, deviceJobs, people, lockedSwitchIds };
}

async function buildSiteSnapshot(
  deps: SiteServiceDeps,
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
      activeLocks: [],
      deviceJobs: [],
      people: {},
      role,
      accountId: caller.accountId,
      projectId: caller.projectId,
      projectKey: caller.projectKey,
    };
  }

  const [devices, links] = await Promise.all([
    listDevicesBySite(deps.db, site.id),
    listLinksBySite(deps.db, site.id),
  ]);
  const overlay = await loadSiteOverlay(deps, site.id, devices);
  const walk = walkNetwork(
    { devices, links },
    { lockedDeviceIds: overlay.lockedSwitchIds },
  );

  return {
    site,
    devices,
    links,
    walk,
    activeLocks: overlay.activeLocks,
    deviceJobs: overlay.deviceJobs,
    people: overlay.people,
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
  const snapshot = await buildSiteSnapshot(deps, caller, roleRes.data, site);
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
      deps,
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
    return recordInternalError(deps.db, {
      siteId: caller.projectId,
      actor: caller.accountId,
      action: 'createBlankSite',
      message: 'Unable to load the created site. Reload the page and try again.',
    });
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
    deps,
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
        deps,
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
    return recordInternalError(deps.db, {
      siteId: caller.projectId,
      actor: caller.accountId,
      action: 'seedDemo',
      message: 'Unable to initialize the substation site. Reload the page and try again.',
    });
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

  const snapshot = await buildSiteSnapshot(deps, caller, roleRes.data, site);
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

/** Upper bounds that keep one save well inside Forge's request and SQL limits. */
export const MAX_SITE_DEVICES = 2000;
export const MAX_SITE_LINKS = 4000;
export const MAX_COORDINATE = 100000;

function isGridAlignedInteger(value: unknown): value is number {
  return (
    typeof value === 'number' &&
    Number.isFinite(value) &&
    Number.isInteger(value) &&
    Math.abs(value) <= MAX_COORDINATE &&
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
  if (rawInput.devices.length > MAX_SITE_DEVICES) {
    return err(
      'VALIDATION_ERROR',
      `A network can hold at most ${MAX_SITE_DEVICES} devices. This one has ${rawInput.devices.length}. Split it into more than one project.`,
    );
  }
  if (rawInput.links.length > MAX_SITE_LINKS) {
    return err(
      'VALIDATION_ERROR',
      `A network can hold at most ${MAX_SITE_LINKS} cables. This one has ${rawInput.links.length}. Split it into more than one project.`,
    );
  }

  const seenDeviceIds = new Set<string>();
  const seenSpots = new Map<string, string>();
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
        `Device "${id}" needs a name of 1 to 128 characters. Select ${id} on the diagram, type a name in the device inspector, then save again.`,
      );
    }

    if (
      !isGridAlignedInteger(rawDevice.x) ||
      !isGridAlignedInteger(rawDevice.y)
    ) {
      return err(
        'VALIDATION_ERROR',
        `Device "${id}" coordinates must be integers on the 16-unit grid, no further than ${MAX_COORDINATE} from the origin.`,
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

    const spotKey = `${rawDevice.x === 0 ? 0 : rawDevice.x},${rawDevice.y === 0 ? 0 : rawDevice.y}`;
    const sharing = seenSpots.get(spotKey);
    if (sharing !== undefined) {
      return err(
        'VALIDATION_ERROR',
        `Devices "${sharing}" and "${id}" sit on the same spot. Drag one of them to a clear spot, then save again.`,
      );
    }
    seenSpots.set(spotKey, id);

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

  if (site.version !== validated.version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const existingDevices = await listDevicesBySite(deps.db, site.id);
  const preSaveLocks = await loadActiveLockGuard(deps, site.id);
  if (preSaveLocks.activeLocks.length > 0) {
    const locksByDevice = new Map<string, SiteDeviceLock[]>();
    for (const lock of preSaveLocks.activeLocks) {
      const list = locksByDevice.get(lock.deviceId) ?? [];
      list.push(lock);
      locksByDevice.set(lock.deviceId, list);
    }
    const existingById = new Map(existingDevices.map((item) => [item.id, item]));
    const incomingById = new Map(validated.devices.map((item) => [item.id, item]));
    const lockedDeviceIds = [...locksByDevice.keys()].sort(compareIds);
    for (const lockedDeviceId of lockedDeviceIds) {
      const deviceLocks = locksByDevice.get(lockedDeviceId) ?? [];
      const incoming = incomingById.get(lockedDeviceId);
      const existing = existingById.get(lockedDeviceId);
      const deviceName = existing?.name ?? lockedDeviceId;
      if (!incoming) {
        return err(
          'VALIDATION_ERROR',
          formatLockedDeviceRefusal(
            'delete',
            deviceName,
            deviceLocks,
            preSaveLocks.people,
          ),
        );
      }
      if (!isSwitchDeviceType(incoming.type)) {
        return err(
          'VALIDATION_ERROR',
          formatLockedDeviceRefusal(
            'retype',
            deviceName,
            deviceLocks,
            preSaveLocks.people,
          ),
        );
      }
      if (incoming.state === 'closed') {
        return err(
          'VALIDATION_ERROR',
          formatLockedDeviceRefusal(
            'close',
            deviceName,
            deviceLocks,
            preSaveLocks.people,
          ),
        );
      }
    }
  }

  const groundRefusal = await findGroundRefusal(
    deps,
    site.id,
    { devices: existingDevices, links: await listLinksBySite(deps.db, site.id) },
    { devices: validated.devices, links: validated.links },
    validated.source === 'csv_import' ? 'this import' : 'this save',
  );
  if (groundRefusal) {
    return err('VALIDATION_ERROR', groundRefusal);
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

  try {
    await deleteLinksBySite(deps.db, site.id);
    await deleteDevicesBySite(deps.db, site.id);
    await insertDevicesInBatches(deps.db, site.id, devicesToInsert);
    await insertLinksInBatches(deps.db, site.id, validated.links);
  } catch (error: unknown) {
    // Put the version back so the editor's unsaved copy can be saved again
    // over whatever part of the network was written.
    await restoreSiteVersion(deps.db, site.id, nextVersion, validated.version).catch(
      () => 0,
    );
    return recordInternalError(deps.db, {
      siteId: site.id,
      actor: caller.accountId,
      action: 'saveSite',
      message:
        'The network was only partly saved. Your changes are still in the editor. Press Save again.',
      detail: error instanceof Error ? error.message : String(error),
    });
  }

  const [updatedSite, devices, links] = await Promise.all([
    findSiteByProjectId(deps.db, caller.projectId),
    listDevicesBySite(deps.db, site.id),
    listLinksBySite(deps.db, site.id),
  ]);

  if (!updatedSite) {
    return recordInternalError(deps.db, {
      siteId: site.id,
      actor: caller.accountId,
      action: 'saveSite',
      message: 'Unable to reload saved site. Reload the page and try again.',
    });
  }

  const overlay = await loadSiteOverlay(deps, site.id, devices);
  const walk = walkNetwork(
    { devices, links },
    { lockedDeviceIds: overlay.lockedSwitchIds },
  );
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
    activeLocks: overlay.activeLocks,
    deviceJobs: overlay.deviceJobs,
    people: overlay.people,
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

  if (device.version !== version) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  if (device.state === nextState) {
    const [devices, links] = await Promise.all([
      listDevicesBySite(deps.db, site.id),
      listLinksBySite(deps.db, site.id),
    ]);
    const overlay = await loadSiteOverlay(deps, site.id, devices);
    const walk = walkNetwork(
      { devices, links },
      { lockedDeviceIds: overlay.lockedSwitchIds },
    );
    return ok({
      site,
      device,
      devices,
      links,
      walk,
      activeLocks: overlay.activeLocks,
      deviceJobs: overlay.deviceJobs,
      people: overlay.people,
    });
  }

  if (nextState === 'closed') {
    const lockGuard = await loadActiveLockGuard(deps, site.id, device.id);
    if (lockGuard.activeLocks.length > 0) {
      return err(
        'VALIDATION_ERROR',
        formatLockedDeviceRefusal(
          'close',
          device.name,
          lockGuard.activeLocks,
          lockGuard.people,
        ),
      );
    }
    const [currentDevices, currentLinks] = await Promise.all([
      listDevicesBySite(deps.db, site.id),
      listLinksBySite(deps.db, site.id),
    ]);
    const groundRefusal = await findGroundRefusal(
      deps,
      site.id,
      { devices: currentDevices, links: currentLinks },
      {
        devices: currentDevices.map((item) =>
          item.id === device.id ? { ...item, state: 'closed' as const } : item,
        ),
        links: currentLinks,
      },
      `closing ${device.name}`,
    );
    if (groundRefusal) {
      return err('VALIDATION_ERROR', groundRefusal);
    }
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
  // A network save that started after this device was read wins: undo the
  // switch so the save cannot silently overwrite it, and ask for a reload.
  if ((await touchSiteVersion(deps.db, site.id, now, caller.accountId, site.version)) === 0) {
    await updateDeviceStateWithVersion(
      deps.db,
      site.id,
      device.id,
      device.state,
      version + 1,
    );
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const [updatedSite, devices, links] = await Promise.all([
    findSiteByProjectId(deps.db, caller.projectId),
    listDevicesBySite(deps.db, site.id),
    listLinksBySite(deps.db, site.id),
  ]);

  const updatedDevice = devices.find((item) => item.id === device.id);
  if (!updatedSite || !updatedDevice) {
    return recordInternalError(deps.db, {
      siteId: site.id,
      actor: caller.accountId,
      action: 'toggleDevice',
      message: 'Unable to reload updated device state. Reload the page and try again.',
    });
  }

  const overlay = await loadSiteOverlay(deps, site.id, devices);
  const walk = walkNetwork(
    { devices, links },
    { lockedDeviceIds: overlay.lockedSwitchIds },
  );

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
    activeLocks: overlay.activeLocks,
    deviceJobs: overlay.deviceJobs,
    people: overlay.people,
  });
}

/**
 * Removes an orphaned lock (belonging to a deleted Jira work item) from the
 * network diagram inspector. Planner-only, requires a written reason, enforces
 * optimistic concurrency on the owning job's version, and appends a
 * `lock_removed` event with `orphaned: true`.
 */
export async function removeSiteLock(
  deps: SiteServiceDeps,
  caller: CallerContext,
  rawInput: unknown,
): Promise<Result<SiteSnapshot>> {
  const roleRes = await resolveCallerRole(caller, deps.checkPermissions);
  if (!roleRes.ok) {
    return roleRes;
  }

  const plannerErr = requirePlannerRole(roleRes.data);
  if (plannerErr) {
    return err(
      'FORBIDDEN',
      'Only a Planner (project administrator) can remove orphaned locks from the network diagram. Contact a project administrator if you need Planner access.',
    );
  }

  const input = (rawInput ?? {}) as Record<string, unknown>;
  const lockId = typeof input.lockId === 'string' ? input.lockId.trim() : '';
  const version = input.version;
  const reason = typeof input.reason === 'string' ? input.reason.trim() : '';

  if (lockId.length === 0) {
    return err(
      'VALIDATION_ERROR',
      'No lock was chosen. Reload the network and try again.',
    );
  }
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) {
    return err(
      'VALIDATION_ERROR',
      'The work order version is missing. Reload the network and try again.',
    );
  }
  if (reason.length === 0) {
    return err('VALIDATION_ERROR', 'Enter a reason before removing this lock.');
  }
  if (reason.length > LOCK_REASON_MAX_LENGTH) {
    return err(
      'VALIDATION_ERROR',
      `The reason is too long. Shorten it to ${LOCK_REASON_MAX_LENGTH} characters or fewer.`,
    );
  }

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    return err(
      'NOT_FOUND',
      'No substation network exists for this project yet.',
    );
  }

  const siteJobs = await listJobsBySite(deps.db, site.id);
  const allSiteLocks =
    siteJobs.length > 0
      ? await listLocksForJobs(
          deps.db,
          siteJobs.map((item) => item.id),
        )
      : [];
  const lock = allSiteLocks.find((item) => item.id === lockId);
  if (!lock) {
    return err(
      'NOT_FOUND',
      'That lock is not on this site. Reload the network and try again.',
    );
  }
  const job = siteJobs.find((item) => item.id === lock.jobId);
  if (!job) {
    return err(
      'NOT_FOUND',
      'That lock is not on this site. Reload the network and try again.',
    );
  }

  if (job.version !== version || lock.removedAt !== null) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const issueMeta = await resolveIssueMeta([job.issueId], deps.lookupIssues);
  const meta = issueMeta[job.issueId];
  if (!meta?.orphaned) {
    const label = meta?.key ?? `work item ${job.issueId}`;
    return err(
      'VALIDATION_ERROR',
      `This lock belongs to ${label}, which still exists in Jira. Open that work item to remove its lock.`,
    );
  }

  const otherActiveOnJob = allSiteLocks.some(
    (item) =>
      item.jobId === job.id &&
      item.id !== lock.id &&
      item.removedAt === null &&
      item.accountId === lock.accountId,
  );
  const leftCrew =
    job.crew.some((member) => member.accountId === lock.accountId) &&
    !otherActiveOnJob;
  const nextCrew = leftCrew
    ? job.crew.filter((member) => member.accountId !== lock.accountId)
    : job.crew;

  const now = getNow(deps);
  const updated = await updateJobCrewWithVersion(
    deps.db,
    job.id,
    nextCrew,
    version,
  );
  if (updated === 0) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  const removed = await markLockRemoved(
    deps.db,
    lock.id,
    now,
    caller.accountId,
    reason,
  );
  if (removed === 0) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const logErr = await recordJobEvent(deps.db, {
    id: getNextId(deps),
    siteId: site.id,
    jobId: job.id,
    kind: 'lock_removed',
    actor: caller.accountId,
    at: now,
    payload: {
      lockId: lock.id,
      deviceId: lock.deviceId,
      lockOwner: lock.accountId,
      reason,
      orphaned: true,
      leftCrew,
      jobVersion: version + 1,
    },
  });
  if (logErr) {
    return logErr;
  }

  return ok(await buildSiteSnapshot(deps, caller, roleRes.data, site));
}
