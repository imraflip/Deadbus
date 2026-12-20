import { asUser, route } from '@forge/api';
import type { SqlExecutor } from '../db/client';
import {
  findJobByIssue,
  findSiteByProjectId,
  listDevicesBySite,
  listGroundsByJob,
  listLinksBySite,
  listLocksByJob,
  listSiteEventsSince,
  listTestsByJob,
  restoreJobVersion,
  updateJobCrewWithVersion,
} from '../db/queries';
import {
  compareIds,
  ENERGY_STATE_LABELS,
  type DeviceType,
  type EnergyState,
  type WalkResult,
} from '../engine';
import { activeLocks, evaluateJob, type Readiness } from '../shared/readiness';
import { err, ok, type Result } from '../shared/result';
import type {
  ClearanceSheetCutPoint,
  ClearanceSheetData,
  ClearanceSheetDischargeStep,
  ClearanceSheetEnergyRow,
  ClearanceSheetGroundEntry,
  ClearanceSheetLockEntry,
  ClearanceSheetPageRef,
  ClearanceSheetPlanStep,
  ClearanceSheetSnapshot,
  ClearanceSheetSupervisorRemoval,
  ClearanceSheetTestEntry,
  ClearanceSheetTestValidity,
  ClearanceSheetZoneDevice,
  CutPointOpenStatus,
  DeadTestRecord,
  EventRecord,
  GenerateClearanceSheetInput,
  GenerateClearanceSheetResult,
  GroundRecord,
  IssueCallerContext,
  JobRecord,
  LockRecord,
  SiteDevice,
  SiteLink,
  SiteRecord,
} from '../shared/types';
import { requirePlannerRole } from './auth';
import {
  createConfluencePage,
  extractConfluenceBaseUrl,
  findConfluencePageByTitle,
  findConfluencePageById,
  getConfluenceSpaceById,
  updateConfluencePage,
  type ConfluenceClientDeps,
  type ConfluencePageRecord,
} from './confluence';
import { listJobHistory, recordJobEvent } from './events';
import {
  CONFLICT_MESSAGE,
  FORMER_USER_NAME,
  hashPlanInputs,
  parseJobVersion,
  readId,
  resolveIssueRole,
  resolvePeople,
  type IssuePermissionFetcher,
  type NameLookup,
} from './jobs';
import {
  buildActivePeerJobs,
  collectPeerIssueIds,
  listActiveGroundsForJobs,
  listJobsBySite,
  listLocksForJobs,
  resolveIssueMeta,
  type IssueMetaLookup,
} from './siteLocks';

export const CLEARANCE_SHEET_DISCLAIMER =
  'Deadbus is a planning aid supporting site lockout procedures and qualified personnel, not a replacement for them.';

export const DEVICE_TYPE_NAMES: Readonly<Record<DeviceType, string>> = {
  utility_feed: 'Utility feed',
  generator: 'Generator',
  solar_inverter: 'Solar inverter',
  ups: 'UPS',
  capacitor_bank: 'Capacitor bank',
  circuit_breaker: 'Circuit breaker',
  disconnect: 'Disconnect',
  tie_switch: 'Tie switch',
  ats: 'Automatic transfer switch',
  transformer: 'Transformer',
  bus: 'Bus',
};

export const ENERGY_LINE_STYLE_CUES: Readonly<Record<EnergyState, string>> = {
  LIVE: 'Solid thick',
  LOCKED: 'Solid thin + lock',
  OPEN: 'Dashed outline',
  DEAD_UNPROVEN: 'Solid thin',
  PROVEN_DEAD: 'Double line',
};

export interface BuildClearanceSheetInput {
  site: Pick<SiteRecord, 'id' | 'name'>;
  devices: readonly SiteDevice[];
  links: readonly SiteLink[];
  job: JobRecord;
  locks: readonly LockRecord[];
  /** All locks across every work order on the site (defaults to `locks`). */
  siteLocks?: readonly LockRecord[];
  tests: readonly DeadTestRecord[];
  grounds: readonly GroundRecord[];
  /** Job history events (including relevant `device_toggled` events). */
  events: readonly EventRecord[];
  walk: WalkResult;
  readiness: Readiness;
  /** Display names by account id. */
  people: Readonly<Record<string, string>>;
  issueId: string;
  issueKey: string | null;
  issueTitle: string | null;
  generatedAt: string;
}

export interface SheetServiceDeps extends ConfluenceClientDeps {
  db: SqlExecutor;
  fetchIssuePermissions?: IssuePermissionFetcher;
  fetchIssueSummary?: (issueId: string) => Promise<string | null>;
  lookupNames?: NameLookup;
  lookupIssues?: IssueMetaLookup;
  now?: () => string;
}

function readText(value: unknown): string | null {
  return typeof value === 'string' && value.trim().length > 0
    ? value.trim()
    : null;
}

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

/** Deterministic UTC timestamp (`YYYY-MM-DD HH:MM:SS UTC`) for sheets and tests. */
export function formatUtcTimestamp(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return (
    `${parsed.getUTCFullYear()}-${pad2(parsed.getUTCMonth() + 1)}-${pad2(parsed.getUTCDate())} ` +
    `${pad2(parsed.getUTCHours())}:${pad2(parsed.getUTCMinutes())}:${pad2(parsed.getUTCSeconds())} UTC`
  );
}

export function escapeXml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function parseSavedPageEvent(event: EventRecord): ClearanceSheetPageRef | null {
  if (event.kind !== 'clearance_sheet_saved') {
    return null;
  }
  const pageId = readText(event.payload.pageId);
  const spaceId = readText(event.payload.spaceId);
  const title = readText(event.payload.title);
  const webUrl = readText(event.payload.webUrl);
  const version =
    typeof event.payload.version === 'number' &&
    Number.isInteger(event.payload.version) &&
    event.payload.version >= 1
      ? event.payload.version
      : null;
  if (!pageId || !spaceId || !title || !webUrl || version === null) {
    return null;
  }
  const diagramMode =
    event.payload.diagramMode === 'attachment' ? 'attachment' : 'table';
  return {
    pageId,
    spaceId,
    spaceKey: readText(event.payload.spaceKey),
    spaceName: readText(event.payload.spaceName),
    title,
    version,
    webUrl,
    diagramMode,
    savedAt: event.at,
    savedBy: event.actor,
  };
}

/** Reads the most recent valid `clearance_sheet_saved` page reference regardless of event sort order. */
export function extractLatestSavedPage(
  events: readonly EventRecord[],
): ClearanceSheetPageRef | null {
  let latestEvent: EventRecord | null = null;
  let latestRef: ClearanceSheetPageRef | null = null;

  for (const event of events) {
    const parsed = parseSavedPageEvent(event);
    if (!parsed) {
      continue;
    }
    if (
      latestEvent === null ||
      latestRef === null ||
      event.at > latestEvent.at ||
      (event.at === latestEvent.at &&
        (parsed.version > latestRef.version ||
          (parsed.version === latestRef.version && event.id > latestEvent.id)))
    ) {
      latestEvent = event;
      latestRef = parsed;
    }
  }
  return latestRef;
}

function describeStatusSummary(readiness: Readiness): string {
  const stateLabel = ENERGY_STATE_LABELS[readiness.status];
  if (readiness.status === 'PROVEN_DEAD' && readiness.ready) {
    return 'PROVEN DEAD (all cut points locked, tested and grounded)';
  }
  if (readiness.status === 'LIVE') {
    const detail =
      readiness.live?.text ??
      readiness.missing[0]?.text ??
      'Work zone is still live';
    return `${stateLabel} (${detail.replace(/\.$/, '')})`;
  }
  const detail = readiness.missing[0]?.text;
  if (detail) {
    return `${stateLabel} (${detail.replace(/\.$/, '')})`;
  }
  return stateLabel;
}

function latestOpenSwitchEvent(
  events: readonly EventRecord[],
  deviceId: string,
): EventRecord | null {
  let latest: EventRecord | null = null;
  for (const event of events) {
    if (
      event.kind !== 'device_toggled' ||
      event.payload.deviceId !== deviceId
    ) {
      continue;
    }
    if (
      latest === null ||
      event.at > latest.at ||
      (event.at === latest.at && event.id > latest.id)
    ) {
      latest = event;
    }
  }
  return latest && latest.payload.nextState === 'open' ? latest : null;
}

function compareByTimeThenId(
  aTime: string,
  aId: string,
  bTime: string,
  bId: string,
): number {
  if (aTime !== bTime) {
    return aTime < bTime ? -1 : 1;
  }
  return compareIds(aId, bId);
}

/**
 * Pure builder for the clearance sheet. Every line traces strictly to stored
 * network, job, lock, test, ground, and event records.
 */
export function buildClearanceSheet(
  input: BuildClearanceSheetInput,
): ClearanceSheetData {
  const {
    site,
    devices,
    job,
    locks,
    tests,
    grounds,
    events,
    walk,
    readiness,
    people,
    issueId,
    generatedAt,
  } = input;

  const keyLabel = readText(input.issueKey) ?? issueId;
  const issueTitle = readText(input.issueTitle);
  const title = issueTitle
    ? `Clearance sheet: ${keyLabel} ${issueTitle}`
    : `Clearance sheet: ${keyLabel}`;

  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const deviceName = (id: string) => deviceById.get(id)?.name ?? id;
  const personName = (accountId: string) =>
    people[accountId] ?? FORMER_USER_NAME;

  const zoneDeviceIds = job.zone?.deviceIds ?? [];
  const zoneIdSet = new Set(zoneDeviceIds);
  const plan = job.plan;
  const cutPointIdSet = new Set(
    plan?.cutPoints.map((point) => point.deviceId) ?? [],
  );

  const zoneDevices: ClearanceSheetZoneDevice[] = zoneDeviceIds.map((id) => ({
    deviceId: id,
    name: deviceName(id),
  }));

  const activeLockCounts = new Map<string, number>();
  for (const lock of activeLocks(input.siteLocks ?? locks)) {
    activeLockCounts.set(
      lock.deviceId,
      (activeLockCounts.get(lock.deviceId) ?? 0) + 1,
    );
  }

  const energyTable: ClearanceSheetEnergyRow[] = [...devices]
    .sort((a, b) => compareIds(a.id, b.id))
    .map((device) => {
      const state = walk.deviceStates[device.id] ?? 'DEAD_UNPROVEN';
      return {
        deviceId: device.id,
        name: device.name,
        type: device.type,
        typeLabel: DEVICE_TYPE_NAMES[device.type],
        state,
        stateLabel: ENERGY_STATE_LABELS[state],
        lineStyleCue: ENERGY_LINE_STYLE_CUES[state],
        activeLockCount: activeLockCounts.get(device.id) ?? 0,
        inZone: zoneIdSet.has(device.id),
        isCutPoint: cutPointIdSet.has(device.id),
      };
    });

  const stepProgressByIndex = new Map(
    readiness.steps.map((step) => [step.index, step.label]),
  );

  const switchingSteps: ClearanceSheetPlanStep[] = (
    plan?.switchingSteps ?? []
  ).map((step) => ({
    index: step.index,
    kind: step.kind,
    deviceIds: [...step.deviceIds],
    text: step.text,
    statusLabel: stepProgressByIndex.get(step.index),
  }));

  // Cut points in switching order: follow the plan's lock step sequence, then any remainder.
  const orderedCutPointIds: string[] = [];
  for (const step of plan?.switchingSteps ?? []) {
    if (step.kind === 'lock') {
      for (const id of step.deviceIds) {
        if (!orderedCutPointIds.includes(id)) {
          orderedCutPointIds.push(id);
        }
      }
    }
  }
  for (const point of plan?.cutPoints ?? []) {
    if (!orderedCutPointIds.includes(point.deviceId)) {
      orderedCutPointIds.push(point.deviceId);
    }
  }

  const locksSorted = [...locks].sort((a, b) =>
    compareByTimeThenId(a.appliedAt, a.id, b.appliedAt, b.id),
  );

  const cutPoints: ClearanceSheetCutPoint[] = orderedCutPointIds.map(
    (deviceId, index) => {
      const device = deviceById.get(deviceId);
      const planPoint = plan?.cutPoints.find(
        (point) => point.deviceId === deviceId,
      );
      const type: DeviceType =
        device?.type ?? planPoint?.type ?? 'circuit_breaker';
      const name = device?.name ?? planPoint?.name ?? deviceId;
      const switchState = device?.state ?? 'closed';
      const energyState = walk.deviceStates[deviceId] ?? 'DEAD_UNPROVEN';

      const openStep = plan?.switchingSteps.find(
        (step) => step.kind === 'open' && step.deviceIds.includes(deviceId),
      );
      const lockStep = plan?.switchingSteps.find(
        (step) => step.kind === 'lock' && step.deviceIds.includes(deviceId),
      );

      let openedStatus: CutPointOpenStatus;
      let openedBy: string | null = null;
      let openedAt: string | null = null;
      let openedSummary: string;

      if (switchState === 'closed') {
        openedStatus = 'closed';
        openedSummary = 'Closed (not opened)';
      } else {
        const openEvent = latestOpenSwitchEvent(events, deviceId);
        if (openEvent) {
          openedStatus = 'event';
          openedBy = personName(openEvent.actor);
          openedAt = openEvent.at;
          openedSummary = `Opened by ${openedBy} at ${formatUtcTimestamp(openEvent.at)}`;
        } else {
          openedStatus = 'initial_open';
          openedSummary = 'Open (initial state — no switch event recorded)';
        }
      }

      const pointLocks: ClearanceSheetLockEntry[] = locksSorted
        .filter((lock) => lock.deviceId === deviceId)
        .map((lock) => ({
          lockId: lock.id,
          deviceId: lock.deviceId,
          deviceName: name,
          ownerName: personName(lock.accountId),
          appliedAt: lock.appliedAt,
          removedAt: lock.removedAt,
          removedByName: lock.removedBy ? personName(lock.removedBy) : null,
          removalReason: lock.removalReason,
          active: lock.removedAt === null,
        }));

      return {
        stepIndex: index + 1,
        deviceId,
        name,
        type,
        typeLabel: DEVICE_TYPE_NAMES[type],
        switchState,
        energyState,
        energyStateLabel: ENERGY_STATE_LABELS[energyState],
        openStepText: openStep?.text ?? null,
        lockStepText: lockStep?.text ?? `Lock and tag ${name}`,
        openedStatus,
        openedBy,
        openedAt,
        openedSummary,
        locks: pointLocks,
      };
    },
  );

  const dischargeSteps: ClearanceSheetDischargeStep[] = (
    plan?.switchingSteps ?? []
  )
    .filter((step) => step.kind === 'discharge')
    .map((step) => ({
      stepIndex: step.index,
      deviceIds: [...step.deviceIds],
      text: step.text,
    }));

  const testPointById = new Map(
    readiness.testPoints.map((point) => [point.deviceId, point]),
  );
  const zoneSavedAt = job.zone?.savedAt ?? '';

  const testEntries: ClearanceSheetTestEntry[] = [...tests]
    .sort((a, b) => compareByTimeThenId(a.recordedAt, a.id, b.recordedAt, b.id))
    .map((test) => {
      const point = testPointById.get(test.location);
      let validity: ClearanceSheetTestValidity;
      let validityLabel: string;

      if (point && point.latest?.id === test.id) {
        if (point.status === 'outdated') {
          validity = 'outdated';
          validityLabel = 'Outdated (network or locks changed)';
        } else {
          validity = 'current';
          validityLabel = 'Current';
        }
      } else if (zoneSavedAt && test.recordedAt <= zoneSavedAt) {
        validity = 'outdated';
        validityLabel = 'Outdated (before current work zone)';
      } else {
        validity = 'superseded';
        validityLabel = 'Superseded by newer test';
      }

      return {
        testId: test.id,
        locationId: test.location,
        locationName: deviceName(test.location),
        result: test.result,
        resultLabel: test.result === 'dead' ? 'DEAD' : 'NOT DEAD',
        validity,
        validityLabel,
        testerName: personName(test.accountId),
        recordedAt: test.recordedAt,
      };
    });

  const groundEntries: ClearanceSheetGroundEntry[] = [...grounds]
    .sort((a, b) => compareByTimeThenId(a.appliedAt, a.id, b.appliedAt, b.id))
    .map((ground) => ({
      groundId: ground.id,
      locationId: ground.location,
      locationName: deviceName(ground.location),
      appliedByName: personName(ground.appliedBy),
      appliedAt: ground.appliedAt,
      removedByName: ground.removedBy ? personName(ground.removedBy) : null,
      removedAt: ground.removedAt,
      active: ground.removedAt === null,
    }));

  const supervisorRemovals: ClearanceSheetSupervisorRemoval[] = locksSorted
    .filter(
      (lock): lock is LockRecord & { removedBy: string; removedAt: string } =>
        lock.removedBy !== null &&
        lock.removedAt !== null &&
        lock.removedBy !== lock.accountId,
    )
    .sort((a, b) => compareByTimeThenId(a.removedAt, a.id, b.removedAt, b.id))
    .map((lock) => ({
      lockId: lock.id,
      deviceId: lock.deviceId,
      deviceName: deviceName(lock.deviceId),
      lockOwnerName: personName(lock.accountId),
      removedByName: personName(lock.removedBy),
      removedAt: lock.removedAt,
      reason: lock.removalReason ?? '',
    }));

  const effectiveRestoreSteps = readiness.restoreSteps ?? plan?.restoreSteps ?? [];
  const restoreSteps: ClearanceSheetPlanStep[] = effectiveRestoreSteps.map(
    (step) => ({
      index: step.index,
      kind: step.kind,
      deviceIds: [...step.deviceIds],
      text: step.text,
      ...(step.heldBy && step.heldBy.length > 0 ? { heldBy: [...step.heldBy] } : {}),
    }),
  );

  return {
    title,
    issueKey: keyLabel,
    issueTitle,
    siteName: site.name,
    generatedAt,
    status: readiness.status,
    statusLabel: ENERGY_STATE_LABELS[readiness.status],
    statusSummary: describeStatusSummary(readiness),
    ready: readiness.ready,
    planCurrent: readiness.planCurrent,
    diagramMode: 'table',
    zoneDevices,
    energyTable,
    switchingSteps,
    cutPoints,
    dischargeSteps,
    tests: testEntries,
    grounds: groundEntries,
    supervisorRemovals,
    restoreSteps,
    disclaimer: CLEARANCE_SHEET_DISCLAIMER,
  };
}

function formatDeviceTitle(name: string, id: string): string {
  return name.includes(id) ? name : `${name} (${id})`;
}

function formatLockCellHtml(locks: readonly ClearanceSheetLockEntry[]): string {
  if (locks.length === 0) {
    return 'No personal locks recorded';
  }
  const items = locks.map((lock) => {
    const applied = `${escapeXml(lock.ownerName)} — applied ${escapeXml(formatUtcTimestamp(lock.appliedAt))}`;
    if (lock.active) {
      return `<li>${applied} (active)</li>`;
    }
    const removedBy = lock.removedByName ?? FORMER_USER_NAME;
    const removedAt = lock.removedAt ? formatUtcTimestamp(lock.removedAt) : '';
    const reason = lock.removalReason
      ? ` — reason: &quot;${escapeXml(lock.removalReason)}&quot;`
      : '';
    return `<li>${applied}; removed by ${escapeXml(removedBy)} at ${escapeXml(removedAt)}${reason}</li>`;
  });
  return `<ul>${items.join('')}</ul>`;
}

/**
 * Renders a clearance sheet into strict Confluence Storage Format XHTML.
 * Every dynamic value is XML-escaped.
 */
export function renderConfluenceStorage(sheet: ClearanceSheetData): string {
  const workOrderLine = sheet.issueTitle
    ? `${sheet.issueKey} — ${sheet.issueTitle}`
    : sheet.issueKey;

  const zoneHtml =
    sheet.zoneDevices.length > 0
      ? `<ul>${sheet.zoneDevices
          .map(
            (device) =>
              `<li><strong>${escapeXml(device.deviceId)}</strong> — ${escapeXml(device.name)}</li>`,
          )
          .join('')}</ul>`
      : '<p>None</p>';

  const energyRowsHtml = sheet.energyTable
    .map((row) => {
      const roleParts: string[] = [];
      if (row.inZone) roleParts.push('Work zone');
      if (row.isCutPoint) roleParts.push('Cut point');
      const roleText = roleParts.length > 0 ? roleParts.join(', ') : '—';
      return (
        '<tr>' +
        `<td><code>${escapeXml(row.deviceId)}</code></td>` +
        `<td>${escapeXml(row.name)}</td>` +
        `<td>${escapeXml(row.typeLabel)}</td>` +
        `<td><strong>${escapeXml(row.stateLabel)}</strong> (${escapeXml(row.lineStyleCue)})</td>` +
        `<td>${String(row.activeLockCount)}</td>` +
        `<td>${escapeXml(roleText)}</td>` +
        '</tr>'
      );
    })
    .join('');

  const switchingListHtml =
    sheet.switchingSteps.length > 0
      ? `<ol>${sheet.switchingSteps
          .map((step) => {
            const statusSuffix = step.statusLabel
              ? ` <em>[${escapeXml(step.statusLabel)}]</em>`
              : '';
            return `<li>${escapeXml(step.text)}${statusSuffix}</li>`;
          })
          .join('')}</ol>`
      : '<p>No switching steps.</p>';

  const cutPointRowsHtml = sheet.cutPoints
    .map((point) => {
      const label = formatDeviceTitle(point.name, point.deviceId);
      return (
        '<tr>' +
        `<td>${String(point.stepIndex)}</td>` +
        `<td><strong>${escapeXml(label)}</strong><br/>${escapeXml(point.typeLabel)} — ${escapeXml(point.energyStateLabel)}</td>` +
        `<td>${escapeXml(point.openedSummary)}</td>` +
        `<td>${formatLockCellHtml(point.locks)}</td>` +
        '</tr>'
      );
    })
    .join('');

  const cutPointsTableHtml =
    sheet.cutPoints.length > 0
      ? '<table>' +
        '<thead><tr><th>Order</th><th>Cut point</th><th>Opened by and when</th><th>Personal locks</th></tr></thead>' +
        `<tbody>${cutPointRowsHtml}</tbody>` +
        '</table>'
      : '<p>No cut points required.</p>';

  const dischargeHtml =
    sheet.dischargeSteps.length > 0
      ? '<h3>Stored-energy discharge</h3>' +
        `<ul>${sheet.dischargeSteps
          .map((step) => `<li>Step ${String(step.stepIndex)}: ${escapeXml(step.text)}</li>`)
          .join('')}</ul>`
      : '';

  const testsHtml =
    sheet.tests.length > 0
      ? '<table>' +
        '<thead><tr><th>Location</th><th>Result</th><th>Status</th><th>Tester</th><th>Recorded at</th></tr></thead>' +
        `<tbody>${sheet.tests
          .map(
            (test) =>
              '<tr>' +
              `<td>${escapeXml(formatDeviceTitle(test.locationName, test.locationId))}</td>` +
              `<td><strong>${escapeXml(test.resultLabel)}</strong></td>` +
              `<td>${escapeXml(test.validityLabel)}</td>` +
              `<td>${escapeXml(test.testerName)}</td>` +
              `<td>${escapeXml(formatUtcTimestamp(test.recordedAt))}</td>` +
              '</tr>',
          )
          .join('')}</tbody>` +
        '</table>'
      : '<p>No test for dead recorded.</p>';

  const groundsHtml =
    sheet.grounds.length > 0
      ? '<table>' +
        '<thead><tr><th>Location</th><th>Applied by</th><th>Applied at</th><th>Removed by</th><th>Removed at</th></tr></thead>' +
        `<tbody>${sheet.grounds
          .map(
            (ground) =>
              '<tr>' +
              `<td>${escapeXml(formatDeviceTitle(ground.locationName, ground.locationId))}</td>` +
              `<td>${escapeXml(ground.appliedByName)}</td>` +
              `<td>${escapeXml(formatUtcTimestamp(ground.appliedAt))}</td>` +
              `<td>${escapeXml(ground.removedByName ?? 'Active')}</td>` +
              `<td>${escapeXml(ground.removedAt ? formatUtcTimestamp(ground.removedAt) : 'Active')}</td>` +
              '</tr>',
          )
          .join('')}</tbody>` +
        '</table>'
      : '<p>No grounds recorded.</p>';

  const removalsHtml =
    sheet.supervisorRemovals.length > 0
      ? '<table>' +
        '<thead><tr><th>Device</th><th>Lock owner</th><th>Removed by</th><th>Removed at</th><th>Reason</th></tr></thead>' +
        `<tbody>${sheet.supervisorRemovals
          .map(
            (removal) =>
              '<tr>' +
              `<td>${escapeXml(formatDeviceTitle(removal.deviceName, removal.deviceId))}</td>` +
              `<td>${escapeXml(removal.lockOwnerName)}</td>` +
              `<td>${escapeXml(removal.removedByName)}</td>` +
              `<td>${escapeXml(formatUtcTimestamp(removal.removedAt))}</td>` +
              `<td>${escapeXml(removal.reason)}</td>` +
              '</tr>',
          )
          .join('')}</tbody>` +
        '</table>'
      : '<p>None</p>';

  const restoreHtml =
    sheet.restoreSteps.length > 0
      ? `<ol>${sheet.restoreSteps
          .map((step) =>
            step.kind === 'hold_open'
              ? `<li><strong>[Hold open]</strong> ${escapeXml(step.text)}</li>`
              : `<li>${escapeXml(step.text)}</li>`,
          )
          .join('')}</ol>`
      : '<p>No restore steps.</p>';

  const signOffHtml =
    '<table>' +
    '<thead><tr><th>Role</th><th>Name</th><th>Date / Time</th></tr></thead>' +
    '<tbody>' +
    '<tr><td><strong>Planner</strong></td><td>______________________________</td><td>_______________________</td></tr>' +
    '<tr><td><strong>Crew</strong></td><td>______________________________</td><td>_______________________</td></tr>' +
    '</tbody>' +
    '</table>';

  return (
    '<table><tbody>' +
    `<tr><th>Work order</th><td>${escapeXml(workOrderLine)}</td></tr>` +
    `<tr><th>Site</th><td>${escapeXml(sheet.siteName)}</td></tr>` +
    `<tr><th>Status</th><td><strong>${escapeXml(sheet.statusSummary)}</strong></td></tr>` +
    `<tr><th>Generated</th><td>${escapeXml(formatUtcTimestamp(sheet.generatedAt))}</td></tr>` +
    '</tbody></table>' +
    '<h2>1. Work zone</h2>' +
    zoneHtml +
    '<h2>2. Energy state table</h2>' +
    '<p>Energy states include line-style cues and text labels so the record reads clearly in grayscale.</p>' +
    '<table>' +
    '<thead><tr><th>Device ID</th><th>Name</th><th>Type</th><th>Energy state</th><th>Active locks</th><th>Role</th></tr></thead>' +
    `<tbody>${energyRowsHtml}</tbody>` +
    '</table>' +
    '<h2>3. Switching order and personal locks</h2>' +
    switchingListHtml +
    cutPointsTableHtml +
    dischargeHtml +
    '<h2>4. Test for dead</h2>' +
    testsHtml +
    '<h2>5. Grounds</h2>' +
    groundsHtml +
    '<h2>6. Supervisor lock removals</h2>' +
    removalsHtml +
    '<h2>7. Restore order</h2>' +
    restoreHtml +
    '<h2>8. Sign-off</h2>' +
    signOffHtml +
    '<hr/>' +
    `<p><em>${escapeXml(sheet.disclaimer)}</em></p>`
  );
}

async function defaultFetchIssueSummary(issueId: string): Promise<string | null> {
  try {
    const res = await asUser().requestJira(
      route`/rest/api/3/issue/${issueId}?fields=summary`,
      { headers: { Accept: 'application/json' } },
    );
    if (!res.ok) {
      return null;
    }
    const body = (await res.json()) as { fields?: { summary?: unknown } };
    return readText(body.fields?.summary);
  } catch {
    return null;
  }
}

function collectSheetAccountIds(
  caller: IssueCallerContext,
  job: JobRecord,
  locks: readonly LockRecord[],
  tests: readonly DeadTestRecord[],
  grounds: readonly GroundRecord[],
  events: readonly EventRecord[],
): string[] {
  const ids: (string | null)[] = [
    caller.accountId,
    job.zone?.savedBy ?? null,
    ...job.crew.map((member) => member.accountId),
    ...locks.flatMap((lock) => [lock.accountId, lock.removedBy]),
    ...tests.map((test) => test.accountId),
    ...grounds.flatMap((ground) => [ground.appliedBy, ground.removedBy]),
    ...events.flatMap((event) => [
      event.actor,
      readId(event.payload, 'lockOwner'),
      readId(event.payload, 'appliedBy'),
    ]),
  ];
  return ids.filter((id): id is string => id !== null);
}

interface LoadedSheetContext {
  site: SiteRecord;
  job: JobRecord;
  sheet: ClearanceSheetData;
  existingPage: ClearanceSheetPageRef | null;
}

async function loadSheetContext(
  deps: SheetServiceDeps,
  caller: IssueCallerContext,
  site: SiteRecord,
  job: JobRecord,
): Promise<LoadedSheetContext> {
  const [devices, links, locks, tests, grounds, history, issueTitle, siteJobs] =
    await Promise.all([
      listDevicesBySite(deps.db, site.id),
      listLinksBySite(deps.db, site.id),
      listLocksByJob(deps.db, job.id),
      listTestsByJob(deps.db, job.id),
      listGroundsByJob(deps.db, job.id),
      listJobHistory(deps.db, job),
      (deps.fetchIssueSummary ?? defaultFetchIssueSummary)(caller.issueId),
      listJobsBySite(deps.db, site.id),
    ]);

  const otherJobs = siteJobs.filter((item) => item.id !== job.id);
  const otherJobIds = otherJobs.map((item) => item.id);
  const [otherLocks, otherActiveGrounds] =
    otherJobIds.length > 0
      ? await Promise.all([
          listLocksForJobs(deps.db, otherJobIds),
          listActiveGroundsForJobs(deps.db, otherJobIds),
        ])
      : [[], []];
  const otherActiveLocks = activeLocks(otherLocks);
  const siteLocks = otherLocks.length > 0 ? [...locks, ...otherLocks] : locks;

  const peerIssueIds = collectPeerIssueIds(
    otherJobs,
    otherActiveLocks,
    otherActiveGrounds,
  );
  const [otherIssueMeta, siteEvents, people] = await Promise.all([
    peerIssueIds.length > 0
      ? resolveIssueMeta(peerIssueIds, deps.lookupIssues)
      : Promise.resolve({}),
    job.zone && tests.length > 0
      ? listSiteEventsSince(deps.db, site.id, job.zone.savedAt)
      : Promise.resolve<EventRecord[]>([]),
    resolvePeople(
      collectSheetAccountIds(caller, job, locks, tests, grounds, history),
      deps.lookupNames,
    ),
  ]);
  const peerJobs = buildActivePeerJobs(
    otherJobs,
    otherActiveLocks,
    otherActiveGrounds,
    otherIssueMeta,
  );

  const status = evaluateJob({
    devices,
    links,
    zone: job.zone!,
    plan: job.plan!,
    planCurrent:
      job.planHash === hashPlanInputs(job.zone!.deviceIds, devices, links),
    crew: job.crew,
    locks,
    siteLocks,
    peerJobs,
    tests,
    grounds,
    siteEvents,
    people,
  });

  const generatedAt = (deps.now ?? (() => new Date().toISOString()))();
  const sheet = buildClearanceSheet({
    site,
    devices,
    links,
    job,
    locks,
    siteLocks,
    tests,
    grounds,
    events: history,
    walk: status.walk,
    readiness: status.readiness,
    people,
    issueId: caller.issueId,
    issueKey: caller.issueKey,
    issueTitle,
    generatedAt,
  });

  return {
    site,
    job,
    sheet,
    existingPage: extractLatestSavedPage(history),
  };
}

/**
 * Read-only clearance sheet loader for Planner, Crew, and Viewer.
 * Writes nothing to Forge SQL; Strangers without Browse permission are refused.
 */
export async function getClearanceSheet(
  deps: SheetServiceDeps,
  caller: IssueCallerContext,
): Promise<Result<ClearanceSheetSnapshot>> {
  const roleRes = await resolveIssueRole(deps, caller);
  if (!roleRes.ok) {
    return roleRes;
  }
  const role = roleRes.data;

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    return ok({
      role,
      hasNetwork: false,
      hasZone: false,
      jobVersion: null,
      sheet: null,
      page: null,
    });
  }

  const job = await findJobByIssue(deps.db, site.id, caller.issueId);
  if (!job || !job.zone || !job.plan) {
    return ok({
      role,
      hasNetwork: true,
      hasZone: false,
      jobVersion: job?.version ?? null,
      sheet: null,
      page: null,
    });
  }

  const loaded = await loadSheetContext(deps, caller, site, job);
  return ok({
    role,
    hasNetwork: true,
    hasZone: true,
    jobVersion: loaded.job.version,
    sheet: loaded.sheet,
    page: loaded.existingPage,
  });
}

/**
 * Builds the clearance sheet from stored records and events, then creates or
 * updates a single Confluence page for the work order. Planner-only.
 */
export async function generateClearanceSheet(
  deps: SheetServiceDeps,
  caller: IssueCallerContext,
  rawPayload: unknown,
): Promise<Result<GenerateClearanceSheetResult>> {
  const roleRes = await resolveIssueRole(deps, caller);
  if (!roleRes.ok) {
    return roleRes;
  }
  const plannerErr = requirePlannerRole(roleRes.data);
  if (plannerErr) {
    return err(
      'FORBIDDEN',
      'Only a Planner (project administrator) can generate or update the Confluence clearance sheet. You can still use the printable view.',
    );
  }

  const versionRes = parseJobVersion(rawPayload);
  if (!versionRes.ok) {
    return versionRes;
  }
  const expectedVersion = versionRes.data;

  const site = await findSiteByProjectId(deps.db, caller.projectId);
  if (!site) {
    return err(
      'NOT_FOUND',
      'This project has no Deadbus network yet. Set up the network before generating a clearance sheet.',
    );
  }

  const job = await findJobByIssue(deps.db, site.id, caller.issueId);
  if (!job || !job.zone || !job.plan) {
    return err(
      'VALIDATION_ERROR',
      'Set a work zone for this work order before generating a clearance sheet.',
    );
  }

  if (job.version !== expectedVersion) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }

  const loaded = await loadSheetContext(deps, caller, site, job);
  const { sheet, existingPage } = loaded;
  const storageHtml = renderConfluenceStorage(sheet);
  const input = (rawPayload ?? {}) as Partial<GenerateClearanceSheetInput>;
  const requestedSpaceId = readText(input.spaceId);

  // The version goes up before Confluence is called, so two Planners pressing
  // Generate at once cannot both create a page. A failure puts it back.
  const bumped = await updateJobCrewWithVersion(
    deps.db,
    job.id,
    job.crew,
    expectedVersion,
  );
  if (bumped === 0) {
    return err('CONFLICT', CONFLICT_MESSAGE);
  }
  const nextJobVersion = expectedVersion + 1;
  const undoBump = () =>
    restoreJobVersion(deps.db, job.id, nextJobVersion, expectedVersion).catch(() => 0);

  const saveToConfluence = async (): Promise<
    Result<{
      action: 'created' | 'updated';
      savedPage: ConfluencePageRecord;
      spaceKey: string | null;
      spaceName: string | null;
    }>
  > => {
    let action: 'created' | 'updated';
    let spaceKey: string | null;
    let spaceName: string | null;
    let savedPage: ConfluencePageRecord;

    // A linked page that was deleted in Confluence (in the trash or purged) is
    // recreated in the same space instead of leaving the work order stuck.
    let livePage: ConfluencePageRecord | null = null;
    if (existingPage) {
      const fallbackBase = extractConfluenceBaseUrl(existingPage.webUrl);
      const livePageRes = await findConfluencePageById(
        deps,
        existingPage.pageId,
        fallbackBase,
      );
      if (!livePageRes.ok) {
        return livePageRes;
      }
      livePage = livePageRes.data;
    }

    if (existingPage && livePage) {
      const fallbackBase = extractConfluenceBaseUrl(existingPage.webUrl);
      const updateBase = extractConfluenceBaseUrl(livePage.webUrl) ?? fallbackBase;
      const updateRes = await updateConfluencePage(
        deps,
        {
          pageId: existingPage.pageId,
          title: sheet.title,
          storageHtml,
          currentVersion: livePage.version,
          versionMessage: `Updated clearance sheet for ${sheet.issueKey} from latest events`,
        },
        updateBase,
      );
      if (!updateRes.ok) {
        return updateRes;
      }

      action = 'updated';
      savedPage = updateRes.data;
      spaceKey = existingPage.spaceKey;
      spaceName = existingPage.spaceName;
    } else {
      const targetSpaceId = existingPage?.spaceId ?? requestedSpaceId;
      if (!targetSpaceId) {
        return err(
          'VALIDATION_ERROR',
          'Choose a Confluence space before generating the clearance sheet.',
        );
      }

      const spaceRes = await getConfluenceSpaceById(deps, targetSpaceId);
      if (!spaceRes.ok) {
        return spaceRes;
      }
      spaceKey = spaceRes.data.key;
      spaceName = spaceRes.data.name;

      const existingByTitle = await findConfluencePageByTitle(
        deps,
        targetSpaceId,
        sheet.title,
      );
      if (!existingByTitle.ok) {
        return existingByTitle;
      }

      if (existingByTitle.data) {
        const updateBase =
          extractConfluenceBaseUrl(existingByTitle.data.webUrl) ??
          spaceRes.data.baseUrl;
        const updateRes = await updateConfluencePage(
          deps,
          {
            pageId: existingByTitle.data.id,
            title: sheet.title,
            storageHtml,
            currentVersion: existingByTitle.data.version,
            versionMessage: `Updated clearance sheet for ${sheet.issueKey} from latest events`,
          },
          updateBase,
        );
        if (!updateRes.ok) {
          return updateRes;
        }
        action = 'updated';
        savedPage = updateRes.data;
      } else {
        const createRes = await createConfluencePage(
          deps,
          {
            spaceId: targetSpaceId,
            title: sheet.title,
            storageHtml,
          },
          spaceRes.data.baseUrl,
        );
        if (!createRes.ok) {
          return createRes;
        }
        action = 'created';
        savedPage = createRes.data;
      }
    }
    return ok({ action, savedPage, spaceKey, spaceName });
  };

  let saved;
  try {
    saved = await saveToConfluence();
  } catch (error: unknown) {
    await undoBump();
    throw error;
  }
  if (!saved.ok) {
    await undoBump();
    return saved;
  }
  const { action, savedPage, spaceKey, spaceName } = saved.data;

  const savedAt = sheet.generatedAt;
  const pageRef: ClearanceSheetPageRef = {
    pageId: savedPage.id,
    spaceId: savedPage.spaceId,
    spaceKey,
    spaceName,
    title: savedPage.title,
    version: savedPage.version,
    webUrl: savedPage.webUrl,
    diagramMode: sheet.diagramMode,
    savedAt,
    savedBy: caller.accountId,
  };

  const logErr = await recordJobEvent(deps.db, {
    siteId: site.id,
    jobId: job.id,
    kind: 'clearance_sheet_saved',
    actor: caller.accountId,
    at: savedAt,
    payload: {
      pageId: pageRef.pageId,
      spaceId: pageRef.spaceId,
      spaceKey: pageRef.spaceKey,
      spaceName: pageRef.spaceName,
      title: pageRef.title,
      version: pageRef.version,
      webUrl: pageRef.webUrl,
      diagramMode: pageRef.diagramMode,
      action,
      jobVersion: nextJobVersion,
    },
  });
  if (logErr) {
    return logErr;
  }

  return ok({ action, jobVersion: nextJobVersion, page: pageRef, sheet });
}
