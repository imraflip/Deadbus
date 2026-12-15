import { describe, expect, it } from 'vitest';
import {
  parseSavedGate,
  readEntryPoint,
  statusText,
} from '../../static/network-ui/src/deadbus-gate-config/gateChoice';
import { parseGateConfig } from '../../src/functions/gate';

describe('parseSavedGate', () => {
  it.each([
    ['nothing saved', undefined],
    ['null', null],
    ['empty string', ''],
    ['broken JSON', '{gate'],
    ['JSON null', 'null'],
    ['no gate key', '{}'],
    ['unknown gate', '{"gate":"other"}'],
    ['a list', ['isolation']],
  ])('selects no gate for %s', (_name, raw) => {
    expect(parseSavedGate(raw)).toBeNull();
  });

  it.each(['isolation', 'restore'] as const)('reads a saved %s gate as text or object', (gate) => {
    expect(parseSavedGate(JSON.stringify({ gate }))).toBe(gate);
    expect(parseSavedGate({ gate })).toBe(gate);
  });

  it.each(['isolation', 'restore'] as const)('the gate function reads the saved %s gate', (gate) => {
    expect(parseGateConfig(JSON.stringify({ gate }))).toBe(gate);
  });
});

describe('readEntryPoint', () => {
  it('falls back to the empty form', () => {
    expect(readEntryPoint(undefined)).toBe('create');
    expect(readEntryPoint({ entryPoint: 'other' })).toBe('create');
    expect(readEntryPoint({ entryPoint: 'edit' })).toBe('edit');
    expect(readEntryPoint({ entryPoint: 'view' })).toBe('view');
  });
});

describe('statusText', () => {
  it('asks for a gate, and says so again after a refused save', () => {
    expect(statusText('create', null, null, false)).toBe('Select a gate to save this validator.');
    expect(statusText('create', null, null, true)).toBe(
      'Nothing was saved. Select a gate to save this validator.',
    );
  });

  it('says a new choice is not saved and names the buttons of that dialog', () => {
    expect(statusText('create', null, 'restore', false)).toBe(
      'Restore gate is not saved yet. Select Add, then Update workflow.',
    );
    expect(statusText('edit', null, 'restore', false)).toBe(
      'Restore gate is not saved yet. Select Update, then Update workflow.',
    );
    expect(statusText('edit', 'isolation', 'restore', false)).toBe(
      'Restore gate is not saved yet. Select Update, then Update workflow.',
    );
  });

  it.each([
    ['isolation', 'Isolation gate'],
    ['restore', 'Restore gate'],
  ] as const)('names the saved %s gate', (gate, name) => {
    expect(statusText('edit', gate, gate, false)).toBe(
      `Saved. This transition enforces ${name}.`,
    );
  });
});
