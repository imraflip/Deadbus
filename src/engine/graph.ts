import {
  compareIds,
  type Network,
  type NetworkDevice,
  type NetworkGraph,
  type NetworkLink,
} from './types';

export function makeEdgeKey(a: string, b: string): string {
  return compareIds(a, b) <= 0 ? `${a}\0${b}` : `${b}\0${a}`;
}

export function buildGraph(network: Network): NetworkGraph {
  const sortedDevices = [...network.devices].sort((a, b) => compareIds(a.id, b.id));
  const sortedLinks = [...network.links].sort((a, b) => compareIds(a.id, b.id));

  const deviceIds: string[] = [];
  const deviceById = new Map<string, NetworkDevice>();
  const neighborSets = new Map<string, Set<string>>();

  for (const device of sortedDevices) {
    if (deviceById.has(device.id)) {
      continue;
    }
    deviceIds.push(device.id);
    deviceById.set(device.id, device);
    neighborSets.set(device.id, new Set<string>());
  }

  const linkIds: string[] = [];
  const linkById = new Map<string, NetworkLink>();
  const linksBetweenMutable = new Map<string, string[]>();

  for (const link of sortedLinks) {
    if (linkById.has(link.id)) {
      continue;
    }
    linkIds.push(link.id);
    linkById.set(link.id, link);

    if (!deviceById.has(link.from) || !deviceById.has(link.to)) {
      continue;
    }

    if (link.from !== link.to) {
      neighborSets.get(link.from)?.add(link.to);
      neighborSets.get(link.to)?.add(link.from);
    }

    const edgeKey = makeEdgeKey(link.from, link.to);
    const existing = linksBetweenMutable.get(edgeKey);
    if (existing) {
      existing.push(link.id);
    } else {
      linksBetweenMutable.set(edgeKey, [link.id]);
    }
  }

  const adjacency = new Map<string, readonly string[]>();
  for (const id of deviceIds) {
    const neighbors = [...(neighborSets.get(id) ?? [])].sort(compareIds);
    adjacency.set(id, neighbors);
  }

  const linksBetween = new Map<string, readonly string[]>();
  for (const [edgeKey, ids] of linksBetweenMutable.entries()) {
    linksBetween.set(edgeKey, ids);
  }

  return {
    deviceIds,
    deviceById,
    linkIds,
    linkById,
    adjacency,
    linksBetween,
  };
}
