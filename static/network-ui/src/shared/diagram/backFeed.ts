import { backFeedVia } from '../../../../../src/shared/readiness';
import type { SiteDevice } from '../../../../../src/shared/types';

/** " (back-feed through Transformer TX-1)" when a live path back-feeds, else "". */
export function backFeedNote(
  deviceIds: readonly string[],
  devices: readonly SiteDevice[],
): string {
  const via = backFeedVia(deviceIds, devices);
  return via ? ` (back-feed through ${via})` : '';
}
