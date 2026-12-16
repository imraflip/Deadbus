import { buildGraph } from './graph';
import { normalizeZone } from './mincut';
import {
  compareIds,
  isServiceableSourceType,
  isSourceDeviceType,
  isSwitchDeviceType,
  type Network,
  type NetworkDevice,
  type NetworkGraph,
  type PlanStep,
  type Zone,
} from './types';
import { deviceConducts, isActiveSource, walkGraph } from './walk';

export interface PeerJob {
  jobId: string;
  /** Human-readable work order key or fallback label, e.g. "DEADBUS-2". */
  label: string;
  zone: Zone | null;
  cutPointIds?: readonly string[];
  lockedDeviceIds?: readonly string[];
  groundedDeviceIds?: readonly string[];
}

export interface PartialRestoreInput {
  network: Network;
  restoreSteps: readonly PlanStep[];
  peerJobs: readonly PeerJob[];
}

export interface HeldOpenSwitch {
  deviceId: string;
  peerLabels: string[];
}

export interface PartialRestoreResult {
  steps: PlanStep[];
  heldOpen: HeldOpenSwitch[];
  closedDeviceIds: string[];
}

export interface PartialRestoreViolation {
  peerJobId: string;
  peerLabel: string;
  deviceId: string;
  reason: 'locked_by_peer' | 'peer_cut_point' | 'energizes_peer_zone';
}

export interface PartialRestoreCheck {
  safe: boolean;
  violations: PartialRestoreViolation[];
}

const ORPHANED_LABEL = 'a deleted work item (orphaned)';

function formatPeerLabels(rawLabels: readonly string[]): {
  display: string[];
  text: string;
  plural: boolean;
} {
  let orphanCount = 0;
  const named = new Set<string>();
  for (const label of rawLabels) {
    if (label === ORPHANED_LABEL) {
      orphanCount += 1;
    } else if (label.trim().length > 0) {
      named.add(label.trim());
    }
  }
  const parts = [...named].sort(compareIds);
  if (orphanCount === 1) {
    parts.push(ORPHANED_LABEL);
  } else if (orphanCount > 1) {
    parts.push(`${orphanCount} deleted work items (orphaned)`);
  }

  const plural = parts.length > 1 || orphanCount > 1;
  if (parts.length === 0) {
    return { display: [], text: 'another work order', plural: false };
  }
  if (parts.length === 1) {
    return { display: parts, text: parts[0]!, plural };
  }
  return {
    display: parts,
    text: `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}`,
    plural: true,
  };
}

export function formatHoldOpenText(
  deviceId: string,
  peerLabels: readonly string[],
): string {
  const { text, plural } = formatPeerLabels(peerLabels);
  return `Leave ${deviceId} open: ${text} still ${plural ? 'need' : 'needs'} it`;
}

function peerZoneTargets(
  graph: NetworkGraph,
  zone: Zone | null,
): { deviceIds: Set<string>; targets: Set<string> } {
  const deviceIds = new Set<string>();
  const targets = new Set<string>();
  if (!zone) {
    return { deviceIds, targets };
  }
  const normalized = normalizeZone(zone);
  for (const id of normalized.deviceIds) {
    if (graph.deviceById.has(id)) {
      deviceIds.add(id);
      targets.add(id);
    }
  }
  for (const linkId of normalized.linkIds) {
    const link = graph.linkById.get(linkId);
    if (!link) {
      continue;
    }
    if (graph.deviceById.has(link.from)) {
      targets.add(link.from);
    }
    if (graph.deviceById.has(link.to)) {
      targets.add(link.to);
    }
  }
  return { deviceIds, targets };
}

function buildPeerEvalGraph(
  graph: NetworkGraph,
  zoneDeviceIds: ReadonlySet<string>,
  blockedSwitchIds: ReadonlySet<string>,
  closedSwitchIds: ReadonlySet<string>,
  worstCaseUnlocked: boolean,
): { evalGraph: NetworkGraph; lockedIds: Set<string> } {
  const devices: NetworkDevice[] = [];
  const lockedIds = new Set<string>();

  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (!device) {
      continue;
    }
    if (zoneDeviceIds.has(id)) {
      if (isServiceableSourceType(device.type)) {
        devices.push({ ...device, type: 'bus', state: 'closed' });
      } else if (isSwitchDeviceType(device.type)) {
        devices.push({ ...device, state: 'closed' });
      } else {
        devices.push({ ...device });
      }
      continue;
    }
    if (isSwitchDeviceType(device.type)) {
      if (blockedSwitchIds.has(id)) {
        devices.push({ ...device, state: 'open' });
        lockedIds.add(id);
      } else if (closedSwitchIds.has(id) || worstCaseUnlocked) {
        devices.push({ ...device, state: 'closed' });
      } else {
        devices.push({ ...device });
      }
      continue;
    }
    if (isSourceDeviceType(device.type) && worstCaseUnlocked) {
      devices.push({ ...device, state: 'closed' });
      continue;
    }
    devices.push({ ...device });
  }

  const links = graph.linkIds.flatMap((id) => {
    const link = graph.linkById.get(id);
    return link ? [{ ...link }] : [];
  });
  return { evalGraph: buildGraph({ devices, links }), lockedIds };
}

/**
 * Computes which nodes outside `zoneTargets` are energized without crossing
 * `candidateId` or `zoneTargets`, and which nodes can reach `zoneTargets`
 * without crossing `candidateId`. If `candidateId` has two distinct neighbors
 * where one is energized and the other reaches `zoneTargets`, closing
 * `candidateId` bridges a live source to the peer job's work zone.
 */
function wouldCloseEnergizePeer(
  graph: NetworkGraph,
  candidateId: string,
  acceptedCloses: ReadonlySet<string>,
  allPeerLockedIds: ReadonlySet<string>,
  peer: PeerJob,
): boolean {
  const { deviceIds: zoneDeviceIds, targets: zoneTargets } = peerZoneTargets(
    graph,
    peer.zone,
  );
  if (zoneTargets.size === 0) {
    return false;
  }
  if (zoneTargets.has(candidateId)) {
    return true;
  }

  const blocked = new Set<string>(allPeerLockedIds);
  blocked.add(candidateId);

  const { evalGraph, lockedIds } = buildPeerEvalGraph(
    graph,
    zoneDeviceIds,
    blocked,
    acceptedCloses,
    true,
  );

  // Forward BFS from active sources, stopping before entering zoneTargets.
  const energized = new Set<string>();
  const srcQueue: string[] = [];
  for (const id of evalGraph.deviceIds) {
    if (zoneTargets.has(id) || id === candidateId) {
      continue;
    }
    const device = evalGraph.deviceById.get(id);
    if (device && isActiveSource(device, lockedIds)) {
      energized.add(id);
      srcQueue.push(id);
    }
  }
  let head = 0;
  while (head < srcQueue.length) {
    const currentId = srcQueue[head]!;
    head += 1;
    for (const neighborId of evalGraph.adjacency.get(currentId) ?? []) {
      if (energized.has(neighborId) || zoneTargets.has(neighborId) || neighborId === candidateId) {
        continue;
      }
      const neighbor = evalGraph.deviceById.get(neighborId);
      if (neighbor && deviceConducts(neighbor, lockedIds, true)) {
        energized.add(neighborId);
        srcQueue.push(neighborId);
      }
    }
  }

  // Reverse BFS from zoneTargets through conducting devices (excluding candidateId).
  const reachesZone = new Set<string>(zoneTargets);
  const zoneQueue: string[] = [...zoneTargets];
  let zHead = 0;
  while (zHead < zoneQueue.length) {
    const currentId = zoneQueue[zHead]!;
    zHead += 1;
    for (const neighborId of evalGraph.adjacency.get(currentId) ?? []) {
      if (reachesZone.has(neighborId) || neighborId === candidateId) {
        continue;
      }
      const neighbor = evalGraph.deviceById.get(neighborId);
      if (neighbor && deviceConducts(neighbor, lockedIds, true)) {
        reachesZone.add(neighborId);
        zoneQueue.push(neighborId);
      }
    }
  }

  const neighbors = evalGraph.adjacency.get(candidateId) ?? [];
  const energizedNeighbors = neighbors.filter((id) => energized.has(id));
  const zoneNeighbors = neighbors.filter((id) => reachesZone.has(id));

  for (const u of energizedNeighbors) {
    for (const v of zoneNeighbors) {
      if (u !== v) {
        return true;
      }
    }
  }
  return false;
}

/**
 * Adjusts a work order's restore order against active peer jobs on the same
 * site. Any `close` step that is locked by a peer job, is one of a peer job's
 * cut points, or would energize an active peer job's work zone is replaced by
 * a `hold_open` step naming the device and the peer work order(s).
 */
export function planPartialRestore(
  input: PartialRestoreInput,
): PartialRestoreResult {
  const { network, restoreSteps, peerJobs } = input;
  if (peerJobs.length === 0) {
    const steps = restoreSteps.map((step, index) => ({
      ...step,
      index: index + 1,
      deviceIds: [...step.deviceIds],
    }));
    const closedDeviceIds = steps
      .filter((step) => step.kind === 'close')
      .flatMap((step) => step.deviceIds);
    return { steps, heldOpen: [], closedDeviceIds };
  }

  const graph = buildGraph(network);
  const allPeerLockedIds = new Set<string>();
  for (const peer of peerJobs) {
    for (const id of peer.lockedDeviceIds ?? []) {
      allPeerLockedIds.add(id);
    }
  }

  const acceptedCloses = new Set<string>();
  const steps: PlanStep[] = [];
  const heldOpen: HeldOpenSwitch[] = [];
  const closedDeviceIds: string[] = [];

  for (const step of restoreSteps) {
    if (step.kind !== 'close' || step.deviceIds.length === 0) {
      steps.push({
        index: steps.length + 1,
        kind: step.kind,
        deviceIds: [...step.deviceIds],
        text: step.text,
        ...(step.offLoad !== undefined ? { offLoad: step.offLoad } : {}),
      });
      continue;
    }

    const deviceId = step.deviceIds[0]!;
    const holdingPeers: string[] = [];

    for (const peer of peerJobs) {
      const lockedByPeer = peer.lockedDeviceIds?.includes(deviceId) ?? false;
      const cutByPeer = peer.cutPointIds?.includes(deviceId) ?? false;
      const energizesPeer =
        !lockedByPeer &&
        !cutByPeer &&
        wouldCloseEnergizePeer(
          graph,
          deviceId,
          acceptedCloses,
          allPeerLockedIds,
          peer,
        );

      if (lockedByPeer || cutByPeer || energizesPeer) {
        holdingPeers.push(peer.label);
      }
    }

    if (holdingPeers.length > 0) {
      const formatted = formatPeerLabels(holdingPeers);
      steps.push({
        index: steps.length + 1,
        kind: 'hold_open',
        deviceIds: [...step.deviceIds],
        text: formatHoldOpenText(deviceId, holdingPeers),
        heldBy: formatted.display,
      });
      heldOpen.push({
        deviceId,
        peerLabels: formatted.display,
      });
    } else {
      acceptedCloses.add(deviceId);
      closedDeviceIds.push(deviceId);
      steps.push({
        index: steps.length + 1,
        kind: 'close',
        deviceIds: [...step.deviceIds],
        text: step.text,
      });
    }
  }

  return { steps, heldOpen, closedDeviceIds };
}

/**
 * Pure safety invariant checker: verifies that applying every non-held `close`
 * step in a partial restore result never closes a peer-locked switch, never
 * closes a peer cut point, and never energizes any device or cable in an active
 * peer job's work zone.
 */
export function verifyPartialRestore(
  network: Network,
  result: PartialRestoreResult,
  peerJobs: readonly PeerJob[],
): PartialRestoreCheck {
  const graph = buildGraph(network);
  const violations: PartialRestoreViolation[] = [];
  const allPeerLockedIds = new Set<string>();
  for (const peer of peerJobs) {
    for (const id of peer.lockedDeviceIds ?? []) {
      allPeerLockedIds.add(id);
    }
  }

  const closedSet = new Set(result.closedDeviceIds);
  const heldSet = new Set(result.heldOpen.map((item) => item.deviceId));
  const preBlocked = new Set<string>([...allPeerLockedIds, ...closedSet, ...heldSet]);
  const postBlocked = new Set<string>([...allPeerLockedIds, ...heldSet]);

  for (const peer of peerJobs) {
    for (const deviceId of result.closedDeviceIds) {
      if (peer.lockedDeviceIds?.includes(deviceId)) {
        violations.push({
          peerJobId: peer.jobId,
          peerLabel: peer.label,
          deviceId,
          reason: 'locked_by_peer',
        });
        continue;
      }
      if (peer.cutPointIds?.includes(deviceId)) {
        violations.push({
          peerJobId: peer.jobId,
          peerLabel: peer.label,
          deviceId,
          reason: 'peer_cut_point',
        });
        continue;
      }
      if (
        wouldCloseEnergizePeer(
          graph,
          deviceId,
          closedSet,
          allPeerLockedIds,
          peer,
        )
      ) {
        violations.push({
          peerJobId: peer.jobId,
          peerLabel: peer.label,
          deviceId,
          reason: 'energizes_peer_zone',
        });
      }
    }

    const { deviceIds: zoneDeviceIds, targets: zoneTargets } = peerZoneTargets(
      graph,
      peer.zone,
    );
    if (zoneTargets.size === 0 || result.closedDeviceIds.length === 0) {
      continue;
    }

    // Physical check: closing all non-held switches must not energize any zone
    // target that was dead before those closes ran.
    const before = buildPeerEvalGraph(
      graph,
      zoneDeviceIds,
      preBlocked,
      new Set<string>(),
      false,
    );
    const after = buildPeerEvalGraph(
      graph,
      zoneDeviceIds,
      postBlocked,
      closedSet,
      false,
    );
    const beforeEnergized = new Set(
      walkGraph(before.evalGraph, { lockedDeviceIds: before.lockedIds })
        .energizedDeviceIds,
    );
    const afterEnergized = new Set(
      walkGraph(after.evalGraph, { lockedDeviceIds: after.lockedIds })
        .energizedDeviceIds,
    );

    for (const targetId of zoneTargets) {
      if (!beforeEnergized.has(targetId) && afterEnergized.has(targetId)) {
        const alreadyReported = violations.some(
          (v) => v.peerJobId === peer.jobId && v.reason === 'energizes_peer_zone',
        );
        if (!alreadyReported) {
          violations.push({
            peerJobId: peer.jobId,
            peerLabel: peer.label,
            deviceId: targetId,
            reason: 'energizes_peer_zone',
          });
        }
      }
    }
  }

  return { safe: violations.length === 0, violations };
}
