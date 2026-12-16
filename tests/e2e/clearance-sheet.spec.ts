import { chromium, expect, test, type Frame, type Page } from '@playwright/test';
import type { Result } from '../../src/shared/result';
import type {
  ClearanceSheetSnapshot,
  JobSnapshot,
} from '../../src/shared/types';

const CDP_URLS = {
  planner: process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444',
  crew: process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445',
};
const SITE_URL =
  process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
const DEMO_PROJECT_NAME = 'Deadbus Demo';
const BAY3_DEMO_ISSUE = process.env.DEADBUS_BAY3_ISSUE ?? 'DEADBUS-1';
const VIEWER_ISSUE_KEY = process.env.DEADBUS_VIEWER_ISSUE ?? 'DBVIEW-1';

const ZONE = 'UPS-1';
const CUT_POINTS = ['CB-UPS-IN', 'CB-UPS-OUT'];
const SEED_OPEN = ['CB-MAIN', 'TIE-1'];

interface Panel {
  page: Page;
  frame: Frame;
  errors: string[];
}

interface ApiReply<T = unknown> {
  status: number;
  body: T;
}

function watchAppErrors(page: Page, errors: string[]): void {
  page.on('pageerror', (error) => errors.push(`pageerror: ${String(error)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /atlassian-dev\.net/.test(msg.location().url)) {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
}

async function siteApi<T = unknown>(
  page: Page,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  payload?: unknown,
): Promise<ApiReply<T>> {
  return page.evaluate(
    async ([m, p, body]) => {
      const response = await fetch(p, {
        method: m,
        headers: {
          Accept: 'application/json',
          'Content-Type': 'application/json',
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      let parsed: unknown;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {
        parsed = text;
      }
      return { status: response.status, body: parsed as T };
    },
    [method, path, payload] as const,
  );
}

async function openPanel(
  account: keyof typeof CDP_URLS,
  issueKey: string,
): Promise<Panel> {
  const browser = await chromium.connectOverCDP(CDP_URLS[account], {
    timeout: 30_000,
  });
  const page = await browser.contexts()[0]!.newPage();
  const errors: string[] = [];
  watchAppErrors(page, errors);
  let frame: Frame | undefined;
  try {
    await page.goto(`${SITE_URL}/browse/${issueKey}`, {
      waitUntil: 'domcontentloaded',
    });
    await expect(async () => {
      for (const candidate of page.frames()) {
        if (
          /atlassian-dev\.net/.test(candidate.url()) &&
          (await candidate.getByTestId('role-badge').count()) > 0
        ) {
          frame = candidate;
        }
      }
      expect(frame).toBeDefined();
    }).toPass({ timeout: 60_000 });
    await (await frame!.frameElement()).scrollIntoViewIfNeeded();
  } catch (error) {
    await page.close();
    throw error;
  }
  return { page, frame: frame!, errors };
}

async function call<T = JobSnapshot>(
  { frame }: Panel,
  functionKey: string,
  payload: Record<string, unknown> = {},
): Promise<Result<T>> {
  return frame.evaluate(
    async ([key, body]) => {
      const bridge = (
        globalThis as unknown as {
          __bridge: {
            callBridge: (name: string, args: unknown) => Promise<unknown>;
          };
        }
      ).__bridge;
      const res = (await bridge.callBridge('invoke', {
        functionKey: key,
        payload: body,
      })) as { ok?: boolean; body?: unknown };
      return (res.ok === undefined ? (res.body ?? res) : res) as never;
    },
    [functionKey, payload] as const,
  );
}

async function must<T = JobSnapshot>(
  panel: Panel,
  functionKey: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const res = await call<T>(panel, functionKey, payload);
  if (!res.ok) throw new Error(`${functionKey}: ${res.message}`);
  return res.data;
}

async function refresh({ page, frame }: Panel): Promise<void> {
  await page.bringToFront();
  const button = frame.getByTestId('refresh-btn');
  await expect(button).toHaveText('Refresh', { timeout: 20_000 });
  await button.click();
  await expect(button).toHaveText('Refresh', { timeout: 20_000 });
}

async function applyLock({ frame }: Panel, deviceId: string): Promise<void> {
  await frame.getByTestId(`apply-${deviceId}`).click();
  await expect(frame.getByTestId('locks-notice')).toHaveText(
    `Your lock is on ${deviceId}.`,
    { timeout: 20_000 },
  );
}

async function cleanupJobState(planner: Panel): Promise<void> {
  let state = await must(planner, 'getJob');
  const version = () => state.job!.version;
  if (state.job) {
    for (const ground of state.grounds.filter((item) => item.removedAt === null)) {
      state = await must(planner, 'removeGround', {
        groundId: ground.id,
        version: version(),
      });
    }
    for (const lock of state.locks.filter((item) => item.removedAt === null)) {
      state = await must(planner, 'removeLock', {
        lockId: lock.id,
        reason: 'Automated test cleanup.',
        version: version(),
      });
    }
  }
  await restoreDemoSwitches(planner);
}

async function restoreDemoSwitches(planner: Panel): Promise<void> {
  const state = await must(planner, 'getJob');
  for (const device of state.devices) {
    const nextState = SEED_OPEN.includes(device.id) ? 'open' : 'closed';
    if (device.state !== nextState) {
      await must(planner, 'toggleDevice', {
        deviceId: device.id,
        nextState,
        version: device.version,
      });
    }
  }
}

test.describe.serial('Deadbus clearance sheet and printable fallback', () => {
  let issueKey = '';
  let issueSummary = '';
  let createdPageId = '';
  let createdSpaceId = '';
  let planner: Panel;
  let crew: Panel;

  test.beforeEach(() => {
    test.setTimeout(300_000);
  });

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    const suffix = Date.now().toString(36).slice(-5);
    issueSummary = `Clearance sheet check ${suffix}`;

    const browser = await chromium.connectOverCDP(CDP_URLS.planner, {
      timeout: 30_000,
    });
    const setupPage = await browser.contexts()[0]!.newPage();
    try {
      await setupPage.goto(`${SITE_URL}/jira/projects`, {
        waitUntil: 'domcontentloaded',
      });
      const search = await siteApi<{
        values?: { id: string; key: string; name: string }[];
      }>(
        setupPage,
        'GET',
        `/rest/api/3/project/search?query=${encodeURIComponent(DEMO_PROJECT_NAME)}&maxResults=50`,
      );
      expect(search.status).toBe(200);
      const demoProject = (search.body.values ?? []).find(
        (project) => project.name === DEMO_PROJECT_NAME,
      );
      expect(demoProject, 'Deadbus Demo project must exist').toBeDefined();

      const created = await siteApi<{ key?: string }>(
        setupPage,
        'POST',
        '/rest/api/3/issue',
        {
          fields: {
            project: { id: demoProject!.id },
            issuetype: { name: 'Task' },
            summary: issueSummary,
          },
        },
      );
      expect(created.status).toBe(201);
      issueKey = created.body.key!;
    } finally {
      await setupPage.close();
    }

    [planner, crew] = await Promise.all([
      openPanel('planner', issueKey),
      openPanel('crew', issueKey),
    ]);
    await restoreDemoSwitches(planner);
  });

  test.afterAll(async () => {
    test.setTimeout(240_000);
    await Promise.all(
      [planner, crew].map((panel) => panel?.page.close().catch(() => undefined)),
    );
    const browser = await chromium.connectOverCDP(CDP_URLS.planner, {
      timeout: 30_000,
    });
    const cleanupPage = await browser.contexts()[0]!.newPage();
    try {
      if (issueKey) {
        const panel = await openPanel('planner', issueKey).catch(() => null);
        if (panel) {
          try {
            await cleanupJobState(panel);
          } finally {
            await panel.page.close().catch(() => undefined);
          }
        }
      }
      await cleanupPage.goto(`${SITE_URL}/jira/projects`, {
        waitUntil: 'domcontentloaded',
      });
      if (createdPageId) {
        await siteApi(
          cleanupPage,
          'DELETE',
          `/wiki/api/v2/pages/${createdPageId}`,
        );
      }
      if (issueKey) {
        await siteApi(cleanupPage, 'DELETE', `/rest/api/3/issue/${issueKey}`);
      }
    } finally {
      await cleanupPage.close();
    }
  });

  test('generates v1 in Confluence from Plan CTA, regenerates v2 on the same page after a new event, and logs both', async () => {
    // 1. Set work zone UPS-1 and complete isolation so Screen 10 shows READY CTA.
    await planner.page.bringToFront();
    await expect(planner.frame.getByTestId('role-badge')).toHaveText('Planner');
    await planner.frame.getByTestId('choose-zone-btn').click();
    await planner.frame.locator(`[data-device-id="${ZONE}"]`).click();
    await planner.frame.getByTestId('zone-save-btn').click();
    await expect(planner.frame.getByTestId('status-banner-info')).toContainText(
      'Work zone saved',
      { timeout: 45_000 },
    );

    await planner.frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS) {
      await planner.frame.getByTestId(`open-${deviceId}`).click();
      await expect(planner.frame.getByTestId(`open-${deviceId}`)).toBeHidden({
        timeout: 45_000,
      });
      await applyLock(planner, deviceId);
    }

    await planner.frame.getByTestId('tab-tests').click();
    await planner.frame.getByTestId('record-dead').click();
    const applyGround = planner.frame.locator('[data-testid^="apply-ground-"]');
    await expect(applyGround.first()).toBeVisible({ timeout: 20_000 });
    while ((await applyGround.count()) > 0) {
      const remaining = await applyGround.count();
      await applyGround.first().click();
      await expect(applyGround).toHaveCount(remaining - 1, { timeout: 20_000 });
    }
    await expect(planner.frame.getByTestId('zone-grounded')).toBeVisible({
      timeout: 20_000,
    });

    // 2. Plan tab shows READY with Generate clearance sheet CTA -> switches to Sheet tab.
    await planner.frame.getByTestId('tab-plan').click();
    await expect(planner.frame.getByTestId('gate-readiness')).toContainText(
      'READY',
      { timeout: 20_000 },
    );
    const planCta = planner.frame.getByTestId('plan-open-sheet-btn');
    await expect(planCta).toHaveText('Generate clearance sheet');
    await planCta.click();
    await expect(planner.frame.getByTestId('tabpanel-sheet')).toBeVisible();

    // 3. Space picker loads; generate v1 Confluence page.
    const spaceSelect = planner.frame.getByTestId('confluence-space-select');
    await expect(spaceSelect).toBeVisible({ timeout: 30_000 });
    await expect(spaceSelect).toBeEnabled();
    const generateBtn = planner.frame.getByTestId('generate-sheet-btn');
    await expect(generateBtn).toHaveText('Generate clearance sheet');
    await generateBtn.click();

    const expectedTitle = `Clearance sheet: ${issueKey} ${issueSummary}`;
    const savedResult = planner.frame.getByTestId('sheet-saved-result');
    await expect(savedResult).toContainText('Created Confluence page (v1):', {
      timeout: 45_000,
    });
    await expect(planner.frame.getByTestId('sheet-page-title')).toContainText(
      expectedTitle,
    );
    await expect(
      planner.frame.getByTestId('open-confluence-page-btn'),
    ).toBeVisible();
    await expect(spaceSelect).toBeDisabled();
    await expect(generateBtn).toHaveText('Regenerate clearance sheet');

    const v1Snapshot = await must<ClearanceSheetSnapshot>(
      planner,
      'getClearanceSheet',
    );
    expect(v1Snapshot.page).not.toBeNull();
    createdPageId = v1Snapshot.page!.pageId;
    createdSpaceId = v1Snapshot.page!.spaceId;
    expect(v1Snapshot.page!.version).toBe(1);
    expect(v1Snapshot.page!.title).toBe(expectedTitle);

    const liveV1 = await siteApi<{
      id: string;
      title: string;
      version?: { number?: number };
    }>(planner.page, 'GET', `/wiki/api/v2/pages/${createdPageId}`);
    expect(liveV1.status).toBe(200);
    expect(liveV1.body.version?.number).toBe(1);
    expect(liveV1.body.title).toBe(expectedTitle);

    // 4. Record a new event from Crew (apply personal lock on CB-UPS-IN).
    await refresh(crew);
    await crew.frame.getByTestId('tab-locks').click();
    await applyLock(crew, 'CB-UPS-IN');

    // 5. Refresh Planner panel -> persisted page ref loads; Regenerate updates same page to v2.
    await refresh(planner);
    await planner.frame.getByTestId('tab-sheet').click();
    await expect(savedResult).toContainText('Created Confluence page (v1):', {
      timeout: 20_000,
    });
    await expect(generateBtn).toHaveText('Regenerate clearance sheet');
    await generateBtn.click();
    await expect(savedResult).toContainText(
      'Updated Confluence page (v2) from latest events:',
      { timeout: 45_000 },
    );

    const v2Snapshot = await must<ClearanceSheetSnapshot>(
      planner,
      'getClearanceSheet',
    );
    expect(v2Snapshot.page!.pageId).toBe(createdPageId);
    expect(v2Snapshot.page!.version).toBe(2);

    // Confirm Confluence has exactly 1 matching page (no duplicate page).
    const titleSearch = await siteApi<{
      results?: { id: string; version?: { number?: number } }[];
    }>(
      planner.page,
      'GET',
      `/wiki/api/v2/spaces/${createdSpaceId}/pages?title=${encodeURIComponent(expectedTitle)}&status=current&limit=10`,
    );
    expect(titleSearch.status).toBe(200);
    expect(titleSearch.body.results).toHaveLength(1);
    expect(titleSearch.body.results![0]!.id).toBe(createdPageId);
    expect(titleSearch.body.results![0]!.version?.number).toBe(2);

    // 6. Event log shows both clearance sheet events under the Clearance sheet filter.
    await planner.frame.getByTestId('tab-log').click();
    await expect(planner.frame.getByTestId('log-type')).toBeVisible({
      timeout: 20_000,
    });
    await planner.frame.getByTestId('log-type').selectOption('sheet');
    const entries = planner.frame.getByTestId('log-entry');
    await expect(entries).toHaveCount(2, { timeout: 20_000 });
    await expect(entries.nth(0)).toContainText('Clearance sheet updated (v2)');
    await expect(entries.nth(1)).toContainText('Clearance sheet created (v1)');
    expect([...planner.errors, ...crew.errors]).toEqual([]);
  });

  test('opens printable view for Planner, Crew, Viewer, and Confluence not-connected fallback', async () => {
    // 1. Planner opens printable view (Screen 18) and verifies all 8 sections.
    await planner.page.bringToFront();
    await planner.frame.getByTestId('tab-sheet').click();
    await planner.frame.getByTestId('open-printable-view-btn').click();
    const printable = planner.frame.getByTestId('printable-sheet');
    await expect(printable).toBeVisible({ timeout: 20_000 });
    await expect(printable).toContainText('CLEARANCE SHEET');
    await expect(printable).toContainText(issueKey);
    await expect(printable).toContainText(issueSummary);
    await expect(planner.frame.getByTestId('printable-status')).toContainText(
      'PROVEN DEAD',
    );
    for (const section of [
      'printable-section-zone',
      'printable-section-energy',
      'printable-section-switching',
      'printable-section-tests',
      'printable-section-grounds',
      'printable-section-removals',
      'printable-section-restore',
      'printable-section-signoff',
      'printable-disclaimer',
    ]) {
      await expect(planner.frame.getByTestId(section)).toBeVisible();
    }
    await expect(
      planner.frame
        .getByTestId('printable-section-energy')
        .locator('svg.db-print-swatch')
        .first(),
    ).toBeVisible();
    await expect(
      planner.frame.getByTestId('printable-print-btn'),
    ).toBeEnabled();
    await planner.frame.getByTestId('printable-close-btn').click();
    await expect(planner.frame.getByTestId('tabpanel-sheet')).toBeVisible();

    // 2. Crew sees read-only sheet tab with existing Confluence link and printable view.
    await refresh(crew);
    await crew.frame.getByTestId('tab-sheet').click();
    await expect(crew.frame.getByTestId('sheet-readonly-card')).toBeVisible({
      timeout: 20_000,
    });
    await expect(crew.frame.getByTestId('generate-sheet-btn')).toHaveCount(0);
    await expect(
      crew.frame.getByTestId('open-confluence-page-btn'),
    ).toBeVisible();
    await crew.frame.getByTestId('open-printable-view-btn').click();
    await expect(crew.frame.getByTestId('printable-sheet')).toContainText(
      'PROVEN DEAD',
      { timeout: 20_000 },
    );
    await crew.frame.getByTestId('printable-close-btn').click();

    // 3. Not-connected fallback state on a read-only tab of DEADBUS-1 (Bay 3).
    const fallbackPanel = await openPanel('planner', BAY3_DEMO_ISSUE);
    try {
      const pattern = /\/gateway\/api\/graphql/;
      await fallbackPanel.page.route(pattern, async (route) => {
        const body = route.request().postData() ?? '';
        if (!body.includes('"functionKey":"listConfluenceSpaces"')) {
          return route.continue();
        }
        const upstream = await route.fetch();
        const json = (await upstream.json()) as {
          data?: {
            invokeExtension?: {
              response?: { body?: unknown };
            };
          };
        };
        if (json?.data?.invokeExtension?.response) {
          json.data.invokeExtension.response.body = {
            ok: true,
            data: {
              status: 'not_connected',
              spaces: [],
              message:
                'Confluence is not connected to Deadbus on this site. Use the printable view instead, or ask a site administrator to connect Confluence.',
            },
          };
        }
        return route.fulfill({
          response: upstream,
          body: JSON.stringify(json),
        });
      });

      await fallbackPanel.frame.getByTestId('tab-sheet').click();
      await expect(
        fallbackPanel.frame.getByTestId('sheet-fallback-card'),
      ).toBeVisible({ timeout: 20_000 });
      await expect(
        fallbackPanel.frame.getByTestId('sheet-fallback-message'),
      ).toContainText('Confluence is not connected to Deadbus on this site');
      await expect(
        fallbackPanel.frame.getByTestId('sheet-fallback-message'),
      ).toContainText('printable view');
      await fallbackPanel.frame.getByTestId('open-printable-view-btn').click();
      await expect(
        fallbackPanel.frame.getByTestId('printable-sheet'),
      ).toContainText('Bay 3 breaker replacement', { timeout: 20_000 });
      await fallbackPanel.frame.getByTestId('printable-close-btn').click();
      await fallbackPanel.page.unroute(pattern);
      expect(fallbackPanel.errors).toEqual([]);
    } finally {
      await fallbackPanel.page.close();
    }

    // 4. Viewer on DBVIEW-1 sees read-only Clearance sheet and can open printable view.
    const viewerPanel = await openPanel('crew', VIEWER_ISSUE_KEY);
    try {
      await expect(viewerPanel.frame.getByTestId('role-badge')).toHaveText(
        'Viewer',
      );
      await viewerPanel.frame.getByTestId('tab-sheet').click();
      await expect(
        viewerPanel.frame.getByTestId('sheet-readonly-card'),
      ).toBeVisible({ timeout: 20_000 });
      await expect(
        viewerPanel.frame.getByTestId('generate-sheet-btn'),
      ).toHaveCount(0);
      await viewerPanel.frame.getByTestId('open-printable-view-btn').click();
      await expect(
        viewerPanel.frame.getByTestId('printable-sheet'),
      ).toContainText('CLEARANCE SHEET', { timeout: 20_000 });
      await viewerPanel.frame.getByTestId('printable-close-btn').click();
      expect(viewerPanel.errors).toEqual([]);
    } finally {
      await viewerPanel.page.close();
    }

    expect([...planner.errors, ...crew.errors]).toEqual([]);
  });
});
