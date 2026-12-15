import { buildGraph } from './graph';
import {
  compareIds,
  isSwitchDeviceType,
  type IsolationCut,
  type NetworkDevice,
  type NetworkGraph,
  type PlanStep,
  type PlanStepKind,
  type SwitchDeviceType,
} from './types';
import { walkGraph } from './walk';

/**
 * Opening sequence: every device that can break load opens before any
 * disconnect, because a disconnect must never be opened under load.
 */
export const SWITCHING_GROUP_RANK: Readonly<Record<SwitchDeviceType, number>> = {
  circuit_breaker: 0,
  ats: 1,
  tie_switch: 2,
  disconnect: 3,
};

export interface SwitchingOrderInput {
  graph: NetworkGraph;
  cut: Pick<IsolationCut, 'zone' | 'cutPoints' | 'dischargeDeviceIds'>;
  lockedDeviceIds: ReadonlySet<string>;
}

export interface SwitchingOrder {
  switchingSteps: PlanStep[];
  restoreSteps: PlanStep[];
  groundLocations: string[];
}

interface DraftStep {
  kind: PlanStepKind;
  deviceIds: string[];
  text: string;
  offLoad?: boolean;
}

function nameOf(graph: NetworkGraph, id: string): string {
  return graph.deviceById.get(id)?.name ?? id;
}

function listNames(graph: NetworkGraph, ids: readonly string[]): string {
  return ids.map((id) => nameOf(graph, id)).join(', ');
}

export function zoneLabel(graph: NetworkGraph, zone: IsolationCut['zone']): string {
  const parts = zone.deviceIds.map((id) => nameOf(graph, id));
  for (const linkId of zone.linkIds) {
    const link = graph.linkById.get(linkId);
    if (link) {
      parts.push(`the cable from ${nameOf(graph, link.from)} to ${nameOf(graph, link.to)}`);
    }
  }
  return parts.join(', ');
}

/**
 * Ground on every side of the work zone: each zone device with a neighbour
 * outside the zone, and each end of a zone cable that is outside the zone.
 */
export function findGroundLocations(graph: NetworkGraph, zone: IsolationCut['zone']): string[] {
  const zoneDeviceIds = new Set<string>(zone.deviceIds);
  const locations = new Set<string>();
  for (const id of zone.deviceIds) {
    const neighbors = graph.adjacency.get(id) ?? [];
    if (neighbors.some((neighborId) => !zoneDeviceIds.has(neighborId))) {
      locations.add(id);
    }
  }
  for (const linkId of zone.linkIds) {
    const link = graph.linkById.get(linkId);
    if (!link) {
      continue;
    }
    for (const end of [link.from, link.to]) {
      if (!zoneDeviceIds.has(end) && graph.deviceById.has(end)) {
        locations.add(end);
      }
    }
  }
  if (locations.size === 0) {
    for (const id of zone.deviceIds) {
      locations.add(id);
    }
  }
  return [...locations].sort(compareIds);
}

function currentGraph(graph: NetworkGraph, openedIds: ReadonlySet<string>): NetworkGraph {
  if (openedIds.size === 0) {
    return graph;
  }
  const devices: NetworkDevice[] = [];
  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (device) {
      devices.push(openedIds.has(id) ? { ...device, state: 'open' } : device);
    }
  }
  const links = graph.linkIds.flatMap((id) => {
    const link = graph.linkById.get(id);
    return link ? [link] : [];
  });
  return buildGraph({ devices, links });
}

interface LoadCheck {
  offLoad: boolean;
  feedingSourceId: string | null;
}

function checkLoadWith(
  graph: NetworkGraph,
  deviceId: string,
  openedBefore: ReadonlySet<string>,
  lockedDeviceIds: ReadonlySet<string>,
): LoadCheck {
  const before = walkGraph(currentGraph(graph, openedBefore), { lockedDeviceIds });
  const energizedBefore = new Set<string>(before.energizedDeviceIds);
  if (!energizedBefore.has(deviceId)) {
    return { offLoad: true, feedingSourceId: null };
  }
  const openedAfter = new Set<string>(openedBefore);
  openedAfter.add(deviceId);
  const after = walkGraph(currentGraph(graph, openedAfter), { lockedDeviceIds });
  const energizedAfter = new Set<string>(after.energizedDeviceIds);
  for (const id of energizedBefore) {
    if (id !== deviceId && !energizedAfter.has(id)) {
      return { offLoad: false, feedingSourceId: before.sourceByDevice[deviceId] ?? null };
    }
  }
  return { offLoad: true, feedingSourceId: null };
}

/**
 * A disconnect is off load when it is not energized now, or when opening it
 * de-energizes nothing but itself. States are the current ones, after every
 * earlier opening step. Two walks must both agree: the planning walk, where an
 * unlocked ATS or self-closing switch still counts as closed, and the present
 * physical state, where every open switch carries nothing.
 */
function checkDisconnectLoad(
  graph: NetworkGraph,
  deviceId: string,
  openedBefore: ReadonlySet<string>,
  lockedDeviceIds: ReadonlySet<string>,
): LoadCheck {
  const physicallyOpen = new Set<string>(lockedDeviceIds);
  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (
      device &&
      isSwitchDeviceType(device.type) &&
      (device.state === 'open' || openedBefore.has(id))
    ) {
      physicallyOpen.add(id);
    }
  }
  const physical = checkLoadWith(graph, deviceId, openedBefore, physicallyOpen);
  const planning = checkLoadWith(graph, deviceId, openedBefore, lockedDeviceIds);
  if (physical.offLoad && planning.offLoad) {
    return { offLoad: true, feedingSourceId: null };
  }
  return {
    offLoad: false,
    feedingSourceId: physical.feedingSourceId ?? planning.feedingSourceId,
  };
}

function finalize(drafts: readonly DraftStep[]): PlanStep[] {
  return drafts.map((draft, position) => {
    const step: PlanStep = {
      index: position + 1,
      kind: draft.kind,
      deviceIds: [...draft.deviceIds],
      text: draft.text,
    };
    if (draft.offLoad !== undefined) {
      step.offLoad = draft.offLoad;
    }
    return step;
  });
}

function inverseOf(graph: NetworkGraph, step: DraftStep): DraftStep | null {
  switch (step.kind) {
    case 'ground':
      return {
        kind: 'remove_ground',
        deviceIds: [...step.deviceIds],
        text: `Remove grounds at ${listNames(graph, step.deviceIds)}`,
      };
    case 'lock':
      return {
        kind: 'remove_lock',
        deviceIds: [...step.deviceIds],
        text: `Remove lock and tag from ${listNames(graph, step.deviceIds)}`,
      };
    case 'open':
      return {
        kind: 'close',
        deviceIds: [...step.deviceIds],
        text: `Close ${listNames(graph, step.deviceIds)}`,
      };
    default:
      return null;
  }
}

export function buildSwitchingOrder(input: SwitchingOrderInput): SwitchingOrder {
  const { graph, cut, lockedDeviceIds } = input;

  const sequence = cut.cutPoints
    .map((point) => point.deviceId)
    .filter((id) => graph.deviceById.has(id))
    .sort((a, b) => {
      const typeA = cut.cutPoints.find((point) => point.deviceId === a)?.type ?? 'disconnect';
      const typeB = cut.cutPoints.find((point) => point.deviceId === b)?.type ?? 'disconnect';
      const delta = SWITCHING_GROUP_RANK[typeA] - SWITCHING_GROUP_RANK[typeB];
      return delta !== 0 ? delta : compareIds(a, b);
    });

  const drafts: DraftStep[] = [];
  const opened = new Set<string>();
  const openedByPlan = new Set<string>();

  for (const id of sequence) {
    const device = graph.deviceById.get(id);
    if (!device || device.state === 'open') {
      continue;
    }
    const name = device.name;
    if (device.type === 'disconnect') {
      const load = checkDisconnectLoad(graph, id, opened, lockedDeviceIds);
      const text =
        load.offLoad || load.feedingSourceId === null
          ? `Open ${name}`
          : `Open ${name} only after ${nameOf(graph, load.feedingSourceId)} has stopped feeding. A disconnect must not break load.`;
      drafts.push({ kind: 'open', deviceIds: [id], text, offLoad: load.offLoad });
    } else {
      drafts.push({ kind: 'open', deviceIds: [id], text: `Open ${name}` });
    }
    opened.add(id);
    openedByPlan.add(id);
  }

  for (const id of sequence) {
    const name = nameOf(graph, id);
    drafts.push({
      kind: 'lock',
      deviceIds: [id],
      text: openedByPlan.has(id) ? `Lock and tag ${name}` : `Lock open ${name}`,
    });
  }

  for (const id of [...cut.dischargeDeviceIds].sort(compareIds)) {
    drafts.push({
      kind: 'discharge',
      deviceIds: [id],
      text: `Discharge stored energy in ${nameOf(graph, id)}`,
    });
  }

  const testIds =
    cut.zone.deviceIds.length > 0 ? [...cut.zone.deviceIds] : findGroundLocations(graph, cut.zone);
  drafts.push({
    kind: 'test',
    deviceIds: testIds,
    text: `Test for dead at ${zoneLabel(graph, cut.zone)}`,
  });

  const groundLocations = findGroundLocations(graph, cut.zone);
  drafts.push({
    kind: 'ground',
    deviceIds: groundLocations,
    text: `Apply grounds on every side at ${listNames(graph, groundLocations)}`,
  });

  const restoreDrafts: DraftStep[] = [];
  for (let position = drafts.length - 1; position >= 0; position -= 1) {
    const step = drafts[position];
    if (!step) {
      continue;
    }
    const inverse = inverseOf(graph, step);
    if (inverse) {
      restoreDrafts.push(inverse);
    }
  }

  return {
    switchingSteps: finalize(drafts),
    restoreSteps: finalize(restoreDrafts),
    groundLocations,
  };
}
