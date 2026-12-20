import { describe, expect, it } from 'vitest';
import { getJob, setZone } from '../../src/services/jobs';
import {
  MAX_COORDINATE,
  MAX_SITE_DEVICES,
  saveSite,
  type SiteServiceDeps,
} from '../../src/services/sites';
import { caller, setup } from './jobHarness';

const ALL_ACCESS = { administerProjects: true, editIssues: true, browseProjects: true };

function bus(id: string, x = 0) {
  return {
    id,
    type: 'bus',
    name: `Bus ${id}`,
    x,
    y: 0,
    normalState: 'closed',
    state: 'closed',
    canSelfClose: false,
  };
}

describe('payload upper bounds', () => {
  it('refuses a network with too many devices or a coordinate far off the canvas', async () => {
    const { db } = await setup();
    const deps: SiteServiceDeps = { db, checkPermissions: async () => ALL_ACCESS };
    const before = structuredClone(db.tables);

    const tooMany = await saveSite(deps, caller('acc-planner'), {
      name: 'Too big',
      version: 1,
      devices: Array.from({ length: MAX_SITE_DEVICES + 1 }, (_, i) => bus(`B${i}`, i * 16)),
      links: [],
    });
    expect(!tooMany.ok && tooMany.message).toMatch(/^A network can hold at most 2000 devices\./);

    const farAway = await saveSite(deps, caller('acc-planner'), {
      name: 'Far away',
      version: 1,
      devices: [bus('B1', MAX_COORDINATE + 16)],
      links: [],
    });
    expect(!farAway.ok && farAway.code).toBe('VALIDATION_ERROR');
    expect(db.tables).toEqual(before);
  });

  it('refuses a work zone with too many or too long device ids', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    const version = Number(db.tables.jobs[0]!.version);
    for (const deviceIds of [
      Array.from({ length: 201 }, (_, i) => `D${i}`),
      ['X'.repeat(65)],
    ]) {
      const res = await setZone(deps, caller('acc-planner'), { deviceIds, version });
      expect(!res.ok && res.message).toMatch(/^A work zone can hold at most 200 devices/);
    }
    expect(Number(db.tables.jobs[0]!.version)).toBe(version);
  });
});
