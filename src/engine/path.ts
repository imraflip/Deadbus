import { buildGraph, makeEdgeKey } from './graph';
import {
  compareIds,
  type LivePath,
  type Network,
  type NetworkDevice,
  type NetworkGraph,
  type WalkResult,
} from './types';

export function reconstructLivePath(
  targetDeviceId: string,
  walk: WalkResult,
): string[] | null {
  if (!Object.prototype.hasOwnProperty.call(walk.parentByDevice, targetDeviceId)) {
    return null;
  }

  const reversed: string[] = [];
  const seen = new Set<string>();
  let currentId: string | null | undefined = targetDeviceId;

  while (currentId !== null && currentId !== undefined) {
    if (seen.has(currentId)) {
      return null;
    }
    seen.add(currentId);
    reversed.push(currentId);
    currentId = walk.parentByDevice[currentId];
  }

  reversed.reverse();
  return reversed;
}

export function formatLivePath(
  deviceIds: readonly string[],
  deviceById: ReadonlyMap<string, NetworkDevice> | Readonly<Record<string, NetworkDevice>>,
): string {
  const names = deviceIds.map((id) => {
    const device =
      deviceById instanceof Map
        ? deviceById.get(id)
        : (deviceById as Readonly<Record<string, NetworkDevice>>)[id];
    return device ? device.name : id;
  });
  return names.join(' \u2192 ');
}

export function findLivePathInGraph(
  graph: NetworkGraph,
  walk: WalkResult,
  targetDeviceId: string,
): LivePath | null {
  const deviceIds = reconstructLivePath(targetDeviceId, walk);
  if (!deviceIds || deviceIds.length === 0) {
    return null;
  }

  const sourceId = deviceIds[0];
  if (sourceId === undefined) {
    return null;
  }

  const linkIds: string[] = [];
  for (let i = 0; i < deviceIds.length - 1; i += 1) {
    const a = deviceIds[i];
    const b = deviceIds[i + 1];
    if (a === undefined || b === undefined) {
      continue;
    }
    const edgeLinks = graph.linksBetween.get(makeEdgeKey(a, b));
    const firstLink = edgeLinks?.[0];
    if (firstLink !== undefined) {
      linkIds.push(firstLink);
    }
  }

  const deviceNames = deviceIds.map((id) => graph.deviceById.get(id)?.name ?? id);

  return {
    sourceId,
    targetId: targetDeviceId,
    deviceIds,
    linkIds,
    deviceNames,
    summary: deviceNames.join(' \u2192 '),
  };
}

export function findLivePath(
  network: Network,
  walk: WalkResult,
  targetDeviceId: string,
): LivePath | null {
  const graph = buildGraph(network);
  return findLivePathInGraph(graph, walk, targetDeviceId);
}

export function findLivePathsToZone(
  network: Network,
  walk: WalkResult,
  zoneDeviceIds: readonly string[],
): LivePath[] {
  const graph = buildGraph(network);
  const uniqueZoneIds = [...new Set(zoneDeviceIds)].sort(compareIds);
  const paths: LivePath[] = [];

  for (const targetId of uniqueZoneIds) {
    const path = findLivePathInGraph(graph, walk, targetId);
    if (path) {
      paths.push(path);
    }
  }

  paths.sort((a, b) => {
    if (a.deviceIds.length !== b.deviceIds.length) {
      return a.deviceIds.length - b.deviceIds.length;
    }
    const targetCmp = compareIds(a.targetId, b.targetId);
    if (targetCmp !== 0) {
      return targetCmp;
    }
    return compareIds(a.sourceId, b.sourceId);
  });

  return paths;
}
