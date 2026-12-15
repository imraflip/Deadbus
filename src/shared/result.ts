import type { LivePath } from '../engine/types';

export type ErrorCode =
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
  | 'INFEASIBLE'
  | 'INTERNAL_ERROR';

export interface OkResult<T> {
  ok: true;
  data: T;
}

export interface ErrResult {
  ok: false;
  code: ErrorCode;
  message: string;
  ref?: string;
  detail?: ErrDetail;
}

/** Machine-readable reason behind an error, such as why a work zone cannot be isolated. */
export interface ErrDetail {
  reason: string;
  deviceId: string | null;
  path?: LivePath;
}

export type Result<T> = OkResult<T> | ErrResult;

export function ok<T>(data: T): OkResult<T> {
  return { ok: true, data };
}

export function err(code: ErrorCode, message: string, ref?: string): ErrResult {
  return ref ? { ok: false, code, message, ref } : { ok: false, code, message };
}

export function errWithDetail(
  code: ErrorCode,
  message: string,
  detail: ErrDetail,
): ErrResult {
  return { ok: false, code, message, detail };
}
