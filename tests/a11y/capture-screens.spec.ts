import { expect, test, type Frame, type Locator, type Page, type Route } from '@playwright/test';
import type { ClearanceSheetSnapshot, JobSnapshot } from '../../src/shared/types';
import {
  APP_UUID,
  DEMO_PROJECT_NAME,
  ENV_UUID,
  PROJECT_TEMPLATE,
  SITE_URL,
  callBridge,
  cleanupJobState,
  ensureFrameTheme,
  findAppFrame,
  jiraApi,
  mustBridge,
  openPanelPage,
  openProjectPage,
  openSession,
  randomLetters,
  restoreDemoSwitches,
  saveGrayscaleShot,
  saveShot,
  setJiraTheme,
  type Theme,
} from './helpers';

const THEMES: readonly Theme[] = ['light', 'dark'];
const DEMO_PROJECT_KEY = process.env.DEADBUS_DEMO_PROJECT_KEY ?? 'DEADBUS';

const INVALID_CSV = [
  'id,type,name,normal_state',
  'UTIL-1,utility_feed,Utility Feed,closed',
  'CB-1,circuit_breaker,Main Breaker,closed',
  'FUSE-1,fuse,Main Fuse,closed',
  '',
  'from,to',
  'UTIL-1,CB-1',
  'CB-1,BUS-Z',
].join('\n');

const VALID_CSV = [
  'id,type,name,normal_state',
  'UTIL-1,utility_feed,Utility Feed,closed',
  'CB-1,circuit_breaker,Main Breaker CB-1,closed',
  'BUS-A,bus,Main Bus A,closed',
  'CB-F1,circuit_breaker,Feeder 1 Breaker,closed',
  'F1,bus,Feeder F1,closed',
  '',
  'from,to',
  'UTIL-1,CB-1',
  'CB-1,BUS-A',
  'BUS-A,CB-F1',
  'CB-F1,F1',
].join('\n');

const CUT_POINTS = ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'];
const SWITCHES_TO_OPEN = ['CB-UPS-IN', 'ATS-1', 'DS-SOLAR'];

async function refreshPanel(page: Page, frame: Frame): Promise<void> {
  await page.bringToFront();
  const btn = frame.getByTestId('refresh-btn');
  await expect(btn).toHaveText('Refresh', { timeout: 20_000 });
  await btn.click();
  await expect(btn).toHaveText('Refresh', { timeout: 20_000 });
}

async function applyLock(frame: Frame, deviceId: string): Promise<void> {
  await frame.getByTestId(`apply-${deviceId}`).click();
  await expect(frame.getByTestId('locks-notice')).toHaveText(
    `Your lock is on ${deviceId}.`,
    { timeout: 20_000 },
  );
}

async function resetLocksGridScroll(frame: Frame): Promise<void> {
  const gridScroll = frame.locator('.db-grid-scroll').first();
  if (await gridScroll.isVisible().catch(() => false)) {
    await gridScroll.evaluate((el) => {
      (el as { scrollLeft: number }).scrollLeft = 0;
    });
  }
}

/** Scrolls Jira's issue column until the element's top sits below Jira's pinned breadcrumb. */
async function showBelowJiraBreadcrumb(page: Page, target: Locator): Promise<void> {
  const minTop = 140;
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const box = await target.boundingBox();
    if (!box) break;
    if (box.y >= minTop) break;
    await page.mouse.move(box.x + box.width / 2, box.y + box.height + 40);
    await page.mouse.wheel(0, box.y - minTop - 20);
    await page.waitForTimeout(300);
  }
  const box = await target.boundingBox();
  expect(box?.y ?? 0).toBeGreaterThanOrEqual(minTop);
  expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThanOrEqual(
    page.viewportSize()?.height ?? 730,
  );
}

async function createTempSoftwareProject(page: Page, prefix: string): Promise<string> {
  const me = await jiraApi<{ accountId?: string }>(page, 'GET', '/rest/api/3/myself');
  expect(me.status).toBe(200);
  expect(me.body.accountId).toBeTruthy();
  const key = `${prefix}${randomLetters(4)}`;
  const res = await jiraApi<{ id?: string | number; key?: string }>(
    page,
    'POST',
    '/rest/api/3/project',
    {
      key,
      name: `Deadbus Capture ${key}`,
      projectTypeKey: 'software',
      projectTemplateKey: PROJECT_TEMPLATE,
      leadAccountId: me.body.accountId,
      assigneeType: 'UNASSIGNED',
    },
  );
  expect(res.status, `create temp project ${key}: ${JSON.stringify(res.body)}`).toBe(201);
  const projectId = String(res.body.id);

  // Jira does not add the API project creator to the Administrators role automatically.
  const roles = await jiraApi<Record<string, string>>(
    page,
    'GET',
    `/rest/api/3/project/${projectId}/role`,
  );
  expect(roles.status).toBe(200);
  const adminRoleId = /\/role\/(\d+)$/.exec(roles.body.Administrators ?? '')?.[1];
  if (adminRoleId) {
    const addRole = await jiraApi(
      page,
      'POST',
      `/rest/api/3/project/${projectId}/role/${adminRoleId}`,
      { user: [me.body.accountId!] },
    );
    expect([200, 400]).toContain(addRole.status);
  }
  await expect(async () => {
    const perms = await jiraApi<{
      permissions?: { ADMINISTER_PROJECTS?: { havePermission?: boolean } };
    }>(
      page,
      'GET',
      `/rest/api/3/mypermissions?projectId=${projectId}&permissions=ADMINISTER_PROJECTS`,
    );
    expect(perms.body.permissions?.ADMINISTER_PROJECTS?.havePermission).toBe(true);
  }).toPass({ timeout: 20_000 });

  return res.body.key ?? key;
}

async function deleteTempProject(page: Page, projectKey: string): Promise<void> {
  await jiraApi(
    page,
    'DELETE',
    `/rest/api/3/project/${encodeURIComponent(projectKey)}?enableUndo=false`,
  );
}

async function findProjectIdByName(page: Page, name: string): Promise<string> {
  const res = await jiraApi<{ values?: { id: string; name: string }[] }>(
    page,
    'GET',
    `/rest/api/3/project/search?query=${encodeURIComponent(name)}&maxResults=50`,
  );
  expect(res.status).toBe(200);
  const match = (res.body.values ?? []).find((p) => p.name === name);
  expect(match, `project "${name}" should exist`).toBeDefined();
  return match!.id;
}

async function createTempIssue(
  page: Page,
  projectId: string,
  summary: string,
): Promise<string> {
  const res = await jiraApi<{ key?: string }>(page, 'POST', '/rest/api/3/issue', {
    fields: {
      project: { id: projectId },
      issuetype: { name: 'Task' },
      summary,
    },
  });
  expect(res.status, `create issue: ${JSON.stringify(res.body)}`).toBe(201);
  return res.body.key!;
}

async function transitionIssueApi(
  page: Page,
  issueKey: string,
  transitionName: string,
): Promise<void> {
  const list = await jiraApi<{ transitions?: { id: string; name: string }[] }>(
    page,
    'GET',
    `/rest/api/3/issue/${issueKey}/transitions`,
  );
  expect(list.status).toBe(200);
  const target = (list.body.transitions ?? []).find(
    (item) => item.name.toLowerCase() === transitionName.toLowerCase(),
  );
  expect(target, `transition ${transitionName} not found`).toBeDefined();
  const reply = await jiraApi(
    page,
    'POST',
    `/rest/api/3/issue/${issueKey}/transitions`,
    { transition: { id: target!.id } },
  );
  expect(reply.status).toBe(204);
}

async function openWorkflowInEditor(
  page: Page,
  workflowName: string,
  theme: Theme,
): Promise<void> {
  await page.bringToFront();
  await page.goto(`${SITE_URL}/jira/settings/issues/workflows`, {
    waitUntil: 'domcontentloaded',
  });
  await setJiraTheme(page, theme);

  const searchInput = page
    .locator('input[placeholder*="Search" i], input[aria-label*="Search" i]')
    .first();
  await expect(searchInput).toBeVisible({ timeout: 30_000 });
  await searchInput.fill(workflowName);
  await page.waitForTimeout(1_500);

  const row = page.locator('tr').filter({ hasText: workflowName }).first();
  await expect(row).toBeVisible({ timeout: 20_000 });
  const actionsBtn = row.getByRole('button').last();
  await actionsBtn.click();

  const editItem = page
    .locator('[role="menuitem"]:visible, button:visible, a:visible')
    .filter({ hasText: /^Edit$/i })
    .first();
  await expect(editItem).toBeVisible({ timeout: 10_000 });
  await editItem.click();

  await expect(page.getByRole('button', { name: /Add Rule/i })).toBeVisible({
    timeout: 40_000,
  });
}

async function openDeadbusRovoChat(page: Page, theme: Theme): Promise<void> {
  await page.bringToFront();
  await setJiraTheme(page, theme);

  const askBtn = page
    .locator('button:visible')
    .filter({ hasText: /^(Ask Rovo|Open Rovo Chat)$/i })
    .first();
  await expect(askBtn).toBeVisible({ timeout: 25_000 });

  const chatInput = page
    .locator(
      '[contenteditable="true"][aria-label*="Ask" i], [contenteditable="true"][data-testid*="chat" i], textarea[placeholder*="Ask" i], [role="textbox"][contenteditable="true"]',
    )
    .last();

  if (!(await chatInput.isVisible().catch(() => false))) {
    await askBtn.click();
    await expect(chatInput).toBeVisible({ timeout: 25_000 });
  }

  // Start a fresh chat if available and enabled so earlier messages never bleed in.
  const newChatBtn = page
    .locator(
      'button[aria-label*="New chat" i]:visible, button[data-testid*="new-chat" i]:visible',
    )
    .first();
  if (
    (await newChatBtn.isVisible().catch(() => false)) &&
    (await newChatBtn.isEnabled().catch(() => false))
  ) {
    await newChatBtn.click();
    await page.waitForTimeout(1_000);
  }

  // Switch agent to Deadbus using the Rovo Chat header's "Change agent - ..." button.
  const changeAgentBtn = page
    .locator('button[aria-label^="Change agent" i]:visible')
    .first();
  await expect(changeAgentBtn).toBeVisible({ timeout: 15_000 });
  const currentAgentLabel = (await changeAgentBtn.getAttribute('aria-label')) ?? '';
  if (!/Deadbus/i.test(currentAgentLabel)) {
    await changeAgentBtn.click();
    const searchAgents = page.getByRole('textbox', { name: /Search agents/i });
    await expect(searchAgents).toBeVisible({ timeout: 15_000 });
    await searchAgents.fill('Deadbus');
    await page.waitForTimeout(800);
    const deadbusChoice = page
      .getByRole('button', { name: /Deadbus.*favourites/i })
      .first();
    await expect(deadbusChoice).toBeVisible({ timeout: 15_000 });
    await deadbusChoice.click();
    await expect(
      page.locator('button[aria-label*="Change agent" i]:visible').first(),
    ).toHaveAttribute('aria-label', /Deadbus/i, { timeout: 15_000 });
    await page.waitForTimeout(1_000);
  }
}

test.describe.serial('Screenshot inventory (Light and Dark)', () => {
  test.afterAll(async () => {
    // Always restore both signed-in Chrome profiles to Light theme.
    for (const account of ['planner', 'crew'] as const) {
      const session = await openSession(account);
      try {
        await session.page.goto(`${SITE_URL}/jira/your-work`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(session.page, 'light');
      } finally {
        await session.page.close();
      }
    }
  });

  for (const theme of THEMES) {
    test(`Screen 7 (${theme}): Reset demo dialog Confirm, Working, Done`, async () => {
      test.setTimeout(180_000);
      const planner = await openSession('planner');
      // Holds the reset reply back long enough to capture the Working state.
      const holdReset = async (route: Route) => {
        if (/[^A-Za-z]resetDemo\b/.test(route.request().postData() ?? '')) {
          await new Promise((done) => setTimeout(done, 6_000));
        }
        await route.continue();
      };
      try {
        await planner.page.goto(`${SITE_URL}/jira/your-work`, { waitUntil: 'domcontentloaded' });
        await setJiraTheme(planner.page, theme);
        const frame = await openProjectPage(planner.page, DEMO_PROJECT_KEY, theme);
        const resetBtn = frame.getByTestId('reset-demo-btn');
        await expect(resetBtn).toBeVisible({ timeout: 25_000 });
        await resetBtn.click();
        const dialog = frame.getByTestId('reset-demo-dialog');
        await expect(dialog).toHaveAttribute('data-step', 'confirm');
        await saveShot(planner.page, `07-reset-demo-confirm-${theme}`);

        await planner.page.route('**/*graphql*', holdReset);
        await dialog.getByTestId('reset-demo-confirm').click();
        await expect(dialog).toHaveAttribute('data-step', 'working', { timeout: 5_000 });
        await saveShot(planner.page, `07-reset-demo-working-${theme}`);

        await expect(dialog).toHaveAttribute('data-step', 'done', { timeout: 40_000 });
        await saveShot(planner.page, `07-reset-demo-done-${theme}`);
        await dialog.getByTestId('reset-demo-done-close').click();
        await expect(dialog).toBeHidden();
        expect(planner.errors).toEqual([]);
      } finally {
        await planner.page.unroute('**/*graphql*', holdReset).catch(() => undefined);
        await planner.page.close().catch(() => undefined);
        await planner.browser.close().catch(() => undefined);
      }
    });
  }

  for (const theme of THEMES) {
    test(`Group A (${theme}): Screens 1, 2, 3, 5, 6, and 21 (project page)`, async () => {
      test.setTimeout(360_000);
      const planner = await openSession('planner');
      const crew = await openSession('crew');
      let tempProjectKey = '';

      try {
        // Ensure planner profile theme first.
        await planner.page.goto(`${SITE_URL}/jira/projects`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(planner.page, theme);

        // Screen 1: Empty, Seeding, Seeded on a temporary software project.
        tempProjectKey = await createTempSoftwareProject(planner.page, 'DBC');
        const firstRunFrame = await openProjectPage(
          planner.page,
          tempProjectKey,
          theme,
        );
        await expect(firstRunFrame.getByTestId('first-run-view')).toBeVisible({
          timeout: 25_000,
        });
        await saveShot(planner.page, `01-first-run-empty-${theme}`);

        // Trigger seeding and capture the active seeding state, then the done/seeded state.
        await firstRunFrame.getByTestId('seed-demo-btn').click();
        await expect(
          firstRunFrame.getByText('Seeding hospital substation...'),
        ).toBeVisible({ timeout: 10_000 });
        await saveShot(planner.page, `01-first-run-seeding-${theme}`);

        await expect(firstRunFrame.getByTestId('status-banner-info')).toBeVisible({
          timeout: 60_000,
        });
        await saveShot(planner.page, `01-first-run-seeded-${theme}`);

        // Screen 5: Legend closed & open on PLAT.
        const platFrame = await openProjectPage(planner.page, 'PLAT', theme);
        await expect(platFrame.getByTestId('single-line-diagram')).toBeVisible({
          timeout: 25_000,
        });
        await saveShot(planner.page, `05-legend-closed-${theme}`);

        await platFrame.getByTestId('legend-toggle').click();
        await expect(platFrame.getByTestId('energy-legend')).toBeVisible();
        await saveShot(planner.page, `05-legend-open-${theme}`);
        await saveGrayscaleShot(planner.page, `05-legend-open-${theme}-grayscale`);
        await platFrame
          .getByTestId('energy-legend')
          .getByRole('button', { name: 'Close' })
          .click();

        // Screen 21: Network error with ref code on PLAT (dedicated tab wrapping __bridge before module init).
        const errSession = await openSession('planner');
        try {
          await errSession.page.addInitScript(() => {
            const host =
              (globalThis as unknown as { location?: { hostname?: string } }).location
                ?.hostname ?? '';
            if (!/atlassian-dev\.net/.test(host)) return;
            let raw: unknown;
            let failedOnce = false;
            Object.defineProperty(globalThis, '__bridge', {
              configurable: true,
              get() {
                return raw;
              },
              set(val: { callBridge?: (n: string, a: unknown) => Promise<unknown> }) {
                if (val && typeof val.callBridge === 'function') {
                  const orig = val.callBridge.bind(val);
                  val.callBridge = async (name: string, args: unknown) => {
                    const p = args as { functionKey?: string } | undefined;
                    if (!failedOnce && name === 'invoke' && p?.functionKey === 'getSite') {
                      failedOnce = true;
                      return {
                        ok: false,
                        code: 'INTERNAL_ERROR',
                        message:
                          'The request to Deadbus failed. Reload the page to try again.',
                        ref: 'REF-8A2C',
                      };
                    }
                    return orig(name, args);
                  };
                }
                raw = val;
              },
            });
          });
          const errFrame = await openProjectPage(errSession.page, 'PLAT', theme);
          await expect(errFrame.getByTestId('status-banner-error')).toBeVisible({
            timeout: 20_000,
          });
          await expect(errFrame.getByTestId('status-banner-error')).toContainText(
            'Could not load network data',
          );
          await expect(errFrame.getByTestId('status-banner-error')).toContainText(
            'REF-8A2C',
          );
          await saveShot(errSession.page, `21-errors-network-error-${theme}`);
        } finally {
          await errSession.page.close();
        }

        // Screen 6 (Paste, Row errors, Preview, Imported), Screen 3 (Default, Dragging),
        // and Screen 2 (Editing, Saving, Saved) on destructive test project MP.
        const mpSession = await openSession('planner');
        try {
          // Delay saveSite by 1.5s when window.__dbDelaySaveSite is set so Saving... is deterministic.
          await mpSession.page.addInitScript(() => {
            const host =
              (globalThis as unknown as { location?: { hostname?: string } }).location
                ?.hostname ?? '';
            if (!/atlassian-dev\.net/.test(host)) return;
            let raw: unknown;
            Object.defineProperty(globalThis, '__bridge', {
              configurable: true,
              get() {
                return raw;
              },
              set(val: { callBridge?: (n: string, a: unknown) => Promise<unknown> }) {
                if (val && typeof val.callBridge === 'function') {
                  const orig = val.callBridge.bind(val);
                  val.callBridge = async (name: string, args: unknown) => {
                    const p = args as { functionKey?: string } | undefined;
                    const g = globalThis as unknown as { __dbDelaySaveSite?: boolean };
                    if (
                      g.__dbDelaySaveSite &&
                      name === 'invoke' &&
                      p?.functionKey === 'saveSite'
                    ) {
                      g.__dbDelaySaveSite = false;
                      await new Promise((r) => setTimeout(r, 1_500));
                    }
                    return orig(name, args);
                  };
                }
                raw = val;
              },
            });
          });

          const mpFrame = await openProjectPage(mpSession.page, 'MP', theme);
          await expect(mpFrame.getByTestId('device-palette')).toBeVisible({
            timeout: 25_000,
          });

          await mpFrame.getByTestId('import-csv-btn').click();
          await expect(mpFrame.getByTestId('csv-import-dialog')).toBeVisible();
          await saveShot(mpSession.page, `06-table-import-paste-${theme}`);

          await mpFrame.getByTestId('csv-import-textarea').fill(INVALID_CSV);
          await mpFrame.getByTestId('csv-import-preview-btn').click();
          await expect(mpFrame.getByTestId('csv-import-errors')).toBeVisible();
          await saveShot(mpSession.page, `06-table-import-row-errors-${theme}`);

          await mpFrame.getByTestId('csv-import-textarea').fill(VALID_CSV);
          await mpFrame.getByTestId('csv-import-preview-btn').click();
          await expect(mpFrame.getByTestId('csv-import-preview-svg')).toBeVisible();
          await saveShot(mpSession.page, `06-table-import-preview-${theme}`);

          await mpFrame.getByTestId('csv-import-confirm-btn').click();
          await expect(mpFrame.getByTestId('csv-import-dialog')).toBeHidden({
            timeout: 20_000,
          });
          await expect(mpFrame.getByTestId('status-banner-info')).toContainText(
            'Network imported',
          );
          await saveShot(mpSession.page, `06-table-import-imported-${theme}`);

          // Dismiss banner so Screen 3 and Screen 2 are clean.
          const dismissBtn = mpFrame.getByTestId('banner-dismiss-btn');
          if (await dismissBtn.isVisible().catch(() => false)) {
            await dismissBtn.click();
          }
          await saveShot(mpSession.page, `03-device-palette-default-${theme}`);

          // Screen 3: Dragging a circuit breaker from the palette over the canvas.
          const itemBox = await mpFrame
            .getByTestId('palette-item-circuit_breaker')
            .boundingBox();
          const canvasBox = await mpFrame
            .getByTestId('single-line-diagram')
            .boundingBox();
          expect(itemBox && canvasBox).toBeTruthy();

          const startX = itemBox!.x + itemBox!.width / 2;
          const startY = itemBox!.y + itemBox!.height / 2;
          const dropX = canvasBox!.x + canvasBox!.width * 0.55;
          const dropY = canvasBox!.y + canvasBox!.height * 0.5;

          await mpSession.page.mouse.move(startX, startY);
          await mpSession.page.mouse.down();
          await mpSession.page.mouse.move(dropX, dropY, { steps: 10 });
          await expect(
            mpFrame.getByTestId('palette-item-circuit_breaker'),
          ).toHaveAttribute('data-dragging', 'true', { timeout: 5_000 });
          await saveShot(mpSession.page, `03-device-palette-dragging-${theme}`);
          await mpSession.page.keyboard.press('Escape');
          await mpSession.page.mouse.up();

          // Screen 2: Editing (add device -> unsaved changes), Saving, Saved.
          await mpFrame.getByTestId('palette-item-disconnect').click();
          await expect(mpFrame.getByTestId('save-status')).toHaveText(
            'Unsaved changes',
          );
          await saveShot(mpSession.page, `02-network-editor-editing-${theme}`);

          await mpFrame.evaluate(() => {
            (globalThis as unknown as { __dbDelaySaveSite?: boolean }).__dbDelaySaveSite = true;
          });
          const saveClick = mpFrame.getByTestId('save-site-btn').click();
          await expect(mpFrame.getByTestId('save-site-btn')).toHaveText('Saving...', {
            timeout: 10_000,
          });
          await saveShot(mpSession.page, `02-network-editor-saving-${theme}`);
          await saveClick;

          await expect(mpFrame.getByTestId('save-status')).toHaveText('Saved', {
            timeout: 20_000,
          });
          await saveShot(mpSession.page, `02-network-editor-saved-${theme}`);
          expect(mpSession.errors).toEqual([]);
          expect(mpSession.warnings).toEqual([]);
        } finally {
          await mpSession.page.close();
        }

        // Screen 2 (Read-only for Viewers) & Screen 21 (No permission) on DBVIEW as crew.
        await crew.page.goto(`${SITE_URL}/jira/your-work`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(crew.page, theme);
        const viewerFrame = await openProjectPage(crew.page, 'DBVIEW', theme);
        await expect(viewerFrame.getByTestId('role-badge')).toHaveText(
          'Viewer: read-only',
          { timeout: 25_000 },
        );
        await saveShot(crew.page, `02-network-editor-readonly-${theme}`);

        // Click a switch as Viewer -> server FORBIDDEN -> Screen 21 No permission banner.
        await viewerFrame.locator('[data-device-id="CB-CAP"]').click();
        await expect(viewerFrame.getByTestId('status-banner-forbidden')).toBeVisible({
          timeout: 20_000,
        });
        await saveShot(crew.page, `21-errors-no-permission-${theme}`);

        expect(planner.errors).toEqual([]);
        expect(planner.warnings).toEqual([]);
        expect(crew.errors).toEqual([]);
        expect(crew.warnings).toEqual([]);
      } finally {
        if (tempProjectKey) {
          await deleteTempProject(planner.page, tempProjectKey).catch(() => undefined);
        }
        await planner.page.close();
        await crew.page.close();
      }
    });

    test(`Group B (${theme}): Screens 4, 8, 9, 10, 11, 12, 13, 14, 16, 17, 18, 20`, async () => {
      test.setTimeout(900_000);
      const planner = await openSession('planner');
      const crew = await openSession('crew');
      const editorSession = await openSession('planner');

      let demoIssueKey = '';
      let viewerIssueKey = '';
      let createdPageId = '';
      let plannerPanelFrame: Frame | undefined;

      try {
        await planner.page.goto(`${SITE_URL}/jira/projects`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(planner.page, theme);
        await crew.page.goto(`${SITE_URL}/jira/your-work`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(crew.page, theme);

        // Screen 8 (Empty Planner) & Screen 14 (Empty Log) on PLAT-33557.
        const platNoZone = await openPanelPage(planner.page, 'PLAT-33557', theme);
        await expect(platNoZone.getByTestId('no-zone-state')).toBeVisible({
          timeout: 25_000,
        });
        await saveShot(planner.page, `08-panel-no-zone-empty-${theme}`);

        await platNoZone.getByTestId('tab-log').click();
        await expect(platNoZone.getByTestId('no-events-state')).toBeVisible({
          timeout: 20_000,
        });
        await saveShot(planner.page, `14-event-log-empty-${theme}`);

        // Screen 8 (Viewer view) on a temporary DBVIEW work item so badge literally says Viewer.
        const dbviewId = await findProjectIdByName(planner.page, 'Deadbus Viewer');
        viewerIssueKey = await createTempIssue(
          planner.page,
          dbviewId,
          `No-zone viewer shot ${theme}`,
        );
        // Attach the Deadbus panel as Planner so Viewer sees it.
        await openPanelPage(planner.page, viewerIssueKey, theme, true);
        const crewViewerNoZone = await openPanelPage(
          crew.page,
          viewerIssueKey,
          theme,
        );
        await expect(crewViewerNoZone.getByTestId('role-badge')).toHaveText('Viewer');
        await expect(crewViewerNoZone.getByTestId('no-zone-state')).toBeVisible();
        await saveShot(crew.page, `08-panel-no-zone-viewer-${theme}`);

        // Create temporary work order on Deadbus Demo for the full Bay 3 flow.
        const demoId = await findProjectIdByName(planner.page, DEMO_PROJECT_NAME);
        demoIssueKey = await createTempIssue(
          planner.page,
          demoId,
          `Bay 3 visual check ${theme}`,
        );

        plannerPanelFrame = await openPanelPage(planner.page, demoIssueKey, theme);
        const crewPanelFrame = await openPanelPage(crew.page, demoIssueKey, theme);
        await restoreDemoSwitches(plannerPanelFrame);
        await refreshPanel(planner.page, plannerPanelFrame);

        // Screen 9: Zone picker (Picking & Saved).
        await plannerPanelFrame.getByTestId('choose-zone-btn').click();
        await expect(plannerPanelFrame.getByTestId('zone-picker')).toBeVisible();
        await expect(async () => {
          const box = await (await plannerPanelFrame!.frameElement()).boundingBox();
          expect(box?.height ?? 0).toBeGreaterThan(420);
        }).toPass({ timeout: 15_000 });
        await (await plannerPanelFrame.frameElement()).scrollIntoViewIfNeeded();
        await plannerPanelFrame.locator('[data-device-id="CB-F3"]').click();
        await expect(plannerPanelFrame.getByTestId('zone-selection')).toContainText(
          'Selected (1)',
        );
        await saveShot(planner.page, `09-zone-picker-picking-${theme}`);

        await plannerPanelFrame.getByTestId('zone-save-btn').click();
        await expect(
          plannerPanelFrame.getByTestId('status-banner-info'),
        ).toContainText('Work zone saved', { timeout: 20_000 });
        await saveShot(planner.page, `09-zone-picker-saved-${theme}`);

        // Dismiss saved banner so Overview Why-live is unobstructed.
        const dismissZone = plannerPanelFrame.getByTestId('banner-dismiss-btn');
        if (await dismissZone.isVisible().catch(() => false)) {
          await dismissZone.click();
        }

        // Screen 11: Why is it live? (Live path) + reduced-motion verification.
        await expect(plannerPanelFrame.getByTestId('why-live')).toBeVisible();
        const halo = plannerPanelFrame.locator('.db-path-halo').first();
        await expect(halo).toBeAttached();
        const readMotionStyles = async () =>
          plannerPanelFrame!.evaluate(() => {
            type StyleLike = { animationName: string; transitionDuration: string };
            const g = globalThis as unknown as {
              document: { querySelector: (sel: string) => unknown };
              getComputedStyle: (el: unknown) => StyleLike;
            };
            const haloEl = g.document.querySelector('.db-path-halo');
            const cableEl = g.document.querySelector('.db-cable-live');
            return {
              haloAnim: haloEl ? g.getComputedStyle(haloEl).animationName : '',
              cableTrans: cableEl
                ? g.getComputedStyle(cableEl).transitionDuration
                : '',
            };
          });
        const normalMotion = await readMotionStyles();
        expect(normalMotion.haloAnim).toBe('db-path-pulse');
        expect(normalMotion.cableTrans).toContain('0.12s');

        await planner.page.emulateMedia({ reducedMotion: 'reduce' });
        try {
          const reducedMotion = await readMotionStyles();
          expect(reducedMotion.haloAnim).toBe('none');
          const firstDuration = parseFloat(reducedMotion.cableTrans) || 0;
          expect(firstDuration).toBeLessThanOrEqual(0.001);
        } finally {
          await planner.page.emulateMedia({ reducedMotion: 'no-preference' });
        }

        await saveShot(planner.page, `11-why-live-live-path-${theme}`);

        // Screen 10: Plan view (Live).
        await plannerPanelFrame.getByTestId('tab-plan').click();
        await expect(plannerPanelFrame.getByTestId('plan-view')).toBeVisible();
        await expect(plannerPanelFrame.getByTestId('zone-status')).toContainText(
          'LIVE',
        );
        await saveShot(planner.page, `10-plan-view-live-${theme}`);
        await saveGrayscaleShot(planner.page, `10-plan-view-live-${theme}-grayscale`);

        // Screen 16: Gate refusal toast in Jira UI (Isolating -> Ready to work while LIVE).
        await transitionIssueApi(planner.page, demoIssueKey, 'Isolating');
        await planner.page.reload({ waitUntil: 'domcontentloaded' });
        plannerPanelFrame = await openPanelPage(planner.page, demoIssueKey, theme);

        // Click Jira's status dropdown at the top right of the issue view and choose Ready to work.
        const statusBtn = planner.page
          .locator(
            'button[data-testid*="status" i]:visible, button[aria-label*="Change status" i]:visible',
          )
          .filter({ hasText: /Isolating/i })
          .first();
        await expect(statusBtn).toBeVisible({ timeout: 20_000 });
        await statusBtn.click();
        const readyOption = planner.page
          .getByRole('option', { name: /Ready to work/i })
          .or(
            planner.page
              .locator('[role="menuitem"]:visible, button:visible')
              .filter({ hasText: /Ready to work/i }),
          )
          .first();
        await expect(readyOption).toBeVisible({ timeout: 10_000 });
        await readyOption.click();

        const refusalFlag = planner.page
          .locator('[role="alert"]:visible, [data-testid*="flag" i]:visible')
          .filter({ hasText: /cannot start yet/i })
          .first();
        await expect(refusalFlag).toBeVisible({ timeout: 25_000 });
        await saveShot(planner.page, `16-gate-refusal-refused-with-list-${theme}`);

        // Screen 12: Locks (Not locked) with both Planner & Crew in crew grid.
        await refreshPanel(crew.page, crewPanelFrame);
        await crewPanelFrame.getByTestId('tab-locks').click();
        await crewPanelFrame.getByTestId('join-crew-btn').click();
        await expect(crewPanelFrame.getByTestId('locks-notice')).toContainText(
          'You joined the crew.',
          { timeout: 20_000 },
        );

        await refreshPanel(planner.page, plannerPanelFrame);
        await plannerPanelFrame.getByTestId('tab-locks').click();
        await plannerPanelFrame.getByTestId('join-crew-btn').click();
        await expect(plannerPanelFrame.getByTestId('locks-notice')).toContainText(
          'You joined the crew.',
          { timeout: 20_000 },
        );
        await saveShot(planner.page, `12-locks-not-locked-${theme}`);

        // Screen 20: Save conflict banner (Crew advances version behind Planner's stale tab).
        await refreshPanel(crew.page, crewPanelFrame);
        await applyLock(crewPanelFrame, 'TIE-1');
        // Planner's tab still holds the pre-lock version -> clicking Apply on TIE-1 hits CONFLICT.
        await planner.page.bringToFront();
        await plannerPanelFrame.getByTestId('apply-TIE-1').click();
        const conflictBanner = plannerPanelFrame.getByTestId('status-banner-conflict');
        await expect(conflictBanner).toBeVisible({ timeout: 20_000 });
        await resetLocksGridScroll(plannerPanelFrame);
        await conflictBanner.scrollIntoViewIfNeeded();
        // Jira pins the issue breadcrumb over the top of the issue column, so scroll that column
        // back a little until the whole banner (title, copy and Reload) sits below it.
        await showBelowJiraBreadcrumb(planner.page, conflictBanner);
        await saveShot(planner.page, `20-save-conflict-shown-${theme}`);

        // Reload via Screen 20 [Reload] button.
        await plannerPanelFrame.getByTestId('banner-reload-btn').click();
        await expect(conflictBanner).toBeHidden({ timeout: 20_000 });

        // Screen 12: Partly locked (Crew locked TIE-1; Planner now also locks TIE-1; other 3 unlocked).
        await applyLock(plannerPanelFrame, 'TIE-1');
        await resetLocksGridScroll(plannerPanelFrame);
        await plannerPanelFrame
          .getByTestId('locks-tab')
          .getByRole('heading', { name: 'Locks' })
          .scrollIntoViewIfNeeded();
        await saveShot(planner.page, `12-locks-partly-locked-${theme}`);
        await saveGrayscaleShot(
          planner.page,
          `12-locks-partly-locked-${theme}-grayscale`,
        );

        // Screen 13: Supervisor removal dialog (Reason empty & Submitted) on Crew's TIE-1 lock.
        const removeCrewBtn = plannerPanelFrame
          .getByTestId('lock-row-TIE-1')
          .getByTestId('remove-other-lock')
          .first();
        await expect(removeCrewBtn).toBeVisible({ timeout: 15_000 });
        await removeCrewBtn.click();
        await expect(
          plannerPanelFrame.getByTestId('remove-lock-dialog'),
        ).toBeVisible();
        await saveShot(
          planner.page,
          `13-supervisor-removal-reason-empty-${theme}`,
        );

        await plannerPanelFrame
          .getByTestId('remove-lock-reason')
          .fill('Shift ended, confirmed clear by phone.');
        await plannerPanelFrame.getByTestId('remove-lock-submit').click();
        await expect(
          plannerPanelFrame.getByTestId('remove-lock-done'),
        ).toBeVisible({ timeout: 20_000 });
        await saveShot(planner.page, `13-supervisor-removal-submitted-${theme}`);
        await plannerPanelFrame.getByTestId('remove-lock-close').click();

        // Now open all 3 closed cut points and have both Planner & Crew lock all 4 cut points.
        for (const switchId of SWITCHES_TO_OPEN) {
          const state = await mustBridge<JobSnapshot>(plannerPanelFrame, 'getJob');
          const dev = state.devices.find((d) => d.id === switchId)!;
          if (dev.state !== 'open') {
            await mustBridge(plannerPanelFrame, 'toggleDevice', {
              deviceId: switchId,
              nextState: 'open',
              version: dev.version,
            });
          }
        }
        await refreshPanel(planner.page, plannerPanelFrame);
        for (const cutId of ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR']) {
          await applyLock(plannerPanelFrame, cutId);
        }
        await refreshPanel(crew.page, crewPanelFrame);
        for (const cutId of CUT_POINTS) {
          await applyLock(crewPanelFrame, cutId);
        }

        // Screen 4: Device inspector (Empty selection & Device selected with active locks + work orders) on DEADBUS.
        const editorFrame = await openProjectPage(
          editorSession.page,
          'DEADBUS',
          theme,
        );
        await expect(editorFrame.getByTestId('device-inspector')).toBeVisible({
          timeout: 25_000,
        });
        await saveShot(editorSession.page, `04-device-inspector-empty-${theme}`);

        // Select by keyboard: a click on a locked switch tries to toggle it and shows an error.
        await editorFrame.locator('[data-device-id="ATS-1"]').focus();
        await editorSession.page.keyboard.press('Enter');
        await expect(editorFrame.getByTestId('device-inspector')).toContainText(
          'Active locks',
        );
        await expect(editorFrame.locator('.db-banner')).toHaveCount(0);
        await saveShot(editorSession.page, `04-device-inspector-selected-${theme}`);
        await saveGrayscaleShot(
          editorSession.page,
          `04-device-inspector-selected-${theme}-grayscale`,
        );

        // Verify DEAD? hover question-mark badge & inspector cue on isolated BAY-3.
        const deadNode = editorFrame.locator('[data-device-id="BAY-3"]');
        await expect(deadNode).toHaveAttribute('data-energy-state', 'DEAD_UNPROVEN');
        await deadNode.hover();
        await deadNode.click();
        await expect(editorFrame.getByTestId('inspector-energy-pill')).toHaveText(
          'DEAD?',
        );
        await expect(editorFrame.getByTestId('inspector-live-path')).toContainText(
          'De-energized, not yet proven dead.',
        );
        const qOpacity = await deadNode.locator('.db-dead-q-badge').evaluate((el) => {
          const g = globalThis as unknown as {
            getComputedStyle: (node: unknown) => { opacity: string };
          };
          return g.getComputedStyle(el).opacity;
        });
        expect(qOpacity).toBe('1');
        await saveShot(editorSession.page, `04-dead-unproven-hover-${theme}`);
        await saveGrayscaleShot(
          editorSession.page,
          `04-dead-unproven-hover-${theme}-grayscale`,
        );

        // Screen 12: All locked (Locks tab).
        await refreshPanel(planner.page, plannerPanelFrame);
        await plannerPanelFrame.getByTestId('tab-locks').click();
        await expect(plannerPanelFrame.getByTestId('locks-tab')).toContainText(
          '4/4',
        );
        await resetLocksGridScroll(plannerPanelFrame);
        await plannerPanelFrame
          .getByTestId('locks-tab')
          .getByRole('heading', { name: 'Locks' })
          .scrollIntoViewIfNeeded();
        await saveShot(planner.page, `12-locks-all-locked-${theme}`);

        // Screen 10: Plan ready (4/4 LOCKED, DEAD?, awaiting test & grounds).
        await plannerPanelFrame.getByTestId('tab-plan').click();
        await expect(plannerPanelFrame.getByTestId('zone-status')).toContainText(
          'DEAD?',
        );
        await saveShot(planner.page, `10-plan-view-plan-ready-${theme}`);

        // Screen 11: Why is it live? (No path).
        await plannerPanelFrame.getByTestId('tab-overview').click();
        await expect(plannerPanelFrame.getByTestId('why-live')).toContainText(
          'No energized path reaches the work zone.',
        );
        await saveShot(planner.page, `11-why-live-no-path-${theme}`);

        // Record DEAD test & apply grounds -> Screen 12 (Proven dead), Screen 10 (Already isolated), Screen 14 (List).
        await plannerPanelFrame.getByTestId('tab-tests').click();
        await plannerPanelFrame.getByTestId('record-dead').click();
        await expect(plannerPanelFrame.getByTestId('tests-notice')).toContainText(
          'DEAD recorded',
          { timeout: 20_000 },
        );
        await plannerPanelFrame.getByTestId('apply-ground-CB-F3').click();
        await expect(plannerPanelFrame.getByTestId('tests-notice')).toContainText(
          'Ground is on',
          { timeout: 20_000 },
        );
        await saveShot(planner.page, `12-locks-proven-dead-${theme}`);
        await saveGrayscaleShot(
          planner.page,
          `12-locks-proven-dead-${theme}-grayscale`,
        );

        await plannerPanelFrame.getByTestId('tab-plan').click();
        await expect(plannerPanelFrame.getByTestId('zone-status')).toContainText(
          'PROVEN DEAD',
        );
        await expect(
          plannerPanelFrame.getByTestId('plan-open-sheet-btn'),
        ).toBeVisible();
        await saveShot(planner.page, `10-plan-view-already-isolated-${theme}`);
        await saveGrayscaleShot(
          planner.page,
          `10-plan-view-already-isolated-${theme}-grayscale`,
        );

        await plannerPanelFrame.getByTestId('tab-log').click();
        await expect(plannerPanelFrame.getByTestId('log-list')).toBeVisible({
          timeout: 20_000,
        });
        await saveShot(planner.page, `14-event-log-list-${theme}`);

        // Screen 17: Clearance sheet in Confluence (Generated & Regenerated).
        await plannerPanelFrame.getByTestId('tab-sheet').click();
        await expect(
          plannerPanelFrame.getByTestId('generate-sheet-btn'),
        ).toBeVisible({ timeout: 25_000 });
        await plannerPanelFrame.getByTestId('generate-sheet-btn').click();
        await expect(
          plannerPanelFrame.getByTestId('sheet-saved-result'),
        ).toContainText('Created Confluence page (v1):', { timeout: 30_000 });
        await saveShot(planner.page, `17-clearance-sheet-generated-${theme}`);

        const sheetState = await callBridge<ClearanceSheetSnapshot>(
          plannerPanelFrame,
          'getClearanceSheet',
        );
        if (sheetState.ok && sheetState.data.page) {
          createdPageId = sheetState.data.page.pageId;
        }

        await plannerPanelFrame.getByTestId('generate-sheet-btn').click();
        await expect(
          plannerPanelFrame.getByTestId('sheet-saved-result'),
        ).toContainText('Updated Confluence page (v2)', { timeout: 30_000 });
        await saveShot(planner.page, `17-clearance-sheet-regenerated-${theme}`);

        // Screen 18: Printable sheet view (Ready to print).
        await plannerPanelFrame.getByTestId('open-printable-view-btn').click();
        await expect(
          plannerPanelFrame.getByTestId('printable-sheet'),
        ).toBeVisible({ timeout: 20_000 });
        await saveShot(planner.page, `18-printable-sheet-ready-to-print-${theme}`);
        await saveGrayscaleShot(
          planner.page,
          `18-printable-sheet-ready-to-print-${theme}-grayscale`,
        );

        expect(planner.errors).toEqual([]);
        expect(planner.warnings).toEqual([]);
        expect(crew.errors).toEqual([]);
        expect(crew.warnings).toEqual([]);
        expect(editorSession.errors).toEqual([]);
        expect(editorSession.warnings).toEqual([]);
      } finally {
        if (plannerPanelFrame) {
          await cleanupJobState(plannerPanelFrame).catch(() => undefined);
        }
        if (createdPageId) {
          await jiraApi(
            planner.page,
            'DELETE',
            `/wiki/api/v2/pages/${encodeURIComponent(createdPageId)}`,
          ).catch(() => undefined);
        }
        if (demoIssueKey) {
          await jiraApi(
            planner.page,
            'DELETE',
            `/rest/api/3/issue/${encodeURIComponent(demoIssueKey)}`,
          ).catch(() => undefined);
        }
        if (viewerIssueKey) {
          await jiraApi(
            planner.page,
            'DELETE',
            `/rest/api/3/issue/${encodeURIComponent(viewerIssueKey)}`,
          ).catch(() => undefined);
        }
        await planner.page.close();
        await crew.page.close();
        await editorSession.page.close();
      }
    });

    test(`Group C (${theme}): Screen 15 (Validator config) and Screen 21 (Not configured)`, async () => {
      test.setTimeout(240_000);
      const planner = await openSession('planner');
      let tempWorkflowId = '';

      try {
        // Screen 15 (Saved & New) on Deadbus work order workflow (cancel without saving!).
        await openWorkflowInEditor(planner.page, 'Deadbus work order', theme);

        // Click the "Ready to work" transition label in the diagram/list.
        const transitionLabel = planner.page
          .locator('text="Ready to work"')
          .first();
        await expect(transitionLabel).toBeVisible({ timeout: 25_000 });
        await transitionLabel.click();
        await planner.page.waitForTimeout(1_000);

        // Expand Validate details accordion in the right-hand transition panel, then Rule - more actions -> Edit rule.
        const validateAccordion = planner.page
          .locator('button:visible')
          .filter({ hasText: /Validate details/i })
          .first();
        await expect(validateAccordion).toBeVisible({ timeout: 15_000 });
        await validateAccordion.click();

        const ruleMoreBtn = planner.page
          .getByRole('button', { name: 'Rule - more actions' })
          .first();
        await expect(ruleMoreBtn).toBeVisible({ timeout: 15_000 });
        await ruleMoreBtn.click();

        const editRuleItem = planner.page
          .locator('[role="menuitem"]:visible, button:visible')
          .filter({ hasText: /^Edit rule$/i })
          .first();
        await expect(editRuleItem).toBeVisible({ timeout: 10_000 });
        await editRuleItem.click();

        // Jira's Edit Rule modal opens on the Summary (view) tab first; click the Edit tab to open the edit form.
        const editSummaryTab = planner.page
          .locator('[role="dialog"]:visible')
          .last()
          .getByRole('tab', { name: 'Edit', exact: true });
        await expect(editSummaryTab).toBeVisible({ timeout: 15_000 });
        await editSummaryTab.click();

        const savedConfigFrame = await findAppFrame(
          planner.page,
          async (candidate) =>
            (await candidate.getByTestId('gate-config-form').count()) > 0,
          30_000,
        );
        await ensureFrameTheme(planner.page, savedConfigFrame, theme);
        await expect(
          savedConfigFrame.locator('input[value="isolation"]'),
        ).toBeChecked({ timeout: 10_000 });
        await saveShot(planner.page, `15-validator-config-saved-${theme}`);

        // Close edit dialog.
        const cancelEdit = planner.page
          .getByRole('button', { name: /^Cancel$/i })
          .last();
        await cancelEdit.click();
        await planner.page.waitForTimeout(500);

        // Screen 15 (New): Add validate details rule -> Deadbus work gate -> Select.
        await planner.page
          .getByRole('button', { name: /Add validate details rule/i })
          .first()
          .click();
        const ruleDialog = planner.page.locator('[role="dialog"]:visible').last();
        await expect(ruleDialog).toBeVisible({ timeout: 15_000 });
        const ruleSearch = ruleDialog
          .locator('input[placeholder*="Search" i]:visible, input[aria-label*="Search" i]:visible')
          .first();
        if (await ruleSearch.isVisible().catch(() => false)) {
          await ruleSearch.fill('Deadbus');
          await planner.page.waitForTimeout(600);
        }
        const deadbusRule = ruleDialog
          .getByText('Deadbus work gate', { exact: true })
          .first();
        await expect(deadbusRule).toBeVisible({ timeout: 15_000 });
        await deadbusRule.click();
        const selectBtn = ruleDialog
          .getByRole('button', { name: /^Select$/i })
          .first();
        await expect(selectBtn).toBeVisible({ timeout: 10_000 });
        await selectBtn.click();

        const newConfigFrame = await findAppFrame(
          planner.page,
          async (candidate) =>
            (await candidate.getByTestId('gate-config-form').count()) > 0,
          30_000,
        );
        await ensureFrameTheme(planner.page, newConfigFrame, theme);
        await expect(
          newConfigFrame.locator('input[value="isolation"]'),
        ).not.toBeChecked();
        await saveShot(planner.page, `15-validator-config-new-${theme}`);

        // Cancel out without modifying Deadbus work order.
        await planner.page.getByRole('button', { name: /^Cancel$/i }).last().click();

        // Screen 21 (Not configured): create throwaway workflow with unconfigured deadbus-gate rule.
        const wfName = `Deadbus Unconfigured Shot ${randomLetters(4)}`;
        const statusesRes = await jiraApi<{
          values?: { id: string; name: string; statusCategory?: string }[];
        }>(planner.page, 'GET', '/rest/api/3/statuses/search?maxResults=50');
        const statuses = statusesRes.body.values ?? [];
        const todo = statuses.find((s) => s.statusCategory === 'TODO') ?? statuses[0]!;
        const done =
          statuses.find((s) => s.statusCategory === 'DONE' && s.id !== todo.id) ??
          statuses[1]!;

        const createWf = await jiraApi<{
          workflows?: { id: string }[];
        }>(planner.page, 'POST', '/rest/api/3/workflows/create', {
          scope: { type: 'GLOBAL' },
          statuses: [
            {
              id: todo.id,
              name: todo.name,
              statusCategory: todo.statusCategory ?? 'TODO',
              statusReference: 's1',
            },
            {
              id: done.id,
              name: done.name,
              statusCategory: done.statusCategory ?? 'DONE',
              statusReference: 's2',
            },
          ],
          workflows: [
            {
              name: wfName,
              description: 'Temporary workflow for unconfigured gate screenshot.',
              startPointLayout: { x: 0, y: 0 },
              statuses: [
                { statusReference: 's1', layout: { x: 0, y: 120 }, properties: {} },
                { statusReference: 's2', layout: { x: 240, y: 120 }, properties: {} },
              ],
              transitions: [
                {
                  id: '1',
                  name: 'Create',
                  type: 'INITIAL',
                  toStatusReference: 's1',
                  links: [],
                },
                {
                  id: '2',
                  name: 'Check unconfigured',
                  type: 'DIRECTED',
                  toStatusReference: 's2',
                  links: [{ fromStatusReference: 's1' }],
                  validators: [
                    {
                      ruleKey: 'forge:expression-validator',
                      parameters: {
                        key: `ari:cloud:ecosystem::extension/${APP_UUID}/${ENV_UUID}/static/deadbus-gate`,
                        config: '{}',
                        id: '00000000-0000-4000-8000-000000000099',
                      },
                    },
                  ],
                },
              ],
            },
          ],
        });
        expect(
          createWf.status,
          `create unconfigured wf: ${JSON.stringify(createWf.body)}`,
        ).toBe(200);
        tempWorkflowId = createWf.body.workflows?.[0]?.id ?? '';

        expect(tempWorkflowId, 'temp workflow id should be returned').toBeTruthy();

        await planner.page.goto(
          `${SITE_URL}/jira/settings/issues/workflows/${encodeURIComponent(tempWorkflowId)}`,
          { waitUntil: 'domcontentloaded' },
        );
        await setJiraTheme(planner.page, theme);
        await expect(
          planner.page.getByRole('button', { name: /Add Rule/i }),
        ).toBeVisible({ timeout: 40_000 });
        await planner.page.locator('text="Check unconfigured"').first().click();
        await planner.page.waitForTimeout(1_000);
        const valAccordionUnconf = planner.page
          .locator('button:visible')
          .filter({ hasText: /Validate details/i })
          .first();
        await expect(valAccordionUnconf).toBeVisible({ timeout: 15_000 });
        await valAccordionUnconf.click();
        const previewUnconf = planner.page
          .getByRole('button', { name: /Preview Deadbus work gate/i })
          .or(
            planner.page
              .locator('button:visible')
              .filter({ hasText: /Deadbus work gate/i }),
          )
          .first();
        await expect(previewUnconf).toBeVisible({ timeout: 15_000 });
        await previewUnconf.click();
        const unconfFrame = await findAppFrame(
          planner.page,
          async (candidate) =>
            (await candidate.getByTestId('gate-config-not-configured').count()) > 0,
          30_000,
        );
        await ensureFrameTheme(planner.page, unconfFrame, theme);
        await saveShot(planner.page, `21-errors-not-configured-${theme}`);

        expect(planner.errors).toEqual([]);
        expect(planner.warnings).toEqual([]);
      } finally {
        if (tempWorkflowId) {
          await jiraApi(
            planner.page,
            'DELETE',
            `/rest/api/3/workflow/${encodeURIComponent(tempWorkflowId)}`,
          ).catch(() => undefined);
        }
        await planner.page.close();
      }
    });

    test(`Group D (${theme}): Screen 19 (Rovo agent answers)`, async () => {
      test.setTimeout(240_000);
      const planner = await openSession('planner');

      try {
        // Screen 19 (Answer) on DEADBUS-1.
        await planner.page.goto(`${SITE_URL}/browse/DEADBUS-1`, {
          waitUntil: 'domcontentloaded',
        });
        await openDeadbusRovoChat(planner.page, theme);

        const input = planner.page
          .locator(
            '[contenteditable="true"][aria-label*="Ask" i], [contenteditable="true"][data-testid*="chat" i], textarea[placeholder*="Ask" i], [role="textbox"][contenteditable="true"]',
          )
          .last();
        await input.click();
        await input.fill('Why is part of the zone still live on DEADBUS-1?');
        await planner.page.keyboard.press('Enter');

        await expect(
          planner.page
            .locator('body')
            .filter({ hasText: /Generator G2|ATS-1/i }),
        ).toBeVisible({ timeout: 60_000 });
        await planner.page.waitForTimeout(3_000);
        await saveShot(planner.page, `19-rovo-agent-answer-${theme}`);

        // Screen 19 (No access) from /jira/your-work asking about FAKE-99999.
        await planner.page.goto(`${SITE_URL}/jira/your-work`, {
          waitUntil: 'domcontentloaded',
        });
        await openDeadbusRovoChat(planner.page, theme);

        const input2 = planner.page
          .locator(
            '[contenteditable="true"][aria-label*="Ask" i], [contenteditable="true"][data-testid*="chat" i], textarea[placeholder*="Ask" i], [role="textbox"][contenteditable="true"]',
          )
          .last();
        await input2.click();
        await input2.fill('Is FAKE-99999 safe to start?');
        await planner.page.keyboard.press('Enter');

        await expect(
          planner.page
            .locator('body')
            .filter({ hasText: /don['’]t have access to this work order/i }),
        ).toBeVisible({ timeout: 60_000 });
        await planner.page.waitForTimeout(2_000);
        await saveShot(planner.page, `19-rovo-agent-no-access-${theme}`);

        expect(planner.errors).toEqual([]);
        expect(planner.warnings).toEqual([]);
      } finally {
        await planner.page.close();
      }
    });
  }
});
