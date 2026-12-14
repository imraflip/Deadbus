import { randomUUID } from 'node:crypto';
export type { ErrorCode } from './result';

export function makeErrorRef(): string {
  return randomUUID().slice(0, 8);
}
