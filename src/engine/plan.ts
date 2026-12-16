import { buildGraph } from './graph';
import { checkIsolation, findIsolationCut, selfCheckFailed } from './mincut';
import { buildSwitchingOrder } from './order';
import type { IsolationPlanResult, Network, Zone } from './types';

export interface PlanIsolationOptions {
  lockedDeviceIds?: ReadonlySet<string> | readonly string[];
  preferredCutIds?: ReadonlySet<string> | readonly string[];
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

/**
 * Plans isolation of a work zone: the minimum cut, the safe switching order
 * and the reverse restore order. Returns a typed error, never a partial plan.
 */
export function planIsolation(
  network: Network,
  zone: Zone,
  options: PlanIsolationOptions = {},
): IsolationPlanResult {
  const lockedDeviceIds = toSet(options.lockedDeviceIds);
  const preferredCutIds = toSet(options.preferredCutIds);
  const cut = findIsolationCut(network, zone, { lockedDeviceIds, preferredCutIds });
  if (!cut.ok) {
    return cut;
  }

  const graph = buildGraph(network);
  const check = checkIsolation({
    graph,
    zone: cut.zone,
    lockedDeviceIds,
    openAndLockIds: new Set<string>(cut.cutPoints.map((point) => point.deviceId)),
  });
  if (check.zoneReached) {
    return selfCheckFailed();
  }

  const order = buildSwitchingOrder({ graph, cut, lockedDeviceIds });
  return {
    ok: true,
    zone: cut.zone,
    cutPoints: cut.cutPoints,
    alreadyLocked: cut.alreadyLocked,
    switchingSteps: order.switchingSteps,
    restoreSteps: order.restoreSteps,
    dischargeDeviceIds: cut.dischargeDeviceIds,
    groundLocations: order.groundLocations,
  };
}
