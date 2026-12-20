import { chromium, expect, test, type Frame, type Page } from '@playwright/test';
import type { Result } from '../../src/shared/result';
import type { JobSnapshot } from '../../src/shared/types';
import { ENV_UUID, SITE_URL } from '../testEnv';

const CDP_URLS = {
  planner: process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444',
  crew: process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445',
};
const APP_UUID = 'ed9d55f0-8132-4148-8281-4c8b85ca6188';
const DEMO_PROJECT_NAME = 'Deadbus Demo';

const ZONE = 'CB-F3';
const CUT_POINTS = ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'];
const SWITCHES_TO_OPEN = ['CB-UPS-IN', 'ATS-1', 'DS-SOLAR'];
const SEED_OPEN = ['CB-MAIN', 'TIE-1'];

interface Panel {
  page: Page;
  frame: Frame;
  errors: string[];
}

interface JiraReply<T = unknown> {
  status: number;
  body: T;
}

interface JiraErrorBody {
  errorMessages?: string[];
  errors?: Record<string, string>;
}

function watchAppErrors(page: Page, errors: string[]): void {
  page.on('pageerror', (error) => errors.push(`pageerror: ${String(error)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /atlassian-dev\.net/.test(msg.location().url)) {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
}

async function jiraApi<T = unknown>(
  page: Page,
  method: 'GET' | 'POST' | 'DELETE',
  path: string,
  payload?: unknown,
): Promise<JiraReply<T>> {
  return page.evaluate(
    async ([m, p, body]) => {
      const response = await fetch(p, {
        method: m,
        headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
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

async function openPanel(account: keyof typeof CDP_URLS, issueKey: string): Promise<Panel> {
  const browser = await chromium.connectOverCDP(CDP_URLS[account], { timeout: 30_000 });
  const page = await browser.contexts()[0]!.newPage();
  const errors: string[] = [];
  watchAppErrors(page, errors);
  let frame: Frame | undefined;
  try {
    await page.goto(`${SITE_URL}/browse/${issueKey}`, { waitUntil: 'domcontentloaded' });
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

async function openProjectPage(projectKey: string): Promise<Panel> {
  const browser = await chromium.connectOverCDP(CDP_URLS.planner, { timeout: 30_000 });
  const page = await browser.contexts()[0]!.newPage();
  const errors: string[] = [];
  watchAppErrors(page, errors);
  let frame: Frame | undefined;
  try {
    await page.goto(
      `${SITE_URL}/jira/software/projects/${projectKey}/apps/${APP_UUID}/${ENV_UUID}`,
      { waitUntil: 'domcontentloaded' },
    );
    await expect(async () => {
      for (const candidate of page.frames()) {
        if (
          /atlassian-dev\.net/.test(candidate.url()) &&
          (await candidate.getByTestId('single-line-diagram').count()) > 0
        ) {
          frame = candidate;
        }
      }
      expect(frame).toBeDefined();
    }).toPass({ timeout: 60_000 });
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
          __bridge: { callBridge: (name: string, args: unknown) => Promise<unknown> };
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

async function must(
  panel: Panel,
  functionKey: string,
  payload: Record<string, unknown> = {},
): Promise<JobSnapshot> {
  const res = await call(panel, functionKey, payload);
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
  await expect(frame.getByTestId('locks-notice')).toHaveText(`Your lock is on ${deviceId}.`, {
    timeout: 20_000,
  });
}

async function removeOwnLock({ frame }: Panel, deviceId: string): Promise<void> {
  await frame.getByTestId(`remove-own-${deviceId}`).click();
  await expect(frame.getByTestId('locks-notice')).toHaveText(
    `Your lock on ${deviceId} is off.`,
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

/** Runs a cleanup step on an open Planner panel, reopening the item when that panel fails. */
async function withPlannerPanel(
  issueKey: string,
  existing: Panel | undefined,
  step: (panel: Panel) => Promise<void>,
): Promise<boolean> {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const reuse = attempt === 0 && existing !== undefined;
    const panel = reuse ? existing : await openPanel('planner', issueKey).catch(() => null);
    if (!panel) continue;
    try {
      await step(panel);
      return true;
    } catch (error) {
      console.warn(`[cleanup] ${issueKey} attempt ${attempt + 1}: ${String(error)}`);
    } finally {
      if (!reuse) await panel.page.close().catch(() => undefined);
    }
  }
  return false;
}

async function tryTransition(
  page: Page,
  issueKey: string,
  transitionName: string,
): Promise<{ status: number; message: string }> {
  const list = await jiraApi<{ transitions?: { id: string; name: string }[] }>(
    page,
    'GET',
    `/rest/api/3/issue/${issueKey}/transitions`,
  );
  expect(list.status).toBe(200);
  const target = (list.body.transitions ?? []).find(
    (item) => item.name.toLowerCase() === transitionName.toLowerCase(),
  );
  expect(target, `transition "${transitionName}" should be available`).toBeDefined();
  const reply = await jiraApi<JiraErrorBody>(
    page,
    'POST',
    `/rest/api/3/issue/${issueKey}/transitions`,
    { transition: { id: target!.id } },
  );
  const message = [
    ...(reply.body?.errorMessages ?? []),
    ...Object.values(reply.body?.errors ?? {}),
  ].join('\n');
  return { status: reply.status, message };
}

async function currentStatus(page: Page, issueKey: string): Promise<string> {
  const res = await jiraApi<{ fields?: { status?: { name?: string } } }>(
    page,
    'GET',
    `/rest/api/3/issue/${issueKey}?fields=status`,
  );
  expect(res.status).toBe(200);
  return res.body.fields?.status?.name ?? '';
}

test.describe.serial('Deadbus work gate on Deadbus Demo', () => {
  let demoKey = '';
  let issueKey = '';
  let planner: Panel;
  let crew: Panel;

  test.beforeEach(() => {
    test.setTimeout(420_000);
  });

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    const browser = await chromium.connectOverCDP(CDP_URLS.planner, { timeout: 30_000 });
    const setupPage = await browser.contexts()[0]!.newPage();
    try {
      await setupPage.goto(`${SITE_URL}/jira/projects`, { waitUntil: 'domcontentloaded' });
      const search = await jiraApi<{ values?: { id: string; key: string; name: string }[] }>(
        setupPage,
        'GET',
        `/rest/api/3/project/search?query=${encodeURIComponent(DEMO_PROJECT_NAME)}&maxResults=50`,
      );
      expect(search.status).toBe(200);
      const demoProject = (search.body.values ?? []).find(
        (project) => project.name === DEMO_PROJECT_NAME,
      );
      expect(demoProject, 'Deadbus Demo project must exist').toBeDefined();
      demoKey = demoProject!.key;

      const created = await jiraApi<{ key?: string }>(setupPage, 'POST', '/rest/api/3/issue', {
        fields: {
          project: { id: demoProject!.id },
          issuetype: { name: 'Task' },
          summary: 'Gate check: Bay 3 breaker',
        },
      });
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
    test.setTimeout(420_000);
    if (!issueKey) {
      await Promise.all([planner, crew].map((panel) => panel?.page.close().catch(() => undefined)));
      return;
    }
    // Remove every lock and ground and put the demo switches back before deleting the item:
    // deleting an item that still holds locks would leave them orphaned on the demo site and
    // break every later run. The item is kept when its cleanup could not finish.
    const cleaned = await withPlannerPanel(issueKey, planner, cleanupJobState);
    await Promise.all([planner, crew].map((panel) => panel?.page.close().catch(() => undefined)));
    const browser = await chromium.connectOverCDP(CDP_URLS.planner, { timeout: 30_000 });
    const cleanupPage = await browser.contexts()[0]!.newPage();
    try {
      await cleanupPage.goto(`${SITE_URL}/jira/projects`, { waitUntil: 'domcontentloaded' });
      if (cleaned) {
        await jiraApi(cleanupPage, 'DELETE', `/rest/api/3/issue/${issueKey}`);
      } else {
        console.warn(`[cleanup] ${issueKey} kept: its locks or grounds could not be removed.`);
      }
    } finally {
      await cleanupPage.close();
    }
  });

  test('Isolation gate refuses incomplete work, re-checks stored state on switch change, and allows Ready to work once complete', async () => {
    // 1. Set work zone CB-F3 via the panel UI.
    await planner.page.bringToFront();
    await expect(planner.frame.getByTestId('role-badge')).toHaveText('Planner');
    await planner.frame.getByTestId('choose-zone-btn').click();
    await planner.frame.locator(`[data-device-id="${ZONE}"]`).click();
    await planner.frame.getByTestId('zone-save-btn').click();
    await expect(planner.frame.getByTestId('status-banner-info')).toContainText(
      'Work zone saved',
      { timeout: 20_000 },
    );

    // Confirm Screen 10 reports BLOCKED before isolation steps.
    await planner.frame.getByTestId('tab-plan').click();
    await expect(planner.frame.getByTestId('gate-readiness')).toContainText('BLOCKED', {
      timeout: 20_000,
    });

    // 2. Move Planned -> Isolating via REST, then reload so the UI status button shows Isolating.
    const toIsolating = await tryTransition(planner.page, issueKey, 'Isolating');
    expect(toIsolating.status).toBe(204);
    expect(await currentStatus(planner.page, issueKey)).toBe('Isolating');

    // 3. Try Ready to work IN THE JIRA UI and assert the refusal toast text.
    await planner.page.reload({ waitUntil: 'domcontentloaded' });
    const statusButton = planner.page.getByTestId(
      'issue-field-status.ui.status-view.status-button.status-button',
    );
    await expect(statusButton).toContainText('Isolating', { timeout: 30_000 });
    await statusButton.click();
    await planner.page
      .getByRole('option', { name: /Ready to work/i })
      .first()
      .click();
    const toast = planner.page
      .locator('[role="alert"], [data-testid*="flag"]')
      .filter({ hasText: /cannot start yet/i })
      .first();
    await expect(toast).toBeVisible({ timeout: 30_000 });
    await expect(toast).toContainText('Gate check: Bay 3 breaker cannot start yet:');
    await expect(toast).toContainText('Open the Deadbus panel');
    expect(await currentStatus(planner.page, issueKey)).toBe('Isolating');

    // Re-acquire planner panel frame after reload.
    await planner.page.close();
    planner = await openPanel('planner', issueKey);

    // 4. Open cut points and apply personal locks with both Planner and Crew.
    await planner.page.bringToFront();
    await planner.frame.getByTestId('tab-locks').click();
    for (const deviceId of SWITCHES_TO_OPEN) {
      await planner.frame.getByTestId(`open-${deviceId}`).click();
      if (deviceId === 'DS-SOLAR') {
        const confirm = planner.frame.getByTestId('confirm-open-btn');
        await expect(confirm).toBeVisible({ timeout: 10_000 });
        await confirm.click();
      }
      await expect(planner.frame.getByTestId(`open-${deviceId}`)).toBeHidden({
        timeout: 45_000,
      });
    }
    for (const deviceId of CUT_POINTS) {
      await applyLock(planner, deviceId);
    }

    await refresh(crew);
    await expect(crew.frame.getByTestId('role-badge')).toHaveText('Crew');
    await crew.frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS) {
      await applyLock(crew, deviceId);
    }

    // Still refused before test-for-dead and grounds.
    const beforeTest = await tryTransition(planner.page, issueKey, 'Ready to work');
    expect(beforeTest.status).toBe(400);
    expect(beforeTest.message).toContain('Test for dead');
    expect(beforeTest.message).toContain('Grounds');

    // 5. Record DEAD test and apply every required ground through the panel.
    await crew.frame.getByTestId('tab-tests').click();
    await crew.frame.getByTestId('record-dead').click();
    const applyGround = crew.frame.locator('[data-testid^="apply-ground-"]');
    await expect(applyGround.first()).toBeVisible({ timeout: 20_000 });
    while ((await applyGround.count()) > 0) {
      const remaining = await applyGround.count();
      await applyGround.first().click();
      await expect(applyGround).toHaveCount(remaining - 1, { timeout: 20_000 });
    }
    await expect(crew.frame.getByTestId('zone-grounded')).toBeVisible({ timeout: 20_000 });

    // Confirm Screen 10 reports READY.
    await refresh(planner);
    await planner.frame.getByTestId('tab-plan').click();
    await expect(planner.frame.getByTestId('gate-readiness')).toContainText('READY', {
      timeout: 20_000,
    });

    // 6. Live stored-state check: the network editor refuses closing a locked cut point;
    // once locks on ATS-1 are removed, closing ATS-1 makes the gate refuse immediately,
    // and reopening + re-locking invalidates the earlier DEAD test until retested.
    const projectPage = await openProjectPage(demoKey);
    try {
      await projectPage.page.bringToFront();
      const ats = projectPage.frame.locator('[data-device-id="ATS-1"]');
      await expect(ats).toHaveAttribute('data-switch-state', 'open', { timeout: 15_000 });
      await ats.click();
      await expect(ats).toHaveAttribute('data-switch-state', 'open');
      await expect(projectPage.frame.getByTestId('status-banner-error')).toContainText(
        issueKey,
        { timeout: 15_000 },
      );

      // No lock comes off while grounds are on: the restore order takes grounds off first.
      await planner.page.bringToFront();
      await refresh(planner);
      await planner.frame.getByTestId('tab-locks').click();
      await planner.frame.getByTestId('remove-own-ATS-1').click();
      await expect(planner.frame.locator('[data-testid^="status-banner-"]')).toContainText(
        'Remove the grounds first.',
        { timeout: 20_000 },
      );

      // Take the grounds off, then unlock ATS-1 across both crew members so the switch can be toggled.
      await crew.page.bringToFront();
      await refresh(crew);
      await crew.frame.getByTestId('tab-tests').click();
      const groundsOff = crew.frame.locator('[data-testid^="remove-ground-"]');
      while ((await groundsOff.count()) > 0) {
        const remaining = await groundsOff.count();
        await groundsOff.first().click();
        await expect(groundsOff).toHaveCount(remaining - 1, { timeout: 20_000 });
      }
      await planner.page.bringToFront();
      await refresh(planner);
      await planner.frame.getByTestId('tab-locks').click();
      await removeOwnLock(planner, 'ATS-1');
      await refresh(crew);
      await crew.frame.getByTestId('tab-locks').click();
      await removeOwnLock(crew, 'ATS-1');

      await projectPage.page.bringToFront();
      await projectPage.page.reload({ waitUntil: 'domcontentloaded' });
      await expect(async () => {
        for (const candidate of projectPage.page.frames()) {
          if (
            /atlassian-dev\.net/.test(candidate.url()) &&
            (await candidate.getByTestId('single-line-diagram').count()) > 0
          ) {
            projectPage.frame = candidate;
          }
        }
        expect(
          await projectPage.frame.locator('[data-device-id="ATS-1"]').count(),
        ).toBeGreaterThan(0);
      }).toPass({ timeout: 60_000 });

      const atsReloaded = projectPage.frame.locator('[data-device-id="ATS-1"]');
      await expect(atsReloaded).toHaveAttribute('data-switch-state', 'open', {
        timeout: 15_000,
      });
      await atsReloaded.click();
      await expect(atsReloaded).toHaveAttribute('data-switch-state', 'closed');
      await expect(projectPage.frame.getByTestId('save-status')).toContainText('Saved', {
        timeout: 15_000,
      });

      const afterClose = await tryTransition(planner.page, issueKey, 'Ready to work');
      expect(afterClose.status).toBe(400);
      expect(afterClose.message).toContain('Generator G2');
      expect(afterClose.message).toContain('ATS-1');

      await atsReloaded.click();
      await expect(atsReloaded).toHaveAttribute('data-switch-state', 'open');
      await expect(projectPage.frame.getByTestId('save-status')).toContainText('Saved', {
        timeout: 15_000,
      });
      expect(projectPage.errors).toEqual([]);
    } finally {
      await projectPage.page.close();
    }

    // Re-lock ATS-1 on both accounts. Reopening leaves the earlier DEAD test outdated;
    // retest for dead before transitioning.
    await refresh(planner);
    await planner.frame.getByTestId('tab-locks').click();
    await applyLock(planner, 'ATS-1');
    await refresh(crew);
    await crew.frame.getByTestId('tab-locks').click();
    await applyLock(crew, 'ATS-1');

    const afterReopen = await tryTransition(planner.page, issueKey, 'Ready to work');
    expect(afterReopen.status).toBe(400);
    expect(afterReopen.message).toContain('Test for dead');

    // The grounds came off before the unlock, so test for dead again and ground again.
    await refresh(crew);
    await crew.frame.getByTestId('tab-tests').click();
    await crew.frame.getByTestId('record-dead').click();
    await expect(applyGround.first()).toBeVisible({ timeout: 20_000 });
    while ((await applyGround.count()) > 0) {
      const remaining = await applyGround.count();
      await applyGround.first().click();
      await expect(applyGround).toHaveCount(remaining - 1, { timeout: 20_000 });
    }
    await expect(crew.frame.getByTestId('zone-grounded')).toBeVisible({ timeout: 20_000 });

    await refresh(planner);
    await planner.frame.getByTestId('tab-plan').click();
    await expect(planner.frame.getByTestId('gate-readiness')).toContainText('READY', {
      timeout: 20_000,
    });

    // 7. Transition Isolating -> Ready to work is now allowed.
    const allowed = await tryTransition(planner.page, issueKey, 'Ready to work');
    expect(allowed.status).toBe(204);
    expect(await currentStatus(planner.page, issueKey)).toBe('Ready to work');
    expect([...planner.errors, ...crew.errors]).toEqual([]);
  });

  test('Restore gate refuses while grounds or locks remain, and allows Re-energize once all are removed', async () => {
    // Move Ready to work -> In progress -> Work complete.
    expect((await tryTransition(planner.page, issueKey, 'In progress')).status).toBe(204);
    expect((await tryTransition(planner.page, issueKey, 'Work complete')).status).toBe(204);
    expect(await currentStatus(planner.page, issueKey)).toBe('Work complete');

    // Refused with grounds and locks still on.
    const withGroundsAndLocks = await tryTransition(planner.page, issueKey, 'Re-energize');
    expect(withGroundsAndLocks.status).toBe(400);
    expect(withGroundsAndLocks.message).toContain('cannot be re-energized yet:');
    expect(withGroundsAndLocks.message).toContain('Grounds are still on');
    expect(withGroundsAndLocks.message).toContain('still has a lock on');

    // Remove all grounds in the panel UI.
    await refresh(crew);
    await crew.frame.getByTestId('tab-tests').click();
    const removeGround = crew.frame.locator('[data-testid^="remove-ground-"]');
    while ((await removeGround.count()) > 0) {
      const remaining = await removeGround.count();
      await removeGround.first().click();
      await expect(removeGround).toHaveCount(remaining - 1, { timeout: 20_000 });
    }

    // Remove all Crew locks, leaving Planner's locks on.
    await crew.frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS) {
      await removeOwnLock(crew, deviceId);
    }

    // Remove all but one Planner lock and confirm Restore gate refuses with the last lock named.
    await refresh(planner);
    await planner.frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS.slice(0, -1)) {
      await removeOwnLock(planner, deviceId);
    }
    const lastDevice = CUT_POINTS.at(-1)!;
    const withOneLock = await tryTransition(planner.page, issueKey, 'Re-energize');
    expect(withOneLock.status).toBe(400);
    expect(withOneLock.message).toContain('still has a lock on');
    expect(withOneLock.message).toContain(lastDevice);

    // Remove the final lock; Re-energize is now allowed.
    await removeOwnLock(planner, lastDevice);
    const allowed = await tryTransition(planner.page, issueKey, 'Re-energize');
    expect(allowed.status).toBe(204);
    expect(await currentStatus(planner.page, issueKey)).toBe('Re-energize');
    expect([...planner.errors, ...crew.errors]).toEqual([]);
  });
});
