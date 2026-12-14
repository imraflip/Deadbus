import { buildGraph } from './graph';
import {
  compareIds,
  isSelfClosingDevice,
  isSourceDeviceType,
  isSwitchDeviceType,
  type EnergyState,
  type Network,
  type NetworkDevice,
  type NetworkGraph,
  type WalkOptions,
  type WalkResult,
} from './types';

function toReadonlySet(input?: ReadonlySet<string> | readonly string[]): ReadonlySet<string> {
  if (!input) {
    return new Set<string>();
  }
  if (input instanceof Set) {
    return input;
  }
  return new Set<string>(input);
}

export function isActiveSource(
  device: NetworkDevice,
  lockedIds: ReadonlySet<string>,
): boolean {
  if (!isSourceDeviceType(device.type)) {
    return false;
  }
  if (lockedIds.has(device.id)) {
    return false;
  }
  if (device.type === 'generator' && !device.canSelfClose && device.state === 'open') {
    return false;
  }
  return true;
}

export function deviceConducts(
  device: NetworkDevice,
  lockedIds: ReadonlySet<string>,
  treatUnlockedTieAsLive: boolean,
): boolean {
  const locked = lockedIds.has(device.id);

  if (device.type === 'bus' || device.type === 'transformer') {
    return true;
  }

  if (isSourceDeviceType(device.type)) {
    return !locked;
  }

  if (device.type === 'ats') {
    return !(device.state === 'open' && locked);
  }

  if (device.type === 'tie_switch') {
    if (device.state === 'closed') {
      return true;
    }
    if (locked) {
      return false;
    }
    return treatUnlockedTieAsLive || device.canSelfClose === true;
  }

  if (isSelfClosingDevice(device)) {
    return !(device.state === 'open' && locked);
  }

  return device.state === 'closed';
}

function classifyDeviceState(
  device: NetworkDevice,
  energizedIds: ReadonlySet<string>,
  lockedIds: ReadonlySet<string>,
  provenDeadIds: ReadonlySet<string>,
): EnergyState {
  const isSwitch = isSwitchDeviceType(device.type);
  const isOpen = device.state === 'open';
  const isLocked = lockedIds.has(device.id);

  if (isSwitch && isOpen && isLocked) {
    return 'LOCKED';
  }
  if (energizedIds.has(device.id)) {
    return 'LIVE';
  }
  if (isSwitch && isOpen && !isLocked) {
    return 'OPEN';
  }
  if (provenDeadIds.has(device.id)) {
    return 'PROVEN_DEAD';
  }
  return 'DEAD_UNPROVEN';
}

function isBoundaryState(state: EnergyState | undefined): boolean {
  return state === 'LOCKED' || state === 'OPEN';
}

function classifyLinkState(
  fromId: string,
  toId: string,
  energizedIds: ReadonlySet<string>,
  deviceStates: Record<string, EnergyState>,
): EnergyState {
  if (energizedIds.has(fromId) || energizedIds.has(toId)) {
    return 'LIVE';
  }

  const fromState = deviceStates[fromId];
  const toState = deviceStates[toId];

  if (
    (fromState === 'PROVEN_DEAD' && toState === 'PROVEN_DEAD') ||
    (fromState === 'PROVEN_DEAD' && isBoundaryState(toState)) ||
    (isBoundaryState(fromState) && toState === 'PROVEN_DEAD')
  ) {
    return 'PROVEN_DEAD';
  }

  return 'DEAD_UNPROVEN';
}

export function walkGraph(graph: NetworkGraph, options: WalkOptions = {}): WalkResult {
  const lockedIds = toReadonlySet(options.lockedDeviceIds);
  const provenDeadIds = toReadonlySet(options.provenDeadIds);
  const treatUnlockedTieAsLive = options.treatUnlockedTieAsLive === true;

  const visited = new Set<string>();
  const parentMap = new Map<string, string | null>();
  const sourceMap = new Map<string, string>();
  const activeSourceIds: string[] = [];
  const queue: string[] = [];

  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (!device) {
      continue;
    }
    if (isActiveSource(device, lockedIds)) {
      activeSourceIds.push(id);
      visited.add(id);
      parentMap.set(id, null);
      sourceMap.set(id, id);
      queue.push(id);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const currentId = queue[head];
    head += 1;
    if (currentId === undefined) {
      continue;
    }

    const currentSource = sourceMap.get(currentId);
    if (currentSource === undefined) {
      continue;
    }

    const neighbors = graph.adjacency.get(currentId) ?? [];
    for (const neighborId of neighbors) {
      if (visited.has(neighborId)) {
        continue;
      }
      const neighbor = graph.deviceById.get(neighborId);
      if (!neighbor) {
        continue;
      }
      if (!deviceConducts(neighbor, lockedIds, treatUnlockedTieAsLive)) {
        continue;
      }
      visited.add(neighborId);
      parentMap.set(neighborId, currentId);
      sourceMap.set(neighborId, currentSource);
      queue.push(neighborId);
    }
  }

  const energizedDeviceIds = [...visited].sort(compareIds);
  const deviceStates: Record<string, EnergyState> = {};
  const parentByDevice: Record<string, string | null> = {};
  const sourceByDevice: Record<string, string> = {};

  for (const id of graph.deviceIds) {
    const device = graph.deviceById.get(id);
    if (!device) {
      continue;
    }
    deviceStates[id] = classifyDeviceState(device, visited, lockedIds, provenDeadIds);
  }

  for (const id of energizedDeviceIds) {
    const parent = parentMap.get(id);
    const source = sourceMap.get(id);
    if (parent !== undefined && source !== undefined) {
      parentByDevice[id] = parent;
      sourceByDevice[id] = source;
    }
  }

  const linkStates: Record<string, EnergyState> = {};
  for (const linkId of graph.linkIds) {
    const link = graph.linkById.get(linkId);
    if (!link) {
      continue;
    }
    linkStates[linkId] = classifyLinkState(link.from, link.to, visited, deviceStates);
  }

  return {
    energizedDeviceIds,
    activeSourceIds,
    deviceStates,
    linkStates,
    parentByDevice,
    sourceByDevice,
  };
}

export function walkNetwork(network: Network, options: WalkOptions = {}): WalkResult {
  const graph = buildGraph(network);
  return walkGraph(graph, options);
}
