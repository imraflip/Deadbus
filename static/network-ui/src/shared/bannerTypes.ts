import type { ErrResult } from '../../../../src/shared/result';

export type BannerKind = 'info' | 'conflict' | 'forbidden' | 'error';

export interface BannerState {
  kind: BannerKind;
  title: string;
  message: string;
  refCode?: string;
  showReload?: boolean;
  /** The next step, when the banner offers one other than reloading. */
  action?: { label: string; onSelect: () => void };
}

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
