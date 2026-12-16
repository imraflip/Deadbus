import { invoke } from '@forge/bridge';
import type { Result } from '../../../../src/shared/result';
import type { JobSnapshot } from '../../../../src/shared/types';
import {
  actionBanner,
  requestFailedBanner,
  type BannerState,
} from '../shared/bannerTypes';

export { actionBanner, requestFailedBanner };

/** Sends one change to the work order. Returns the banner to show, or null when it worked. */
export async function sendJobAction(
  action: string,
  payload: Record<string, unknown>,
  failTitle: string,
  onSaved: (snapshot: JobSnapshot) => void,
): Promise<BannerState | null> {
  try {
    const res = (await invoke(action, payload)) as Result<JobSnapshot>;
    if (!res.ok) {
      return actionBanner(res, failTitle);
    }
    onSaved(res.data);
    return null;
  } catch {
    return requestFailedBanner(failTitle);
  }
}
