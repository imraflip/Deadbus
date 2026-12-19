import { beforeEach, describe, expect, it, vi } from 'vitest';

const userRequestJira = vi.fn();
const appRequestJira = vi.fn();

vi.mock('@forge/api', () => ({
  asUser: () => ({ requestJira: userRequestJira }),
  asApp: () => ({ requestJira: appRequestJira }),
  route: (strings: TemplateStringsArray, ...values: unknown[]) =>
    strings.reduce((acc, part, idx) => acc + part + String(values[idx] ?? ''), ''),
}));

import {
  fetchIssueMetaAsApp,
  fetchIssueMetaForUser,
} from '../../src/services/siteLocks';
import { toggleDevice } from '../../src/services/sites';
import { setup } from './jobHarness';

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  };
}

describe('bulk issue metadata lookup', () => {
  beforeEach(() => {
    userRequestJira.mockReset();
    appRequestJira.mockReset();
  });

  it('fetches visible, restricted, and deleted issues in bulk without leaking restricted summaries', async () => {
    userRequestJira.mockResolvedValueOnce(
      jsonResponse({
        issues: [
          {
            id: '10001',
            key: 'DEADBUS-1',
            fields: {
              summary: 'Visible job',
              status: { name: 'Isolating', statusCategory: { key: 'indeterminate' } },
            },
          },
        ],
      }),
    );
    appRequestJira.mockResolvedValueOnce(
      jsonResponse({
        issues: [
          {
            id: '10002',
            key: 'SEC-2',
            fields: {
              summary: 'Secret summary',
              status: { name: 'In progress', statusCategory: { key: 'indeterminate' } },
            },
          },
        ],
      }),
    );

    const meta = await fetchIssueMetaForUser(['10001', '10002', '10099', '10001']);

    expect(userRequestJira).toHaveBeenCalledTimes(1);
    expect(appRequestJira).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(appRequestJira.mock.calls[0]![1].body)).issueIdsOrKeys).toEqual([
      '10002',
      '10099',
    ]);
    expect(meta['10001']).toEqual({
      issueId: '10001',
      key: 'DEADBUS-1',
      summary: 'Visible job',
      status: 'Isolating',
      statusCategoryKey: 'indeterminate',
      orphaned: false,
    });
    expect(meta['10002']).toEqual({
      issueId: '10002',
      key: 'SEC-2',
      summary: null,
      status: 'In progress',
      statusCategoryKey: 'indeterminate',
      orphaned: false,
    });
    expect(meta['10099']).toEqual({
      issueId: '10099',
      key: null,
      summary: null,
      status: null,
      statusCategoryKey: null,
      orphaned: true,
    });
  });

  it('splits >100 IDs into batches of 100 and skips asApp when all are visible', async () => {
    const ids = Array.from({ length: 145 }, (_, i) => String(20000 + i));
    userRequestJira.mockImplementation(async (_path, init: { body: string }) => {
      const { issueIdsOrKeys } = JSON.parse(init.body) as { issueIdsOrKeys: string[] };
      return jsonResponse({
        issues: issueIdsOrKeys.map((id) => ({
          id,
          key: `DB-${id}`,
          fields: { summary: `Issue ${id}`, status: { name: 'Planned', statusCategory: { key: 'new' } } },
        })),
      });
    });

    const meta = await fetchIssueMetaForUser(ids);

    expect(userRequestJira).toHaveBeenCalledTimes(2);
    expect(appRequestJira).not.toHaveBeenCalled();
    expect(Object.keys(meta)).toHaveLength(145);
    expect(meta['20144']?.key).toBe('DB-20144');
  });

  it('fails safe without marking issues orphaned when bulkfetch returns non-2xx', async () => {
    userRequestJira.mockResolvedValueOnce(jsonResponse({ issues: [] }));
    appRequestJira.mockResolvedValueOnce(jsonResponse({}, 503));

    const userMeta = await fetchIssueMetaForUser(['10001']);
    expect(userMeta['10001']?.orphaned).toBe(false);

    appRequestJira.mockResolvedValueOnce(jsonResponse({}, 429));
    const appMeta = await fetchIssueMetaAsApp(['10001']);
    expect(appMeta['10001']?.orphaned).toBe(false);
  });

  it('does not run duplicate site-wide issue lookups when closing an unlocked switch', async () => {
    const { db } = await setup();
    await db.execute(
      'INSERT INTO jobs (id, site_id, issue_id, zone_json, crew_json, plan_json, plan_hash, version) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      [
        'job-old',
        'site-1',
        '99901',
        JSON.stringify({ deviceIds: ['CB-F3'], linkIds: [], savedAt: '2026-12-18T00:00:00Z', savedBy: 'u1' }),
        '[]',
        null,
        null,
        1,
      ],
    );
    const lookupIssues = vi.fn(async () => ({}));

    const res = await toggleDevice(
      {
        db,
        checkPermissions: async () => ({
          administerProjects: true,
          editIssues: true,
          browseProjects: true,
        }),
        lookupIssues,
      },
      { accountId: 'acc-planner', projectId: 'proj-1', projectKey: 'DEADBUS' },
      { deviceId: 'CB-MAIN', nextState: 'closed', version: 1 },
    );

    expect(res.ok).toBe(true);
    expect(lookupIssues).toHaveBeenCalledTimes(1);
  });
});
