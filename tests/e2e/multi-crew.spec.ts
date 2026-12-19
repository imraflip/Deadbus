import { chromium, expect, test, type Frame, type Page } from '@playwright/test';
import type { Result } from '../../src/shared/result';
import type { JobSnapshot } from '../../src/shared/types';

const CDP_URLS = {
  planner: process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444',
  crew: process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445',
};
const SITE_URL =
  process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
const APP_UUID = 'ed9d55f0-8132-4148-8281-4c8b85ca6188';
const ENV_UUID = '7467a4da-212e-42cd-96b9-200afb3d8df3';
const DEMO_PROJECT_NAME = 'Deadbus Demo';

const ZONE_A = 'CB-F3';
const CUT_POINTS_A = ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'];
const ZONE_B = 'UPS-1';
const CUT_POINTS_B = ['CB-UPS-IN', 'CB-UPS-OUT'];
const SHARED_SWITCH = 'CB-UPS-IN';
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

async function openProjectPage(projectKey: string): Promise<Panel> {
  const browser = await chromium.connectOverCDP(CDP_URLS.planner, {
    timeout: 30_000,
  });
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

async function removeOwnLock({ frame }: Panel, deviceId: string): Promise<void> {
  await frame.getByTestId(`remove-own-${deviceId}`).click();
  await expect(frame.getByTestId('locks-notice')).toHaveText(
    `Your lock on ${deviceId} is off.`,
    { timeout: 20_000 },
  );
}

async function clearJobLocksAndGrounds(planner: Panel): Promise<void> {
  let state = await must(planner, 'getJob');
  const version = () => state.job!.version;
  if (!state.job) return;
  for (const ground of state.grounds.filter((item) => item.removedAt === null)) {
    state = await must(planner, 'removeGround', {
      groundId: ground.id,
      version: version(),
    });
  }
  for (const lock of state.locks.filter((item) => item.removedAt === null)) {
    state = await must(planner, 'removeLock', {
      lockId: lock.id,
      reason: 'Automated multi-crew test cleanup.',
      version: version(),
    });
  }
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

test.describe.serial('Two crews on two overlapping jobs (shared locks, partial restore and conflicts)', () => {
  let demoKey = '';
  let issueA = '';
  let issueB = '';
  let plannerA: Panel;
  let plannerB: Panel;
  let crewB: Panel;

  test.beforeEach(() => {
    test.setTimeout(420_000);
  });

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    const suffix = Date.now().toString(36).slice(-5);
    const browser = await chromium.connectOverCDP(CDP_URLS.planner, {
      timeout: 30_000,
    });
    const setupPage = await browser.contexts()[0]!.newPage();
    try {
      await setupPage.goto(`${SITE_URL}/jira/projects`, {
        waitUntil: 'domcontentloaded',
      });
      const search = await jiraApi<{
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
      demoKey = demoProject!.key;

      const createA = await jiraApi<{ key?: string }>(
        setupPage,
        'POST',
        '/rest/api/3/issue',
        {
          fields: {
            project: { id: demoProject!.id },
            issuetype: { name: 'Task' },
            summary: `Multi-crew Job A Bay 3 ${suffix}`,
          },
        },
      );
      expect(createA.status).toBe(201);
      issueA = createA.body.key!;

      const createB = await jiraApi<{ key?: string }>(
        setupPage,
        'POST',
        '/rest/api/3/issue',
        {
          fields: {
            project: { id: demoProject!.id },
            issuetype: { name: 'Task' },
            summary: `Multi-crew Job B UPS ${suffix}`,
          },
        },
      );
      expect(createB.status).toBe(201);
      issueB = createB.body.key!;
    } finally {
      await setupPage.close();
    }

    [plannerA, plannerB, crewB] = await Promise.all([
      openPanel('planner', issueA),
      openPanel('planner', issueB),
      openPanel('crew', issueB),
    ]);
    await restoreDemoSwitches(plannerA);
  });

  test.afterAll(async () => {
    test.setTimeout(420_000);
    // Remove every lock and ground and put the demo switches back before deleting the items:
    // deleting an item that still holds locks would leave them orphaned on the demo site and
    // break every later run. An item is kept when its cleanup could not finish.
    const cleaned = new Set<string>();
    for (const [key, existing] of [
      [issueA, plannerA],
      [issueB, plannerB],
    ] as const) {
      if (!key) continue;
      if (await withPlannerPanel(key, existing, clearJobLocksAndGrounds)) {
        cleaned.add(key);
      }
    }
    if (issueA) {
      await withPlannerPanel(issueA, plannerA, restoreDemoSwitches);
    }
    await Promise.all(
      [plannerA, plannerB, crewB].map((panel) =>
        panel?.page.close().catch(() => undefined),
      ),
    );
    const browser = await chromium.connectOverCDP(CDP_URLS.planner, {
      timeout: 30_000,
    });
    const cleanupPage = await browser.contexts()[0]!.newPage();
    try {
      await cleanupPage.goto(`${SITE_URL}/jira/projects`, {
        waitUntil: 'domcontentloaded',
      });
      for (const key of [issueA, issueB]) {
        if (!key) continue;
        if (cleaned.has(key)) {
          await jiraApi(cleanupPage, 'DELETE', `/rest/api/3/issue/${key}`);
        } else {
          console.warn(`[cleanup] ${key} kept: its locks or grounds could not be removed.`);
        }
      }
    } finally {
      await cleanupPage.close();
    }
  });

  test('shared lock stays LOCKED across jobs, editor refuses close/delete, partial restore protects Job B, and stale write triggers Screen 20', async () => {
    // 1. Job A (CB-F3) sets its zone while CB-UPS-IN is still closed so Job A's
    //    switching & restore orders include CB-UPS-IN (alongside ATS-1 and DS-SOLAR).
    await plannerA.page.bringToFront();
    await expect(plannerA.frame.getByTestId('role-badge')).toHaveText('Planner');
    await plannerA.frame.getByTestId('choose-zone-btn').click();
    await plannerA.frame.locator(`[data-device-id="${ZONE_A}"]`).click();
    await plannerA.frame.getByTestId('zone-save-btn').click();
    await expect(plannerA.frame.getByTestId('status-banner-info')).toContainText(
      'Work zone saved',
      { timeout: 30_000 },
    );

    // 2. Job B (UPS-1): Planner sets zone, opens cut points, Crew locks CB-UPS-IN & CB-UPS-OUT.
    await plannerB.page.bringToFront();
    await expect(plannerB.frame.getByTestId('role-badge')).toHaveText('Planner');
    await plannerB.frame.getByTestId('choose-zone-btn').click();
    await plannerB.frame.locator(`[data-device-id="${ZONE_B}"]`).click();
    await plannerB.frame.getByTestId('zone-save-btn').click();
    await expect(plannerB.frame.getByTestId('status-banner-info')).toContainText(
      'Work zone saved',
      { timeout: 30_000 },
    );

    expect((await tryTransition(plannerB.page, issueB, 'Isolating')).status).toBe(204);

    await plannerB.frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS_B) {
      await plannerB.frame.getByTestId(`open-${deviceId}`).click();
      await expect(plannerB.frame.getByTestId(`open-${deviceId}`)).toBeHidden({
        timeout: 45_000,
      });
    }

    await refresh(crewB);
    await expect(crewB.frame.getByTestId('role-badge')).toHaveText('Crew');
    await crewB.frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS_B) {
      await applyLock(crewB, deviceId);
    }

    // Read the Crew display name from the snapshot for exact UI checks.
    const crewSnap = await must(crewB, 'getJob');
    const crewName = crewSnap.people[crewSnap.accountId] ?? 'Quake Quake';

    // 3. Refresh Job A: shared cut point CB-UPS-IN is now LOCKED by Job B (read-only on Job A).
    await refresh(plannerA);
    await plannerA.frame.getByTestId('tab-locks').click();
    const otherJobLocks = plannerA.frame.getByTestId('other-job-locks');
    await expect(otherJobLocks).toBeVisible({ timeout: 20_000 });
    await expect(otherJobLocks).toContainText(SHARED_SWITCH);
    await expect(otherJobLocks).toContainText(issueB);
    await expect(otherJobLocks).toContainText(crewName);
    await expect(otherJobLocks.locator('button')).toHaveCount(0);

    // Planner completes Job A isolation: open ATS-1 & DS-SOLAR, lock all 4 cut points, test & ground.
    for (const deviceId of ['ATS-1', 'DS-SOLAR']) {
      await plannerA.frame.getByTestId(`open-${deviceId}`).click();
      if (deviceId === 'DS-SOLAR') {
        const confirm = plannerA.frame.getByTestId('confirm-open-btn');
        await expect(confirm).toBeVisible({ timeout: 10_000 });
        await confirm.click();
      }
      await expect(plannerA.frame.getByTestId(`open-${deviceId}`)).toBeHidden({
        timeout: 45_000,
      });
    }
    for (const deviceId of CUT_POINTS_A) {
      await applyLock(plannerA, deviceId);
    }

    await plannerA.frame.getByTestId('tab-tests').click();
    await plannerA.frame.getByTestId('record-dead').click();
    const applyGround = plannerA.frame.locator('[data-testid^="apply-ground-"]');
    await expect(applyGround.first()).toBeVisible({ timeout: 20_000 });
    while ((await applyGround.count()) > 0) {
      const remaining = await applyGround.count();
      await applyGround.first().click();
      await expect(applyGround).toHaveCount(remaining - 1, { timeout: 20_000 });
    }
    await expect(plannerA.frame.getByTestId('zone-grounded')).toBeVisible({
      timeout: 20_000,
    });

    // Advance Job A through the workflow to Work complete.
    expect((await tryTransition(plannerA.page, issueA, 'Isolating')).status).toBe(204);
    expect((await tryTransition(plannerA.page, issueA, 'Ready to work')).status).toBe(204);
    expect((await tryTransition(plannerA.page, issueA, 'In progress')).status).toBe(204);
    expect((await tryTransition(plannerA.page, issueA, 'Work complete')).status).toBe(204);

    // 3. Network editor refuses to close or delete locked CB-UPS-IN, naming job key and person.
    const projectPage = await openProjectPage(demoKey);
    try {
      await projectPage.page.bringToFront();
      const sharedNode = projectPage.frame.locator(
        `[data-device-id="${SHARED_SWITCH}"]`,
      );
      await expect(sharedNode).toHaveAttribute('data-switch-state', 'open', {
        timeout: 20_000,
      });
      await sharedNode.click();

      const inspectorLocks = projectPage.frame.getByTestId('inspector-locks-list');
      await expect(inspectorLocks).toBeVisible({ timeout: 15_000 });
      await expect(inspectorLocks).toContainText(issueB);
      await expect(inspectorLocks).toContainText(crewName);

      // Refuse Close switch.
      await projectPage.frame.getByTestId('inspector-toggle-btn').click();
      const closeError = projectPage.frame.getByTestId('status-banner-error');
      await expect(closeError).toBeVisible({ timeout: 15_000 });
      await expect(closeError).toContainText(issueB);
      await expect(closeError).toContainText(crewName);
      await expect(sharedNode).toHaveAttribute('data-switch-state', 'open');

      // Refuse Delete device.
      await projectPage.frame.getByTestId('inspector-delete-btn').click();
      const deleteError = projectPage.frame.getByTestId('status-banner-error');
      await expect(deleteError).toBeVisible({ timeout: 15_000 });
      await expect(deleteError).toContainText(issueB);
      await expect(deleteError).toContainText(crewName);
      await expect(sharedNode).toBeVisible();
      expect(projectPage.errors).toEqual([]);
    } finally {
      await projectPage.page.close();
    }

    // 4. Job A removes its ground and ALL of its own locks.
    await plannerA.page.bringToFront();
    await plannerA.frame.getByTestId('tab-tests').click();
    const removeGround = plannerA.frame.locator('[data-testid^="remove-ground-"]');
    while ((await removeGround.count()) > 0) {
      const remaining = await removeGround.count();
      await removeGround.first().click();
      await expect(removeGround).toHaveCount(remaining - 1, { timeout: 20_000 });
    }
    await plannerA.frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS_A) {
      await removeOwnLock(plannerA, deviceId);
    }

    // CB-UPS-IN MUST stay LOCKED because Job B still holds Crew's lock on it; read-only on Job A.
    await expect(
      plannerA.frame.getByTestId(`lock-row-${SHARED_SWITCH}`),
    ).toContainText('LOCKED');
    await expect(
      plannerA.frame.getByTestId(`other-lock-${SHARED_SWITCH}`),
    ).toContainText(issueB);
    await expect(
      plannerA.frame.getByTestId('other-job-locks'),
    ).toContainText(crewName);
    await expect(
      plannerA.frame.getByTestId('other-job-locks').locator('button'),
    ).toHaveCount(0);

    // 5. Partial restore in Job A's Plan view and Printable Clearance Sheet holds CB-UPS-IN open.
    const expectedHoldText = `Leave ${SHARED_SWITCH} open: ${issueB} still needs it`;
    await plannerA.frame.getByTestId('tab-plan').click();
    const restoreOrder = plannerA.frame.getByTestId('restore-order');
    await expect(restoreOrder).toContainText(expectedHoldText, { timeout: 20_000 });
    await expect(restoreOrder).toContainText('Hold open');
    await expect(restoreOrder).toContainText('Close Transfer Switch ATS-1');

    await plannerA.frame.getByTestId('tab-sheet').click();
    await plannerA.frame.getByTestId('open-printable-view-btn').click();
    await expect(
      plannerA.frame.getByTestId('printable-section-restore'),
    ).toContainText(expectedHoldText, { timeout: 20_000 });
    await plannerA.frame.getByTestId('printable-close-btn').click();

    // Restore gate ALLOWS Job A -> Re-energize even while Job B still holds CB-UPS-IN locked.
    const reenergize = await tryTransition(plannerA.page, issueA, 'Re-energize');
    expect(reenergize.status).toBe(204);
    expect(await currentStatus(plannerA.page, issueA)).toBe('Re-energize');

    // 6. Save conflict banner (Screen 20) on concurrent crew write to Job B.
    await refresh(plannerB);
    await plannerB.frame.getByTestId('tab-locks').click();

    // Crew removes CB-UPS-OUT lock, advancing Job B's version on the server.
    await refresh(crewB);
    await crewB.frame.getByTestId('tab-locks').click();
    await removeOwnLock(crewB, 'CB-UPS-OUT');

    // Planner B still holds the stale version and tries to join the crew -> Screen 20 conflict.
    await plannerB.page.bringToFront();
    await plannerB.frame.getByTestId('join-crew-btn').click();
    const conflictBanner = plannerB.frame.getByTestId('status-banner-conflict');
    await expect(conflictBanner).toBeVisible({ timeout: 20_000 });
    await expect(conflictBanner).toContainText('Save conflict');
    await expect(conflictBanner).toContainText(
      'Someone else saved this a moment ago. Reload to see their changes.',
    );

    // Clicking Reload refreshes Job B cleanly and clears the banner.
    await plannerB.frame.getByTestId('banner-reload-btn').click();
    await expect(conflictBanner).toBeHidden({ timeout: 20_000 });

    expect([...plannerA.errors, ...plannerB.errors, ...crewB.errors]).toEqual([]);
  });
});
