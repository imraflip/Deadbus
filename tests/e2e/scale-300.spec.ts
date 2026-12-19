import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chromium, expect, test, type Frame, type Page } from '@playwright/test';
import type { Result } from '../../src/shared/result';
import type { JobSnapshot } from '../../src/shared/types';

const MAIN_CDP_URL = process.env.DEADBUS_CDP_URL ?? 'ws://127.0.0.1:9444';
const SITE_URL =
  process.env.DEADBUS_SITE_URL ?? 'https://one-atlas-wwij.atlassian.net';
const APP_UUID = 'ed9d55f0-8132-4148-8281-4c8b85ca6188';
const ENV_UUID = '7467a4da-212e-42cd-96b9-200afb3d8df3';
const DEMO_PROJECT_NAME = 'Deadbus Demo';
const PROJECT_TEMPLATE =
  'com.pyxis.greenhopper.jira:gh-simplified-kanban-classic';
const FIXTURE_300_PATH = resolve(
  process.cwd(),
  'tests/fixtures/network-300.csv',
);

const UI_RESOLVER_LIMIT_MS = 25_000;
const VALIDATOR_LIMIT_MS = 55_000;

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

function randomLetters(count: number): string {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  let out = '';
  for (let i = 0; i < count; i += 1) {
    out += alphabet[Math.floor(Math.random() * alphabet.length)]!;
  }
  return out;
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
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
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

async function waitForProjectFrame(page: Page): Promise<Frame> {
  let frame: Frame | undefined;
  await expect(async () => {
    for (const candidate of page.frames()) {
      if (
        /atlassian-dev\.net/.test(candidate.url()) &&
        (await candidate.getByRole('heading', { name: 'Deadbus' }).count()) > 0
      ) {
        frame = candidate;
      }
    }
    expect(frame).toBeDefined();
  }).toPass({ timeout: 60_000 });
  await expect(frame!.getByTestId('loading-state')).toBeHidden({
    timeout: 30_000,
  });
  return frame!;
}

async function openIssueAndAttachPanel(issueKey: string): Promise<Panel> {
  const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
    timeout: 30_000,
  });
  const page = await browser.contexts()[0]!.newPage();
  const errors: string[] = [];
  watchAppErrors(page, errors);
  let frame: Frame | undefined;
  try {
    await page.goto(`${SITE_URL}/browse/${issueKey}`, {
      waitUntil: 'domcontentloaded',
      timeout: 30_000,
    });

    const findPanel = async (): Promise<Frame | undefined> => {
      for (const candidate of page.frames()) {
        if (
          /atlassian-dev\.net/.test(candidate.url()) &&
          (await candidate.getByTestId('role-badge').count()) > 0
        ) {
          return candidate;
        }
      }
      return undefined;
    };

    // Wait briefly in case the panel is already present; otherwise add it via View app actions.
    await page.waitForTimeout(3_000);
    frame = await findPanel();
    if (!frame) {
      console.info(`[scale-300-live] attaching Deadbus panel on ${issueKey}`);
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

    await expect(async () => {
      frame = await findPanel();
      expect(frame).toBeDefined();
    }).toPass({ timeout: 60_000 });
    await (await frame!.frameElement()).scrollIntoViewIfNeeded();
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

async function tryTransitionTimed(
  page: Page,
  issueKey: string,
  transitionName: string,
): Promise<{ status: number; message: string; ms: number }> {
  const list = await jiraApi<{ transitions?: { id: string; name: string }[] }>(
    page,
    'GET',
    `/rest/api/3/issue/${issueKey}/transitions`,
  );
  expect(list.status).toBe(200);
  const target = (list.body.transitions ?? []).find(
    (item) => item.name.toLowerCase() === transitionName.toLowerCase(),
  );
  expect(
    target,
    `transition "${transitionName}" should be available`,
  ).toBeDefined();

  const start = Date.now();
  const reply = await jiraApi<JiraErrorBody>(
    page,
    'POST',
    `/rest/api/3/issue/${issueKey}/transitions`,
    { transition: { id: target!.id } },
  );
  const ms = Date.now() - start;
  const message = [
    ...(reply.body?.errorMessages ?? []),
    ...Object.values(reply.body?.errors ?? {}),
  ].join('\n');
  return { status: reply.status, message, ms };
}

test.describe.serial('300-device live scale and Forge limit timings', () => {
  let projectKey = '';
  let projectId = '';
  let issueKey = '';

  test.beforeEach(() => {
    test.setTimeout(300_000);
  });

  test.beforeAll(async () => {
    test.setTimeout(240_000);
    const code = randomLetters(4);
    projectKey = `DBSC${code}`;

    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
      timeout: 30_000,
    });
    const page = await browser.contexts()[0]!.newPage();
    try {
      await page.goto(`${SITE_URL}/jira/projects`, {
        waitUntil: 'domcontentloaded',
      });
      const me = await jiraApi<{ accountId?: string }>(
        page,
        'GET',
        '/rest/api/3/myself',
      );
      expect(me.status).toBe(200);
      expect(me.body.accountId).toBeTruthy();

      const created = await jiraApi<{ id?: string | number; key?: string }>(
        page,
        'POST',
        '/rest/api/3/project',
        {
          key: projectKey,
          name: `Deadbus Scale ${code}`,
          projectTypeKey: 'software',
          projectTemplateKey: PROJECT_TEMPLATE,
          leadAccountId: me.body.accountId,
        },
      );
      expect(
        created.status,
        `create project failed: ${JSON.stringify(created.body)}`,
      ).toBe(201);
      projectId = String(created.body.id);

      // Jira does not add the API project creator to the Administrators role automatically.
      const roles = await jiraApi<Record<string, string>>(
        page,
        'GET',
        `/rest/api/3/project/${projectId}/role`,
      );
      expect(roles.status).toBe(200);
      const adminRoleId = /\/role\/(\d+)$/.exec(
        roles.body.Administrators ?? '',
      )?.[1];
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
          permissions?: {
            ADMINISTER_PROJECTS?: { havePermission?: boolean };
          };
        }>(
          page,
          'GET',
          `/rest/api/3/mypermissions?projectId=${projectId}&permissions=ADMINISTER_PROJECTS`,
        );
        expect(
          perms.body.permissions?.ADMINISTER_PROJECTS?.havePermission,
        ).toBe(true);
      }).toPass({ timeout: 20_000 });

      // Look up the Deadbus work order workflow scheme directly from Deadbus Demo
      // so the real deadbus-gate workflow validator runs on this throwaway project.
      const demoSearch = await jiraApi<{
        values?: { id: string; key: string; name: string }[];
      }>(
        page,
        'GET',
        `/rest/api/3/project/search?query=${encodeURIComponent(DEMO_PROJECT_NAME)}&maxResults=50`,
      );
      expect(demoSearch.status).toBe(200);
      const demoProject = (demoSearch.body.values ?? []).find(
        (p) => p.name === DEMO_PROJECT_NAME,
      );
      expect(demoProject?.id, 'Deadbus Demo project must exist').toBeDefined();

      const schemeLookup = await jiraApi<{
        values?: { workflowScheme?: { id?: number; name?: string } }[];
      }>(
        page,
        'GET',
        `/rest/api/3/workflowscheme/project?projectId=${demoProject!.id}`,
      );
      expect(schemeLookup.status).toBe(200);
      const schemeId = schemeLookup.body.values?.[0]?.workflowScheme?.id;
      expect(schemeId, 'Deadbus work order scheme must exist').toBeDefined();

      const assign = await jiraApi(
        page,
        'PUT',
        '/rest/api/3/workflowscheme/project',
        {
          projectId,
          workflowSchemeId: String(schemeId!),
        },
      );
      expect(
        assign.status,
        `assign workflow scheme failed: ${JSON.stringify(assign.body)}`,
      ).toBe(204);

      const issue = await jiraApi<{ key?: string }>(
        page,
        'POST',
        '/rest/api/3/issue',
        {
          fields: {
            project: { id: projectId },
            issuetype: { name: 'Task' },
            summary: `Scale 300 check ${code}`,
          },
        },
      );
      expect(issue.status).toBe(201);
      issueKey = issue.body.key!;
    } finally {
      await page.close();
    }
  });

  test.afterAll(async () => {
    test.setTimeout(240_000);
    if (!projectKey) return;
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
      timeout: 30_000,
    });
    const page = await browser.contexts()[0]!.newPage();
    try {
      await page.goto(`${SITE_URL}/jira/projects`, {
        waitUntil: 'domcontentloaded',
      });
      await jiraApi(
        page,
        'DELETE',
        `/rest/api/3/project/${projectKey}?enableUndo=false`,
      );
    } finally {
      await page.close();
    }
  });

  test('imports 300-device CSV, recolours, plans, and runs live isolation and restore gates within Forge limits', async () => {
    const csvText = readFileSync(FIXTURE_300_PATH, 'utf8');
    const browser = await chromium.connectOverCDP(MAIN_CDP_URL, {
      timeout: 30_000,
    });
    const projectPage = await browser.contexts()[0]!.newPage();
    const projectErrors: string[] = [];
    watchAppErrors(projectPage, projectErrors);

    let csvPreviewMs: number;
    let csvImportSaveMs: number;
    let toggleRecolourMs: number;
    let planZoneMs: number;
    let isoGateRefuseMs: number;
    let isoGateAllowMs: number;
    let restoreGateRefuseMs: number;
    let restoreGateAllowMs: number;

    try {
      console.info(`[scale-300-live] opening project page for ${projectKey}`);
      await projectPage.goto(
        `${SITE_URL}/jira/software/projects/${projectKey}/apps/${APP_UUID}/${ENV_UUID}`,
        { waitUntil: 'domcontentloaded', timeout: 30_000 },
      );
      const frame = await waitForProjectFrame(projectPage);
      console.info('[scale-300-live] project frame loaded');

      // Start blank network on the throwaway project.
      await expect(frame.getByTestId('start-blank-btn')).toBeVisible({
        timeout: 20_000,
      });
      await frame.getByTestId('start-blank-btn').click({ timeout: 15_000 });
      await expect(frame.getByTestId('import-csv-btn')).toBeVisible({
        timeout: 30_000,
      });
      console.info('[scale-300-live] blank site created');

      // Open CSV import dialog, paste 300-device CSV, and time Preview + Confirm save.
      await frame.getByTestId('import-csv-btn').click({ timeout: 15_000 });
      await expect(frame.getByTestId('csv-import-dialog')).toBeVisible({
        timeout: 15_000,
      });
      await frame.getByTestId('csv-import-textarea').fill(csvText, {
        timeout: 15_000,
      });

      const previewStart = Date.now();
      await frame.getByTestId('csv-import-preview-btn').click({ timeout: 15_000 });
      await expect(frame.getByTestId('csv-import-preview-summary')).toContainText(
        'Ready to import: 300 devices, 310 links.',
        { timeout: 30_000 },
      );
      await expect(frame.getByTestId('csv-import-preview-svg')).toBeVisible({
        timeout: 15_000,
      });
      csvPreviewMs = Date.now() - previewStart;
      console.info(`[scale-300-live] CSV preview ready in ${csvPreviewMs}ms`);

      const saveStart = Date.now();
      await frame.getByTestId('csv-import-confirm-btn').click({ timeout: 15_000 });
      await expect(frame.getByTestId('csv-import-dialog')).toBeHidden({
        timeout: 45_000,
      });
      await expect(frame.getByTestId('status-banner-info')).toContainText(
        'Network imported: 300 devices, 310 links laid out.',
        { timeout: 30_000 },
      );
      await expect(frame.locator('[data-device-id]')).toHaveCount(300, {
        timeout: 20_000,
      });
      csvImportSaveMs = Date.now() - saveStart;
      console.info(
        `[scale-300-live] imported 300 devices: preview=${csvPreviewMs}ms save=${csvImportSaveMs}ms`,
      );

      // Time live switch toggle & recolour on the 300-device diagram.
      // Use dispatchEvent('click') on the SVG group so zoomed-out SVG geometry
      // cannot obscure the click target.
      const toggleTarget = frame.locator('[data-device-id="CB-F01A"]');
      await expect(toggleTarget).toHaveAttribute('data-switch-state', 'closed', {
        timeout: 15_000,
      });
      const toggleStart = Date.now();
      await toggleTarget.dispatchEvent('click', {}, { timeout: 15_000 });
      await expect(toggleTarget).toHaveAttribute('data-switch-state', 'open', {
        timeout: 20_000,
      });
      await expect(
        frame.locator('[data-device-id="F-01A"]'),
      ).toHaveAttribute('data-energy-state', 'DEAD_UNPROVEN', {
        timeout: 20_000,
      });
      await expect(frame.getByTestId('save-status')).toContainText('Saved', {
        timeout: 20_000,
      });
      toggleRecolourMs = Date.now() - toggleStart;
      console.info(
        `[scale-300-live] toggled CB-F01A & recoloured 300 devices in ${toggleRecolourMs}ms`,
      );

      expect(projectErrors).toEqual([]);
    } finally {
      await projectPage.close();
    }

    // Open work order panel on the 300-device project and time planning + live workflow gates.
    const panel = await openIssueAndAttachPanel(issueKey);
    try {
      let state = await must(panel, 'getJob');
      expect(state.devices).toHaveLength(300);
      expect(state.links).toHaveLength(310);

      // Plan zone UPS-07 (2 mandatory cut points CB-UI07, CB-UO07 on the 300-device plant).
      const planStart = Date.now();
      state = await must(panel, 'setZone', {
        deviceIds: ['UPS-07'],
        version: state.job!.version,
      });
      planZoneMs = Date.now() - planStart;
      expect(state.job?.plan?.cutPoints.map((c) => c.deviceId)).toEqual([
        'CB-UI07',
        'CB-UO07',
      ]);

      // Planned -> Isolating
      expect(
        (await tryTransitionTimed(panel.page, issueKey, 'Isolating')).status,
      ).toBe(204);

      // Live Isolation Gate refusal on 300 devices
      const isoRefuse = await tryTransitionTimed(
        panel.page,
        issueKey,
        'Ready to work',
      );
      isoGateRefuseMs = isoRefuse.ms;
      expect(isoRefuse.status).toBe(400);
      expect(isoRefuse.message).toContain('cannot start yet:');

      // Isolate UPS-07: open & lock CB-UI07 and CB-UO07, test dead, ground UPS-07.
      for (const devId of ['CB-UI07', 'CB-UO07']) {
        const dev = state.devices.find((d) => d.id === devId)!;
        await must(panel, 'toggleDevice', {
          deviceId: devId,
          nextState: 'open',
          version: dev.version,
        });
        state = await must(panel, 'getJob');
        state = await must(panel, 'applyLock', {
          deviceId: devId,
          version: state.job!.version,
        });
      }
      state = await must(panel, 'recordTest', {
        location: 'UPS-07',
        result: 'dead',
        version: state.job!.version,
      });
      state = await must(panel, 'applyGround', {
        location: 'UPS-07',
        version: state.job!.version,
      });
      expect(state.readiness?.ready).toBe(true);

      // Isolation gate lets the 300-device work order through
      const isoAllow = await tryTransitionTimed(
        panel.page,
        issueKey,
        'Ready to work',
      );
      isoGateAllowMs = isoAllow.ms;
      expect(isoAllow.status).toBe(204);

      // Ready to work -> In progress -> Work complete
      expect(
        (await tryTransitionTimed(panel.page, issueKey, 'In progress')).status,
      ).toBe(204);
      expect(
        (await tryTransitionTimed(panel.page, issueKey, 'Work complete')).status,
      ).toBe(204);

      // Live Restore Gate refusal on 300 devices (ground + locks still on)
      const restoreRefuse = await tryTransitionTimed(
        panel.page,
        issueKey,
        'Re-energize',
      );
      restoreGateRefuseMs = restoreRefuse.ms;
      expect(restoreRefuse.status).toBe(400);
      expect(restoreRefuse.message).toContain('cannot be re-energized yet:');

      // Remove ground and locks
      for (const g of state.grounds.filter((item) => item.removedAt === null)) {
        state = await must(panel, 'removeGround', {
          groundId: g.id,
          version: state.job!.version,
        });
      }
      for (const l of state.locks.filter((item) => item.removedAt === null)) {
        state = await must(panel, 'removeLock', {
          lockId: l.id,
          version: state.job!.version,
        });
      }

      // Restore gate lets the 300-device work order through
      const restoreAllow = await tryTransitionTimed(
        panel.page,
        issueKey,
        'Re-energize',
      );
      restoreGateAllowMs = restoreAllow.ms;
      expect(restoreAllow.status).toBe(204);

      console.info(
        `[scale-300-live] project=${projectKey} issue=${issueKey} | ` +
          `csvPreview=${csvPreviewMs}ms | csvImportSave=${csvImportSaveMs}ms | ` +
          `toggleRecolour=${toggleRecolourMs}ms | planZone=${planZoneMs}ms | ` +
          `isoGateRefuse=${isoGateRefuseMs}ms | isoGateAllow=${isoGateAllowMs}ms | ` +
          `restoreGateRefuse=${restoreGateRefuseMs}ms | restoreGateAllow=${restoreGateAllowMs}ms`,
      );

      // Verify well within Forge limits (UI resolver 25 s, validator 55 s; target < 25 s)
      expect(csvImportSaveMs).toBeLessThan(UI_RESOLVER_LIMIT_MS);
      expect(toggleRecolourMs).toBeLessThan(UI_RESOLVER_LIMIT_MS);
      expect(planZoneMs).toBeLessThan(UI_RESOLVER_LIMIT_MS);
      expect(isoGateRefuseMs).toBeLessThan(VALIDATOR_LIMIT_MS);
      expect(isoGateAllowMs).toBeLessThan(VALIDATOR_LIMIT_MS);
      expect(restoreGateRefuseMs).toBeLessThan(VALIDATOR_LIMIT_MS);
      expect(restoreGateAllowMs).toBeLessThan(VALIDATOR_LIMIT_MS);
      expect(panel.errors).toEqual([]);
    } finally {
      await panel.page.close();
    }
  });
});
