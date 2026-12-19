import { expect, test, type Frame, type Page, type Route } from '@playwright/test';
import type { JobSnapshot } from '../../src/shared/types';
import { expectFrameAxeClean } from './axeHelper';
import {
  APP_UUID,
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
  setJiraTheme,
  type Theme,
} from './helpers';

const THEMES: readonly Theme[] = ['light', 'dark'];
const DEMO_PROJECT_KEY = process.env.DEADBUS_DEMO_PROJECT_KEY ?? 'DEADBUS';

const INVALID_CSV = [
  'id,type,name,normal_state',
  'UTIL-1,utility_feed,Utility Feed,closed',
  'FUSE-1,fuse,Main Fuse,closed',
  '',
  'from,to',
  'UTIL-1,BUS-Z',
].join('\n');

const VALID_CSV = [
  'id,type,name,normal_state',
  'UTIL-1,utility_feed,Utility Feed,closed',
  'CB-1,circuit_breaker,Main Breaker CB-1,closed',
  'BUS-A,bus,Main Bus A,closed',
  '',
  'from,to',
  'UTIL-1,CB-1',
  'CB-1,BUS-A',
].join('\n');

const CUT_POINTS = ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'];
const SWITCHES_TO_OPEN = ['CB-UPS-IN', 'ATS-1', 'DS-SOLAR'];

async function createTempSoftwareProject(page: Page, prefix: string): Promise<string> {
  const me = await jiraApi<{ accountId?: string }>(page, 'GET', '/rest/api/3/myself');
  expect(me.status).toBe(200);
  const key = `${prefix}${randomLetters(4)}`;
  const res = await jiraApi<{ id?: string | number }>(page, 'POST', '/rest/api/3/project', {
    key,
    name: `Deadbus A11y ${key}`,
    projectTypeKey: 'software',
    projectTemplateKey: PROJECT_TEMPLATE,
    leadAccountId: me.body.accountId,
    assigneeType: 'UNASSIGNED',
  });
  expect(res.status, `create temp project ${key}: ${JSON.stringify(res.body)}`).toBe(201);
  const projectId = String(res.body.id);

  const roles = await jiraApi<Record<string, string>>(
    page,
    'GET',
    `/rest/api/3/project/${projectId}/role`,
  );
  const adminRoleId = /\/role\/(\d+)$/.exec(roles.body.Administrators ?? '')?.[1];
  if (adminRoleId) {
    await jiraApi(page, 'POST', `/rest/api/3/project/${projectId}/role/${adminRoleId}`, {
      user: [me.body.accountId!],
    });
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
  return key;
}

async function createDeadbusIssue(page: Page, summary: string): Promise<string> {
  const res = await jiraApi<{ key?: string }>(page, 'POST', '/rest/api/3/issue', {
    fields: {
      project: { key: 'DEADBUS' },
      issuetype: { name: 'Task' },
      summary,
    },
  });
  expect(res.status, `create issue: ${JSON.stringify(res.body)}`).toBe(201);
  return res.body.key!;
}

async function refreshPanel(page: Page, frame: Frame): Promise<void> {
  await page.bringToFront();
  const btn = frame.getByTestId('refresh-btn');
  await expect(btn).toHaveText('Refresh', { timeout: 20_000 });
  await btn.click();
  await expect(btn).toHaveText('Refresh', { timeout: 20_000 });
}

test.describe.serial('Deadbus axe-core accessibility and dialog/diagram keyboard checks', () => {
  for (const theme of THEMES) {
    test(`Reset demo dialog screen 7 (Confirm, Working, Done) (${theme})`, async () => {
      test.setTimeout(180_000);
      const planner = await openSession('planner');
      // Holds the reset reply back long enough to scan the Working state.
      const holdReset = async (route: Route) => {
        if (/[^A-Za-z]resetDemo\b/.test(route.request().postData() ?? '')) {
          await new Promise((done) => setTimeout(done, 10_000));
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
        await expectFrameAxeClean(planner.page, frame, `Screen 7 Reset demo confirm (${theme})`);

        await planner.page.route('**/*graphql*', holdReset);
        await dialog.getByTestId('reset-demo-confirm').click();
        await expect(dialog).toHaveAttribute('data-step', 'working', { timeout: 5_000 });
        await expect(dialog.getByTestId('reset-demo-cancel')).toBeDisabled();
        // Escape does nothing while the reset runs.
        await planner.page.keyboard.press('Escape');
        await expect(dialog).toHaveAttribute('data-step', 'working');
        await expectFrameAxeClean(planner.page, frame, `Screen 7 Reset demo working (${theme})`);

        await expect(dialog).toHaveAttribute('data-step', 'done', { timeout: 40_000 });
        await expect(dialog.getByTestId('reset-demo-done-close')).toBeFocused();
        await expectFrameAxeClean(planner.page, frame, `Screen 7 Reset demo done (${theme})`);
        await planner.page.keyboard.press('Escape');
        await expect(dialog).toBeHidden();
        await expect(resetBtn).toBeFocused();

        expect(planner.errors).toEqual([]);
        expect(planner.warnings).toEqual([]);
      } finally {
        await planner.page.unroute('**/*graphql*', holdReset).catch(() => undefined);
        await planner.page.close().catch(() => undefined);
        await planner.browser.close().catch(() => undefined);
      }
    });

    test(`Project page screens (1, 2, 3, 4, 5, 6, 21) + diagram & dialog keyboard checks (${theme})`, async () => {
      test.setTimeout(300_000);
      const planner = await openSession('planner');
      let viewer: Awaited<ReturnType<typeof openSession>> | null = null;
      let tempProjectKey = '';

      try {
        // Screen 1: First run (Empty) on throwaway project.
        await planner.page.goto(`${SITE_URL}/jira/your-work`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(planner.page, theme);
        tempProjectKey = await createTempSoftwareProject(planner.page, 'DBAX');
        const firstRunFrame = await openProjectPage(planner.page, tempProjectKey, theme);
        await expect(firstRunFrame.getByTestId('first-run-view')).toBeVisible({
          timeout: 25_000,
        });
        await expectFrameAxeClean(
          planner.page,
          firstRunFrame,
          `Screen 1 First run (${theme})`,
        );

        // Screens 2, 3, 4, 5, 6 on PLAT (Planner).
        const editorFrame = await openProjectPage(planner.page, 'PLAT', theme);
        await expect(editorFrame.getByTestId('single-line-diagram')).toBeVisible({
          timeout: 25_000,
        });

        // Verify SVG accessible name (title + desc) and device labels.
        const svg = editorFrame.getByTestId('single-line-diagram');
        await expect(svg).toHaveAttribute('aria-labelledby', /.+/);
        expect(await svg.locator('title').first().textContent()).toContain(
          'single-line diagram',
        );
        expect(await svg.locator('desc').first().textContent()).toContain(
          'Tab between devices',
        );

        await expectFrameAxeClean(
          planner.page,
          editorFrame,
          `Screens 2-4 Network editor empty selection (${theme})`,
        );

        // Keyboard test on diagram: focus CB-CAP, press Enter -> focuses inspector; Escape -> clears.
        const cbCap = editorFrame.locator('[data-device-id="CB-CAP"]');
        await expect(cbCap).toHaveAttribute(
          'aria-label',
          /Capacitor Breaker CB-CAP, circuit breaker/,
        );
        const initialSwitchState = await cbCap.getAttribute('data-switch-state');
        await cbCap.focus();
        await expect(cbCap).toBeFocused();
        await planner.page.keyboard.press('Enter');
        await expect(editorFrame.getByTestId('inspector-name-input')).toBeFocused({
          timeout: 10_000,
        });
        // Enter must NOT have toggled the switch.
        await expect(cbCap).toHaveAttribute(
          'data-switch-state',
          initialSwitchState!,
        );
        await expectFrameAxeClean(
          planner.page,
          editorFrame,
          `Screen 4 Device inspector selected (${theme})`,
        );

        // Space on a switch toggles it for a Planner (then toggle back to restore seed state).
        await cbCap.focus();
        await expect(cbCap).toBeFocused();
        const toggledState = initialSwitchState === 'closed' ? 'open' : 'closed';
        await planner.page.keyboard.press('Space');
        await expect(cbCap).toHaveAttribute('data-switch-state', toggledState, {
          timeout: 10_000,
        });
        await expect(editorFrame.getByTestId('save-status')).toContainText('Saved', {
          timeout: 15_000,
        });
        await cbCap.focus();
        await planner.page.keyboard.press('Space');
        await expect(cbCap).toHaveAttribute(
          'data-switch-state',
          initialSwitchState!,
          { timeout: 10_000 },
        );
        await expect(editorFrame.getByTestId('save-status')).toContainText('Saved', {
          timeout: 15_000,
        });

        // Escape clears device selection.
        await cbCap.focus();
        await planner.page.keyboard.press('Escape');
        await expect(editorFrame.getByTestId('inspector-empty')).toBeVisible({
          timeout: 10_000,
        });

        // Screen 5: Legend open, focus moves to Close, Escape returns focus to Legend toggle.
        const legendBtn = editorFrame.getByTestId('legend-toggle');
        await legendBtn.focus();
        await planner.page.keyboard.press('Enter');
        await expect(editorFrame.getByTestId('energy-legend')).toBeVisible({
          timeout: 10_000,
        });
        await expect(editorFrame.getByTestId('legend-close-btn')).toBeFocused({
          timeout: 5_000,
        });
        await expectFrameAxeClean(
          planner.page,
          editorFrame,
          `Screen 5 Legend open (${theme})`,
        );
        await planner.page.keyboard.press('Escape');
        await expect(editorFrame.getByTestId('energy-legend')).toBeHidden({
          timeout: 5_000,
        });
        await expect(legendBtn).toBeFocused({ timeout: 5_000 });

        // Screen 6: CSV Import dialog (Paste, Row errors, Preview, focus trap, Escape restores focus).
        const importBtn = editorFrame.getByTestId('import-csv-btn');
        await importBtn.focus();
        await planner.page.keyboard.press('Enter');
        await expect(editorFrame.getByTestId('csv-import-dialog')).toBeVisible({
          timeout: 10_000,
        });
        await expect(editorFrame.getByTestId('csv-import-textarea')).toBeFocused({
          timeout: 5_000,
        });
        await expectFrameAxeClean(
          planner.page,
          editorFrame,
          `Screen 6 CSV Import paste (${theme})`,
        );

        // Verify Shift+Tab / Tab focus trap stays inside the CSV modal.
        for (let i = 0; i < 8; i += 1) {
          await planner.page.keyboard.press('Tab');
          const insideModal = await editorFrame.evaluate(() => {
            const doc = (
              globalThis as unknown as {
                document: {
                  querySelector: (s: string) => { contains: (n: unknown) => boolean } | null;
                  activeElement: unknown;
                };
              }
            ).document;
            const dialog = doc.querySelector('[data-testid="csv-import-dialog"]');
            return Boolean(dialog && dialog.contains(doc.activeElement));
          });
          expect(insideModal, `Tab step ${i} must remain inside CSV modal`).toBe(true);
        }

        // Row errors state.
        await editorFrame.getByTestId('csv-import-textarea').fill(INVALID_CSV);
        await editorFrame.getByTestId('csv-import-preview-btn').click();
        await expect(editorFrame.getByTestId('csv-import-errors')).toBeVisible({
          timeout: 10_000,
        });
        await expectFrameAxeClean(
          planner.page,
          editorFrame,
          `Screen 6 CSV Import row errors (${theme})`,
        );

        // Preview state (never click Import network on PLAT!).
        await editorFrame.getByTestId('csv-import-textarea').fill(VALID_CSV);
        await editorFrame.getByTestId('csv-import-preview-btn').click();
        await expect(editorFrame.getByTestId('csv-import-preview-svg')).toBeVisible({
          timeout: 10_000,
        });
        await expectFrameAxeClean(
          planner.page,
          editorFrame,
          `Screen 6 CSV Import preview (${theme})`,
        );

        // Escape closes modal and restores focus to [Import CSV].
        await planner.page.keyboard.press('Escape');
        await expect(editorFrame.getByTestId('csv-import-dialog')).toBeHidden({
          timeout: 5_000,
        });
        await expect(importBtn).toBeFocused({ timeout: 5_000 });

        // Screen 2 read-only & Screen 21 No permission on DBVIEW (Viewer).
        viewer = await openSession('crew');
        const viewerFrame = await openProjectPage(viewer.page, 'DBVIEW', theme);
        await expect(viewerFrame.getByTestId('role-badge')).toContainText(
          'Viewer: read-only',
          { timeout: 20_000 },
        );
        await expectFrameAxeClean(
          viewer.page,
          viewerFrame,
          `Screen 2 Read-only Viewer (${theme})`,
        );

        // Trigger FORBIDDEN banner on DBVIEW by attempting a switch toggle.
        await viewerFrame.locator('[data-device-id="CB-CAP"]').click();
        await expect(viewerFrame.getByTestId('status-banner-forbidden')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          viewer.page,
          viewerFrame,
          `Screen 21 No permission banner (${theme})`,
        );

        expect(planner.errors).toEqual([]);
        expect(planner.warnings).toEqual([]);
        expect(viewer.errors).toEqual([]);
        expect(viewer.warnings).toEqual([]);
      } finally {
        if (tempProjectKey) {
          await jiraApi(
            planner.page,
            'DELETE',
            `/rest/api/3/project/${tempProjectKey}?enableUndo=false`,
          ).catch(() => undefined);
        }
        await planner.page.close().catch(() => undefined);
        await viewer?.page.close().catch(() => undefined);
        await planner.browser.close().catch(() => undefined);
        await viewer?.browser.close().catch(() => undefined);
      }
    });

    test(`Work order panel screens (8, 9, 10, 11, 12, 13, 14, 17, 18, 20) (${theme})`, async () => {
      test.setTimeout(480_000);
      const planner = await openSession('planner');
      let crew: Awaited<ReturnType<typeof openSession>> | null = null;
      let tempIssueKey = '';
      let panelFrame: Frame | null = null;

      try {
        // Screen 8 (Empty) + Screen 14 (Empty) on PLAT-33557.
        const emptyPanel = await openPanelPage(planner.page, 'PLAT-33557', theme);
        await expect(emptyPanel.getByTestId('no-zone-state')).toBeVisible({
          timeout: 25_000,
        });
        await expectFrameAxeClean(
          planner.page,
          emptyPanel,
          `Screen 8 Issue panel no zone (${theme})`,
        );
        await emptyPanel.getByTestId('tab-log').click();
        await expect(emptyPanel.getByTestId('no-events-state')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          emptyPanel,
          `Screen 14 Event log empty (${theme})`,
        );

        // Temp DEADBUS work order for Screens 9-14, 17-18, 20.
        tempIssueKey = await createDeadbusIssue(
          planner.page,
          `A11y axe panel check (${theme})`,
        );
        panelFrame = await openPanelPage(planner.page, tempIssueKey, theme, true);
        await restoreDemoSwitches(panelFrame);
        await refreshPanel(planner.page, panelFrame);

        // Screen 9: Zone picker.
        await panelFrame.getByTestId('choose-zone-btn').click();
        await expect(panelFrame.getByTestId('zone-picker')).toBeVisible({
          timeout: 15_000,
        });
        await panelFrame.locator('[data-device-id="CB-F3"]').click();
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 9 Zone picker (${theme})`,
        );
        await panelFrame.getByTestId('zone-save-btn').click();
        await expect(panelFrame.getByTestId('zone-overview')).toBeVisible({
          timeout: 20_000,
        });

        // Screen 11: Why is it live? (Live path).
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 11 Why is it live - live path (${theme})`,
        );

        // Screen 10: Plan view (Live / Blocked).
        await panelFrame.getByTestId('tab-plan').click();
        await expect(panelFrame.getByTestId('plan-view')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 10 Plan view live (${theme})`,
        );

        // Screen 12: Locks (Not locked).
        await panelFrame.getByTestId('tab-locks').click();
        await expect(panelFrame.getByTestId('locks-tab')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 12 Locks not locked (${theme})`,
        );

        // Open switches & apply Planner + Crew locks via bridge for speed, then verify Screen 13 & 20.
        const initialSnap = await mustBridge<JobSnapshot>(panelFrame, 'getJob');
        for (const switchId of SWITCHES_TO_OPEN) {
          const dev = initialSnap.devices.find((d) => d.id === switchId)!;
          await mustBridge(panelFrame, 'toggleDevice', {
            deviceId: switchId,
            nextState: 'open',
            version: dev.version,
          });
        }
        let snap = await mustBridge<JobSnapshot>(panelFrame, 'getJob');
        for (const cp of CUT_POINTS) {
          snap = await mustBridge<JobSnapshot>(panelFrame, 'applyLock', {
            deviceId: cp,
            version: snap.job!.version,
          });
        }

        // Crew applies 1 lock so Planner can open Screen 13 Supervisor removal dialog.
        crew = await openSession('crew');
        const crewFrame = await openPanelPage(crew.page, tempIssueKey, theme);
        let crewSnap = await mustBridge<JobSnapshot>(crewFrame, 'getJob');
        crewSnap = await mustBridge<JobSnapshot>(crewFrame, 'applyLock', {
          deviceId: 'TIE-1',
          version: crewSnap.job!.version,
        });

        await refreshPanel(planner.page, panelFrame);
        await panelFrame.getByTestId('tab-locks').click();
        await expect(panelFrame.getByTestId('remove-other-lock')).toBeVisible({
          timeout: 15_000,
        });
        await panelFrame.getByTestId('remove-other-lock').click();
        await expect(panelFrame.getByTestId('remove-lock-dialog')).toBeVisible({
          timeout: 10_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 13 Supervisor removal dialog (${theme})`,
        );
        // Escape closes Screen 13 cleanly.
        await planner.page.keyboard.press('Escape');
        await expect(panelFrame.getByTestId('remove-lock-dialog')).toBeHidden({
          timeout: 5_000,
        });

        // Crew applies remaining 3 locks so job can be tested dead & grounded.
        for (const cp of ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR']) {
          crewSnap = await mustBridge<JobSnapshot>(crewFrame, 'applyLock', {
            deviceId: cp,
            version: crewSnap.job!.version,
          });
        }

        // Record DEAD test & apply ground.
        crewSnap = await mustBridge<JobSnapshot>(crewFrame, 'recordTest', {
          location: 'CB-F3',
          result: 'dead',
          version: crewSnap.job!.version,
        });
        crewSnap = await mustBridge<JobSnapshot>(crewFrame, 'applyGround', {
          location: 'CB-F3',
          version: crewSnap.job!.version,
        });

        await refreshPanel(planner.page, panelFrame);
        // Screen 11: No path (proven dead).
        await panelFrame.getByTestId('tab-overview').click();
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 11 Why is it live - no path (${theme})`,
        );

        // Screen 10: Plan view (Ready).
        await panelFrame.getByTestId('tab-plan').click();
        await expect(panelFrame.getByTestId('gate-readiness')).toContainText('READY', {
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 10 Plan view ready (${theme})`,
        );

        // Screen 12: Test and grounds (Proven dead + grounded).
        await panelFrame.getByTestId('tab-tests').click();
        await expect(panelFrame.getByTestId('zone-grounded')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 12 Test and grounds proven dead (${theme})`,
        );

        // Screen 14: Event log (List).
        await panelFrame.getByTestId('tab-log').click();
        await expect(panelFrame.getByTestId('log-list')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 14 Event log list (${theme})`,
        );

        // Screen 17: Clearance sheet tab.
        await panelFrame.getByTestId('tab-sheet').click();
        await expect(panelFrame.getByTestId('open-printable-view-btn')).toBeVisible({
          timeout: 20_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 17 Clearance sheet tab (${theme})`,
        );

        // Screen 18: Printable sheet view + Escape focus restoration.
        await panelFrame.getByTestId('open-printable-view-btn').click();
        await expect(panelFrame.getByTestId('printable-sheet')).toBeVisible({
          timeout: 15_000,
        });
        await expect(panelFrame.getByTestId('printable-section-energy')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 18 Printable sheet view (${theme})`,
        );
        await planner.page.keyboard.press('Escape');
        await expect(panelFrame.getByTestId('printable-sheet')).toBeHidden({
          timeout: 5_000,
        });
        await expect(
          panelFrame
            .getByTestId('open-printable-view-btn')
            .or(panelFrame.getByTestId('tab-sheet')),
        ).toBeFocused({
          timeout: 5_000,
        });

        // Screen 20: Save conflict banner (bump version via Crew, then Planner acts with stale version).
        await panelFrame.getByTestId('tab-tests').click();
        await expect(panelFrame.getByTestId('remove-ground-CB-F3')).toBeVisible({
          timeout: 15_000,
        });
        // Crew removes ground behind Planner's back so Planner's button uses stale version.
        const latestCrew = await mustBridge<JobSnapshot>(crewFrame, 'getJob');
        const activeGround = latestCrew.grounds.find((g) => g.removedAt === null);
        if (activeGround) {
          await callBridge(crewFrame, 'removeGround', {
            groundId: activeGround.id,
            version: latestCrew.job!.version,
          });
        }
        await panelFrame.getByTestId('remove-ground-CB-F3').click();
        await expect(panelFrame.getByTestId('status-banner-conflict')).toBeVisible({
          timeout: 15_000,
        });
        await expectFrameAxeClean(
          planner.page,
          panelFrame,
          `Screen 20 Save conflict banner (${theme})`,
        );

        expect(planner.errors).toEqual([]);
        expect(planner.warnings).toEqual([]);
        expect(crew.errors).toEqual([]);
        expect(crew.warnings).toEqual([]);
      } finally {
        if (panelFrame) {
          await cleanupJobState(panelFrame).catch(() => undefined);
        }
        if (tempIssueKey) {
          await jiraApi(planner.page, 'DELETE', `/rest/api/3/issue/${tempIssueKey}`).catch(
            () => undefined,
          );
        }
        await planner.page.close().catch(() => undefined);
        await crew?.page.close().catch(() => undefined);
        await planner.browser.close().catch(() => undefined);
        await crew?.browser.close().catch(() => undefined);
      }
    });

    test(`Validator config screens (15 New/Saved, 21 Not configured) (${theme})`, async () => {
      test.setTimeout(240_000);
      const planner = await openSession('planner');
      let tempWorkflowId = '';

      try {
        await planner.page.goto(`${SITE_URL}/jira/settings/issues/workflows`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(planner.page, theme);

        const searchInput = planner.page
          .locator('input[placeholder*="Search" i], input[aria-label*="Search" i]')
          .first();
        await expect(searchInput).toBeVisible({ timeout: 30_000 });
        await searchInput.fill('Deadbus work order');
        await planner.page.waitForTimeout(1_500);

        const row = planner.page.locator('tr').filter({ hasText: 'Deadbus work order' }).first();
        await expect(row).toBeVisible({ timeout: 20_000 });
        await row.getByRole('button').last().click();
        await planner.page
          .locator('[role="menuitem"]:visible, button:visible, a:visible')
          .filter({ hasText: /^Edit$/i })
          .first()
          .click();
        await expect(
          planner.page.getByRole('button', { name: /Add Rule/i }),
        ).toBeVisible({ timeout: 40_000 });

        const transitionLabel = planner.page.locator('text="Ready to work"').first();
        await expect(transitionLabel).toBeVisible({ timeout: 25_000 });
        await transitionLabel.click();
        await planner.page.waitForTimeout(1_000);

        // Open Edit rule on existing validator -> Screen 15 Saved.
        const validateAccordion = planner.page
          .locator('button:visible')
          .filter({ hasText: /Validate details/i })
          .first();
        await expect(validateAccordion).toBeVisible({ timeout: 15_000 });
        await validateAccordion.click();

        await planner.page
          .getByRole('button', { name: 'Rule - more actions' })
          .first()
          .click();
        await planner.page
          .locator('[role="menuitem"]:visible, button:visible')
          .filter({ hasText: /^Edit rule$/i })
          .first()
          .click();
        await planner.page
          .locator('[role="dialog"]:visible')
          .last()
          .getByRole('tab', { name: 'Edit', exact: true })
          .click();

        const savedConfigFrame = await findAppFrame(
          planner.page,
          async (candidate) =>
            (await candidate.getByTestId('gate-config-form').count()) > 0,
          30_000,
        );
        await ensureFrameTheme(planner.page, savedConfigFrame, theme);
        await expectFrameAxeClean(
          planner.page,
          savedConfigFrame,
          `Screen 15 Validator config saved (${theme})`,
        );
        await planner.page.getByRole('button', { name: /^Cancel$/i }).last().click();
        await planner.page.waitForTimeout(500);

        // Screen 15 New.
        await planner.page
          .getByRole('button', { name: /Add validate details rule/i })
          .first()
          .click();
        const ruleDialog = planner.page.locator('[role="dialog"]:visible').last();
        const ruleSearch = ruleDialog
          .locator('input[placeholder*="Search" i]:visible, input[aria-label*="Search" i]:visible')
          .first();
        if (await ruleSearch.isVisible().catch(() => false)) {
          await ruleSearch.fill('Deadbus');
          await planner.page.waitForTimeout(500);
        }
        await ruleDialog.getByText('Deadbus work gate', { exact: true }).first().click();
        await ruleDialog.getByRole('button', { name: /^Select$/i }).first().click();

        const newConfigFrame = await findAppFrame(
          planner.page,
          async (candidate) =>
            (await candidate.getByTestId('gate-config-form').count()) > 0,
          30_000,
        );
        await ensureFrameTheme(planner.page, newConfigFrame, theme);
        await expectFrameAxeClean(
          planner.page,
          newConfigFrame,
          `Screen 15 Validator config new (${theme})`,
        );
        await planner.page.getByRole('button', { name: /^Cancel$/i }).last().click();

        // Screen 21 Not configured on throwaway workflow.
        const statusesRes = await jiraApi<{
          values?: { id: string; name: string; statusCategory?: string }[];
        }>(planner.page, 'GET', '/rest/api/3/statuses/search?maxResults=50');
        const statuses = statusesRes.body.values ?? [];
        const todo = statuses.find((s) => s.statusCategory === 'TODO') ?? statuses[0]!;
        const done =
          statuses.find((s) => s.statusCategory === 'DONE' && s.id !== todo.id) ??
          statuses[1]!;

        const wfName = `Deadbus A11y Unconf ${randomLetters(4)}`;
        const createWf = await jiraApi<{ workflows?: { id: string }[] }>(
          planner.page,
          'POST',
          '/rest/api/3/workflows/create',
          {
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
                description: 'Temporary workflow for a11y unconfigured gate check.',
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
          },
        );
        expect(createWf.status).toBe(200);
        tempWorkflowId = createWf.body.workflows?.[0]?.id ?? '';

        await planner.page.goto(
          `${SITE_URL}/jira/settings/issues/workflows/${encodeURIComponent(tempWorkflowId)}`,
          { waitUntil: 'domcontentloaded' },
        );
        await setJiraTheme(planner.page, theme);
        await expect(
          planner.page.getByRole('button', { name: /Add Rule/i }),
        ).toBeVisible({ timeout: 40_000 });
        await planner.page.locator('text="Check unconfigured"').first().click();
        await planner.page.waitForTimeout(800);
        await planner.page
          .locator('button:visible')
          .filter({ hasText: /Validate details/i })
          .first()
          .click();
        await planner.page
          .getByRole('button', { name: /Preview Deadbus work gate/i })
          .or(
            planner.page
              .locator('button:visible')
              .filter({ hasText: /Deadbus work gate/i }),
          )
          .first()
          .click();

        const unconfFrame = await findAppFrame(
          planner.page,
          async (candidate) =>
            (await candidate.getByTestId('gate-config-not-configured').count()) > 0,
          30_000,
        );
        await ensureFrameTheme(planner.page, unconfFrame, theme);
        await expectFrameAxeClean(
          planner.page,
          unconfFrame,
          `Screen 21 Not configured validator (${theme})`,
        );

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
        await planner.page.close().catch(() => undefined);
        await planner.browser.close().catch(() => undefined);
      }
    });
  }

  test.afterAll(async () => {
    for (const account of ['planner', 'crew'] as const) {
      const session = await openSession(account);
      try {
        await session.page.goto(`${SITE_URL}/jira/your-work`, {
          waitUntil: 'domcontentloaded',
        });
        await setJiraTheme(session.page, 'light');
      } finally {
        await session.page.close().catch(() => undefined);
        await session.browser.close().catch(() => undefined);
      }
    }
  });
});
