export type ErrorCode =
  | 'FORBIDDEN'
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'VALIDATION_ERROR'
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
}

export type Result<T> = OkResult<T> | ErrResult;

export function ok<T>(data: T): OkResult<T> {
  return { ok: true, data };
}

export function err(code: ErrorCode, message: string, ref?: string): ErrResult {
  return ref ? { ok: false, code, message, ref } : { ok: false, code, message };
}
