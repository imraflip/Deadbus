import { invoke } from '@forge/bridge';
import type { ErrResult, Result } from '../../../../src/shared/result';
import type { JobSnapshot } from '../../../../src/shared/types';
import type { BannerState } from '../shared/StatusBanner';

/** The banner for a change the server refused or could not finish. */
export function actionBanner(error: ErrResult, title: string): BannerState {
  switch (error.code) {
    case 'CONFLICT':
      return { kind: 'conflict', title: 'Save conflict', message: error.message };
    case 'FORBIDDEN':
      return {
        kind: 'forbidden',
        title: 'Action not permitted',
        message: error.message,
      };
    default:
      return {
        kind: 'error',
        title,
        message: error.message,
        refCode: error.ref,
      };
  }
}

/** The request never came back, so the change may or may not be stored. */
export function requestFailedBanner(title: string): BannerState {
  return {
    kind: 'error',
    title,
    message:
      'The request to Deadbus failed. Check your connection, then retry to reload the work order.',
  };
}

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
