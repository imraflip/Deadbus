import { describe, expect, it } from 'vitest';
import type { SqlExecuteResult, SqlExecutor, SqlParam } from '../../src/db/client';
import type { JiraPermissions, PermissionChecker } from '../../src/services/auth';
import { planIsolationForCaller } from '../../src/services/plan';
import { buildHospitalSeedData } from '../../src/services/seed';
import type { ErrResult, Result } from '../../src/shared/result';
import type { CallerContext, PlanIsolationResult } from '../../src/shared/types';

interface SeedDevice {
  id: string;
  type: string;
  name: string;
  x?: number;
  y?: number;
  normalState?: string;
  state: string;
  canSelfClose?: boolean;
}

interface SeedLink {
  id: string;
  from: string;
  to: string;
  kind: string;
}

/** Read-only fake: answers the three site queries and refuses any write. */
class ReadOnlySqlExecutor implements SqlExecutor {
  readonly statements: string[] = [];
  private readonly sites = new Map<string, { id: string; project_id: string; version: number }>();
  private readonly devices = new Map<string, Record<string, unknown>[]>();
  private readonly links = new Map<string, Record<string, unknown>[]>();

  addSite(projectId: string, siteId: string, devices: SeedDevice[], links: SeedLink[]): void {
    this.sites.set(projectId, { id: siteId, project_id: projectId, version: 7 });
    this.devices.set(
      siteId,
      devices.map((d) => ({
        site_id: siteId,
        id: d.id,
        type: d.type,
        name: d.name,
        x: d.x ?? 0,
        y: d.y ?? 0,
        normal_state: d.normalState ?? d.state,
        state: d.state,
        can_self_close: d.canSelfClose ? 1 : 0,
        version: 1,
      })),
    );
    this.links.set(
      siteId,
      links.map((l) => ({
        site_id: siteId,
        id: l.id,
        from_device: l.from,
        to_device: l.to,
        kind: l.kind,
      })),
    );
  }

  async query<Row extends Record<string, unknown>>(
    statement: string,
    params: readonly SqlParam[] = [],
  ): Promise<Row[]> {
    const sql = statement.replace(/\s+/g, ' ').trim();
    this.statements.push(sql);
    expect((sql.match(/\?/g) ?? []).length).toBe(params.length);
    if (!sql.startsWith('SELECT ')) {
      throw new Error(`Write through query(): ${sql}`);
    }
    if (sql.includes('FROM sites WHERE project_id = ?')) {
      const site = this.sites.get(String(params[0]));
      return site
        ? ([{ ...site, name: 'Hospital Substation', updated_at: '2026-12-14T00:00:00.000Z', updated_by: 'acc-planner' }] as unknown as Row[])
        : [];
    }
    if (sql.includes('FROM devices WHERE site_id = ? ORDER BY id ASC')) {
      return (this.devices.get(String(params[0])) ?? []).map((row) => ({ ...row })) as unknown as Row[];
    }
    if (sql.includes('FROM links WHERE site_id = ? ORDER BY id ASC')) {
      return (this.links.get(String(params[0])) ?? []).map((row) => ({ ...row })) as unknown as Row[];
    }
    if (sql.includes('FROM jobs WHERE site_id = ?')) {
      return [] as unknown as Row[];
    }
    if (sql.includes('FROM locks WHERE job_id')) {
      return [] as unknown as Row[];
    }
    throw new Error(`Unsupported query in fake SQL: ${sql}`);
  }

  async execute(statement: string): Promise<SqlExecuteResult> {
    this.statements.push(statement);
    throw new Error(`planIsolation must not write: ${statement}`);
  }

  async executeDDL(statement: string): Promise<void> {
    this.statements.push(statement);
    throw new Error(`planIsolation must not run DDL: ${statement}`);
  }
}

const PERMS: Record<string, JiraPermissions> = {
  'acc-planner': { administerProjects: true, editIssues: true, browseProjects: true },
  'acc-crew': { administerProjects: false, editIssues: true, browseProjects: true },
  'acc-viewer': { administerProjects: false, editIssues: false, browseProjects: true },
};

const checkPermissions: PermissionChecker = async (_projectId, accountId) =>
  PERMS[accountId] ?? { administerProjects: false, editIssues: false, browseProjects: false };

function caller(accountId: string, projectId = '10001'): CallerContext {
  return { accountId, projectId, projectKey: 'PLAT' };
}

function hospitalDb(): ReadOnlySqlExecutor {
  const db = new ReadOnlySqlExecutor();
  const seed = buildHospitalSeedData();
  db.addSite('10001', 'site-plat', seed.devices, seed.links);
  return db;
}

function expectOk(res: Result<PlanIsolationResult>): PlanIsolationResult {
  if (!res.ok) {
    throw new Error(`expected ok, got ${res.code}: ${res.message}`);
  }
  return res.data;
}

function expectErr(res: Result<PlanIsolationResult>): ErrResult {
  if (res.ok) {
    throw new Error('expected an error result');
  }
  return res;
}

describe('planIsolation service: roles', () => {
  it('Planner, Crew and Viewer all get the identical Bay 3 plan', async () => {
    const db = hospitalDb();
    const results: PlanIsolationResult[] = [];
    for (const account of ['acc-planner', 'acc-crew', 'acc-viewer']) {
      results.push(
        expectOk(
          await planIsolationForCaller({ db, checkPermissions }, caller(account), {
            zoneDeviceIds: ['CB-F3'],
          }),
        ),
      );
    }
    const [planner, crew, viewer] = results as [PlanIsolationResult, PlanIsolationResult, PlanIsolationResult];
    expect(planner.siteId).toBe('site-plat');
    expect(planner.siteVersion).toBe(7);
    expect(planner.plan.cutPoints.map((point) => point.deviceId)).toEqual([
      'ATS-1',
      'CB-UPS-IN',
      'DS-SOLAR',
      'TIE-1',
    ]);
    expect(crew).toEqual(planner);
    expect(viewer).toEqual(planner);
  });

  it('refuses a caller without Browse projects with FORBIDDEN before reading the site', async () => {
    const db = hospitalDb();
    const res = expectErr(
      await planIsolationForCaller({ db, checkPermissions }, caller('acc-outsider'), {
        zoneDeviceIds: ['CB-F3'],
      }),
    );
    expect(res.code).toBe('FORBIDDEN');
    expect(db.statements).toEqual([]);
  });

  it('ignores accountId, role and lockedDeviceIds in the payload', async () => {
    const db = hospitalDb();
    const plain = expectOk(
      await planIsolationForCaller({ db, checkPermissions }, caller('acc-viewer'), {
        zoneDeviceIds: ['CB-F3'],
      }),
    );
    const spoofed = expectOk(
      await planIsolationForCaller({ db, checkPermissions }, caller('acc-viewer'), {
        zoneDeviceIds: ['CB-F3'],
        accountId: 'acc-planner',
        role: 'Planner',
        lockedDeviceIds: ['TIE-1', 'ATS-1'],
      }),
    );
    expect(spoofed).toEqual(plain);
    expect(spoofed.plan.alreadyLocked).toEqual([]);

    const outsider = expectErr(
      await planIsolationForCaller({ db, checkPermissions }, caller('acc-outsider'), {
        zoneDeviceIds: ['CB-F3'],
        accountId: 'acc-planner',
        role: 'Planner',
      }),
    );
    expect(outsider.code).toBe('FORBIDDEN');
  });
});

describe('planIsolation service: hospital work orders', () => {
  it('Theatre UPS service: input and output breakers plus a discharge step', async () => {
    const data = expectOk(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-crew'), {
        zoneDeviceIds: ['UPS-1'],
      }),
    );
    expect(data.plan.cutPoints.map((point) => [point.deviceId, point.mandatory])).toEqual([
      ['CB-UPS-IN', true],
      ['CB-UPS-OUT', true],
    ]);
    expect(data.plan.switchingSteps.map((step) => `${step.kind} ${step.deviceIds.join('+')}`)).toEqual([
      'open CB-UPS-IN',
      'open CB-UPS-OUT',
      'lock CB-UPS-IN',
      'lock CB-UPS-OUT',
      'discharge UPS-1',
      'test UPS-1',
      'ground UPS-1',
    ]);
  });

  it('plans on stored states: an open tie gets no open step', async () => {
    const data = expectOk(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-planner'), {
        zoneDeviceIds: ['CB-F3'],
      }),
    );
    const tieSteps = data.plan.switchingSteps.filter((step) => step.deviceIds.includes('TIE-1'));
    expect(tieSteps.map((step) => [step.kind, step.text])).toEqual([['lock', 'Lock open Bus Tie TIE-1']]);
  });

  it('CAP-1 is serviceable: cut CB-CAP plus a discharge step', async () => {
    const data = expectOk(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-viewer'), {
        zoneDeviceIds: ['CAP-1'],
      }),
    );
    expect(data.plan.cutPoints.map((point) => point.deviceId)).toEqual(['CB-CAP']);
    expect(data.plan.dischargeDeviceIds).toEqual(['CAP-1']);
  });

  it('removes duplicate zone ids silently', async () => {
    const db = hospitalDb();
    const once = expectOk(
      await planIsolationForCaller({ db, checkPermissions }, caller('acc-planner'), {
        zoneDeviceIds: ['CB-F3'],
      }),
    );
    const twice = expectOk(
      await planIsolationForCaller({ db, checkPermissions }, caller('acc-planner'), {
        zoneDeviceIds: ['CB-F3', 'CB-F3'],
      }),
    );
    expect(twice).toEqual(once);
  });

  it('accepts a zone cable', async () => {
    const seed = buildHospitalSeedData();
    const cable = seed.links.find((link) => link.from === 'CB-F3' || link.to === 'CB-F3');
    expect(cable).toBeDefined();
    const data = expectOk(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-planner'), {
        zoneDeviceIds: [],
        zoneLinkIds: [cable!.id],
      }),
    );
    expect(data.plan.zone).toEqual({ deviceIds: [], linkIds: [cable!.id] });
    expect(data.plan.cutPoints.length).toBeGreaterThan(0);
  });
});

describe('planIsolation service: infeasible and typed errors', () => {
  it.each([
    ['GEN-G2', 'Generator G2'],
    ['UTIL-1', 'Utility Feed'],
    ['SOLAR-1', 'Solar Inverter SOLAR-1'],
  ])('%s in the zone gives INFEASIBLE naming the device', async (deviceId, name) => {
    const res = expectErr(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-planner'), {
        zoneDeviceIds: [deviceId],
      }),
    );
    expect(res).toEqual({
      ok: false,
      code: 'INFEASIBLE',
      message: `${name} is inside the work zone. Remove it from the zone or choose the equipment it feeds.`,
      detail: { reason: 'CONTINUOUS_SOURCE_IN_ZONE', deviceId },
    });
  });

  it('a source cabled to the zone with no switch gives INFEASIBLE with the path', async () => {
    const db = new ReadOnlySqlExecutor();
    db.addSite(
      '10001',
      'site-x',
      [
        { id: 'UTIL-X', type: 'utility_feed', name: 'Utility X', state: 'closed' },
        { id: 'BUS-X', type: 'bus', name: 'Bus X', state: 'closed' },
        { id: 'CB-X', type: 'circuit_breaker', name: 'Breaker X', state: 'closed' },
      ],
      [
        { id: 'L-1', from: 'UTIL-X', to: 'BUS-X', kind: 'cable' },
        { id: 'L-2', from: 'BUS-X', to: 'CB-X', kind: 'cable' },
      ],
    );
    const res = expectErr(
      await planIsolationForCaller({ db, checkPermissions }, caller('acc-planner'), {
        zoneDeviceIds: ['BUS-X'],
      }),
    );
    expect(res.code).toBe('INFEASIBLE');
    expect(res.detail?.reason).toBe('NO_VALID_CUT');
    expect(res.detail?.deviceId).toBe('UTIL-X');
    expect(res.detail?.path?.deviceIds).toEqual(['UTIL-X', 'BUS-X']);
    expect(res.message).toContain('Utility X');
  });

  it('no site gives NOT_FOUND', async () => {
    const res = expectErr(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-planner', '99999'), {
        zoneDeviceIds: ['CB-F3'],
      }),
    );
    expect(res.code).toBe('NOT_FOUND');
  });

  it.each([
    ['null payload', null],
    ['array payload', ['CB-F3']],
    ['missing device list', {}],
    ['device list not an array', { zoneDeviceIds: 'CB-F3' }],
    ['non-string id', { zoneDeviceIds: [42] }],
    ['empty id', { zoneDeviceIds: ['  '] }],
    ['link list not an array', { zoneDeviceIds: ['CB-F3'], zoneLinkIds: 'L-1' }],
    ['empty zone', { zoneDeviceIds: [] }],
    ['unknown device id', { zoneDeviceIds: ['CB-NOPE'] }],
    ['unknown cable id', { zoneDeviceIds: ['CB-F3'], zoneLinkIds: ['L-NOPE'] }],
    ['more items than the site has', { zoneDeviceIds: Array.from({ length: 60 }, () => 'CB-F3') }],
  ])('%s gives VALIDATION_ERROR', async (_label, payload) => {
    const res = expectErr(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-planner'), payload),
    );
    expect(res.code).toBe('VALIDATION_ERROR');
    expect(res.message.length).toBeGreaterThan(0);
  });

  it('names the unknown id in the message', async () => {
    const res = expectErr(
      await planIsolationForCaller({ db: hospitalDb(), checkPermissions }, caller('acc-planner'), {
        zoneDeviceIds: ['CB-NOPE'],
      }),
    );
    expect(res.message).toBe("CB-NOPE is not on this site's network. Choose equipment from the diagram.");
  });
});

describe('planIsolation service: read-only', () => {
  it('issues only SELECT statements across every outcome', async () => {
    const db = hospitalDb();
    const deps = { db, checkPermissions };
    await planIsolationForCaller(deps, caller('acc-planner'), { zoneDeviceIds: ['CB-F3'] });
    await planIsolationForCaller(deps, caller('acc-crew'), { zoneDeviceIds: ['UPS-1'] });
    await planIsolationForCaller(deps, caller('acc-viewer'), { zoneDeviceIds: ['GEN-G2'] });
    await planIsolationForCaller(deps, caller('acc-viewer'), { zoneDeviceIds: ['CB-NOPE'] });
    await planIsolationForCaller(deps, caller('acc-outsider'), { zoneDeviceIds: ['CB-F3'] });
    expect(db.statements.length).toBeGreaterThan(0);
    for (const statement of db.statements) {
      expect(statement.startsWith('SELECT ')).toBe(true);
    }
  });
});
