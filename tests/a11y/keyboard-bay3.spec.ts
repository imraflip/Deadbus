import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test, type Frame, type Page } from '@playwright/test';
import {
  cleanupJobState,
  jiraApi,
  openPanelPage,
  openSession,
  restoreDemoSwitches,
} from './helpers';

const BUILD_SHOTS_DIR = process.env.DEADBUS_SHOTS_DIR
  ? resolve(process.cwd(), process.env.DEADBUS_SHOTS_DIR)
  : null;

async function saveBuildShot(page: Page, name: string): Promise<void> {
  if (!BUILD_SHOTS_DIR) return;
  mkdirSync(BUILD_SHOTS_DIR, { recursive: true });
  await page.waitForTimeout(200);
  await page.screenshot({ path: resolve(BUILD_SHOTS_DIR, `${name}.png`) });
  console.info(`[shot] ${name}.png`);
}

interface BrowserDoc {
  body: unknown;
  activeElement: {
    tagName: string;
    textContent: string | null;
    matches: (sel: string) => boolean;
    getAttribute: (name: string) => string | null;
  } | null;
}

/**
 * Moves focus strictly via Tab/Shift+Tab inside `frame` until an element matching
 * `selector` becomes `document.activeElement`. Fails if not reachable by keyboard.
 */
async function tabToElement(
  page: Page,
  frame: Frame,
  selector: string,
  maxTabs = 120,
): Promise<void> {
  await page.bringToFront();

  // Start from the first focusable control inside the iframe if focus isn't inside yet.
  const isInside = await frame.evaluate(() => {
    const doc = (globalThis as unknown as { document: BrowserDoc }).document;
    return doc.activeElement !== null && doc.activeElement !== doc.body;
  });
  if (!isInside) {
    await frame.locator('[data-testid="refresh-btn"]').focus();
  }

  const checkMatch = () =>
    frame.evaluate((sel) => {
      const doc = (globalThis as unknown as { document: BrowserDoc }).document;
      return Boolean(doc.activeElement && doc.activeElement.matches(sel));
    }, selector);

  if (await checkMatch()) return;

  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press('Tab');
    if (await checkMatch()) return;
  }

  // Try reverse Shift+Tab from current position in case target is earlier in DOM order.
  for (let i = 0; i < maxTabs; i += 1) {
    await page.keyboard.press('Shift+Tab');
    if (await checkMatch()) return;
  }

  const activeInfo = await frame.evaluate(() => {
    const el = (globalThis as unknown as { document: BrowserDoc }).document
      .activeElement;
    return el
      ? `${el.tagName} testid=${el.getAttribute('data-testid')} device=${el.getAttribute('data-device-id')} text=${el.textContent?.trim().slice(0, 40)}`
      : 'none';
  });
  throw new Error(
    `Could not reach ${selector} via Tab/Shift+Tab (last active: ${activeInfo})`,
  );
}

/**
 * Moves between PanelTabs strictly via ArrowRight/ArrowLeft on the active tab.
 */
async function switchTabByKeyboard(
  page: Page,
  frame: Frame,
  targetTabId: 'overview' | 'plan' | 'locks' | 'tests' | 'sheet' | 'log',
): Promise<void> {
  const order = ['overview', 'plan', 'locks', 'tests', 'sheet', 'log'] as const;
  await tabToElement(page, frame, '[role="tab"][aria-selected="true"]');

  const currentTabId = await frame.evaluate(() => {
    const el = (globalThis as unknown as { document: BrowserDoc }).document
      .activeElement;
    const tid = el?.getAttribute('data-testid') ?? '';
    return tid.replace(/^tab-/, '');
  });
  const fromIdx = order.indexOf(currentTabId as (typeof order)[number]);
  const toIdx = order.indexOf(targetTabId);
  expect(fromIdx, `active tab should be valid (got ${currentTabId})`).toBeGreaterThanOrEqual(0);
  expect(toIdx).toBeGreaterThanOrEqual(0);

  const delta = toIdx - fromIdx;
  const key = delta >= 0 ? 'ArrowRight' : 'ArrowLeft';
  for (let i = 0; i < Math.abs(delta); i += 1) {
    await page.keyboard.press(key);
  }
  await expect(frame.getByTestId(`tab-${targetTabId}`)).toHaveAttribute(
    'aria-selected',
    'true',
    { timeout: 5_000 },
  );
}

test.describe.serial('Keyboard-only Bay 3 isolation flow (G3)', () => {
  test('Completes entire Bay 3 flow (zone pick, open switches, Planner+Crew locks, test dead, ground) using keyboard alone', async () => {
    test.setTimeout(360_000);
    const planner = await openSession('planner');
    let crew: Awaited<ReturnType<typeof openSession>> | null = null;
    let tempIssueKey = '';
    let plannerFrame: Frame | null = null;

    try {
      // Create temporary work order in DEADBUS (API setup only; all Deadbus UI actions below are keyboard-only).
      await planner.page.goto('https://one-atlas-wwij.atlassian.net/jira/your-work', {
        waitUntil: 'domcontentloaded',
      });
      const created = await jiraApi<{ key?: string }>(
        planner.page,
        'POST',
        '/rest/api/3/issue',
        {
          fields: {
            project: { key: 'DEADBUS' },
            issuetype: { name: 'Task' },
            summary: 'Bay 3 keyboard-only flow check',
          },
        },
      );
      expect(created.status).toBe(201);
      tempIssueKey = created.body.key!;

      plannerFrame = await openPanelPage(planner.page, tempIssueKey, 'light', true);
      await restoreDemoSwitches(plannerFrame);

      // Refresh panel via keyboard (focus refresh button -> Enter).
      await plannerFrame.getByTestId('refresh-btn').focus();
      await planner.page.keyboard.press('Enter');
      await expect(plannerFrame.getByTestId('refresh-btn')).toHaveText('Refresh', {
        timeout: 20_000,
      });

      // 1. Choose work zone via keyboard alone.
      await expect(plannerFrame.getByTestId('no-zone-state')).toBeVisible({
        timeout: 20_000,
      });
      await tabToElement(planner.page, plannerFrame, '[data-testid="choose-zone-btn"]');
      await planner.page.keyboard.press('Enter');
      await expect(plannerFrame.getByTestId('zone-picker')).toBeVisible({
        timeout: 15_000,
      });

      // 2. Tab through diagram devices to CB-F3 and select it with Space.
      await tabToElement(planner.page, plannerFrame, '[data-device-id="CB-F3"]');
      await planner.page.keyboard.press('Space');
      await expect(
        plannerFrame.locator('[data-device-id="CB-F3"]'),
      ).toHaveAttribute('aria-pressed', 'true', { timeout: 5_000 });
      await expect(plannerFrame.getByTestId('zone-selection')).toContainText('CB-F3');
      await saveBuildShot(planner.page, '13-keyboard-zone-picker-light');

      // 3. Tab to [Save work zone] and press Enter.
      await tabToElement(planner.page, plannerFrame, '[data-testid="zone-save-btn"]');
      await planner.page.keyboard.press('Enter');
      await expect(plannerFrame.getByTestId('zone-overview')).toBeVisible({
        timeout: 20_000,
      });
      await expect(plannerFrame.getByTestId('why-live-path')).toBeVisible();

      // 4. Switch to Plan tab with ArrowRight, confirm BLOCKED & cut points.
      await switchTabByKeyboard(planner.page, plannerFrame, 'plan');
      await expect(plannerFrame.getByTestId('gate-readiness')).toContainText('BLOCKED');
      await expect(plannerFrame.getByTestId('plan-cut-points')).toContainText('ATS-1');

      // 5. Switch to Locks tab with ArrowRight; Planner opens switches in safe order via keyboard.
      await switchTabByKeyboard(planner.page, plannerFrame, 'locks');
      for (const switchId of ['CB-UPS-IN', 'ATS-1', 'DS-SOLAR']) {
        await tabToElement(
          planner.page,
          plannerFrame,
          `[data-testid="open-${switchId}"]`,
        );
        await planner.page.keyboard.press('Enter');
        // Handle caution confirm row if present via keyboard.
        const confirmBtn = plannerFrame.getByTestId('confirm-open-btn');
        if (await confirmBtn.isVisible().catch(() => false)) {
          await tabToElement(
            planner.page,
            plannerFrame,
            '[data-testid="confirm-open-btn"]',
          );
          await planner.page.keyboard.press('Enter');
        }
        await expect(plannerFrame.getByTestId('locks-notice')).toHaveText(
          `${switchId} is open.`,
          { timeout: 20_000 },
        );
      }

      // 6. Planner applies personal locks on all 4 cut points via keyboard alone.
      for (const cutId of ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1']) {
        await tabToElement(
          planner.page,
          plannerFrame,
          `[data-testid="apply-${cutId}"]`,
        );
        await planner.page.keyboard.press('Space');
        await expect(plannerFrame.getByTestId('locks-notice')).toHaveText(
          `Your lock is on ${cutId}.`,
          { timeout: 20_000 },
        );
      }
      await expect(plannerFrame.getByTestId('locks-count')).toContainText('4/4 LOCKED');

      // 7. Crew opens the work order, navigates to Locks via keyboard, applies all 4 locks.
      crew = await openSession('crew');
      const crewFrame = await openPanelPage(crew.page, tempIssueKey, 'light');
      await switchTabByKeyboard(crew.page, crewFrame, 'locks');
      for (const cutId of ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1']) {
        await tabToElement(crew.page, crewFrame, `[data-testid="apply-${cutId}"]`);
        await crew.page.keyboard.press('Enter');
        await expect(crewFrame.getByTestId('locks-notice')).toHaveText(
          `Your lock is on ${cutId}.`,
          { timeout: 20_000 },
        );
      }
      await expect(crewFrame.getByTestId('missing-locks')).toContainText(
        'Every crew member has locked every cut point.',
      );

      // 8. Crew moves to Test and grounds via ArrowRight, records DEAD, and applies ground via keyboard.
      await switchTabByKeyboard(crew.page, crewFrame, 'tests');
      await tabToElement(crew.page, crewFrame, '[data-testid="record-dead"]');
      await crew.page.keyboard.press('Enter');
      await expect(crewFrame.getByTestId('tests-status')).toContainText('PROVEN DEAD', {
        timeout: 20_000,
      });

      await tabToElement(crew.page, crewFrame, '[data-testid="apply-ground-CB-F3"]');
      await crew.page.keyboard.press('Enter');
      await expect(crewFrame.getByTestId('zone-grounded')).toBeVisible({
        timeout: 20_000,
      });
      await saveBuildShot(crew.page, '14-keyboard-bay3-proven-dead-light');

      // 9. Crew navigates back to Plan tab via ArrowLeft and confirms Gate readiness: READY.
      await switchTabByKeyboard(crew.page, crewFrame, 'plan');
      await expect(crewFrame.getByTestId('gate-readiness')).toContainText('READY', {
        timeout: 15_000,
      });
      await saveBuildShot(crew.page, '15-keyboard-bay3-ready-light');

      expect(planner.errors).toEqual([]);
      expect(planner.warnings).toEqual([]);
      expect(crew.errors).toEqual([]);
      expect(crew.warnings).toEqual([]);
    } finally {
      if (plannerFrame) {
        await cleanupJobState(plannerFrame).catch(() => undefined);
      }
      if (tempIssueKey) {
        await jiraApi(
          planner.page,
          'DELETE',
          `/rest/api/3/issue/${tempIssueKey}`,
        ).catch(() => undefined);
      }
      await planner.page.close().catch(() => undefined);
      await crew?.page.close().catch(() => undefined);
      await planner.browser.close().catch(() => undefined);
      await crew?.browser.close().catch(() => undefined);
    }
  });
});
