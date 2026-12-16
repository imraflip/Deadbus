import { chromium, expect, test, type Frame, type Page } from '@playwright/test';

const MAIN_CDP_URL = process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444';
const CREW_CDP_URL = process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445';
const SITE_URL =
  process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
const EDITOR_PROJECT_KEY = process.env.DEADBUS_EDITOR_PROJECT_KEY ?? 'MP';
const VIEWER_PROJECT_KEY = process.env.DEADBUS_VIEWER_PROJECT_KEY ?? 'DBVIEW';
const APP_UUID = 'ed9d55f0-8132-4148-8281-4c8b85ca6188';
const DEV_ENV_ID = '7467a4da-212e-42cd-96b9-200afb3d8df3';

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

const VALID_SMALL_CSV = [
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

function attachErrorListeners(page: Page, appErrors: string[]): void {
  page.on('pageerror', (err) => {
    appErrors.push(`pageerror: ${String(err)}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /atlassian-dev\.net/.test(msg.location().url)) {
      appErrors.push(`console.error: ${msg.text()}`);
    }
  });
}

async function waitForAppFrame(page: Page): Promise<Frame> {
  let appFrame = page
    .frames()
    .find(
      (frame) =>
        frame !== page.mainFrame() && /atlassian-dev\.net/.test(frame.url()),
    );
  for (let attempt = 0; attempt < 60 && !appFrame; attempt += 1) {
    await page.waitForTimeout(500);
    appFrame = page
      .frames()
      .find(
        (frame) =>
          frame !== page.mainFrame() && /atlassian-dev\.net/.test(frame.url()),
      );
  }
  expect(appFrame).toBeDefined();
  await expect(appFrame!.getByRole('heading', { name: 'Deadbus' })).toBeVisible({
    timeout: 25_000,
  });
  await expect(appFrame!.getByTestId('loading-state')).toBeHidden({
    timeout: 25_000,
  });
  return appFrame!;
}

async function openProjectDeadbus(
  page: Page,
  projectKey: string,
  appErrors: string[],
): Promise<Frame> {
  attachErrorListeners(page, appErrors);
  await page.goto(
    `${SITE_URL}/jira/software/projects/${projectKey}/apps/${APP_UUID}/${DEV_ENV_ID}`,
    { waitUntil: 'domcontentloaded' },
  );
  return waitForAppFrame(page);
}

test.describe.serial('Deadbus network editor, CSV import and auto-layout', () => {
  test('Planner validates bad CSV rows with row numbers, previews and imports a valid CSV cleanly', async () => {
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
      timeout: 30_000,
    });
    const context = browser.contexts()[0];
    expect(context).toBeDefined();

    const page = await context!.newPage();
    const appErrors: string[] = [];

    try {
      let frame = await openProjectDeadbus(page, EDITOR_PROJECT_KEY, appErrors);
      await expect(frame.getByTestId('single-line-diagram')).toBeVisible({
        timeout: 25_000,
      });

      const initialCount = await frame.locator('[data-device-id]').count();

      // Open CSV import dialog and test bad rows first.
      await frame.getByTestId('import-csv-btn').click();
      const dialog = frame.getByTestId('csv-import-dialog');
      await expect(dialog).toBeVisible();

      await frame.getByTestId('csv-import-textarea').fill(INVALID_CSV);
      await frame.getByTestId('csv-import-preview-btn').click();

      const errorBox = frame.getByTestId('csv-import-errors');
      await expect(errorBox).toBeVisible();
      await expect(errorBox).toContainText(
        'Import blocked. Fix these rows and try again:',
      );
      await expect(errorBox).toContainText('Row 4');
      await expect(errorBox).toContainText('Unknown device type "fuse"');
      await expect(errorBox).toContainText('Row 8');
      await expect(errorBox).toContainText(
        'Link references missing device "BUS-Z"',
      );

      // Existing diagram remains untouched while invalid CSV is blocked.
      await expect(frame.locator('[data-device-id]')).toHaveCount(initialCount);

      // Paste valid 5-device CSV, preview auto-layout SVG, and import.
      await frame.getByTestId('csv-import-textarea').fill(VALID_SMALL_CSV);
      await frame.getByTestId('csv-import-preview-btn').click();

      await expect(frame.getByTestId('csv-import-preview-summary')).toContainText(
        'Ready to import: 5 devices, 4 links.',
      );
      await expect(frame.getByTestId('csv-import-preview-svg')).toBeVisible();

      await frame.getByTestId('csv-import-confirm-btn').click();
      await expect(dialog).toBeHidden({ timeout: 20_000 });

      await expect(frame.getByTestId('status-banner-info')).toContainText(
        'Network imported: 5 devices, 4 links laid out.',
      );
      await expect(frame.locator('[data-device-id]')).toHaveCount(5);
      await expect(frame.locator('[data-link-id]')).toHaveCount(4);
      await expect(frame.locator('[data-device-id="F1"]')).toHaveAttribute(
        'data-energy-state',
        'LIVE',
      );

      // Reload confirms imported network persisted in Forge SQL.
      await page.reload({ waitUntil: 'domcontentloaded' });
      frame = await waitForAppFrame(page);
      await expect(frame.locator('[data-device-id]')).toHaveCount(5);
      await expect(frame.locator('[data-link-id]')).toHaveCount(4);
      await expect(frame.locator('[data-device-id="F1"]')).toHaveAttribute(
        'data-energy-state',
        'LIVE',
      );

      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test('Planner adds devices from palette, connects cables, moves, renames, toggles switch with live recolour, saves, reloads and deletes', async () => {
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
      timeout: 30_000,
    });
    const context = browser.contexts()[0];
    expect(context).toBeDefined();

    const page = await context!.newPage();
    const appErrors: string[] = [];

    try {
      let frame = await openProjectDeadbus(page, EDITOR_PROJECT_KEY, appErrors);
      await expect(frame.locator('[data-device-id]')).toHaveCount(5);

      // Add Generator, Circuit breaker, and Bus via palette.
      await frame.getByTestId('palette-item-generator').click();
      await expect(frame.locator('[data-device-id="GEN-1"]')).toBeVisible();
      await frame.getByTestId('palette-item-circuit_breaker').click();
      await expect(frame.locator('[data-device-id="CB-2"]')).toBeVisible();
      await frame.getByTestId('palette-item-bus').click();
      await expect(frame.locator('[data-device-id="BUS-1"]')).toBeVisible();

      // Connect GEN-1 -> CB-2 -> BUS-1 via Cable (connect).
      await frame.getByTestId('palette-connect-cable').click();
      await expect(frame.getByTestId('connect-mode-banner')).toBeVisible();
      await frame.locator('[data-device-id="GEN-1"]').click();
      await frame.locator('[data-device-id="CB-2"]').click();
      await frame.locator('[data-device-id="CB-2"]').click();
      await frame.locator('[data-device-id="BUS-1"]').click();
      await frame.getByTestId('cancel-connect-btn').click();
      await expect(frame.locator('[data-link-id]')).toHaveCount(6);
      await expect(frame.locator('[data-device-id="BUS-1"]')).toHaveAttribute(
        'data-energy-state',
        'LIVE',
      );

      // Move CB-2 on the 16-unit grid via ArrowRight and rename in Inspector.
      await page.bringToFront();
      const cb2 = frame.locator('[data-device-id="CB-2"]');
      const beforeTransform = await cb2.getAttribute('transform');
      await cb2.focus();
      await page.keyboard.press('ArrowRight');
      const afterTransform = await cb2.getAttribute('transform');
      expect(afterTransform).not.toBe(beforeTransform);

      const nameInput = frame.getByTestId('inspector-name-input');
      await nameInput.fill('Backup Feeder Breaker');

      // Open CB-2 and confirm instant live-walk recolour drops BUS-1 to DEAD_UNPROVEN.
      await frame.getByTestId('inspector-toggle-btn').click();
      await expect(cb2).toHaveAttribute('data-switch-state', 'open');
      await expect(frame.locator('[data-device-id="BUS-1"]')).toHaveAttribute(
        'data-energy-state',
        'DEAD_UNPROVEN',
      );

      // Save to Forge SQL and reload to verify exact persistence.
      await frame.getByTestId('save-site-btn').click();
      await expect(frame.getByTestId('save-status')).toContainText('Saved', {
        timeout: 20_000,
      });

      await page.reload({ waitUntil: 'domcontentloaded' });
      frame = await waitForAppFrame(page);
      await expect(frame.locator('[data-device-id]')).toHaveCount(8);
      await expect(frame.locator('[data-link-id]')).toHaveCount(6);
      await expect(frame.locator('[data-device-id="CB-2"]')).toHaveAttribute(
        'data-switch-state',
        'open',
      );
      await expect(frame.locator('[data-device-id="CB-2"]')).toHaveAttribute(
        'aria-label',
        /Backup Feeder Breaker/,
      );
      await expect(frame.locator('[data-device-id="BUS-1"]')).toHaveAttribute(
        'data-energy-state',
        'DEAD_UNPROVEN',
      );

      // Delete CB-2 and confirm its 2 incident cables are removed, then save.
      await page.bringToFront();
      await frame.locator('[data-device-id="CB-2"]').focus();
      await frame.getByTestId('inspector-delete-btn').click();
      await expect(frame.locator('[data-device-id]')).toHaveCount(7);
      await expect(frame.locator('[data-link-id]')).toHaveCount(4);

      await frame.getByTestId('save-site-btn').click();
      await expect(frame.getByTestId('save-status')).toContainText('Saved', {
        timeout: 20_000,
      });

      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test('Two saves from the same loaded version refuse the second with Save conflict and do not overwrite', async () => {
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
      timeout: 30_000,
    });
    const context = browser.contexts()[0];
    expect(context).toBeDefined();

    const page1 = await context!.newPage();
    const page2 = await context!.newPage();
    const appErrors: string[] = [];

    try {
      const [frame1, frame2] = await Promise.all([
        openProjectDeadbus(page1, EDITOR_PROJECT_KEY, appErrors),
        openProjectDeadbus(page2, EDITOR_PROJECT_KEY, appErrors),
      ]);

      // Tab 1 renames UTIL-1 and saves version N -> N+1.
      await frame1.locator('[data-device-id="UTIL-1"]').click();
      await frame1.getByTestId('inspector-name-input').fill('Primary Utility Feed');
      await frame1.getByTestId('save-site-btn').click();
      await expect(frame1.getByTestId('save-status')).toContainText('Saved', {
        timeout: 20_000,
      });

      // Tab 2 still holds version N and attempts a conflicting save.
      await frame2.locator('[data-device-id="UTIL-1"]').click();
      await frame2.getByTestId('inspector-name-input').fill('Stale Utility Feed');
      await frame2.getByTestId('save-site-btn').click();

      const conflictBanner = frame2.getByTestId('status-banner-conflict');
      await expect(conflictBanner).toBeVisible({ timeout: 20_000 });
      await expect(conflictBanner).toContainText('Save conflict');
      await expect(conflictBanner).toContainText(
        'Someone else saved this a moment ago. Reload to see their changes.',
      );

      // Clicking Reload clears the banner and loads Tab 1's saved name.
      await conflictBanner.getByRole('button', { name: 'Reload' }).click();
      await expect(conflictBanner).toBeHidden({ timeout: 20_000 });
      await frame2.locator('[data-device-id="UTIL-1"]').click();
      await expect(frame2.getByTestId('inspector-name-input')).toHaveValue(
        'Primary Utility Feed',
      );

      expect(appErrors).toEqual([]);
    } finally {
      await page1.close();
      await page2.close();
    }
  });

  test('Viewer on DBVIEW sees the editor read-only with explanation note and server refusal on switch click', async () => {
    const browser = await chromium.connectOverCDP(CREW_CDP_URL, {
      timeout: 30_000,
    });
    const context = browser.contexts()[0];
    expect(context).toBeDefined();

    const page = await context!.newPage();
    const appErrors: string[] = [];

    try {
      const frame = await openProjectDeadbus(page, VIEWER_PROJECT_KEY, appErrors);
      await expect(frame.getByTestId('single-line-diagram')).toBeVisible({
        timeout: 25_000,
      });

      await expect(frame.getByTestId('role-badge')).toContainText(
        'Viewer: read-only',
      );
      await expect(frame.getByTestId('device-palette')).toHaveCount(0);
      await expect(frame.getByTestId('import-csv-btn')).toHaveCount(0);
      await expect(frame.getByTestId('save-site-btn')).toHaveCount(0);
      await expect(frame.getByTestId('readonly-note')).toBeVisible();

      const cbCap = frame.locator('[data-device-id="CB-CAP"]');
      const beforeState = await cbCap.getAttribute('data-switch-state');
      await cbCap.click();

      const forbiddenBanner = frame.getByTestId('status-banner-forbidden');
      await expect(forbiddenBanner).toBeVisible({ timeout: 20_000 });
      await expect(forbiddenBanner).toContainText('Action not permitted');
      await expect(cbCap).toHaveAttribute('data-switch-state', beforeState!);

      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
