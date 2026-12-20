import {
  buildGraph,
  checkIsolation,
  compareIds,
  findLivePathsToZone,
  isServiceableSourceType,
  isSourceDeviceType,
  isSwitchDeviceType,
  planPartialRestore,
  walkNetwork,
  type EnergyState,
  type IsolationPlan,
  type LivePath,
  type Network,
  type PeerJob,
  type PlanStep,
  type WalkResult,
} from '../engine';
import type {
  CrewMember,
  DeadTestRecord,
  EventRecord,
  GroundRecord,
  JobZone,
  LockRecord,
  SiteDevice,
  SiteLink,
} from './types';

export type MissingCode =
  | 'PLAN_OUT_OF_DATE'
  | 'ZONE_LIVE'
  | 'NOT_ISOLATED'
  | 'CUT_POINTS'
  | 'CREW_EMPTY'
  | 'CREW_LOCKS'
  | 'LOCK_OUTSIDE_PLAN'
  | 'DEAD_TEST'
  | 'GROUNDS'
  | 'GROUND_OUTSIDE_PLAN';

export interface MissingItem {
  code: MissingCode;
  text: string;
}

/** Why the work zone is live, or how it could become live without warning. */
export interface LiveReason {
  /**
   * live: an energized path through closed devices.
   * could_close: the path has an open switch that nobody has locked.
   * stored: the device is its own stored-energy source.
   */
  kind: 'live' | 'could_close' | 'stored';
  path: LivePath;
  text: string;
  /** Cut point of the plan that breaks this path. */
  cutPointId: string | null;
  /** Other sources whose energy also reaches the work zone, one path each. */
  otherFeeds?: OtherFeed[];
}

export interface OtherFeed {
  sourceId: string;
  summary: string;
  /** Transformer the energy back-feeds through, or null. */
  backFeedVia: string | null;
}

/**
 * Name of the transformer a path back-feeds through: energy from a source
 * other than the utility feed passing a transformer. Null when there is none.
 */
export function backFeedVia(
  deviceIds: readonly string[],
  devices: readonly Pick<SiteDevice, 'id' | 'type' | 'name'>[],
): string | null {
  const byId = new Map(devices.map((device) => [device.id, device]));
  const source = deviceIds[0] === undefined ? undefined : byId.get(deviceIds[0]);
  if (!source || source.type === 'utility_feed') {
    return null;
  }
  const transformer = deviceIds
    .slice(1)
    .map((id) => byId.get(id))
    .find((device) => device?.type === 'transformer');
  return transformer?.name ?? null;
}

export interface CutPointStatus {
  deviceId: string;
  name: string;
  state: EnergyState;
  open: boolean;
  lockedBy: string[];
}

/**
 * missing: no test since the work zone was saved.
 * outdated: a dead result from before the network or the locks changed.
 */
export type TestStatus = 'missing' | 'not_dead' | 'outdated' | 'dead';

export interface TestPointStatus {
  deviceId: string;
  name: string;
  status: TestStatus;
  /** The newest test here since the work zone was saved. */
  latest: DeadTestRecord | null;
}

export type StepState = 'done' | 'next' | 'todo';

export interface StepProgress {
  index: number;
  state: StepState;
  label: string;
  energy: EnergyState | null;
}

export interface Readiness {
  ready: boolean;
  status: EnergyState;
  planCurrent: boolean;
  missing: MissingItem[];
  live: LiveReason | null;
  cutPoints: CutPointStatus[];
  testPoints: TestPointStatus[];
  steps: StepProgress[];
  /** Live restore order adjusted for active peer jobs on the site. */
  restoreSteps: PlanStep[];
  nextStep: string;
}

export interface ReadinessInput {
  devices: readonly SiteDevice[];
  links: readonly SiteLink[];
  zone: JobZone;
  plan: IsolationPlan;
  /** False when the network no longer matches the one the plan was made for. */
  planCurrent: boolean;
  crew: readonly CrewMember[];
  locks: readonly LockRecord[];
  /**
   * All locks across every work order on the site (defaults to `locks`).
   * Drives physical energy state, isolation checks, and continuous-lock test validity.
   */
  siteLocks?: readonly LockRecord[];
  /** Active peer jobs on the site that may require switches to stay open during restore. */
  peerJobs?: readonly PeerJob[];
  tests: readonly DeadTestRecord[];
  grounds: readonly GroundRecord[];
  /** Site events recorded since the work zone was saved. */
  siteEvents: readonly EventRecord[];
  people: Readonly<Record<string, string>>;
}

export interface JobStatus {
  walk: WalkResult;
  readiness: Readiness;
}

const NETWORK_SAVE_KINDS: ReadonlySet<string> = new Set([
  'site_saved',
  'site_imported',
  'site_seeded',
]);

/**
 * Everything the plan depends on: the zone, the devices' types and self-closing
 * flags, and how they connect. Names, positions and switch states are left out,
 * so renaming or switching a device does not outdate the plan.
 */
export function planFingerprint(
  zoneDeviceIds: readonly string[],
  devices: readonly SiteDevice[],
  links: readonly SiteLink[],
): string {
  return JSON.stringify({
    zone: [...new Set(zoneDeviceIds)].sort(compareIds),
    devices: [...devices]
      .sort((a, b) => compareIds(a.id, b.id))
      .map((device) => [device.id, device.type, device.canSelfClose]),
    links: [...links]
      .sort((a, b) => compareIds(a.id, b.id))
      .map((link) => [link.id, link.from, link.to]),
  });
}

export function activeLocks(locks: readonly LockRecord[]): LockRecord[] {
  return locks.filter((lock) => lock.removedAt === null);
}

export function activeGrounds(grounds: readonly GroundRecord[]): GroundRecord[] {
  return grounds.filter((ground) => ground.removedAt === null);
}

/** True when at least one lock was on the device at every moment since `since`. */
function lockedSince(
  deviceId: string,
  since: string,
  locks: readonly LockRecord[],
): boolean {
  let coveredTo = since;
  for (const lock of [...locks].sort((a, b) => compareIds(a.appliedAt, b.appliedAt))) {
    if (lock.deviceId !== deviceId || lock.appliedAt > coveredTo) {
      continue;
    }
    if (lock.removedAt === null) {
      return true;
    }
    if (lock.removedAt > coveredTo) {
      coveredTo = lock.removedAt;
    }
  }
  return false;
}

function latestTest(
  location: string,
  tests: readonly DeadTestRecord[],
): DeadTestRecord | null {
  let latest: DeadTestRecord | null = null;
  for (const test of tests) {
    if (
      test.location === location &&
      (latest === null ||
        test.recordedAt > latest.recordedAt ||
        // Same instant: the worse result stands.
        (test.recordedAt === latest.recordedAt && test.result === 'not_dead'))
    ) {
      latest = test;
    }
  }
  return latest;
}

function testStatus(
  test: DeadTestRecord | null,
  cutPointIds: readonly string[],
  input: ReadinessInput,
): TestStatus {
  if (!test) {
    return 'missing';
  }
  if (test.result !== 'dead') {
    return 'not_dead';
  }
  const disturbed = input.siteEvents.some(
    (event) =>
      event.at >= test.recordedAt &&
      (NETWORK_SAVE_KINDS.has(event.kind) ||
        (event.kind === 'device_toggled' &&
          cutPointIds.includes(String(event.payload.deviceId)))),
  );
  const allSiteLocks = input.siteLocks ?? input.locks;
  const heldLocked = cutPointIds.every((id) =>
    lockedSince(id, test.recordedAt, allSiteLocks),
  );
  return disturbed || !heldLocked ? 'outdated' : 'dead';
}

function findLiveReason(
  network: Network,
  zoneIds: readonly string[],
  lockedIds: readonly string[],
  cutPointIds: readonly string[],
): LiveReason | null {
  const openSwitchIds = network.devices
    .filter((device) => isSwitchDeviceType(device.type) && device.state === 'open')
    .map((device) => device.id);
  // A feed from outside says more than a device's own stored energy, so each
  // search first looks with the zone's own stored energy left out.
  const zoneSet = new Set(zoneIds);
  const fedNetwork: Network = {
    links: network.links,
    devices: network.devices.map((device) =>
      zoneSet.has(device.id) && isServiceableSourceType(device.type)
        ? { ...device, type: 'bus' as const }
        : device,
    ),
  };
  const search = (options: Parameters<typeof walkNetwork>[1]) =>
    findLivePathsToZone(fedNetwork, walkNetwork(fedNetwork, options), zoneIds)[0] ??
    findLivePathsToZone(network, walkNetwork(network, options), zoneIds)[0];
  // What is energized right now comes first. Only then what could close.
  const tiers: Parameters<typeof walkNetwork>[1][] = [
    { lockedDeviceIds: [...lockedIds, ...openSwitchIds] },
    { lockedDeviceIds: lockedIds },
    { lockedDeviceIds: lockedIds, treatUnlockedTieAsLive: true },
  ];
  let path: LivePath | undefined;
  let found = tiers[0];
  for (const options of tiers) {
    path = search(options);
    if (path) {
      found = options;
      break;
    }
  }
  if (!path) {
    return null;
  }

  const nameOf = (id: string) =>
    network.devices.find((device) => device.id === id)?.name ?? id;
  const target = nameOf(path.targetId);
  const source = nameOf(path.sourceId);
  const cutPointId = path.deviceIds.find((id) => cutPointIds.includes(id)) ?? null;
  const primarySourceId = path.sourceId;
  // Each other source on its own: the path its energy takes to the work zone.
  const otherFeeds: OtherFeed[] = walkNetwork(fedNetwork, found)
    .activeSourceIds.filter((id) => id !== primarySourceId)
    .sort(compareIds)
    .flatMap((sourceId) => {
      const alone: Network = {
        links: fedNetwork.links,
        devices: fedNetwork.devices.map((device) =>
          device.id !== sourceId && isSourceDeviceType(device.type)
            ? { ...device, type: 'bus' as const }
            : device,
        ),
      };
      const feed = findLivePathsToZone(alone, walkNetwork(alone, found), zoneIds)[0];
      return feed
        ? [
            {
              sourceId,
              summary: feed.summary,
              backFeedVia: backFeedVia(feed.deviceIds, network.devices),
            },
          ]
        : [];
    });
  const backFeed = backFeedVia(path.deviceIds, network.devices);
  const backFeedText = backFeed ? ` The energy back-feeds through ${backFeed}.` : '';

  if (path.deviceIds.length === 1) {
    return {
      kind: 'stored',
      path,
      cutPointId,
      text: `${target} holds its own stored energy.`,
    };
  }
  const openId = path.deviceIds.find((id) => openSwitchIds.includes(id));
  if (openId !== undefined) {
    return {
      kind: 'could_close',
      path,
      cutPointId,
      otherFeeds,
      text: `${target} could become live from ${source}. ${nameOf(openId)} is open but not locked, so it could close.${backFeedText}`,
    };
  }
  const targetType = network.devices.find((device) => device.id === path.targetId)?.type;
  const stored =
    targetType !== undefined && isServiceableSourceType(targetType)
      ? ' It also holds its own stored energy.'
      : '';
  return {
    kind: 'live',
    path,
    cutPointId,
    otherFeeds,
    text: `${target} is still live from ${source}.${backFeedText}${stored}`,
  };
}

function trackSteps(
  plan: IsolationPlan,
  cutPoints: readonly CutPointStatus[],
  testsByDevice: ReadonlyMap<string, TestStatus>,
  groundedIds: ReadonlySet<string>,
  walk: WalkResult,
): StepProgress[] {
  const pointById = new Map(cutPoints.map((point) => [point.deviceId, point]));
  const opensInPlan = new Set(
    plan.switchingSteps
      .filter((step) => step.kind === 'open')
      .flatMap((step) => step.deviceIds),
  );
  const allJobLocked = cutPoints.every(
    (point) => point.state === 'LOCKED' && point.lockedBy.length > 0,
  );
  const testResults = [...testsByDevice.values()];
  const allDead = allJobLocked && testResults.every((status) => status === 'dead');

  const describe = (
    step: PlanStep,
  ): { done: boolean; label: string; energy: EnergyState | null } => {
    const id = step.deviceIds[0] ?? '';
    const point = pointById.get(id);
    const energy = point?.state ?? walk.deviceStates[id] ?? null;
    switch (step.kind) {
      case 'open':
        return point?.open
          ? { done: true, label: 'Done', energy: null }
          : { done: false, label: 'Not done', energy };
      case 'lock':
        if (point?.state === 'LOCKED' && point.lockedBy.length > 0) {
          return { done: true, label: 'Done', energy };
        }
        if (point?.state === 'LOCKED') {
          return { done: false, label: 'Locked by other job', energy };
        }
        return point && !point.open && opensInPlan.has(id)
          ? { done: false, label: 'Pending', energy: null }
          : { done: false, label: 'Not locked', energy };
      case 'test':
        if (allDead) {
          return { done: true, label: 'Done', energy: 'PROVEN_DEAD' };
        }
        return {
          done: false,
          label: testResults.includes('not_dead') ? 'Not dead' : 'Not done',
          energy: null,
        };
      case 'discharge':
        // Nothing records a discharge: the dead test that follows proves it.
        return { done: allDead, label: allDead ? 'Done' : 'Not done', energy: null };
      default: {
        const done = allDead && step.deviceIds.every((item) => groundedIds.has(item));
        return { done, label: done ? 'On' : 'Off', energy: null };
      }
    }
  };

  let nextFound = false;
  return plan.switchingSteps.map((step) => {
    const { done, label, energy } = describe(step);
    let state: StepState = done ? 'done' : 'todo';
    if (!done && !nextFound) {
      nextFound = true;
      state = 'next';
    }
    return { index: step.index, state, label, energy };
  });
}

/** Why a test for dead cannot be recorded now, or null when it can. */
export function testBlocker(
  readiness: Pick<Readiness, 'planCurrent' | 'cutPoints'>,
  groundsOn = 0,
): string | null {
  if (groundsOn > 0) {
    return 'Remove the grounds before a new test for dead. A test taken with grounds on always reads dead and proves nothing.';
  }
  if (!readiness.planCurrent) {
    return 'The network changed after this plan was made. A Planner must save the work zone again before testing.';
  }
  const waiting = readiness.cutPoints.filter(
    (point) => !point.open || point.lockedBy.length === 0,
  );
  return waiting.length > 0
    ? `Lock all cut points before testing. Not open and locked yet: ${waiting
        .map((point) => point.deviceId)
        .join(', ')}.`
    : null;
}

/** The stop rule: what to do while the newest test somewhere was not dead. */
export function notDeadStop(
  testPoints: readonly TestPointStatus[],
): string | null {
  const names = testPoints
    .filter((point) => point.status === 'not_dead')
    .map((point) => point.name);
  return names.length > 0
    ? `Stop. The last test at ${names.join(', ')} was not dead. Do not apply grounds. Find the source and test again.`
    : null;
}

/** Why grounds cannot be applied now, or null when they can. */
export function groundBlocker(
  readiness: Pick<
    Readiness,
    'planCurrent' | 'cutPoints' | 'testPoints' | 'status' | 'missing'
  >,
): string | null {
  if (!readiness.planCurrent) {
    return 'The network changed after this plan was made. A Planner must save the work zone again before grounding.';
  }
  const stop = notDeadStop(readiness.testPoints);
  if (stop || readiness.status === 'PROVEN_DEAD') {
    return stop;
  }
  const waiting = readiness.testPoints.filter((point) => point.status !== 'dead');
  return waiting.length > 0
    ? `Record test for dead before grounding. Waiting for a DEAD result at ${waiting
        .map((point) => point.name)
        .join(', ')}.`
    : (readiness.missing[0]?.text ?? 'The work zone is not proven dead.');
}

function describeNextStep(
  plan: IsolationPlan,
  steps: readonly StepProgress[],
  cutPoints: readonly CutPointStatus[],
  testPoints: readonly TestPointStatus[],
  missing: readonly MissingItem[],
): string {
  if (missing.length === 0) {
    return 'Move this work order to Ready to work.';
  }
  if (missing[0]?.code === 'PLAN_OUT_OF_DATE') {
    return 'A Planner must save the work zone again.';
  }
  const next = steps.find((step) => step.state === 'next');
  const step = plan.switchingSteps.find((item) => item.index === next?.index);
  const isProof = step !== undefined && step.kind !== 'open' && step.kind !== 'lock';
  const stop = notDeadStop(testPoints);
  if (isProof && stop) {
    return stop;
  }
  if (step) {
    const point = cutPoints.find((item) => item.deviceId === step.deviceIds[0]);
    if (step.kind === 'lock' && point && !point.open) {
      return `Open ${point.name} before locking it.`;
    }
    return step.text.endsWith('.') ? step.text : `${step.text}.`;
  }
  return missing[0]?.text ?? '';
}

/**
 * The single verdict on a work order. It reads stored data only, so the panel,
 * the work gate and any other caller always agree.
 */
export function evaluateJob(input: ReadinessInput): JobStatus {
  const { devices, links, zone, plan, planCurrent, people } = input;
  const network: Network = { devices, links };
  const deviceById = new Map(devices.map((device) => [device.id, device]));
  const nameOf = (id: string) => deviceById.get(id)?.name ?? id;
  const zoneIds = new Set(zone.deviceIds);
  const cutPointIds = plan.cutPoints.map((point) => point.deviceId);

  const locks = activeLocks(input.locks);
  const siteActiveLocks = activeLocks(input.siteLocks ?? input.locks);
  const siteLockedIds = [
    ...new Set(siteActiveLocks.map((lock) => lock.deviceId)),
  ].filter((id) => {
    const device = deviceById.get(id);
    return device !== undefined && isSwitchDeviceType(device.type);
  });
  const isOpen = (id: string) => deviceById.get(id)?.state === 'open';
  const isLockedOpen = (id: string) => isOpen(id) && siteLockedIds.includes(id);
  const lockedCount = cutPointIds.filter(isLockedOpen).length;
  const allLocked = lockedCount === cutPointIds.length;

  const isolated =
    allLocked &&
    !checkIsolation({
      graph: buildGraph(network),
      zone: { deviceIds: zone.deviceIds, linkIds: zone.linkIds },
      lockedDeviceIds: new Set(siteLockedIds),
      openAndLockIds: new Set<string>(),
    }).zoneReached;

  // Once every cut point holds, stored energy inside the zone is the crew's to
  // discharge and test, not a feed. Until then the device is its own source.
  const settled: Network = allLocked
    ? {
        links,
        devices: devices.map((device) =>
          zoneIds.has(device.id) && isServiceableSourceType(device.type)
            ? { ...device, type: 'bus' as const }
            : device,
        ),
      }
    : network;

  // A switch inside the zone is the equipment being worked on. Opening it does
  // not take its terminals dead, so it never counts as a break in the path.
  const live = findLiveReason(
    {
      links,
      devices: settled.devices.map((device) =>
        zoneIds.has(device.id) && isSwitchDeviceType(device.type)
          ? { ...device, state: 'closed' as const }
          : device,
      ),
    },
    zone.deviceIds,
    siteLockedIds.filter((id) => !zoneIds.has(id)),
    cutPointIds,
  );

  const recentTests = input.tests.filter((test) => test.recordedAt > zone.savedAt);
  const testPoints = zone.deviceIds.map((id): TestPointStatus => {
    const latest = latestTest(id, recentTests);
    return {
      deviceId: id,
      name: nameOf(id),
      status: testStatus(latest, cutPointIds, input),
      latest,
    };
  });
  const testsByDevice = new Map(
    testPoints.map((point) => [point.deviceId, point.status]),
  );
  const proven =
    planCurrent &&
    isolated &&
    live === null &&
    [...testsByDevice.values()].every((status) => status === 'dead');
  const status: EnergyState = live
    ? 'LIVE'
    : proven
      ? 'PROVEN_DEAD'
      : 'DEAD_UNPROVEN';

  const walk = walkNetwork(settled, {
    lockedDeviceIds: siteLockedIds,
    provenDeadIds: proven ? zone.deviceIds : [],
  });
  const cutPoints: CutPointStatus[] = plan.cutPoints.map((point) => ({
    deviceId: point.deviceId,
    name: nameOf(point.deviceId),
    state: walk.deviceStates[point.deviceId] ?? 'DEAD_UNPROVEN',
    open: isOpen(point.deviceId),
    lockedBy: [
      ...new Set(
        locks
          .filter((lock) => lock.deviceId === point.deviceId)
          .map((lock) => lock.accountId),
      ),
    ],
  }));
  const groundedIds = new Set(
    activeGrounds(input.grounds).map((ground) => ground.location),
  );

  const missing: MissingItem[] = [];
  const add = (code: MissingCode, text: string) => missing.push({ code, text });

  if (!planCurrent) {
    add(
      'PLAN_OUT_OF_DATE',
      'The network changed after this plan was made. A Planner must save the work zone again.',
    );
  }
  if (live) {
    add(
      'ZONE_LIVE',
      live.kind === 'live' && live.cutPointId
        ? live.text.replace(
            `from ${nameOf(live.path.sourceId)}.`,
            `from ${nameOf(live.path.sourceId)} via ${nameOf(live.cutPointId)}.`,
          )
        : live.text,
    );
  } else if (allLocked && !isolated) {
    add(
      'NOT_ISOLATED',
      'A source can still reach the work zone around the locked cut points. A Planner must save the work zone again.',
    );
  }
  if (!allLocked) {
    add(
      'CUT_POINTS',
      `${lockedCount} of ${cutPointIds.length} cut points are open and locked. Still to lock: ${cutPointIds
        .filter((id) => !isLockedOpen(id))
        .join(', ')}.`,
    );
  }
  for (const point of cutPoints) {
    if (point.lockedBy.length > 0 && !point.open) {
      add('CUT_POINTS', `${point.name} is locked but closed. Open it.`);
    }
  }
  if (input.crew.length === 0) {
    add('CREW_EMPTY', 'No crew member has joined this work order.');
  }
  for (const member of input.crew) {
    const unlocked = cutPoints.filter(
      (point) => !point.lockedBy.includes(member.accountId),
    );
    if (unlocked.length > 0) {
      add(
        'CREW_LOCKS',
        `${people[member.accountId] ?? 'Former user'} has not locked ${unlocked
          .map((point) => point.deviceId)
          .join(', ')}.`,
      );
    }
  }
  for (const id of new Set(locks.map((lock) => lock.deviceId))) {
    if (!cutPointIds.includes(id)) {
      add(
        'LOCK_OUTSIDE_PLAN',
        `${nameOf(id)} is locked for this work order but is not in the plan. Remove that lock.`,
      );
    }
  }
  for (const [id, result] of testsByDevice) {
    if (result === 'missing') {
      add('DEAD_TEST', `Test for dead is not recorded for ${nameOf(id)}.`);
    } else if (result === 'not_dead') {
      add('DEAD_TEST', `The last test at ${nameOf(id)} was not dead. Find the source and test again.`);
    } else if (result === 'outdated') {
      add(
        'DEAD_TEST',
        `The network or locks changed after the test at ${nameOf(id)}. Test for dead again.`,
      );
    }
  }
  const ungrounded = plan.groundLocations.filter((id) => !groundedIds.has(id));
  if (ungrounded.length > 0) {
    add('GROUNDS', `Grounds are not applied at ${ungrounded.map(nameOf).join(', ')}.`);
  }
  for (const id of groundedIds) {
    if (!plan.groundLocations.includes(id)) {
      add(
        'GROUND_OUTSIDE_PLAN',
        `${nameOf(id)} is grounded for this work order but is not in the plan. Remove that ground.`,
      );
    }
  }

  const steps = trackSteps(plan, cutPoints, testsByDevice, groundedIds, walk);
  const restoreSteps =
    input.peerJobs && input.peerJobs.length > 0
      ? planPartialRestore({
          network,
          restoreSteps: plan.restoreSteps,
          peerJobs: input.peerJobs,
        }).steps
      : plan.restoreSteps.map((step) => ({
          ...step,
          deviceIds: [...step.deviceIds],
        }));

  return {
    walk,
    readiness: {
      ready: missing.length === 0,
      status,
      planCurrent,
      missing,
      live,
      cutPoints,
      testPoints,
      steps,
      restoreSteps,
      nextStep: describeNextStep(plan, steps, cutPoints, testPoints, missing),
    },
  };
}
