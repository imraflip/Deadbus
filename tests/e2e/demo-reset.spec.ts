import { chromium, expect, test, type Frame, type Page } from '@playwright/test';

const MAIN_CDP_URL = process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444';
const CREW_CDP_URL = process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445';
const SITE_URL = process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
const DEMO_KEY = process.env.DEADBUS_DEMO_PROJECT_KEY ?? 'DEADBUS';
const OTHER_KEY = process.env.DEADBUS_PROJECT_KEY ?? 'PLAT';
const APP_UUID = 'ed9d55f0-8132-4148-8281-4c8b85ca6188';
const ENV_UUID = process.env.DEADBUS_ENV_ID ?? '7467a4da-212e-42cd-96b9-200afb3d8df3';

function watchAppErrors(page: Page): string[] {
  const appErrors: string[] = [];
  page.on('pageerror', (err) => appErrors.push(`pageerror: ${String(err)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /atlassian-dev\.net/.test(msg.location().url)) {
      appErrors.push(`console.error: ${msg.text()}`);
    }
  });
  return appErrors;
}

async function openProjectPage(page: Page, projectKey: string): Promise<Frame> {
  await page.goto(
    `${SITE_URL}/jira/software/projects/${projectKey}/apps/${APP_UUID}/${ENV_UUID}`,
    { waitUntil: 'domcontentloaded' },
  );
  let frame: Frame | undefined;
  for (let attempt = 0; attempt < 80 && !frame; attempt += 1) {
    await page.waitForTimeout(500);
    frame = page
      .frames()
      .find((item) => item !== page.mainFrame() && /atlassian-dev\.net/.test(item.url()));
  }
  expect(frame).toBeDefined();
  await expect(frame!.getByTestId('single-line-diagram')).toBeVisible({ timeout: 30_000 });
  return frame!;
}

async function saveToggle(frame: Frame, deviceId: string) {
  await frame.locator(`[data-device-id="${deviceId}"]`).click();
  await expect(frame.getByTestId('save-status')).toContainText('Saved', { timeout: 15_000 });
}

async function expectSeededNetwork(frame: Frame) {
  await expect(frame.locator('[data-device-id]')).toHaveCount(25);
  for (const id of ['CB-MAIN', 'TIE-1']) {
    await expect(frame.locator(`[data-device-id="${id}"]`)).toHaveAttribute('data-switch-state', 'open');
  }
  for (const id of ['CB-CAP', 'CB-F3', 'DS-F3', 'CB-UPS-IN']) {
    await expect(frame.locator(`[data-device-id="${id}"]`)).toHaveAttribute('data-switch-state', 'closed');
  }
}

async function runReset(page: Page, frame: Frame) {
  const button = frame.getByTestId('reset-demo-btn');
  await button.click();
  const dialog = frame.getByTestId('reset-demo-dialog');
  await expect(dialog).toHaveAttribute('data-step', 'confirm');
  await dialog.getByTestId('reset-demo-confirm').click();
  await expect(dialog.getByTestId('reset-demo-done')).toHaveText(
    'Demo reset complete. The hospital substation and seeded work orders are restored.',
    { timeout: 25_000 },
  );
  await expectSeededNetwork(frame);
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(button).toBeFocused();
}

test.describe.serial('Reset demo', () => {
  test('a Planner on Deadbus Demo resets it twice in a row', async () => {
    test.setTimeout(240_000);
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, { timeout: 30_000 });
    const page = await browser.contexts()[0]!.newPage();
    const appErrors = watchAppErrors(page);
    try {
      const frame = await openProjectPage(page, DEMO_KEY);
      await page.bringToFront();

      // Toolbar order follows the design: Import CSV, Reset demo, Save.
      const button = frame.getByTestId('reset-demo-btn');
      await expect(button).toBeVisible({ timeout: 20_000 });
      const order = await frame
        .locator('.db-toolbar-right button')
        .evaluateAll((items) => items.map((item) => item.getAttribute('data-testid')));
      expect(order.indexOf('import-csv-btn')).toBeLessThan(order.indexOf('reset-demo-btn'));
      expect(order.indexOf('reset-demo-btn')).toBeLessThan(order.indexOf('save-site-btn'));

      // Change the demo so there is something to reset.
      await saveToggle(frame, 'CB-CAP');
      await expect(frame.locator('[data-device-id="CB-CAP"]')).toHaveAttribute('data-switch-state', 'open');

      // Confirm names what goes, and Cancel or Escape changes nothing.
      await button.click();
      const dialog = frame.getByTestId('reset-demo-dialog');
      await expect(dialog).toBeVisible();
      await expect(dialog).toHaveAttribute('role', 'dialog');
      await expect(dialog).toHaveAttribute('aria-modal', 'true');
      await expect(dialog.getByRole('heading', { name: 'Reset demo' })).toBeVisible();
      await expect(dialog).toContainText(
        'This removes the current demo network, zones, locks, test-for-dead records and grounds for this demo project, then restores the hospital substation seed. Other projects are not affected.',
      );
      await expect(dialog.getByTestId('reset-demo-cancel')).toBeFocused();
      // Focus stays inside the dialog.
      for (let i = 0; i < 4; i += 1) {
        await page.keyboard.press('Tab');
        const inside = await dialog.evaluate((node) => {
          const doc = (globalThis as unknown as { document: { activeElement: unknown } }).document;
          return (node as unknown as { contains: (el: unknown) => boolean }).contains(doc.activeElement);
        });
        expect(inside).toBe(true);
      }
      await page.keyboard.press('Escape');
      await expect(dialog).toBeHidden();
      await expect(button).toBeFocused();
      await expect(frame.locator('[data-device-id="CB-CAP"]')).toHaveAttribute('data-switch-state', 'open');

      await runReset(page, frame);
      // The restored state is stored, not only shown.
      await page.reload({ waitUntil: 'domcontentloaded' });
      const reloaded = await openProjectPage(page, DEMO_KEY);
      await expectSeededNetwork(reloaded);
      await expect(reloaded.getByTestId('reset-demo-btn')).toBeVisible({ timeout: 20_000 });
      await runReset(page, reloaded);

      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test('Reset demo is not offered on another project', async () => {
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, { timeout: 30_000 });
    const page = await browser.contexts()[0]!.newPage();
    const appErrors = watchAppErrors(page);
    try {
      const frame = await openProjectPage(page, OTHER_KEY);
      await expect(frame.getByTestId('save-site-btn')).toBeVisible({ timeout: 20_000 });
      await page.waitForTimeout(3_000);
      await expect(frame.getByTestId('reset-demo-btn')).toHaveCount(0);
      await expect(frame.locator('[data-device-id]')).toHaveCount(25);
      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });

  test('a Crew member on Deadbus Demo is not offered Reset demo', async () => {
    const browser = await chromium.connectOverCDP(CREW_CDP_URL, { timeout: 30_000 });
    const page = await browser.contexts()[0]!.newPage();
    const appErrors = watchAppErrors(page);
    try {
      const frame = await openProjectPage(page, DEMO_KEY);
      await expect(frame.getByTestId('role-badge')).toBeVisible({ timeout: 20_000 });
      await page.waitForTimeout(3_000);
      await expect(frame.getByTestId('reset-demo-btn')).toHaveCount(0);
      expect(appErrors).toEqual([]);
    } finally {
      await page.close();
    }
  });
});
