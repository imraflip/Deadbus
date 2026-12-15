import { describe, expect, it } from 'vitest';
import { parseGateConfig } from '../../src/functions/gate';
import { err, ok } from '../../src/shared/result';
import { makeErrorRef } from '../../src/shared/errors';

describe('shared result helpers', () => {
  it('constructs ok and err envelopes', () => {
    expect(ok({ count: 3 })).toEqual({ ok: true, data: { count: 3 } });
    expect(err('FORBIDDEN', 'Action not permitted.')).toEqual({
      ok: false,
      code: 'FORBIDDEN',
      message: 'Action not permitted.',
    });
    const ref = makeErrorRef();
    expect(ref).toHaveLength(8);
    expect(err('INTERNAL_ERROR', 'Request failed.', ref)).toEqual({
      ok: false,
      code: 'INTERNAL_ERROR',
      message: 'Request failed.',
      ref,
    });
  });
});

describe('workflow gate validator', () => {
  it('parses stringified and object gate configs', () => {
    expect(parseGateConfig('{"gate":"isolation"}')).toBe('isolation');
    expect(parseGateConfig('{"gate":"restore"}')).toBe('restore');
    expect(parseGateConfig({ gate: 'isolation' })).toBe('isolation');
    expect(parseGateConfig('{"gate":"unknown"}')).toBeNull();
    expect(parseGateConfig('not-json')).toBeNull();
    expect(parseGateConfig(undefined)).toBeNull();
  });
});
