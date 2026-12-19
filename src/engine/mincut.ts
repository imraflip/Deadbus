import { buildGraph } from './graph';
import { findLivePathInGraph } from './path';
import {
  compareIds,
  CONTINUOUS_SOURCE_TYPES,
  CUT_TYPE_RANK,
  isServiceableSourceType,
  isSourceDeviceType,
  isSwitchDeviceType,
  type CutPoint,
  type CutResult,
  type IsolationCutResult,
  type Network,
  type NetworkDevice,
  type NetworkGraph,
  type PlanInfeasible,
  type PlanInfeasibleReason,
  type PlanZone,
  type SwitchDeviceType,
  type Zone,
} from './types';
import { walkGraph } from './walk';

export type FlowNodeKind = 'cuttable' | 'passive' | 'blocked';

export interface FlowDeviceNodes {
  deviceId: string;
  kind: FlowNodeKind;
  inNode: number;
  outNode: number;
  capacity: number;
  forced: boolean;
}

export interface FlowEdge {
  to: number;
  capacity: number;
  original: number;
  reverse: number;
  isDevicePassage: boolean;
}

export interface FlowNetwork {
  nodeCount: number;
  source: number;
  sink: number;
  infinity: number;
  adjacency: FlowEdge[][];
  devices: readonly FlowDeviceNodes[];
  deviceNodesById: ReadonlyMap<string, FlowDeviceNodes>;
}

export interface FlowNetworkOptions {
  lockedDeviceIds?: ReadonlySet<string> | readonly string[];
  forcedCutIds?: ReadonlySet<string> | readonly string[];
}

function toSet(input?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (!input) {
    return new Set<string>();
  }
  if (input instanceof Set) {
    return input;
  }
  return new Set<string>(input);
}

function addEdge(
  adjacency: FlowEdge[][],
  from: number,
  to: number,
  capacity: number,
  isDevicePassage = false,
): void {
  const fromEdges = adjacency[from];
  const toEdges = adjacency[to];
  if (!fromEdges || !toEdges) {
    return;
  }
  fromEdges.push({ to, capacity, original: capacity, reverse: toEdges.length, isDevicePassage });
  toEdges.push({
    to: from,
    capacity: 0,
    original: 0,
    reverse: fromEdges.length - 1,
    isDevicePassage: false,
  });
}

function addUndirectedEdge(
  adjacency: FlowEdge[][],
  a: FlowDeviceNodes,
  b: FlowDeviceNodes,
  capacity: number,
): void {
  addEdge(adjacency, a.outNode, b.inNode, capacity);
  addEdge(adjacency, b.outNode, a.inNode, capacity);
}

export function buildFlowNetworkFromGraph(
  graph: NetworkGraph,
  zone: Zone,
  options: FlowNetworkOptions = {},
): FlowNetwork {
  const lockedIds = toSet(options.lockedDeviceIds);
  const forcedIds = toSet(options.forcedCutIds);
  const zoneDeviceIds = new Set<string>(zone.deviceIds);
  const zoneLinkIds = [...new Set<string>(zone.linkIds ?? [])].sort(compareIds);

  let cuttableCount = 0;
  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (device && isSwitchDeviceType(device.type) && !zoneDeviceIds.has(id)) {
      cuttableCount += 1;
    }
  }
  const infinity = cuttableCount + 1;

  const source = 0;
  const sink = 1;
  let nodeCount = 2;
  const devices: FlowDeviceNodes[] = [];
  const deviceNodesById = new Map<string, FlowDeviceNodes>();

  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (!device) {
      continue;
    }
    const inZone = zoneDeviceIds.has(id);
    let kind: FlowNodeKind = 'passive';
    if (!inZone && isSwitchDeviceType(device.type)) {
      kind = 'cuttable';
    } else if (!inZone && isSourceDeviceType(device.type) && lockedIds.has(id)) {
      kind = 'blocked';
    }

    let entry: FlowDeviceNodes;
    if (kind === 'cuttable') {
      const isLockedOpen = device.state === 'open' && lockedIds.has(id);
      const forced = forcedIds.has(id);
      entry = {
        deviceId: id,
        kind,
        inNode: nodeCount,
        outNode: nodeCount + 1,
        capacity: isLockedOpen || forced ? 0 : 1,
        forced,
      };
      nodeCount += 2;
    } else {
      entry = {
        deviceId: id,
        kind,
        inNode: nodeCount,
        outNode: nodeCount,
        capacity: kind === 'blocked' ? 0 : infinity,
        forced: false,
      };
      nodeCount += 1;
    }
    devices.push(entry);
    deviceNodesById.set(id, entry);
  }

  const zoneLinkNodes: Array<{ linkId: string; node: number }> = [];
  for (const linkId of zoneLinkIds) {
    if (graph.linkById.has(linkId)) {
      zoneLinkNodes.push({ linkId, node: nodeCount });
      nodeCount += 1;
    }
  }
  const zoneLinkNodeById = new Map(zoneLinkNodes.map((entry) => [entry.linkId, entry.node]));

  const adjacency: FlowEdge[][] = Array.from({ length: nodeCount }, () => []);

  for (const entry of devices) {
    if (entry.kind === 'cuttable') {
      addEdge(adjacency, entry.inNode, entry.outNode, entry.capacity, true);
    }
    const device = graph.deviceById.get(entry.deviceId);
    if (!device) {
      continue;
    }
    if (zoneDeviceIds.has(entry.deviceId)) {
      addEdge(adjacency, entry.outNode, sink, infinity);
    } else if (isSourceDeviceType(device.type) && entry.kind !== 'blocked') {
      addEdge(adjacency, source, entry.inNode, infinity);
    }
  }

  for (const linkId of graph.linkIds) {
    const link = graph.linkById.get(linkId);
    if (!link) {
      continue;
    }
    // A cable from a point back to itself joins nothing, but as part of the work zone it
    // is live whenever that point is, which is exactly what checkIsolation reports.
    const selfLoop = link.from === link.to;
    const from = deviceNodesById.get(link.from);
    const to = deviceNodesById.get(link.to);
    if (!from || !to) {
      continue;
    }
    const midpoint = zoneLinkNodeById.get(linkId);
    if (midpoint === undefined) {
      if (!selfLoop && from.kind !== 'blocked' && to.kind !== 'blocked') {
        addUndirectedEdge(adjacency, from, to, infinity);
      }
      continue;
    }
    for (const end of selfLoop ? [from] : [from, to]) {
      if (end.kind !== 'blocked') {
        addEdge(adjacency, end.outNode, midpoint, infinity);
        addEdge(adjacency, midpoint, end.inNode, infinity);
      }
    }
    addEdge(adjacency, midpoint, sink, infinity);
  }

  return {
    nodeCount,
    source,
    sink,
    infinity,
    adjacency,
    devices,
    deviceNodesById,
  };
}

export function buildFlowNetwork(
  network: Network,
  zone: Zone,
  options: FlowNetworkOptions = {},
): FlowNetwork {
  return buildFlowNetworkFromGraph(buildGraph(network), zone, options);
}

interface ParentStep {
  node: number;
  edgeIndex: number;
}

function findAugmentingPath(flowNetwork: FlowNetwork): Array<ParentStep | null> | null {
  const parents: Array<ParentStep | null | undefined> = new Array(flowNetwork.nodeCount);
  parents[flowNetwork.source] = null;
  const queue: number[] = [flowNetwork.source];
  let head = 0;
  while (head < queue.length) {
    const node = queue[head];
    head += 1;
    if (node === undefined) {
      continue;
    }
    const edges = flowNetwork.adjacency[node] ?? [];
    for (let index = 0; index < edges.length; index += 1) {
      const edge = edges[index];
      if (!edge || edge.capacity <= 0 || parents[edge.to] !== undefined) {
        continue;
      }
      parents[edge.to] = { node, edgeIndex: index };
      if (edge.to === flowNetwork.sink) {
        return parents as Array<ParentStep | null>;
      }
      queue.push(edge.to);
    }
  }
  return null;
}

function residualReachable(flowNetwork: FlowNetwork): boolean[] {
  const reached = new Array<boolean>(flowNetwork.nodeCount).fill(false);
  reached[flowNetwork.source] = true;
  const queue: number[] = [flowNetwork.source];
  let head = 0;
  while (head < queue.length) {
    const node = queue[head];
    head += 1;
    if (node === undefined) {
      continue;
    }
    for (const edge of flowNetwork.adjacency[node] ?? []) {
      if (edge.capacity > 0 && !reached[edge.to]) {
        reached[edge.to] = true;
        queue.push(edge.to);
      }
    }
  }
  return reached;
}

function reachesSinkOnZoneSide(
  flowNetwork: FlowNetwork,
  start: number,
  sourceSide: readonly boolean[],
): boolean {
  const seen = new Set<number>([start]);
  const queue: number[] = [start];
  let head = 0;
  while (head < queue.length) {
    const node = queue[head];
    head += 1;
    if (node === undefined) {
      continue;
    }
    if (node === flowNetwork.sink) {
      return true;
    }
    for (const edge of flowNetwork.adjacency[node] ?? []) {
      if (edge.original <= 0 && !edge.isDevicePassage) {
        continue;
      }
      if (sourceSide[edge.to]) {
        continue;
      }
      if (!seen.has(edge.to)) {
        seen.add(edge.to);
        queue.push(edge.to);
      }
    }
  }
  return false;
}

export function maxFlowMinCut(flowNetwork: FlowNetwork): CutResult {
  let flow = 0;
  for (;;) {
    const parents = findAugmentingPath(flowNetwork);
    if (!parents) {
      break;
    }
    let bottleneck = Number.POSITIVE_INFINITY;
    let node = flowNetwork.sink;
    while (node !== flowNetwork.source) {
      const step = parents[node];
      if (!step) {
        break;
      }
      const edge = flowNetwork.adjacency[step.node]?.[step.edgeIndex];
      if (edge) {
        bottleneck = Math.min(bottleneck, edge.capacity);
      }
      node = step.node;
    }
    if (bottleneck >= flowNetwork.infinity) {
      return { feasible: false, flow: flowNetwork.infinity, cutDeviceIds: [], alreadyLockedIds: [] };
    }
    node = flowNetwork.sink;
    while (node !== flowNetwork.source) {
      const step = parents[node];
      if (!step) {
        break;
      }
      const edge = flowNetwork.adjacency[step.node]?.[step.edgeIndex];
      if (edge) {
        edge.capacity -= bottleneck;
        const reverse = flowNetwork.adjacency[edge.to]?.[edge.reverse];
        if (reverse) {
          reverse.capacity += bottleneck;
        }
      }
      node = step.node;
    }
    flow += bottleneck;
    if (flow >= flowNetwork.infinity) {
      return { feasible: false, flow, cutDeviceIds: [], alreadyLockedIds: [] };
    }
  }

  const reached = residualReachable(flowNetwork);
  const cutDeviceIds: string[] = [];
  const alreadyLockedIds: string[] = [];
  for (const entry of flowNetwork.devices) {
    if (entry.kind !== 'cuttable' || entry.forced) {
      continue;
    }
    if (!reached[entry.inNode] || reached[entry.outNode]) {
      continue;
    }
    if (entry.capacity > 0) {
      cutDeviceIds.push(entry.deviceId);
    } else if (reachesSinkOnZoneSide(flowNetwork, entry.outNode, reached)) {
      alreadyLockedIds.push(entry.deviceId);
    }
  }

  return {
    feasible: true,
    flow,
    cutDeviceIds: cutDeviceIds.sort(compareIds),
    alreadyLockedIds: alreadyLockedIds.sort(compareIds),
  };
}

export function findMinimumCut(
  network: Network,
  zone: Zone,
  options: FlowNetworkOptions = {},
): CutResult {
  return maxFlowMinCut(buildFlowNetwork(network, zone, options));
}

const CONTINUOUS_SOURCE_SET: ReadonlySet<string> = /* @__PURE__ */ new Set(CONTINUOUS_SOURCE_TYPES);

export interface IsolationCutOptions {
  lockedDeviceIds?: ReadonlySet<string> | readonly string[];
  /**
   * Open switches already locked by other jobs on the site. They stay in the
   * cut so this job's crew still applies personal locks, but tie-breaking ranks
   * them ahead of non-preferred switches of the same cut cardinality.
   */
  preferredCutIds?: ReadonlySet<string> | readonly string[];
}

export interface IsolationCheckInput {
  graph: NetworkGraph;
  zone: PlanZone;
  lockedDeviceIds: ReadonlySet<string>;
  openAndLockIds: ReadonlySet<string>;
}

export interface IsolationCheckResult {
  zoneReached: boolean;
  reachedTargetId: string | null;
  graph: NetworkGraph;
  walk: ReturnType<typeof walkGraph>;
}

function infeasible(
  reason: PlanInfeasibleReason,
  deviceId: string | null,
  message: string,
  extra: Partial<PlanInfeasible> = {},
): PlanInfeasible {
  return { ok: false, reason, deviceId, message, ...extra };
}

export function normalizeZone(zone: Zone): PlanZone {
  return {
    deviceIds: [...new Set<string>(zone.deviceIds)].sort(compareIds),
    linkIds: [...new Set<string>(zone.linkIds ?? [])].sort(compareIds),
  };
}

export function worstCaseDevice(
  device: NetworkDevice,
  inZone: boolean,
  lockedIds: ReadonlySet<string>,
  openAndLockIds: ReadonlySet<string>,
): NetworkDevice {
  if (inZone) {
    if (isServiceableSourceType(device.type)) {
      return { ...device, type: 'bus', state: 'closed' };
    }
    if (isSwitchDeviceType(device.type)) {
      return { ...device, state: 'closed' };
    }
    return { ...device };
  }
  if (isSwitchDeviceType(device.type)) {
    const staysOpen =
      openAndLockIds.has(device.id) || (device.state === 'open' && lockedIds.has(device.id));
    return { ...device, state: staysOpen ? 'open' : 'closed' };
  }
  if (isSourceDeviceType(device.type)) {
    return { ...device, state: 'closed' };
  }
  return { ...device };
}

export function checkIsolation(input: IsolationCheckInput): IsolationCheckResult {
  const { graph, zone, lockedDeviceIds, openAndLockIds } = input;
  const zoneDeviceIds = new Set<string>(zone.deviceIds);
  const devices: NetworkDevice[] = [];
  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (device) {
      devices.push(
        worstCaseDevice(device, zoneDeviceIds.has(id), lockedDeviceIds, openAndLockIds),
      );
    }
  }
  const walkLocked = new Set<string>();
  for (const id of lockedDeviceIds) {
    if (!zoneDeviceIds.has(id)) {
      walkLocked.add(id);
    }
  }
  for (const id of openAndLockIds) {
    walkLocked.add(id);
  }
  const worstGraph = buildGraph({
    devices,
    links: graph.linkIds.flatMap((id) => {
      const link = graph.linkById.get(id);
      return link ? [{ ...link }] : [];
    }),
  });
  const walk = walkGraph(worstGraph, {
    lockedDeviceIds: walkLocked,
    treatUnlockedTieAsLive: true,
  });
  const energized = new Set<string>(walk.energizedDeviceIds);

  let reachedTargetId: string | null = null;
  for (const id of zone.deviceIds) {
    if (energized.has(id)) {
      reachedTargetId = id;
      break;
    }
  }
  if (reachedTargetId === null) {
    for (const linkId of zone.linkIds) {
      const link = graph.linkById.get(linkId);
      if (!link) {
        continue;
      }
      const ends = [link.from, link.to].sort(compareIds);
      const hit = ends.find((id) => energized.has(id));
      if (hit !== undefined) {
        reachedTargetId = hit;
        break;
      }
    }
  }

  return { zoneReached: reachedTargetId !== null, reachedTargetId, graph: worstGraph, walk };
}

export function computeZoneHops(graph: NetworkGraph, zone: PlanZone): Map<string, number> {
  const hops = new Map<string, number>();
  const queue: string[] = [];
  for (const id of zone.deviceIds) {
    if (graph.deviceById.has(id) && !hops.has(id)) {
      hops.set(id, 0);
      queue.push(id);
    }
  }
  for (const linkId of zone.linkIds) {
    const link = graph.linkById.get(linkId);
    if (!link) {
      continue;
    }
    for (const id of [link.from, link.to].sort(compareIds)) {
      if (graph.deviceById.has(id) && !hops.has(id)) {
        hops.set(id, 1);
        queue.push(id);
      }
    }
  }
  let head = 0;
  while (head < queue.length) {
    const current = queue[head];
    head += 1;
    if (current === undefined) {
      continue;
    }
    const distance = hops.get(current) ?? 0;
    for (const neighbor of graph.adjacency.get(current) ?? []) {
      if (!hops.has(neighbor)) {
        hops.set(neighbor, distance + 1);
        queue.push(neighbor);
      }
    }
  }
  return hops;
}

export function compareCutRank(
  a: { id: string; hops: number; type: SwitchDeviceType; preferred?: boolean },
  b: { id: string; hops: number; type: SwitchDeviceType; preferred?: boolean },
): number {
  const preferredDelta = (a.preferred ? 0 : 1) - (b.preferred ? 0 : 1);
  if (preferredDelta !== 0) {
    return preferredDelta;
  }
  if (a.hops !== b.hops) {
    return a.hops - b.hops;
  }
  const typeDelta = CUT_TYPE_RANK[a.type] - CUT_TYPE_RANK[b.type];
  if (typeDelta !== 0) {
    return typeDelta;
  }
  return compareIds(a.id, b.id);
}

export function findMandatoryCuts(
  graph: NetworkGraph,
  zone: PlanZone,
  lockedIds: ReadonlySet<string>,
): { mandatoryIds: string[]; lockedOpenIds: string[]; dischargeDeviceIds: string[] } {
  const zoneDeviceIds = new Set<string>(zone.deviceIds);
  const mandatory = new Set<string>();
  const lockedOpen = new Set<string>();
  const discharge: string[] = [];
  for (const id of zone.deviceIds) {
    const device = graph.deviceById.get(id);
    if (!device || !isServiceableSourceType(device.type)) {
      continue;
    }
    discharge.push(id);
    for (const neighborId of graph.adjacency.get(id) ?? []) {
      const neighbor = graph.deviceById.get(neighborId);
      if (!neighbor || !isSwitchDeviceType(neighbor.type) || zoneDeviceIds.has(neighborId)) {
        continue;
      }
      if (neighbor.state === 'open' && lockedIds.has(neighborId)) {
        lockedOpen.add(neighborId);
      } else {
        mandatory.add(neighborId);
      }
    }
  }
  return {
    mandatoryIds: [...mandatory].sort(compareIds),
    lockedOpenIds: [...lockedOpen].sort(compareIds),
    dischargeDeviceIds: discharge.sort(compareIds),
  };
}

function deviceLabel(graph: NetworkGraph, id: string): string {
  return graph.deviceById.get(id)?.name ?? id;
}

export function findIsolationCut(
  network: Network,
  zoneInput: Zone,
  options: IsolationCutOptions = {},
): IsolationCutResult {
  const graph = buildGraph(network);
  const zone = normalizeZone(zoneInput);
  const lockedIds = toSet(options.lockedDeviceIds);
  const preferredIds = toSet(options.preferredCutIds);

  if (zone.deviceIds.length === 0 && zone.linkIds.length === 0) {
    return infeasible(
      'EMPTY_ZONE',
      null,
      'The work zone is empty. Choose the equipment to work on.',
    );
  }
  const unknownId =
    zone.deviceIds.find((id) => !graph.deviceById.has(id)) ??
    zone.linkIds.find((id) => !graph.linkById.has(id));
  if (unknownId !== undefined) {
    return infeasible(
      'UNKNOWN_ZONE_ITEM',
      unknownId,
      `${unknownId} is not on this site's network. Choose equipment from the diagram.`,
    );
  }
  for (const id of zone.deviceIds) {
    const device = graph.deviceById.get(id);
    if (device && CONTINUOUS_SOURCE_SET.has(device.type)) {
      return infeasible(
        'CONTINUOUS_SOURCE_IN_ZONE',
        id,
        `${device.name} is inside the work zone. Remove it from the zone or choose the equipment it feeds.`,
      );
    }
  }

  const zoneDeviceIds = new Set<string>(zone.deviceIds);
  const allCuttable = new Set<string>();
  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (device && isSwitchDeviceType(device.type) && !zoneDeviceIds.has(id)) {
      allCuttable.add(id);
    }
  }
  const openEverything = checkIsolation({
    graph,
    zone,
    lockedDeviceIds: lockedIds,
    openAndLockIds: allCuttable,
  });
  if (openEverything.zoneReached && openEverything.reachedTargetId !== null) {
    const path = findLivePathInGraph(
      openEverything.graph,
      openEverything.walk,
      openEverything.reachedTargetId,
    );
    const sourceId = path?.sourceId ?? openEverything.reachedTargetId;
    const via = path ? `: ${path.summary}` : '';
    return infeasible(
      'NO_VALID_CUT',
      sourceId,
      `${deviceLabel(graph, sourceId)} reaches the work zone with no switch on the way${via}. Add a switch on that path in the network editor.`,
      path ? { path } : {},
    );
  }

  const { mandatoryIds, lockedOpenIds, dischargeDeviceIds } = findMandatoryCuts(
    graph,
    zone,
    lockedIds,
  );
  const minCut = (forced: readonly string[]): CutResult =>
    maxFlowMinCut(
      buildFlowNetworkFromGraph(graph, zone, { lockedDeviceIds: lockedIds, forcedCutIds: forced }),
    );

  const base = minCut(mandatoryIds);
  if (!base.feasible) {
    return selfCheckFailed();
  }
  const size = base.flow;

  const hops = computeZoneHops(graph, zone);
  const mandatorySet = new Set<string>(mandatoryIds);
  const candidates: Array<{
    id: string;
    hops: number;
    type: SwitchDeviceType;
    preferred: boolean;
  }> = [];
  for (const entry of buildFlowNetworkFromGraph(graph, zone, { lockedDeviceIds: lockedIds }).devices) {
    const device = graph.deviceById.get(entry.deviceId);
    if (
      entry.kind !== 'cuttable' ||
      entry.capacity === 0 ||
      mandatorySet.has(entry.deviceId) ||
      !device ||
      !isSwitchDeviceType(device.type)
    ) {
      continue;
    }
    candidates.push({
      id: entry.deviceId,
      hops: hops.get(entry.deviceId) ?? Number.POSITIVE_INFINITY,
      type: device.type,
      preferred: device.state === 'open' && preferredIds.has(entry.deviceId),
    });
  }
  candidates.sort(compareCutRank);

  const chosen: string[] = [];
  for (const candidate of candidates) {
    if (chosen.length === size) {
      break;
    }
    const trial = minCut([...mandatoryIds, ...chosen, candidate.id]);
    if (trial.feasible && trial.flow === size - chosen.length - 1) {
      chosen.push(candidate.id);
    }
  }
  if (chosen.length !== size) {
    return selfCheckFailed();
  }

  const cutIds = [...mandatoryIds, ...chosen].sort(compareIds);
  const finalCut = minCut(cutIds);
  if (!finalCut.feasible || finalCut.flow !== 0) {
    return selfCheckFailed();
  }
  const check = checkIsolation({
    graph,
    zone,
    lockedDeviceIds: lockedIds,
    openAndLockIds: new Set<string>(cutIds),
  });
  if (check.zoneReached) {
    return selfCheckFailed();
  }

  const cutPoints: CutPoint[] = [];
  for (const id of cutIds) {
    const device = graph.deviceById.get(id);
    if (!device || !isSwitchDeviceType(device.type)) {
      return selfCheckFailed();
    }
    cutPoints.push({
      deviceId: id,
      name: device.name,
      type: device.type,
      hops: hops.get(id) ?? 0,
      mandatory: mandatorySet.has(id),
    });
  }

  const reusedLockedIds = cutIds.filter((id) => {
    const device = graph.deviceById.get(id);
    return device !== undefined && device.state === 'open' && preferredIds.has(id);
  });

  return {
    ok: true,
    zone,
    cutPoints,
    alreadyLocked: [
      ...new Set<string>([...finalCut.alreadyLockedIds, ...lockedOpenIds, ...reusedLockedIds]),
    ].sort(compareIds),
    dischargeDeviceIds,
  };
}

export function selfCheckFailed(): PlanInfeasible {
  return infeasible(
    'SELF_CHECK_FAILED',
    null,
    'The plan did not pass its own isolation check, so no plan was given. Plan the work zone again.',
  );
}
