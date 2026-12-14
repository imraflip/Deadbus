import { chromium, expect, test, type Frame, type Page } from '@playwright/test';

const MAIN_CDP_URL = process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444';
const CREW_CDP_URL = process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445';
const SITE_URL = process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
const PROJECT_KEY = process.env.DEADBUS_PROJECT_KEY ?? 'PLAT';
const APP_UUID = 'ed9d55f0-8132-4148-8281-4c8b85ca6188';

async function openDeadbusFrame(
  page: Page,
  appErrors: string[],
): Promise<Frame> {
  page.on('pageerror', (err) => {
    appErrors.push(`pageerror: ${String(err)}`);
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /atlassian-dev\.net/.test(msg.location().url)) {
      appErrors.push(`console.error: ${msg.text()}`);
    }
  });

  await page.goto(`${SITE_URL}/browse/${PROJECT_KEY}`, {
    waitUntil: 'domcontentloaded',
  });
  await page.waitForTimeout(5_000);

  let entry = page.locator(`a[href*="${APP_UUID}"]:visible`).first();
  if ((await entry.count()) === 0) {
    const moreButtons = page
      .locator('button:visible, a:visible, [role="tab"]:visible')
      .filter({ hasText: /^\s*More\s*\d*\s*$/ });
    const count = await moreButtons.count();
    for (let i = 0; i < count; i += 1) {
      const box = await moreButtons.nth(i).boundingBox();
      if (box && box.x > 320 && box.y < 220) {
        await moreButtons.nth(i).click();
        break;
      }
    }
    await page.waitForTimeout(1_500);
    entry = page
      .locator(
        ':is([role="menuitem"],[role="menu"] a,[role="menu"] button,[data-testid*="popup"] a,[data-testid*="popup"] button):visible',
      )
      .filter({ hasText: /Deadbus/ })
      .first();
  }

  await entry.click();
  await page.waitForURL((url) => url.href.includes(APP_UUID), {
    timeout: 30_000,
  });

  return waitForAppFrame(page);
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
    timeout: 20_000,
  });
  return appFrame!;
}

test.describe.serial('Deadbus project page live diagram', () => {
  test('Planner seeds or loads hospital substation, toggles a breaker with instant recolour and persistence, checks legend and keyboard focus', async () => {
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
      timeout: 30_000,
    });
    const context = browser.contexts()[0];
    expect(context).toBeDefined();

    const page = await context!.newPage();
    const appErrors: string[] = [];

    try {
      let frame = await openDeadbusFrame(page, appErrors);

      // Wait for loading state to finish.
      await expect(frame.getByTestId('loading-state')).toBeHidden({
        timeout: 25_000,
      });

      // Seed hospital substation if on first-run or blank site view.
      const seedButton = frame.getByTestId('seed-demo-btn');
      if (await seedButton.isVisible()) {
        await seedButton.click();
      }

      const diagram = frame.getByTestId('single-line-diagram');
      await expect(diagram).toBeVisible({ timeout: 25_000 });
      await expect(frame.getByTestId('site-name')).toContainText(
        'Hospital Substation',
      );

      // Verify all 25 devices render with accessible names.
      const deviceNodes = frame.locator('[data-device-id]');
      await expect(deviceNodes).toHaveCount(25);

      const cbCap = frame.locator('[data-device-id="CB-CAP"]');
      const busA = frame.locator('[data-device-id="BUS-A"]');
      const bay3 = frame.locator('[data-device-id="BAY-3"]');

      // Normalize CB-CAP to closed first if a previous run left it open.
      if ((await cbCap.getAttribute('data-switch-state')) === 'open') {
        await cbCap.click();
        await expect(frame.getByTestId('save-status')).toContainText('Saved', {
          timeout: 15_000,
        });
      }

      await expect(busA).toHaveAttribute('data-energy-state', 'LIVE');
      await expect(bay3).toHaveAttribute('data-energy-state', 'LIVE');
      await expect(cbCap).toHaveAttribute(
        'aria-label',
        /Capacitor Breaker CB-CAP, circuit breaker/,
      );

      // Keyboard focus on a switch and toggle via click: instant recolour + server save.
      await page.bringToFront();
      await cbCap.focus();
      await expect(cbCap).toBeFocused();
      await cbCap.click();

      // Instant recolour drops BUS-A to DEAD_UNPROVEN while BAY-3 remains LIVE.
      await expect(cbCap).toHaveAttribute('data-switch-state', 'open');
      await expect(busA).toHaveAttribute('data-energy-state', 'DEAD_UNPROVEN');
      await expect(bay3).toHaveAttribute('data-energy-state', 'LIVE');
      await expect(frame.getByTestId('save-status')).toContainText('Saved', {
        timeout: 15_000,
      });

      // Reload confirms state persisted in Forge SQL.
      await page.reload({ waitUntil: 'domcontentloaded' });
      frame = await waitForAppFrame(page);
      await expect(frame.getByTestId('single-line-diagram')).toBeVisible({
        timeout: 25_000,
      });
      await expect(frame.locator('[data-device-id="CB-CAP"]')).toHaveAttribute(
        'data-switch-state',
        'open',
      );
      await expect(frame.locator('[data-device-id="BUS-A"]')).toHaveAttribute(
        'data-energy-state',
        'DEAD_UNPROVEN',
      );

      // Restore CB-CAP back to closed so the seeded network stays in its default state.
      await frame.locator('[data-device-id="CB-CAP"]').click();
      await expect(frame.locator('[data-device-id="BUS-A"]')).toHaveAttribute(
        'data-energy-state',
        'LIVE',
      );
      await expect(frame.getByTestId('save-status')).toContainText('Saved', {
        timeout: 15_000,
      });

      // Legend opens, shows all five energy states, and closes cleanly.
      await frame.getByTestId('legend-toggle').click();
      const legend = frame.getByTestId('energy-legend');
      await expect(legend).toBeVisible();
      const legendText = await legend.innerText();
      expect(legendText).toContain('LIVE');
      expect(legendText).toContain('LOCKED');
      expect(legendText).toContain('OPEN');
      expect(legendText).toContain('DEAD?');
      expect(legendText).toContain('PROVEN DEAD');

      await legend.getByRole('button', { name: 'Close' }).click();
      await expect(legend).toBeHidden();

      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test('Non-admin sees the diagram read-only and the server refuses switch toggling', async () => {
    const browser = await chromium.connectOverCDP(CREW_CDP_URL, {
      timeout: 30_000,
    });
    const context = browser.contexts()[0];
    expect(context).toBeDefined();

    const page = await context!.newPage();
    const appErrors: string[] = [];

    try {
      const frame = await openDeadbusFrame(page, appErrors);

      await expect(frame.getByTestId('single-line-diagram')).toBeVisible({
        timeout: 25_000,
      });
      await expect(frame.getByTestId('role-badge')).toContainText('read-only');

      const cbCap = frame.locator('[data-device-id="CB-CAP"]');
      const beforeState = await cbCap.getAttribute('data-switch-state');
      await cbCap.click();

      const forbiddenBanner = frame.getByTestId('status-banner-forbidden');
      await expect(forbiddenBanner).toBeVisible({ timeout: 15_000 });
      await expect(forbiddenBanner).toContainText('Action not permitted');
      await expect(cbCap).toHaveAttribute('data-switch-state', beforeState!);

      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
