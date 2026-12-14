import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEVICE_TYPES } from '../../src/engine';
import {
  buildDeviceAriaLabel,
  ENERGY_STYLE_MAP,
  GLYPH_PATHS,
  LEGEND_ORDER,
} from '../../static/network-ui/src/shared/diagram/energyStyles';

function collectFiles(dir: string): string[] {
  const results: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry.name)) {
      results.push(full);
    }
  }
  return results;
}

describe('diagram styles and accessibility helpers', () => {
  it('defines a distinct SVG glyph path for every device type', () => {
    for (const type of DEVICE_TYPES) {
      expect(GLYPH_PATHS[type]).toBeTruthy();
    }
  });

  it('defines all five energy states with non-colour cues', () => {
    expect(LEGEND_ORDER).toEqual([
      'LIVE',
      'LOCKED',
      'OPEN',
      'DEAD_UNPROVEN',
      'PROVEN_DEAD',
    ]);
    expect(ENERGY_STYLE_MAP.LIVE.label).toBe('LIVE');
    expect(ENERGY_STYLE_MAP.LOCKED.showLockGlyph).toBe(true);
    expect(ENERGY_STYLE_MAP.OPEN.label).toBe('OPEN');
    expect(ENERGY_STYLE_MAP.DEAD_UNPROVEN.label).toBe('DEAD?');
    expect(ENERGY_STYLE_MAP.PROVEN_DEAD.isDoubleLine).toBe(true);
  });

  it('builds descriptive accessible names for switches and passive devices', () => {
    const openBreakerLabel = buildDeviceAriaLabel(
      {
        id: 'CB-MAIN',
        type: 'circuit_breaker',
        name: 'Main Breaker CB-MAIN',
        state: 'open',
      },
      'OPEN',
    );
    expect(openBreakerLabel).toBe(
      'Main Breaker CB-MAIN, circuit breaker, open, not locked, OPEN',
    );

    const lockedBreakerLabel = buildDeviceAriaLabel(
      {
        id: 'CB-F3',
        type: 'circuit_breaker',
        name: 'Feeder 3 Breaker CB-F3',
        state: 'open',
      },
      'LOCKED',
      2,
    );
    expect(lockedBreakerLabel).toBe(
      'Feeder 3 Breaker CB-F3, circuit breaker, open, locked by 2, LOCKED',
    );

    const generatorLabel = buildDeviceAriaLabel(
      {
        id: 'GEN-G2',
        type: 'generator',
        name: 'Generator G2',
        state: 'closed',
        canSelfClose: true,
      },
      'LIVE',
    );
    expect(generatorLabel).toBe('Generator G2, generator, auto-start, LIVE');
  });

  it('uses Atlassian design tokens with zero raw hex colours in UI source files', () => {
    const uiSrcDir = resolve(process.cwd(), 'static/network-ui/src');
    const files = collectFiles(uiSrcDir);
    expect(files.length).toBeGreaterThan(0);

    const hexPattern = /#[0-9a-fA-F]{3,8}\b/;
    const violations: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, 'utf8');
      if (hexPattern.test(content)) {
        violations.push(file);
      }
    }

    expect(violations).toEqual([]);
  });
});
