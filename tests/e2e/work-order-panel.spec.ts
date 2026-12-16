import { chromium, expect, test, type Frame, type Page } from '@playwright/test';
import type { Result } from '../../src/shared/result';
import type { JobEventLog, JobSnapshot } from '../../src/shared/types';

const CDP_URLS = {
  planner: process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444',
  crew: process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445',
};
const SITE_URL = process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
/** A work item with the panel on it. The crew account has Edit issues here. */
const ISSUE_KEY = process.env.DEADBUS_PANEL_ISSUE ?? 'PLAT-33556';
/** A work item with the panel on it and no work zone. */
const EMPTY_ISSUE_KEY = process.env.DEADBUS_EMPTY_ISSUE ?? 'PLAT-33557';
/** A work item in a project where the crew account can only browse. */
const VIEWER_ISSUE_KEY = process.env.DEADBUS_VIEWER_ISSUE ?? 'DBVIEW-1';

const ZONE = 'CB-F3';
const CUT_POINTS = ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1'];
/** Switches the seeded network leaves open. Everything else is closed. */
const SEED_OPEN = ['CB-MAIN', 'TIE-1'];
const REASON = 'Shift ended, confirmed clear by phone.';
const WRITES = [
  'setZone',
  'joinCrew',
  'leaveCrew',
  'applyLock',
  'removeLock',
  'recordTest',
  'applyGround',
  'removeGround',
  'toggleDevice',
  'saveSite',
  'setupDemo',
  'createBlankSite',
  'generateClearanceSheet',
];

interface Panel {
  page: Page;
  frame: Frame;
  errors: string[];
}

async function openPanel(account: keyof typeof CDP_URLS, issueKey: string): Promise<Panel> {
  const browser = await chromium.connectOverCDP(CDP_URLS[account], { timeout: 30_000 });
  const page = await browser.contexts()[0]!.newPage();
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(`pageerror: ${String(error)}`));
  page.on('console', (msg) => {
    if (msg.type() === 'error' && /atlassian-dev\.net/.test(msg.location().url)) {
      errors.push(`console.error: ${msg.text()}`);
    }
  });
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

/** Calls a resolver from inside the panel, as the signed-in account, without the UI. */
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

/** Takes everything off the work order and puts the switches back as seeded. */
async function restoreDemo(planner: Panel, crew: Panel): Promise<void> {
  let state = await must(planner, 'getJob');
  const version = () => state.job!.version;
  for (const ground of state.grounds.filter((item) => item.removedAt === null)) {
    state = await must(planner, 'removeGround', { groundId: ground.id, version: version() });
  }
  for (const lock of state.locks.filter((item) => item.removedAt === null)) {
    state = await must(planner, 'removeLock', {
      lockId: lock.id,
      reason: 'Automated check clean-up.',
      version: version(),
    });
  }
  for (const panel of [planner, crew]) {
    const { accountId, job } = await must(panel, 'getJob');
    if (job!.crew.some((member) => member.accountId === accountId)) {
      await must(panel, 'leaveCrew', { version: job!.version });
    }
  }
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
  state = await must(planner, 'getJob');
  if (state.job!.zone?.deviceIds.join() !== ZONE) {
    state = await must(planner, 'setZone', { deviceIds: [ZONE], version: version() });
  }
  expect(state.job!.crew).toEqual([]);
  expect(state.devices.filter((item) => item.state === 'open').map((item) => item.id)).toEqual(
    SEED_OPEN,
  );
}

/** Brings the tab to the front and loads what the other person changed. */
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

const entries = ({ frame }: Panel) => frame.getByTestId('log-entry');

test.describe.serial('Deadbus work order panel', () => {
  let planner: Panel;
  let crew: Panel;

  const reopen = async () => {
    [planner, crew] = await Promise.all([
      openPanel('planner', ISSUE_KEY),
      openPanel('crew', ISSUE_KEY),
    ]);
  };
  const close = () =>
    Promise.all([planner, crew].map((panel) => panel?.page.close().catch(() => undefined)));

  test.beforeEach(() => {
    test.setTimeout(240_000);
  });

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    await reopen();
    await restoreDemo(planner, crew);
  });

  // Runs after a failed test as well. Fresh tabs, because the old ones may be stuck.
  test.afterAll(async () => {
    test.setTimeout(240_000);
    await close();
    await reopen();
    try {
      await restoreDemo(planner, crew);
    } finally {
      await close();
    }
  });

  test('a cut point with two locks stays locked until both are off, and Crew cannot remove the lock of a Planner', async () => {
    await refresh(planner);
    await expect(planner.frame.getByTestId('role-badge')).toHaveText('Planner');
    await planner.frame.getByTestId('tab-locks').click();
    for (const deviceId of ['CB-UPS-IN', 'ATS-1', 'DS-SOLAR']) {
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
    await applyLock(planner, 'ATS-1');

    await refresh(crew);
    await expect(crew.frame.getByTestId('role-badge')).toHaveText('Crew');
    await crew.frame.getByTestId('tab-locks').click();
    const row = crew.frame.getByTestId('lock-row-ATS-1');
    await expect(row.locator('.db-grid-locked')).toHaveCount(1);
    await expect(crew.frame.getByTestId('remove-other-lock')).toHaveCount(0);
    await expect(crew.frame.locator('[data-testid^="open-"]')).toHaveCount(0);
    await applyLock(crew, 'ATS-1');
    await expect(row.locator('.db-grid-locked')).toHaveCount(2);

    // The panel sends the Crew member's own lock id. Swap in the Planner's on the way out.
    const before = await must(crew, 'getJob');
    const plannerLock = before.locks.find(
      (lock) => lock.removedAt === null && lock.accountId !== before.accountId,
    )!;
    let rewritten = 0;
    const pattern = /\/gateway\/api\/graphql/;
    await crew.page.route(pattern, async (route) => {
      const body = route.request().postData() ?? '';
      if (!body.includes('"functionKey":"removeLock"')) return route.continue();
      const request = JSON.parse(body) as {
        variables: { input: { payload: { call: { payload: { lockId: string } } } } };
      };
      request.variables.input.payload.call.payload.lockId = plannerLock.id;
      rewritten += 1;
      return route.continue({ postData: JSON.stringify(request) });
    });
    await crew.frame.getByTestId('remove-own-ATS-1').click();
    const refusal = crew.frame.getByTestId('status-banner-forbidden');
    await expect(refusal).toContainText('You can remove only your own lock', {
      timeout: 20_000,
    });
    await crew.page.unroute(pattern);
    expect(rewritten).toBe(1);
    const after = await must(crew, 'getJob');
    expect(after.locks).toEqual(before.locks);
    expect(after.job!.version).toBe(before.job!.version);

    await crew.frame.getByTestId('remove-own-ATS-1').click();
    await expect(crew.frame.getByTestId('locks-notice')).toHaveText(
      'Your lock on ATS-1 is off.',
      { timeout: 20_000 },
    );
    await expect(row.locator('.db-grid-locked')).toHaveCount(1);
    await expect(row).toContainText('LOCKED');

    await refresh(planner);
    await planner.frame.getByTestId('remove-own-ATS-1').click();
    await expect(planner.frame.getByTestId('locks-notice')).toHaveText(
      'Your lock on ATS-1 is off.',
      { timeout: 20_000 },
    );
    await expect(planner.frame.getByTestId('lock-row-ATS-1')).not.toContainText('LOCKED');
    expect([...planner.errors, ...crew.errors]).toEqual([]);
  });

  test('a not-dead result stops grounding until a new test is dead', async () => {
    await refresh(crew);
    const { frame } = crew;
    await frame.getByTestId('tab-locks').click();
    for (const deviceId of CUT_POINTS) await applyLock(crew, deviceId);
    await frame.getByTestId('tab-tests').click();
    await frame.getByTestId('record-not_dead').click();
    await expect(frame.getByTestId('not-dead-stop')).toBeVisible({ timeout: 20_000 });
    const applyGround = frame.locator('[data-testid^="apply-ground-"]');
    await expect(applyGround).toHaveCount(0);
    await frame.getByTestId('record-dead').click();
    await expect(frame.getByTestId('not-dead-stop')).toBeHidden({ timeout: 20_000 });
    while ((await applyGround.count()) > 0) {
      const left = await applyGround.count();
      await applyGround.first().click();
      await expect(applyGround).toHaveCount(left - 1, { timeout: 20_000 });
    }
    await expect(frame.getByTestId('zone-grounded')).toBeVisible();
    const removeGround = frame.locator('[data-testid^="remove-ground-"]');
    while ((await removeGround.count()) > 0) {
      const left = await removeGround.count();
      await removeGround.first().click();
      await expect(removeGround).toHaveCount(left - 1, { timeout: 20_000 });
    }
    expect(crew.errors).toEqual([]);
  });

  test('a Planner removes a Crew lock only with a reason, and the log shows it', async () => {
    await refresh(planner);
    const { frame } = planner;
    await frame.getByTestId('tab-locks').click();
    await frame.getByTestId('lock-row-TIE-1').getByTestId('remove-other-lock').click();
    const submit = frame.getByTestId('remove-lock-submit');
    await expect(submit).toBeDisabled();
    await frame.getByTestId('remove-lock-reason').fill(REASON);
    await submit.click();
    await expect(frame.getByTestId('remove-lock-done')).toContainText(REASON, {
      timeout: 20_000,
    });
    await frame.getByTestId('remove-lock-close').click();

    await frame.getByTestId('tab-log').click();
    const newest = entries(planner).first();
    await expect(newest).toContainText('Lock removed', { timeout: 20_000 });
    await expect(newest).toContainText('TIE-1');
    await expect(newest).toContainText(REASON);

    const { people, accountId } = await must(planner, 'getJob');
    const crewId = (await must(crew, 'getJob')).accountId;
    await expect(newest).toContainText(people[accountId]!);
    await expect(newest).toContainText(`Lock of ${people[crewId]!}.`);

    const log = await call<JobEventLog>(planner, 'getJobEvents');
    const events = log.ok ? log.data.events : [];
    await expect(entries(planner)).toHaveCount(events.length);
    const times = events.map((event) => event.at);
    expect(times).toEqual([...times].sort().reverse());

    await frame.getByTestId('log-type').selectOption('ground');
    await expect(entries(planner)).toHaveCount(
      events.filter((event) => event.kind.startsWith('ground_')).length,
    );
    await expect(entries(planner).first()).toContainText('Ground removed');
    await frame.getByTestId('log-type').selectOption('');
    await frame.getByTestId('log-person').selectOption(crewId);
    await expect(entries(planner)).toHaveCount(
      events.filter((event) => event.actor === crewId).length,
    );
    expect(planner.errors).toEqual([]);
  });

  test('a work order without a work zone has an empty log', async () => {
    const panel = await openPanel('planner', EMPTY_ISSUE_KEY);
    try {
      await panel.frame.getByTestId('tab-log').click();
      await expect(panel.frame.getByTestId('no-events-state')).toContainText(
        'No events recorded for this work order yet.',
        { timeout: 20_000 },
      );
      await expect(panel.frame.getByTestId('log-type')).toHaveCount(0);
      expect(panel.errors).toEqual([]);
    } finally {
      await panel.page.close();
    }
  });

  test('a Viewer sees every section read-only, and the server refuses every write', async () => {
    const panel = await openPanel('crew', VIEWER_ISSUE_KEY);
    const { frame } = panel;
    try {
      await expect(frame.getByTestId('role-badge')).toHaveText('Viewer');
      for (const tab of ['overview', 'plan', 'locks', 'tests', 'log']) {
        await frame.getByTestId(`tab-${tab}`).click();
        await expect(frame.getByTestId(`tabpanel-${tab}`)).toBeVisible();
        if (tab === 'locks' || tab === 'tests' || tab === 'log') {
          await expect(frame.getByTestId(`tabpanel-${tab}`).locator('button')).toHaveCount(0);
        }
        await expect(frame.getByTestId('change-zone-btn')).toHaveCount(0);
      }
      await expect(entries(panel).first()).toBeVisible({ timeout: 20_000 });

      const before = await must(panel, 'getJob');
      for (const name of WRITES) {
        const res = await call(panel, name, {
          version: before.job!.version,
          deviceIds: ['UPS-1'],
          deviceId: 'ATS-1',
          nextState: 'open',
          location: ZONE,
          result: 'dead',
          role: 'Planner',
        });
        expect(res, name).toMatchObject({ ok: false, code: 'FORBIDDEN' });
      }
      const after = await must(panel, 'getJob');
      expect(after.job).toEqual(before.job);
      expect(after.devices).toEqual(before.devices);
      expect(panel.errors).toEqual([]);
    } finally {
      await panel.page.close();
    }
  });
});
