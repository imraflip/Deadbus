import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SqlExecutor } from '../../src/db/client';
import * as engine from '../../src/engine';
import { handler } from '../../src/functions/resolver';
import { setZone } from '../../src/services/jobs';
import { planIsolationForCaller } from '../../src/services/plan';
import type { Result } from '../../src/shared/result';
import {
  actionBanner,
  requestFailedBanner,
} from '../../static/network-ui/src/shared/bannerTypes';
import { FakeSql } from './fakeSql';
import { caller, setup } from './jobHarness';

const world = vi.hoisted(() => ({
  db: null as unknown as FakeSql,
  schemaThrows: false,
  confluenceStatus: 200,
}));

vi.mock('../../src/db/client', () => ({
  forgeSqlClient: {
    query: async (...args: Parameters<SqlExecutor['query']>) =>
      world.db.query(...args),
    execute: async (...args: Parameters<SqlExecutor['execute']>) =>
      world.db.execute(...args),
  },
}));

vi.mock('../../src/db/migrations', () => ({
  ensureSchemaReady: async () => {
    if (world.schemaThrows) {
      throw new Error('Simulated schema bootstrap failure: raw stack token');
    }
  },
}));

vi.mock('@forge/api', () => {
  const requestJira = async (path: string) => ({
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify(
        path.includes('/rest/api/3/project/')
          ? { name: 'Deadbus Demo', issueTypes: [] }
          : { values: [] },
      ),
    json: async () =>
      path.includes('mypermissions')
        ? {
            permissions: {
              ADMINISTER_PROJECTS: { havePermission: true },
              EDIT_ISSUES: { havePermission: true },
              BROWSE_PROJECTS: { havePermission: true },
            },
          }
        : path.includes('/rest/api/3/issue/')
          ? { key: 'PLAT-1', fields: { summary: 'Theatre UPS service', status: { name: 'Isolating' } } }
          : path.includes('/rest/api/3/project/')
            ? { name: 'Deadbus Demo', issueTypes: [] }
            : { values: [] },
  });
  const requestConfluence = async () => ({
    ok: world.confluenceStatus >= 200 && world.confluenceStatus < 300,
    status: world.confluenceStatus,
    json: async () =>
      world.confluenceStatus === 200
        ? { results: [] }
        : { message: 'INTERNAL_RAW_CONFLUENCE_TRACE' },
    text: async () => 'INTERNAL_RAW_CONFLUENCE_TRACE',
  });
  return {
    route: (parts: TemplateStringsArray, ...values: unknown[]) =>
      String.raw({ raw: parts }, ...values),
    getAppContext: () => ({
      appAri: 'ari:cloud:ecosystem::app/test',
      environmentId: 'env-1',
    }),
    asUser: () => ({ requestJira, requestConfluence }),
    asApp: () => ({ requestJira, requestConfluence }),
  };
});

async function invokeResolver(
  functionKey: string,
  payload: Record<string, unknown> = {},
): Promise<Result<unknown>> {
  const request = {
    call: { functionKey, payload },
    context: {
      extension: {
        project: { id: 'proj-1', key: 'PLAT' },
        issue: { id: '10001', key: 'PLAT-1' },
      },
    },
  };
  const runtime = { principal: { accountId: 'acc-planner' } };
  return (await handler(
    request as unknown as Parameters<typeof handler>[0],
    runtime as unknown as Parameters<typeof handler>[1],
  )) as Result<unknown>;
}

const ALL_RESOLVERS = [
  ...readFileSync('src/functions/resolver.ts', 'utf8').matchAll(
    /resolver\.define\('(\w+)'/g,
  ),
].map((match) => match[1]!);

describe('uniform error shape with ref codes and append-only events (G5)', () => {
  it('covers the reset resolvers', () => {
    expect(ALL_RESOLVERS).toEqual(expect.arrayContaining(['canResetDemo', 'resetDemo']));
  });

  beforeEach(async () => {
    const env = await setup();
    world.db = env.db;
    world.schemaThrows = false;
    world.confluenceStatus = 200;
  });

  it.each(ALL_RESOLVERS)(
    'resolver %s catches unexpected errors, returns { code, message, ref }, and writes ref to events',
    async (resolverKey) => {
      // canResetDemo reads only Jira, so the failure is staged before it runs.
      if (
        resolverKey === 'listConfluenceSpaces' ||
        resolverKey === 'setupDemo' ||
        resolverKey === 'canResetDemo'
      ) {
        world.schemaThrows = true;
      } else {
        const originalQuery = world.db.query.bind(world.db);
        let firstCall = true;
        world.db.query = async (...args) => {
          const [statement] = args;
          // Let recordUnexpectedError's site lookup succeed so siteId resolves cleanly.
          if (!firstCall && statement.includes('FROM sites WHERE project_id')) {
            return originalQuery(...args);
          }
          firstCall = false;
          throw new Error(`Boom inside ${resolverKey}: raw stack token`);
        };
      }

      const res = await invokeResolver(resolverKey, {
        version: 1,
        name: 'Hospital Substation',
        devices: [],
        links: [],
        deviceId: 'CB-UPS-IN',
        nextState: 'open',
        zoneDeviceIds: ['UPS-1'],
        deviceIds: ['UPS-1'],
        lockId: 'lock-1',
        reason: 'Emergency',
        location: 'UPS-1',
        result: 'dead',
        groundId: 'ground-1',
        spaceId: '10',
      });

      expect(res.ok).toBe(false);
      if (res.ok) return;
      expect(res.code).toBe('INTERNAL_ERROR');
      expect(res.ref).toMatch(/^[a-z0-9]{8}$/i);
      expect(res.message).not.toContain('raw stack token');
      expect(res.message).not.toContain('ECONNRESET');

      const errorEvents = world.db.tables.events.filter(
        (row) => row.kind === 'resolver_error',
      );
      expect(errorEvents).toHaveLength(1);
      const payload = JSON.parse(String(errorEvents[0]!.payload_json)) as {
        action: string;
        ref: string;
        detail: string;
      };
      expect(payload.action).toBe(resolverKey);
      expect(payload.ref).toBe(res.ref);
      expect(payload.detail).toContain('raw stack token');
    },
  );

  it('attaches a ref and records resolver_error when a service returns INTERNAL_ERROR without throwing', async () => {
    // Seed a work order with zone so generateClearanceSheet calls Confluence and gets HTTP 500.
    const init = await invokeResolver('getJob');
    expect(init.ok).toBe(true);
    const set = await invokeResolver('setZone', {
      deviceIds: ['UPS-1'],
      version: Number(world.db.tables.jobs[0]!.version),
    });
    expect(set.ok).toBe(true);

    world.confluenceStatus = 500;
    const res = await invokeResolver('generateClearanceSheet', {
      spaceId: '10',
      version: Number(world.db.tables.jobs[0]!.version),
    });

    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.code).toBe('INTERNAL_ERROR');
    expect(res.ref).toMatch(/^[a-z0-9]{8}$/i);
    expect(res.message).not.toContain('INTERNAL_RAW_CONFLUENCE_TRACE');

    const errorEvents = world.db.tables.events.filter(
      (row) => row.kind === 'resolver_error',
    );
    expect(errorEvents).toHaveLength(1);
    const payload = JSON.parse(String(errorEvents[0]!.payload_json)) as {
      action: string;
      ref: string;
    };
    expect(payload.action).toBe('generateClearanceSheet');
    expect(payload.ref).toBe(res.ref);
  });

  it('records resolver_error with matching ref when planIsolation hits SELF_CHECK_FAILED (P3-N2)', async () => {
    const env = await setup();
    world.db = env.db;
    await invokeResolver('getJob');

    const spy = vi.spyOn(engine, 'planIsolation').mockReturnValue({
      ok: false,
      reason: 'SELF_CHECK_FAILED',
      deviceId: 'UPS-1',
      message: 'Deadbus could not verify the isolation plan.',
    });

    try {
      // Direct service call to planIsolationForCaller
      const directPlan = await planIsolationForCaller(
        {
          db: env.db,
          checkPermissions: async () => ({
            administerProjects: true,
            editIssues: true,
            browseProjects: true,
          }),
        },
        caller('acc-planner'),
        { zoneDeviceIds: ['UPS-1'] },
      );
      expect(directPlan.ok).toBe(false);
      if (!directPlan.ok) {
        expect(directPlan.code).toBe('INTERNAL_ERROR');
        expect(directPlan.ref).toMatch(/^[a-z0-9]{8}$/i);
        const matching = env.db.tables.events.filter(
          (row) =>
            row.kind === 'resolver_error' &&
            String(row.payload_json).includes(directPlan.ref!),
        );
        expect(matching).toHaveLength(1);
      }

      // Direct service call to setZone
      const directZone = await setZone(env.deps, caller('acc-planner'), {
        deviceIds: ['UPS-1'],
        version: Number(env.db.tables.jobs[0]!.version),
      });
      expect(directZone.ok).toBe(false);
      if (!directZone.ok) {
        expect(directZone.code).toBe('INTERNAL_ERROR');
        expect(directZone.ref).toMatch(/^[a-z0-9]{8}$/i);
        const matching = env.db.tables.events.filter(
          (row) =>
            row.kind === 'resolver_error' &&
            String(row.payload_json).includes(directZone.ref!),
        );
        expect(matching).toHaveLength(1);
      }

      // Through resolver.ts: must NOT duplicate the resolver_error row!
      const beforeCount = env.db.tables.events.filter(
        (row) => row.kind === 'resolver_error',
      ).length;
      const viaResolver = await invokeResolver('planIsolation', {
        zoneDeviceIds: ['UPS-1'],
      });
      expect(viaResolver.ok).toBe(false);
      if (!viaResolver.ok) {
        expect(viaResolver.code).toBe('INTERNAL_ERROR');
        expect(viaResolver.ref).toMatch(/^[a-z0-9]{8}$/i);
        const afterErrors = env.db.tables.events.filter(
          (row) => row.kind === 'resolver_error',
        );
        expect(afterErrors).toHaveLength(beforeCount + 1);
      }
    } finally {
      spy.mockRestore();
    }
  });

  it('maps CONFLICT, FORBIDDEN and INTERNAL_ERROR with ref to Screen 20 and Screen 21 banners', () => {
    expect(
      actionBanner(
        {
          ok: false,
          code: 'CONFLICT',
          message: 'Someone else saved this a moment ago. Reload to see their changes.',
        },
        'Lock not applied',
      ),
    ).toEqual({
      kind: 'conflict',
      title: 'Save conflict',
      message: 'Someone else saved this a moment ago. Reload to see their changes.',
    });

    expect(
      actionBanner(
        {
          ok: false,
          code: 'FORBIDDEN',
          message: 'Only a Planner can do that.',
        },
        'Work zone not confirmed',
      ),
    ).toEqual({
      kind: 'forbidden',
      title: 'Action not permitted',
      message: 'Only a Planner can do that.',
    });

    expect(
      actionBanner(
        {
          ok: false,
          code: 'INTERNAL_ERROR',
          message: 'Something went wrong while contacting Deadbus. Reload and try again.',
          ref: 'AB12CD34',
        },
        'Could not load this work order',
      ),
    ).toEqual({
      kind: 'error',
      title: 'Could not load this work order',
      message: 'Something went wrong while contacting Deadbus. Reload and try again.',
      refCode: 'AB12CD34',
    });

    expect(requestFailedBanner('Could not load this work order')).toMatchObject({
      kind: 'error',
      title: 'Could not load this work order',
    });
  });
});
