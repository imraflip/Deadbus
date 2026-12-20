import type { SiteDevice } from '../../../../src/shared/types';

/** "Bay 3 (BAY-3)", or just the name when it already contains the ID. */
export function deviceLabel(devices: readonly SiteDevice[], id: string): string {
  const name = devices.find((device) => device.id === id)?.name;
  if (!name) {
    return id;
  }
  return name.includes(id) ? name : `${name} (${id})`;
}

export function listDevices(
  devices: readonly SiteDevice[],
  ids: readonly string[],
): string {
  return ids.map((id) => deviceLabel(devices, id)).join(', ');
}

/** Work zone devices that are no longer in the network, for example after an import. */
export function missingDevices(
  devices: readonly SiteDevice[],
  ids: readonly string[],
): string[] {
  return ids.filter((id) => !devices.some((device) => device.id === id));
}
