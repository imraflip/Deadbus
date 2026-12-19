import { describe, expect, it } from 'vitest';
import type { Route } from '@forge/api';
import {
  buildConfluenceWebUrl,
  classifyConfluenceError,
  createConfluencePage,
  extractConfluenceBaseUrl,
  findConfluencePageById,
  findConfluencePageByTitle,
  getConfluencePage,
  listConfluenceSpaces,
  listSpacesForCaller,
  updateConfluencePage,
  type ConfluenceHttpResponse,
  type ConfluenceRequester,
} from '../../src/services/confluence';
import { getJob, setZone } from '../../src/services/jobs';
import { applyLock } from '../../src/services/locks';
import {
  generateClearanceSheet,
  getClearanceSheet,
  type SheetServiceDeps,
} from '../../src/services/sheet';
import { toggleDevice } from '../../src/services/sites';
import { applyGround, recordTest } from '../../src/services/tests';
import { caller, setup } from './jobHarness';

function jsonResponse(status: number, body: unknown): ConfluenceHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

interface FakeSpace {
  id: string;
  key: string;
  name: string;
  writable?: boolean;
}

interface FakePage {
  id: string;
  spaceId: string;
  title: string;
  version: number;
  html: string;
  versionMessages: string[];
}

/**
 * Stateful in-memory fake Confluence Cloud REST API v2 server for service tests.
 */
class FakeConfluenceServer {
  readonly baseUrl = 'https://demo.atlassian.net/wiki';
  readonly spaces = new Map<string, FakeSpace>();
  readonly pages = new Map<string, FakePage>();
  readonly calls: { method: string; path: string; body?: string }[] = [];
  nextPageNumber = 1001;
  mode: 'connected' | 'not_connected_throw' | 'not_connected_404' | 'no_permission_403' | 'auth_throw' | 'server_500' =
    'connected';
  failNextUpdateWithConflict = false;
  failNextCreateWithBadRequest = false;

  constructor(spaces: FakeSpace[] = []) {
    for (const space of spaces) {
      this.spaces.set(space.id, { writable: true, ...space });
    }
  }

  seedPage(input: {
    id?: string;
    spaceId: string;
    title: string;
    version?: number;
    html?: string;
  }): FakePage {
    const id = input.id ?? String(this.nextPageNumber++);
    const page: FakePage = {
      id,
      spaceId: input.spaceId,
      title: input.title,
      version: input.version ?? 1,
      html: input.html ?? '<p>seeded</p>',
      versionMessages: [],
    };
    this.pages.set(id, page);
    return page;
  }

  readonly request: ConfluenceRequester = async (path: Route, init) => {
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? init.body : undefined;
    this.calls.push({ method, path: path.value, body });

    if (this.mode === 'not_connected_throw') {
      const err = new Error('Product confluence not allowed for site RAW_INTERNAL');
      err.name = 'RequestProductNotAllowedError';
      throw err;
    }
    if (this.mode === 'auth_throw') {
      const err = new Error('NEEDS_AUTHENTICATION RAW_TOKEN');
      err.name = 'NeedsAuthenticationError';
      throw err;
    }
    if (this.mode === 'not_connected_404') {
      return jsonResponse(404, { message: 'Confluence not provisioned RAW_404' });
    }
    if (this.mode === 'no_permission_403') {
      return jsonResponse(403, { message: 'User lacks Confluence access RAW_403' });
    }
    if (this.mode === 'server_500') {
      return jsonResponse(500, { message: 'Internal upstream stack trace RAW_500' });
    }

    // GET /wiki/api/v2/spaces?...
    if (method === 'GET' && path.value.startsWith('/wiki/api/v2/spaces?')) {
      return jsonResponse(200, {
        results: [...this.spaces.values()].map(({ id, key, name }) => ({
          id,
          key,
          name,
        })),
        _links: { base: this.baseUrl },
      });
    }

    // GET /wiki/api/v2/spaces/{spaceId}/pages?title=...
    const spacePagesMatch = path.value.match(/^\/wiki\/api\/v2\/spaces\/([^/]+)\/pages\?(.*)$/);
    if (method === 'GET' && spacePagesMatch) {
      const spaceId = spacePagesMatch[1]!;
      const space = this.spaces.get(spaceId);
      if (!space) return jsonResponse(404, { message: 'Space not found RAW_SPACE' });
      const params = new URLSearchParams(spacePagesMatch[2]);
      const titleFilter = params.get('title');
      const matches = [...this.pages.values()].filter(
        (p) => p.spaceId === spaceId && (titleFilter === null || p.title === titleFilter),
      );
      return jsonResponse(200, {
        results: matches.map((p) => ({
          id: p.id,
          spaceId: p.spaceId,
          title: p.title,
          version: { number: p.version },
          _links: { webui: `/spaces/${space.key}/pages/${p.id}/Sheet` },
        })),
        _links: { base: this.baseUrl },
      });
    }

    // GET /wiki/api/v2/spaces/{spaceId}
    const spaceMatch = path.value.match(/^\/wiki\/api\/v2\/spaces\/([^/?]+)$/);
    if (method === 'GET' && spaceMatch) {
      const space = this.spaces.get(spaceMatch[1]!);
      if (!space) return jsonResponse(404, { message: 'Space missing RAW_404' });
      return jsonResponse(200, {
        id: space.id,
        key: space.key,
        name: space.name,
        _links: { base: this.baseUrl },
      });
    }

    // POST /wiki/api/v2/pages
    if (method === 'POST' && path.value === '/wiki/api/v2/pages') {
      if (this.failNextCreateWithBadRequest) {
        this.failNextCreateWithBadRequest = false;
        return jsonResponse(400, { message: 'Bad storage XHTML RAW_400' });
      }
      const parsed = JSON.parse(body ?? '{}') as {
        spaceId: string;
        title: string;
        body: { representation: string; value: string };
      };
      const space = this.spaces.get(parsed.spaceId);
      if (!space) return jsonResponse(404, { message: 'Space not found RAW_404' });
      if (!space.writable) {
        return jsonResponse(403, { message: 'Space write denied RAW_WRITE_403' });
      }
      const duplicate = [...this.pages.values()].find(
        (p) => p.spaceId === parsed.spaceId && p.title === parsed.title,
      );
      if (duplicate) {
        return jsonResponse(400, { message: 'A page with this title already exists' });
      }
      const id = String(this.nextPageNumber++);
      const page: FakePage = {
        id,
        spaceId: parsed.spaceId,
        title: parsed.title,
        version: 1,
        html: parsed.body.value,
        versionMessages: [],
      };
      this.pages.set(id, page);
      return jsonResponse(200, {
        id: page.id,
        spaceId: page.spaceId,
        title: page.title,
        version: { number: page.version },
        _links: {
          base: this.baseUrl,
          webui: `/spaces/${space.key}/pages/${page.id}/Sheet`,
        },
      });
    }

    // GET /wiki/api/v2/pages/{pageId}
    const pageMatch = path.value.match(/^\/wiki\/api\/v2\/pages\/([^/?]+)$/);
    if (method === 'GET' && pageMatch) {
      const page = this.pages.get(pageMatch[1]!);
      if (!page) return jsonResponse(404, { message: 'Page deleted RAW_PAGE_404' });
      const space = this.spaces.get(page.spaceId);
      return jsonResponse(200, {
        id: page.id,
        spaceId: page.spaceId,
        title: page.title,
        version: { number: page.version },
        _links: {
          webui: `/spaces/${space?.key ?? 'OPS'}/pages/${page.id}/Sheet`,
        },
      });
    }

    // PUT /wiki/api/v2/pages/{pageId}
    if (method === 'PUT' && pageMatch) {
      const page = this.pages.get(pageMatch[1]!);
      if (!page) return jsonResponse(404, { message: 'Page deleted RAW_PUT_404' });
      const space = this.spaces.get(page.spaceId);
      if (space && !space.writable) {
        return jsonResponse(403, { message: 'Space update denied RAW_PUT_403' });
      }
      if (this.failNextUpdateWithConflict) {
        this.failNextUpdateWithConflict = false;
        return jsonResponse(409, { message: 'Version mismatch RAW_409' });
      }
      const parsed = JSON.parse(body ?? '{}') as {
        title: string;
        body: { value: string };
        version: { number: number; message?: string };
      };
      if (parsed.version.number !== page.version + 1) {
        return jsonResponse(409, { message: 'Expected version + 1' });
      }
      page.title = parsed.title;
      page.html = parsed.body.value;
      page.version = parsed.version.number;
      if (parsed.version.message) {
        page.versionMessages.push(parsed.version.message);
      }
      return jsonResponse(200, {
        id: page.id,
        spaceId: page.spaceId,
        title: page.title,
        version: { number: page.version },
        _links: {
          webui: `/spaces/${space?.key ?? 'OPS'}/pages/${page.id}/Sheet`,
        },
      });
    }

    return jsonResponse(404, { message: `Unhandled fake route ${method} ${path.value}` });
  };
}

describe('buildConfluenceWebUrl and extractConfluenceBaseUrl', () => {
  it('joins _links.base and _links.webui without duplicating /wiki', () => {
    expect(
      buildConfluenceWebUrl({
        base: 'https://demo.atlassian.net/wiki',
        webui: '/spaces/OPS/pages/123/Sheet',
      }),
    ).toBe('https://demo.atlassian.net/wiki/spaces/OPS/pages/123/Sheet');

    expect(
      buildConfluenceWebUrl({
        base: 'https://demo.atlassian.net/wiki/',
        webui: '/wiki/spaces/OPS/pages/123/Sheet',
      }),
    ).toBe('https://demo.atlassian.net/wiki/spaces/OPS/pages/123/Sheet');
  });

  it('falls back to /wiki prefix when base is omitted and extracts base URL cleanly', () => {
    expect(
      buildConfluenceWebUrl({ webui: '/spaces/OPS/pages/123/Sheet' }),
    ).toBe('/wiki/spaces/OPS/pages/123/Sheet');
    expect(
      buildConfluenceWebUrl({ webui: '/wiki/spaces/OPS/pages/123/Sheet' }),
    ).toBe('/wiki/spaces/OPS/pages/123/Sheet');
    expect(
      extractConfluenceBaseUrl(
        'https://demo.atlassian.net/wiki/spaces/OPS/pages/123/Sheet',
      ),
    ).toBe('https://demo.atlassian.net/wiki');
    expect(extractConfluenceBaseUrl('/wiki/spaces/OPS/pages/123')).toBeNull();
  });
});

describe('classifyConfluenceError', () => {
  it('classifies cross-product not-allowed errors as not_connected', () => {
    const err = new Error('Product confluence not allowed');
    err.name = 'RequestProductNotAllowedError';
    expect(classifyConfluenceError(err).status).toBe('not_connected');
  });

  it('classifies auth errors as no_permission', () => {
    const err = new Error('Needs auth');
    err.name = 'NeedsAuthenticationError';
    expect(classifyConfluenceError(err).status).toBe('no_permission');
  });

  it('classifies unexpected errors as unavailable without raw details', () => {
    const res = classifyConfluenceError(new Error('ECONNRESET raw socket'));
    expect(res.status).toBe('unavailable');
    expect(res.message).not.toContain('ECONNRESET');
  });
});

describe('Confluence v2 API client helpers', () => {
  it('lists global spaces sorted by name and explains empty spaces cleanly', async () => {
    const fake = new FakeConfluenceServer([
      { id: '2', key: 'OPS', name: 'Operations' },
      { id: '1', key: 'ELEC', name: 'Electrical Ops' },
    ]);
    const res = await listConfluenceSpaces({ requestConfluence: fake.request });
    expect(fake.calls[0]?.path).toBe(
      '/wiki/api/v2/spaces?type=global&status=current&limit=50',
    );
    expect(res).toEqual({
      status: 'connected',
      spaces: [
        { id: '1', key: 'ELEC', name: 'Electrical Ops' },
        { id: '2', key: 'OPS', name: 'Operations' },
      ],
      message: null,
    });

    const emptyFake = new FakeConfluenceServer([]);
    const emptyRes = await listConfluenceSpaces({
      requestConfluence: emptyFake.request,
    });
    expect(emptyRes.status).toBe('connected');
    expect(emptyRes.spaces).toEqual([]);
    expect(emptyRes.message).toContain('printable view');
  });

  it('handles not_connected, no_permission, and unavailable statuses without leaking raw errors', async () => {
    const fake = new FakeConfluenceServer();

    fake.mode = 'not_connected_404';
    const r404 = await listConfluenceSpaces({ requestConfluence: fake.request });
    expect(r404.status).toBe('not_connected');
    expect(r404.message).not.toContain('RAW_404');

    fake.mode = 'not_connected_throw';
    const rNotAllowed = await listConfluenceSpaces({
      requestConfluence: fake.request,
    });
    expect(rNotAllowed.status).toBe('not_connected');
    expect(rNotAllowed.message).not.toContain('RAW_INTERNAL');

    fake.mode = 'no_permission_403';
    const r403 = await listConfluenceSpaces({ requestConfluence: fake.request });
    expect(r403.status).toBe('no_permission');
    expect(r403.message).not.toContain('RAW_403');

    fake.mode = 'auth_throw';
    const rAuth = await listConfluenceSpaces({ requestConfluence: fake.request });
    expect(rAuth.status).toBe('no_permission');
    expect(rAuth.message).not.toContain('RAW_TOKEN');

    fake.mode = 'server_500';
    const r500 = await listConfluenceSpaces({ requestConfluence: fake.request });
    expect(r500.status).toBe('unavailable');
    expect(r500.message).not.toContain('RAW_500');
  });

  it('creates, finds by exact title, reads, and updates pages with version + 1', async () => {
    const fake = new FakeConfluenceServer([
      { id: '10', key: 'OPS', name: 'Electrical Ops' },
    ]);

    const created = await createConfluencePage(
      { requestConfluence: fake.request },
      {
        spaceId: '10',
        title: 'Clearance sheet: DEADBUS-1 Bay 3',
        storageHtml: '<p>v1</p>',
      },
    );
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.data.version).toBe(1);
    expect(created.data.webUrl).toBe(
      `https://demo.atlassian.net/wiki/spaces/OPS/pages/${created.data.id}/Sheet`,
    );

    const found = await findConfluencePageByTitle(
      { requestConfluence: fake.request },
      '10',
      'Clearance sheet: DEADBUS-1 Bay 3',
    );
    expect(found.ok && found.data?.id).toBe(created.data.id);

    const loaded = await getConfluencePage(
      { requestConfluence: fake.request },
      created.data.id,
      fake.baseUrl,
    );
    expect(loaded.ok && loaded.data.version).toBe(1);

    const updated = await updateConfluencePage(
      { requestConfluence: fake.request },
      {
        pageId: created.data.id,
        title: 'Clearance sheet: DEADBUS-1 Bay 3',
        storageHtml: '<p>v2</p>',
        currentVersion: 1,
        versionMessage: 'Regenerated',
      },
      fake.baseUrl,
    );
    expect(updated.ok && updated.data.version).toBe(2);
    expect(fake.pages.get(created.data.id)?.html).toBe('<p>v2</p>');
  });
});

describe('findConfluencePageById', () => {
  const page = (status?: string) => ({
    id: '42',
    spaceId: '10',
    ...(status === undefined ? {} : { status }),
    title: 'Clearance sheet: DEADBUS-1 Bay 3',
    version: { number: 3 },
    _links: { base: 'https://demo.atlassian.net/wiki', webui: '/spaces/OPS/pages/42/Sheet' },
  });
  const lookup = (response: ConfluenceHttpResponse) =>
    findConfluencePageById({ requestConfluence: async () => response }, '42');

  it('returns a current page', async () => {
    const found = await lookup(jsonResponse(200, page('current')));
    expect(found.ok && found.data?.version).toBe(3);
    const noStatus = await lookup(jsonResponse(200, page()));
    expect(noStatus.ok && noStatus.data?.id).toBe('42');
  });

  it('treats a page in the trash, or in any other non-current status, as gone', async () => {
    for (const status of ['trashed', 'deleted', 'archived', 'draft']) {
      const found = await lookup(jsonResponse(200, page(status)));
      expect(found).toEqual({ ok: true, data: null });
    }
  });

  it('treats a purged page (404) as gone and other failures as errors', async () => {
    expect(await lookup(jsonResponse(404, {}))).toEqual({ ok: true, data: null });
    const failed = await lookup(jsonResponse(500, { message: 'RAW_500' }));
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.message).not.toContain('RAW_500');
  });
});

describe('Clearance sheet service flow with fake Confluence server', () => {
  it('enforces roles on listSpacesForCaller and generateClearanceSheet', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    const fake = new FakeConfluenceServer([
      { id: '10', key: 'OPS', name: 'Electrical Ops' },
    ]);

    // Viewer can list spaces; Stranger is refused without calling Confluence.
    const viewerSpaces = await listSpacesForCaller(
      { ...deps, requestConfluence: fake.request },
      caller('acc-viewer'),
    );
    expect(viewerSpaces.ok && viewerSpaces.data.spaces).toHaveLength(1);

    fake.calls.length = 0;
    const strangerSpaces = await listSpacesForCaller(
      { ...deps, requestConfluence: fake.request },
      caller('acc-stranger'),
    );
    expect(strangerSpaces).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toHaveLength(0);

    // Crew and Viewer are refused on generateClearanceSheet with zero Confluence calls.
    const sheetDeps: SheetServiceDeps = {
      ...deps,
      requestConfluence: fake.request,
      fetchIssueSummary: async () => 'Theatre UPS service',
    };
    const crewGen = await generateClearanceSheet(
      sheetDeps,
      caller('acc-crew'),
      { spaceId: '10', version: Number(db.tables.jobs[0]!.version) },
    );
    expect(crewGen).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    const viewerGen = await generateClearanceSheet(
      sheetDeps,
      caller('acc-viewer'),
      { spaceId: '10', version: Number(db.tables.jobs[0]!.version) },
    );
    expect(viewerGen).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(fake.calls).toHaveLength(0);
    expect(fake.pages.size).toBe(0);
  });

  it('creates v1 with table fallback, updates same page to v2+ after events, never creates a second page', async () => {
    const { db, deps } = await setup();
    let tick = 0;
    const nextNow = () =>
      new Date(Date.parse('2026-12-15T02:00:00.000Z') + ++tick * 60_000).toISOString();
    const timedDeps = { ...deps, now: nextNow };

    await getJob(timedDeps, caller('acc-planner'));
    await setZone(timedDeps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    const fake = new FakeConfluenceServer([
      { id: '10', key: 'OPS', name: 'Electrical Ops' },
      { id: '20', key: 'SAFE', name: 'Safety Archive' },
    ]);
    const sheetDeps: SheetServiceDeps = {
      ...timedDeps,
      requestConfluence: fake.request,
      fetchIssueSummary: async () => 'Theatre UPS service',
    };

    // v1 create in space 10.
    const v1 = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(v1.ok).toBe(true);
    if (!v1.ok) return;
    expect(v1.data.action).toBe('created');
    expect(v1.data.page.version).toBe(1);
    expect(v1.data.page.diagramMode).toBe('table');
    expect(v1.data.page.title).toBe('Clearance sheet: PLAT-1 Theatre UPS service');
    expect(fake.pages.size).toBe(1);

    // Verify no attachment endpoints were called (energy-state table fallback settled in Spike 7).
    expect(fake.calls.some((c) => c.path.includes('attachment'))).toBe(false);
    const createdPage = fake.pages.get(v1.data.page.pageId)!;
    expect(createdPage.html).toContain('<h2>2. Energy state table</h2>');
    expect(createdPage.html).toContain('<h2>8. Sign-off</h2>');

    // Record real isolation events (open switches, locks, dead test, ground).
    const siteDeps = {
      db,
      now: nextNow,
      checkPermissions: async (
        _projectId: string,
        accountId: string,
      ) => deps.fetchIssuePermissions!('10001', accountId),
    };
    for (const deviceId of ['CB-UPS-IN', 'CB-UPS-OUT']) {
      const dev = db.tables.devices.find((d) => d.id === deviceId)!;
      await toggleDevice(siteDeps, caller('acc-planner'), {
        deviceId,
        nextState: 'open',
        version: Number(dev.version),
      });
      await applyLock(timedDeps, caller('acc-crew'), {
        deviceId,
        version: Number(db.tables.jobs[0]!.version),
      });
    }
    const testRes = await recordTest(timedDeps, caller('acc-crew'), {
      location: 'UPS-1',
      result: 'dead',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(testRes.ok).toBe(true);
    const groundRes = await applyGround(timedDeps, caller('acc-crew'), {
      location: 'UPS-1',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(groundRes.ok).toBe(true);

    // Simulate external Confluence edit bumping version to 3 before Regenerate.
    createdPage.version = 3;

    // Regenerate even with another spaceId requested -> MUST update same pageId to v4.
    const v4 = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '20',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(v4.ok).toBe(true);
    if (!v4.ok) return;
    expect(v4.data.action).toBe('updated');
    expect(v4.data.page.pageId).toBe(v1.data.page.pageId);
    expect(v4.data.page.spaceId).toBe('10');
    expect(v4.data.page.version).toBe(4);
    expect(fake.pages.size).toBe(1);
    expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(1);
    expect(createdPage.html).toContain('PROVEN DEAD');

    // Crew/Viewer reading getClearanceSheet sees the linked v4 page and matching sheet.
    const crewRead = await getClearanceSheet(sheetDeps, caller('acc-crew'));
    expect(crewRead.ok).toBe(true);
    if (crewRead.ok) {
      expect(crewRead.data.page?.pageId).toBe(v1.data.page.pageId);
      expect(crewRead.data.page?.version).toBe(4);
      expect(crewRead.data.sheet?.status).toBe('PROVEN_DEAD');
    }
  });

  it('updates an existing matching-title page on retry instead of creating a duplicate', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    const fake = new FakeConfluenceServer([
      { id: '10', key: 'OPS', name: 'Electrical Ops' },
    ]);
    const seeded = fake.seedPage({
      id: '888',
      spaceId: '10',
      title: 'Clearance sheet: PLAT-1 Theatre UPS service',
      version: 2,
    });

    const sheetDeps: SheetServiceDeps = {
      ...deps,
      requestConfluence: fake.request,
      fetchIssueSummary: async () => 'Theatre UPS service',
    };

    const res = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.data.action).toBe('updated');
    expect(res.data.page.pageId).toBe(seeded.id);
    expect(res.data.page.version).toBe(3);
    expect(fake.pages.size).toBe(1);
    expect(fake.calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('maps 403 read-only space, 404 deleted page, 409 conflict, 400 validation, and 500 errors without raw text', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    const fake = new FakeConfluenceServer([
      { id: '10', key: 'OPS', name: 'Electrical Ops', writable: true },
      { id: '11', key: 'RO', name: 'Read Only Space', writable: false },
    ]);
    const sheetDeps: SheetServiceDeps = {
      ...deps,
      requestConfluence: fake.request,
      fetchIssueSummary: async () => 'Theatre UPS service',
    };

    // 403 write denied in read-only space.
    const denied = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '11',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(denied).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    if (!denied.ok) {
      expect(denied.message).not.toContain('RAW_WRITE_403');
      expect(denied.message).toContain('printable view');
    }

    // 400 bad request.
    fake.failNextCreateWithBadRequest = true;
    const badReq = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(badReq).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' });
    if (!badReq.ok) {
      expect(badReq.message).not.toContain('RAW_400');
    }

    // Create succeeds in writable space.
    const created = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(created.ok).toBe(true);
    if (!created.ok) return;

    // 409 concurrent update conflict on regenerate.
    fake.failNextUpdateWithConflict = true;
    const conflict = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(conflict).toMatchObject({ ok: false, code: 'CONFLICT' });
    if (!conflict.ok) {
      expect(conflict.message).not.toContain('RAW_409');
    }

    // Linked page deleted in Confluence: regenerating recreates it in the same space.
    fake.pages.delete(created.data.page.pageId);
    const recreated = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(recreated.ok).toBe(true);
    if (recreated.ok) {
      expect(recreated.data.action).toBe('created');
      expect(recreated.data.page.spaceId).toBe('10');
      expect(recreated.data.page.pageId).not.toBe(created.data.page.pageId);
      expect(fake.pages.has(recreated.data.page.pageId)).toBe(true);
    }

    // 500 upstream error.
    fake.mode = 'server_500';
    const err500 = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(err500).toMatchObject({ ok: false, code: 'INTERNAL_ERROR' });
    if (!err500.ok) {
      expect(err500.message).not.toContain('RAW_500');
      expect(err500.message).toContain('printable view');
    }
  });
});
