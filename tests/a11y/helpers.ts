import { mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, expect, type Browser, type Frame, type Page } from '@playwright/test';
import type { Result } from '../../src/shared/result';
import type { JobSnapshot } from '../../src/shared/types';

export type Account = 'planner' | 'crew';
export type Theme = 'light' | 'dark';

export const CDP_URLS: Record<Account, string> = {
  planner: process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444',
  crew: process.env.DEADBUS_CREW_CDP_URL ?? 'ws://127.0.0.1:9445',
};

export const SITE_URL =
  process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
export const APP_UUID = 'ed9d55f0-8132-4148-8281-4c8b85ca6188';
export const ENV_UUID = '7467a4da-212e-42cd-96b9-200afb3d8df3';
export const DEMO_PROJECT_NAME = 'Deadbus Demo';
export const SEED_OPEN = ['CB-MAIN', 'TIE-1'];
export const PROJECT_TEMPLATE =
  'com.pyxis.greenhopper.jira:gh-simplified-kanban-classic';

export const FINAL_SHOTS_DIR = resolve(
  process.cwd(),
  process.env.DEADBUS_FINAL_SHOTS_DIR ?? 'test-results/screens/final',
);

export interface ApiReply<T = unknown> {
  status: number;
  body: T;
}

export interface BrowserSession {
  browser: Browser;
  page: Page;
  errors: string[];
  warnings: string[];
}

export function randomLetters(count: number): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let out = '';
  for (let i = 0; i < count; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)]!;
  }
  return out;
}

export function watchAppConsole(
  page: Page,
  errors: string[],
  warnings: string[],
): void {
  page.on('pageerror', (error) => {
    const text = String(error);
    if (/atlassian-dev\.net|deadbus/i.test(text)) {
      errors.push(`pageerror: ${text}`);
    }
  });
  page.on('console', (msg) => {
    const loc = msg.location().url ?? '';
    if (!/atlassian-dev\.net/.test(loc)) return;
    const text = msg.text();
    // Ignore Atlassian Forge host global-bridge analytics ACK timeouts when a background Chrome window switches focus.
    if (
      /forge\.cdn\.prod\.atlassian-dev\.net\/global-bridge\.js/.test(loc) &&
      /ACK timeout.*(?:ufo-event|iframe-analytics)/.test(text)
    ) {
      return;
    }
    if (msg.type() === 'error') {
      errors.push(`console.error: ${text}`);
    } else if (msg.type() === 'warning') {
      warnings.push(`console.warn: ${text}`);
    }
  });
}

export async function openSession(account: Account): Promise<BrowserSession> {
  const browser = await chromium.connectOverCDP(CDP_URLS[account], {
    timeout: 30_000,
  });
  const context = browser.contexts()[0];
  if (!context) {
    throw new Error(`No browser context available for ${account}`);
  }
  const page = await context.newPage();
  const errors: string[] = [];
  const warnings: string[] = [];
  watchAppConsole(page, errors, warnings);
  await page.bringToFront();
  return { browser, page, errors, warnings };
}

export async function jiraApi<T = unknown>(
  page: Page,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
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

export async function setJiraTheme(page: Page, target: Theme): Promise<void> {
  await page.bringToFront();
  await expect
    .poll(() => page.locator('html').getAttribute('data-color-mode'), {
      timeout: 10_000,
    })
    .not.toBeNull();
  const current = await page.locator('html').getAttribute('data-color-mode');
  if (current === target) return;

  const avatar = page
    .locator(
      'button[data-testid*="profile" i], button[aria-label*="profile" i], button[aria-label*="Your profile" i]',
    )
    .first();
  await expect(avatar).toBeVisible({ timeout: 25_000 });

  const themeMenu = page
    .locator('[role="menuitem"]:visible, button:visible')
    .filter({ hasText: /^Theme$/i })
    .first();
  const choiceLabel = target === 'dark' ? /^Dark$/i : /^Light$/i;
  const choice = page
    .locator(
      '[role="menuitemradio"]:visible, [role="menuitem"]:visible, button:visible',
    )
    .filter({ hasText: choiceLabel })
    .first();

  await expect(async () => {
    if (!(await choice.isVisible().catch(() => false))) {
      if (!(await themeMenu.isVisible().catch(() => false))) {
        await avatar.click();
      }
      await expect(themeMenu).toBeVisible({ timeout: 4_000 });
      await themeMenu.click({ timeout: 4_000 });
    }
    await expect(choice).toBeVisible({ timeout: 4_000 });
    await choice.click({ timeout: 4_000 });
  }).toPass({ timeout: 25_000 });

  await expect(page.locator('html')).toHaveAttribute(
    'data-color-mode',
    target,
    { timeout: 15_000 },
  );
  // Wait briefly for Jira's user-preference persistence request to settle.
  await page.waitForTimeout(1_500);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(200);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);
}

export async function findAppFrame(
  page: Page,
  predicate: (candidate: Frame) => Promise<boolean>,
  timeoutMs = 60_000,
): Promise<Frame> {
  let matched: Frame | undefined;
  await expect(async () => {
    for (const candidate of page.frames()) {
      if (
        candidate !== page.mainFrame() &&
        /atlassian-dev\.net/.test(candidate.url())
      ) {
        try {
          if (await predicate(candidate)) {
            matched = candidate;
            break;
          }
        } catch {
          // Frame may be navigating; retry on next poll.
        }
      }
    }
    expect(matched).toBeDefined();
  }).toPass({ timeout: timeoutMs });
  return matched!;
}

export async function ensureFrameTheme(
  page: Page,
  frame: Frame,
  target: Theme,
  reloadAndFind?: () => Promise<Frame>,
): Promise<Frame> {
  let activeFrame = frame;
  const hostMode = await page.locator('html').getAttribute('data-color-mode');
  if (hostMode !== target) {
    await setJiraTheme(page, target);
  }
  const frameMode = await activeFrame
    .locator('html')
    .getAttribute('data-color-mode');
  if (frameMode !== target) {
    try {
      await expect(activeFrame.locator('html')).toHaveAttribute(
        'data-color-mode',
        target,
        { timeout: 5_000 },
      );
    } catch {
      if (reloadAndFind) {
        await page.reload({ waitUntil: 'domcontentloaded' });
        await setJiraTheme(page, target);
        activeFrame = await reloadAndFind();
      }
    }
  }
  await expect(activeFrame.locator('html')).toHaveAttribute(
    'data-color-mode',
    target,
    { timeout: 15_000 },
  );
  return activeFrame;
}

export async function openProjectPage(
  page: Page,
  projectKey: string,
  theme: Theme,
): Promise<Frame> {
  await page.bringToFront();
  await page.goto(
    `${SITE_URL}/jira/software/projects/${projectKey}/apps/${APP_UUID}/${ENV_UUID}`,
    { waitUntil: 'domcontentloaded' },
  );
  const locate = async (): Promise<Frame> => {
    const f = await findAppFrame(
      page,
      async (candidate) =>
        (await candidate.getByRole('heading', { name: 'Deadbus' }).count()) > 0,
    );
    await expect(f.getByTestId('loading-state')).toBeHidden({
      timeout: 30_000,
    });
    return f;
  };
  let frame = await locate();
  frame = await ensureFrameTheme(page, frame, theme, locate);
  return frame;
}

export async function openPanelPage(
  page: Page,
  issueKey: string,
  theme: Theme,
  attachIfMissing = false,
): Promise<Frame> {
  await page.bringToFront();
  await page.goto(`${SITE_URL}/browse/${issueKey}`, {
    waitUntil: 'domcontentloaded',
  });

  const findPanel = async (): Promise<Frame | undefined> => {
    for (const candidate of page.frames()) {
      if (
        candidate !== page.mainFrame() &&
        /atlassian-dev\.net/.test(candidate.url()) &&
        (await candidate.getByTestId('role-badge').count()) > 0
      ) {
        return candidate;
      }
    }
    return undefined;
  };

  if (attachIfMissing) {
    await page.waitForTimeout(3_000);
    const existing = await findPanel();
    if (!existing) {
      const addAppsBtn = page
        .getByTestId(
          'issue-view-foundation.quick-add.quick-add-items-compact.apps-button-dropdown--trigger',
        )
        .or(page.getByRole('button', { name: 'View app actions' }))
        .first();
      await expect(addAppsBtn).toBeVisible({ timeout: 30_000 });
      await addAppsBtn.click({ timeout: 15_000 });
      const deadbusItem = page
        .getByRole('menuitem', { name: /^Deadbus/i })
        .first();
      await expect(deadbusItem).toBeVisible({ timeout: 20_000 });
      await deadbusItem.click({ timeout: 15_000 });
    }
  }

  const locate = async (timeoutMs = 60_000): Promise<Frame> => {
    const f = await findAppFrame(
      page,
      async (candidate) => (await candidate.getByTestId('role-badge').count()) > 0,
      timeoutMs,
    );
    await (await f.frameElement()).scrollIntoViewIfNeeded();
    return f;
  };

  let frame: Frame;
  try {
    frame = await locate(35_000);
  } catch {
    await page.reload({ waitUntil: 'domcontentloaded' });
    frame = await locate(60_000);
  }
  frame = await ensureFrameTheme(page, frame, theme, () => locate(60_000));
  await (await frame.frameElement()).scrollIntoViewIfNeeded();
  return frame;
}

export async function callBridge<T = JobSnapshot>(
  frame: Frame,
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

export async function mustBridge<T = JobSnapshot>(
  frame: Frame,
  functionKey: string,
  payload: Record<string, unknown> = {},
): Promise<T> {
  const res = await callBridge<T>(frame, functionKey, payload);
  if (!res.ok) {
    throw new Error(`${functionKey}: ${res.message}`);
  }
  return res.data;
}

export async function restoreDemoSwitches(frame: Frame): Promise<void> {
  const state = await mustBridge<JobSnapshot>(frame, 'getJob');
  for (const device of state.devices) {
    const nextState = SEED_OPEN.includes(device.id) ? 'open' : 'closed';
    if (device.state !== nextState) {
      await mustBridge(frame, 'toggleDevice', {
        deviceId: device.id,
        nextState,
        version: device.version,
      });
    }
  }
}

export async function cleanupJobState(frame: Frame): Promise<void> {
  let state = await mustBridge<JobSnapshot>(frame, 'getJob');
  const version = () => state.job!.version;
  if (state.job) {
    for (const ground of state.grounds.filter((item) => item.removedAt === null)) {
      state = await mustBridge(frame, 'removeGround', {
        groundId: ground.id,
        version: version(),
      });
    }
    for (const lock of state.locks.filter((item) => item.removedAt === null)) {
      state = await mustBridge(frame, 'removeLock', {
        lockId: lock.id,
        reason: 'Automated screenshot cleanup.',
        version: version(),
      });
    }
  }
  await restoreDemoSwitches(frame);
}

export async function saveShot(page: Page, filename: string): Promise<string> {
  mkdirSync(FINAL_SHOTS_DIR, { recursive: true });
  const fullPath = resolve(FINAL_SHOTS_DIR, `${filename}.png`);
  await page.waitForTimeout(250);
  await page.screenshot({ path: fullPath });
  console.info(`[shot] ${filename}.png`);
  return fullPath;
}

export async function saveGrayscaleShot(
  page: Page,
  filename: string,
): Promise<string> {
  mkdirSync(FINAL_SHOTS_DIR, { recursive: true });
  const fullPath = resolve(FINAL_SHOTS_DIR, `${filename}.png`);
  await page.evaluate(() => {
    type DocLike = {
      getElementById: (id: string) => { remove: () => void } | null;
      createElement: (tag: string) => { id: string; textContent: string };
      head: { appendChild: (el: unknown) => void };
    };
    const doc = (globalThis as unknown as { document: DocLike }).document;
    if (!doc.getElementById('db-grayscale-filter')) {
      const created = doc.createElement('style');
      created.id = 'db-grayscale-filter';
      created.textContent = 'html { filter: grayscale(100%) !important; }';
      doc.head.appendChild(created);
    }
  });
  try {
    await page.waitForTimeout(250);
    await page.screenshot({ path: fullPath });
    console.info(`[shot-gray] ${filename}.png`);
  } finally {
    await page
      .evaluate(() => {
        type DocLike = {
          getElementById: (id: string) => { remove: () => void } | null;
        };
        const doc = (globalThis as unknown as { document: DocLike }).document;
        doc.getElementById('db-grayscale-filter')?.remove();
      })
      .catch(() => undefined);
  }
  return fullPath;
}
