import { beforeEach, describe, expect, it } from 'vitest';
import type { JiraPermissions } from '../../src/services/auth';
import {
  setupDemo,
  type DemoSetupDeps,
  type JiraReply,
  type JiraRequest,
} from '../../src/services/seed';
import { seedDemo } from '../../src/services/sites';
import type { CallerContext, DemoSetupResult, DemoStep } from '../../src/shared/types';
import { FakeSql } from './fakeSql';

const GATE_KEY = 'ari:cloud:ecosystem::extension/app-1/env-1/static/deadbus-gate';
const caller: CallerContext = {
  accountId: 'acc-planner',
  projectId: 'proj-1',
  projectKey: 'PLAT',
};

interface FakeProject {
  id: string;
  key: string;
  name: string;
  projectTypeKey: string;
  style: string;
  administer: boolean;
  lead?: { accountId: string };
}

interface Rule {
  ruleKey: string;
  parameters: { key: string; config: string };
}

interface FakeWorkflow {
  name: string;
  scope: { type: string };
  statuses: { statusReference: string }[];
  transitions: {
    name: string;
    type: string;
    toStatusReference: string;
    links: { fromStatusReference: string }[];
    validators: Rule[];
  }[];
}

interface FakeStatus {
  id: string;
  name: string;
  statusCategory: string;
  scope: { type: string };
}

interface FakeScheme {
  id: number;
  name: string;
  defaultWorkflow: string;
  issueTypeMappings: Record<string, string>;
}

const refuse = (status: number, errors: Record<string, string> = {}): JiraReply => ({
  status,
  body: { errorMessages: [], errors },
});

/** An in-memory Jira with the rules the setup has to live with. */
class FakeJira {
  administrator = true;
  canCreateProjects = true;
  acceptsGateRules = true;
  /** The search index has not caught up with new work items. */
  indexLags = false;
  /** A new project role only counts once the setup has waited. */
  rolesLag = false;
  grantRole = () => undefined as void;
  takenKeys: string[] = [];
  trashedNames: string[] = [];
  /** Refuse the next request whose "METHOD path" starts with this. */
  failOnce: string | null = null;
  projects: FakeProject[] = [
    {
      id: 'proj-1',
      key: 'PLAT',
      name: 'Platform',
      projectTypeKey: 'software',
      style: 'classic',
      administer: true,
    },
  ];
  statuses: FakeStatus[] = [
    { id: '3', name: 'In Progress', statusCategory: 'IN_PROGRESS', scope: { type: 'GLOBAL' } },
    { id: '9', name: 'Done', statusCategory: 'DONE', scope: { type: 'GLOBAL' } },
    { id: '77', name: 'Planned', statusCategory: 'TODO', scope: { type: 'PROJECT' } },
  ];
  workflows: FakeWorkflow[] = [];
  schemes: FakeScheme[] = Array.from({ length: 57 }, (_, index) => ({
    id: index + 1,
    name: `Scheme ${index + 1}`,
    defaultWorkflow: 'jira',
    issueTypeMappings: {},
  }));
  schemeOf: Record<string, number> = { 'proj-1': 1 };
  issues: { id: string; key: string; projectId: string; summary: string }[] = [];
  writes: string[] = [];
  private nextId = 100;

  permissions = async (projectId: string): Promise<JiraPermissions> => {
    const project = this.projects.find((item) => item.id === projectId);
    return {
      administerProjects: project?.administer ?? false,
      editIssues: project !== undefined,
      browseProjects: project !== undefined,
    };
  };

  request: JiraRequest = async (method, path, body) => {
    const url = new URL(path.value, 'https://jira.test');
    const call = `${method} ${url.pathname.replace('/rest/api/3/', '')}`;
    if (this.failOnce && call.startsWith(this.failOnce)) {
      this.failOnce = null;
      return { status: 500, body: null };
    }
    if (method !== 'GET' && !call.endsWith('search/jql')) {
      this.writes.push(call);
    }
    return this.answer(call, url.searchParams, body as never);
  };

  private page<T>(items: T[], query: URLSearchParams) {
    const start = Number(query.get('startAt') ?? 0);
    const size = Number(query.get('maxResults') ?? 50);
    return {
      values: items.slice(start, start + size),
      isLast: start + size >= items.length,
    };
  }

  private answer(
    call: string,
    query: URLSearchParams,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    body: any,
  ): JiraReply {
    const done = (value: unknown, status = 200): JiraReply => ({ status, body: value });
    switch (call) {
      case 'GET mypermissions':
        return done({ permissions: { ADMINISTER: { havePermission: this.administrator } } });
      case 'GET project/search':
        return done(
          this.page(
            this.projects.filter((item) => item.name.includes(query.get('query')!)),
            query,
          ),
        );
      case 'POST project': {
        if (!this.canCreateProjects) return refuse(403);
        if (
          this.trashedNames.includes(body.name) ||
          this.projects.some((item) => item.name === body.name)
        ) {
          return refuse(400, { projectName: 'A project with that name already exists.' });
        }
        if (this.takenKeys.includes(body.key)) {
          return refuse(400, { projectKey: 'That key is taken.' });
        }
        const id = String(this.nextId++);
        this.projects.push({
          id,
          key: body.key,
          name: body.name,
          projectTypeKey: body.projectTypeKey,
          style: 'classic',
          administer: false,
          lead: { accountId: body.leadAccountId },
        });
        this.schemeOf[id] = 1;
        return done({ id, key: body.key }, 201);
      }
      case 'GET workflows/search':
        return done({
          ...this.page(
            this.workflows.filter((item) => item.name.includes(query.get('queryString')!)),
            query,
          ),
          statuses: this.statuses.map((item) => ({ ...item, statusReference: item.id })),
        });
      case 'GET statuses/search':
        return done(this.page(this.statuses, query));
      case 'POST workflows/create': {
        const workflow = structuredClone(body.workflows[0]) as FakeWorkflow;
        const gated = workflow.transitions.some((item) => item.validators.length > 0);
        if (gated && !this.acceptsGateRules) return refuse(400);
        const ids: Record<string, string> = {};
        for (const status of body.statuses) {
          if (!status.id) {
            if (!/^[0-9a-f-]{36}$/.test(status.statusReference)) return refuse(400);
            const id = String(this.nextId++);
            this.statuses.push({ ...status, id, scope: { type: 'GLOBAL' } });
            ids[status.statusReference] = id;
          } else {
            ids[status.statusReference] = status.id;
          }
        }
        for (const status of workflow.statuses) {
          status.statusReference = ids[status.statusReference]!;
        }
        for (const transition of workflow.transitions) {
          transition.toStatusReference = ids[transition.toStatusReference]!;
          for (const link of transition.links) {
            link.fromStatusReference = ids[link.fromStatusReference]!;
          }
        }
        this.workflows.push({ ...workflow, scope: body.scope });
        return done({});
      }
      case 'GET workflowscheme/project':
        return done({
          values: [
            {
              workflowScheme: this.schemes.find(
                (item) => item.id === this.schemeOf[query.get('projectId')!],
              ),
            },
          ],
        });
      case 'GET workflowscheme':
        return done(this.page(this.schemes, query));
      case 'POST workflowscheme': {
        const scheme = { ...body, id: this.nextId++, issueTypeMappings: {} };
        this.schemes.push(scheme);
        return done(scheme, 201);
      }
      case 'PUT workflowscheme/project':
        if (this.issues.some((item) => item.projectId === body.projectId)) return refuse(400);
        this.schemeOf[body.projectId] = Number(body.workflowSchemeId);
        return done(null, 204);
      case 'POST search/jql': {
        const [, projectId, summary] = /^project = (\S+) AND summary ~ "\\"(.+)\\""/.exec(
          body.jql,
        )!;
        return done({
          issues: this.indexLags
            ? []
            : this.issues
                .filter(
                  (item) => item.projectId === projectId && item.summary.includes(summary!),
                )
                .map((item) => ({ ...item, fields: { summary: item.summary } })),
        });
      }
      case 'POST issue': {
        const id = String(this.nextId++);
        const projectId = body.fields.project.id as string;
        const { key } = this.projects.find((item) => item.id === projectId)!;
        this.issues.push({
          id,
          key: `${key}-${this.issues.length + 1}`,
          projectId,
          summary: body.fields.summary,
        });
        return done({ id, key: this.issues.at(-1)!.key }, 201);
      }
      default:
    }
    const [, roleProject, roleId] = /^\w+ project\/([^/]+)\/role\/?(\d+)?$/.exec(call) ?? [];
    if (roleProject && !roleId) {
      const base = `https://jira.test/rest/api/3/project/${roleProject}/role`;
      return done({ Member: `${base}/10019`, Administrators: `${base}/10002` });
    }
    if (roleProject) {
      expect([roleId, body]).toEqual(['10002', { user: ['acc-planner'] }]);
      const project = this.projects.find((item) => item.id === roleProject)!;
      this.grantRole = () => void (project.administer = true);
      if (!this.rolesLag) this.grantRole();
      return done({});
    }
    if (call.startsWith('GET project/')) {
      return done({
        issueTypes: [
          { id: '1', name: 'Sub-task', subtask: true },
          { id: '2', name: 'Task', subtask: false },
        ],
      });
    }
    if (call.startsWith('GET issue/')) {
      const issue = this.issues.find((item) => call.endsWith(`/${item.id}`));
      return issue
        ? done({
            id: issue.id,
            key: issue.key,
            fields: { summary: issue.summary, project: { id: issue.projectId } },
          })
        : refuse(404);
    }
    throw new Error(`Unexpected request: ${call}`);
  }
}

let jira: FakeJira;
let db: FakeSql;
let deps: DemoSetupDeps;

beforeEach(() => {
  jira = new FakeJira();
  db = new FakeSql();
  deps = {
    db,
    jira: jira.request,
    checkPermissions: jira.permissions,
    seedNetwork: (target) =>
      seedDemo({ db, checkPermissions: jira.permissions }, target),
    jobs: {
      fetchIssuePermissions: (issueId) =>
        jira.permissions(jira.issues.find((item) => item.id === issueId)!.projectId),
      lookupNames: async () => ({}),
    },
    wait: async () => jira.grantRole(),
    app: () => ({ appId: 'app-1', environmentId: 'env-1' }),
  };
});

/** Calls the setup until it is done, as the screen does. */
async function runToEnd(from = caller): Promise<{ steps: DemoStep[]; result: DemoSetupResult }> {
  const steps: DemoStep[] = [];
  for (let i = 0; i < 12; i += 1) {
    const res = await setupDemo(deps, from);
    if (!res.ok) throw new Error(`${res.code}: ${res.message}`);
    if (res.data.done) return { steps, result: res.data };
    expect(res.data.step).not.toBe(steps.at(-1));
    steps.push(res.data.step!);
  }
  throw new Error('The setup never finished.');
}

const counts = () => ({
  projects: jira.projects.length,
  statuses: jira.statuses.length,
  workflows: jira.workflows.length,
  schemes: jira.schemes.length,
  issues: jira.issues.length,
  sites: db.tables.sites.length,
  devices: db.tables.devices.length,
  links: db.tables.links.length,
  jobs: db.tables.jobs.length,
  events: db.tables.events.length,
});

describe('setupDemo for a Jira administrator', () => {
  it('creates the project, workflow, network and both work orders, one step per call', async () => {
    const { steps, result } = await runToEnd();
    expect(steps).toEqual([
      'workflow',
      'assign_workflow',
      'network',
      'bay_3_work_order',
      'ups_work_order',
    ]);
    expect(result).toEqual({
      done: true,
      step: null,
      target: 'demo_project',
      projectKey: 'DEADBUS',
      pagePath: '/jira/software/projects/DEADBUS/apps/app-1/env-1',
      workOrders: [
        { issueKey: 'DEADBUS-1', summary: 'Bay 3 breaker replacement' },
        { issueKey: 'DEADBUS-2', summary: 'Theatre UPS service' },
      ],
      gates: { isolation: true, restore: true },
    });
    const demo = jira.projects.find((item) => item.name === 'Deadbus Demo')!;
    expect(jira.schemes.find((item) => item.id === jira.schemeOf[demo.id])).toMatchObject({
      defaultWorkflow: 'Deadbus work order',
    });
    expect(db.tables.sites.map((row) => row.project_id)).toEqual([demo.id]);
    expect(db.tables.devices).toHaveLength(25);
    expect(
      db.tables.jobs.map((row) => JSON.parse(String(row.zone_json)).deviceIds),
    ).toEqual([['CB-F3'], ['UPS-1']]);
  });

  it('builds the lifecycle with no way around a gate and reuses existing statuses', async () => {
    await runToEnd();
    const [workflow] = jira.workflows;
    const nameOf = (id: string) => jira.statuses.find((item) => item.id === id)!.name;
    expect(
      workflow!.transitions.map((item) => [
        item.type,
        item.links.map((link) => nameOf(link.fromStatusReference)).join(),
        nameOf(item.toStatusReference),
        item.validators.map((rule) => rule.parameters.config).join(),
      ]),
    ).toEqual([
      ['INITIAL', '', 'Planned', ''],
      ['DIRECTED', 'Planned', 'Isolating', ''],
      ['DIRECTED', 'Isolating', 'Ready to work', '{"gate":"isolation"}'],
      ['DIRECTED', 'Ready to work', 'In Progress', ''],
      ['DIRECTED', 'In Progress', 'Work complete', ''],
      ['DIRECTED', 'Work complete', 'Re-energize', '{"gate":"restore"}'],
      ['DIRECTED', 'Re-energize', 'Done', ''],
    ]);
    expect(workflow!.transitions[2]!.validators[0]).toMatchObject({
      ruleKey: 'forge:expression-validator',
      parameters: { key: GATE_KEY },
    });
    expect(workflow!.statuses.map((item) => item.statusReference)).toContain('3');
    // The project-scoped "Planned" belongs to another project.
    expect(workflow!.statuses.map((item) => item.statusReference)).not.toContain('77');
  });

  it('adds nothing on a second run, even while the search index lags', async () => {
    const first = await runToEnd();
    const before = counts();
    jira.writes = [];
    jira.indexLags = true;
    const second = await runToEnd();
    expect(second).toEqual({ steps: [], result: first.result });
    expect(counts()).toEqual(before);
    expect(jira.writes).toEqual([]);
  });

  it.each([
    'POST project',
    'POST workflows/create',
    'POST workflowscheme',
    'PUT workflowscheme/project',
    'POST issue',
  ])('picks up where it stopped after %s fails', async (request) => {
    jira.failOnce = request;
    await expect(runToEnd()).rejects.toThrow();
    const { result } = await runToEnd();
    expect(result.workOrders).toHaveLength(2);
    expect(counts()).toMatchObject({ projects: 2, workflows: 1, schemes: 58, issues: 2, jobs: 2 });
  });

  it('finds a work order that was created but never recorded', async () => {
    await runToEnd();
    db.tables.events.length = 0;
    await runToEnd();
    expect(jira.issues).toHaveLength(2);
  });

  it('puts back only the work order that was deleted', async () => {
    await runToEnd();
    const deleted = jira.issues.shift()!;
    const { result } = await runToEnd();
    expect(jira.issues.map((item) => item.summary)).toEqual([
      'Theatre UPS service',
      deleted.summary,
    ]);
    expect(result.workOrders).toHaveLength(2);
  });

  it('leaves a changed work zone and an edited workflow as they are', async () => {
    await runToEnd();
    const job = db.tables.jobs[0]!;
    job.zone_json = JSON.stringify({ ...JSON.parse(String(job.zone_json)), deviceIds: ['F4'] });
    jira.workflows[0]!.transitions[2]!.validators = [];
    const edited = structuredClone(jira.workflows);
    const { result } = await runToEnd();
    expect(result.gates).toEqual({ isolation: false, restore: true });
    expect(jira.workflows).toEqual(edited);
    expect(JSON.parse(String(job.zone_json)).deviceIds).toEqual(['F4']);
  });

  it('creates the workflow without gates when Jira refuses the gate rules', async () => {
    jira.acceptsGateRules = false;
    const { result } = await runToEnd();
    expect(result.gates).toEqual({ isolation: false, restore: false });
    expect(jira.workflows).toHaveLength(1);
  });

  it('waits for its own administrator role in the new project', async () => {
    jira.rolesLag = true;
    const { result } = await runToEnd();
    expect(result.workOrders).toHaveLength(2);
    expect(jira.writes.filter((call) => call.includes('/role/'))).toHaveLength(1);
  });

  it('uses the next free project key', async () => {
    jira.takenKeys = ['DEADBUS', 'DEADBUS2'];
    expect((await runToEnd()).result.projectKey).toBe('DEADBUS3');
  });

  it('says what to do when the project name is in the trash', async () => {
    jira.trashedNames = ['Deadbus Demo'];
    expect(await setupDemo(deps, caller)).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('permanently delete that project'),
    });
  });

  it.each([
    [
      'the caller does not administer',
      { administer: false, lead: { accountId: 'acc-crew' } },
      'FORBIDDEN',
    ],
    ['is team-managed', { style: 'next-gen' }, 'VALIDATION_ERROR'],
  ])('does not touch a project of the same name that %s', async (_case, change, code) => {
    jira.projects.push({
      ...jira.projects[0]!,
      id: 'other',
      key: 'OTHER',
      name: 'Deadbus Demo',
      ...change,
    });
    expect(await setupDemo(deps, caller)).toMatchObject({ ok: false, code });
    expect(jira.writes).toEqual([]);
    expect(db.writes).toEqual([]);
  });

  it('does not change the workflow of a same-named project that has work items', async () => {
    jira.projects.push({ ...jira.projects[0]!, id: 'other', key: 'OTHER', name: 'Deadbus Demo' });
    jira.issues.push({ id: '1', key: 'OTHER-1', projectId: 'other', summary: 'Real work' });
    await expect(runToEnd()).rejects.toThrow(/already has work items under another workflow/);
    expect(jira.schemeOf.other).toBeUndefined();
    expect(db.writes).toEqual([]);
  });

  it('starts no new step once the time budget is spent', async () => {
    let now = 0;
    deps.clock = () => (now += 20_000);
    jira.projects.push({ ...jira.projects[0]!, id: 'other', key: 'OTHER', name: 'Deadbus Demo' });
    expect(await setupDemo(deps, caller)).toMatchObject({
      ok: true,
      data: { done: false, step: 'workflow' },
    });
    expect(jira.writes).toEqual([]);
  });
});

describe('setupDemo without a Jira administrator', () => {
  it.each([
    ['is not a Jira administrator', () => void (jira.administrator = false)],
    ['may not create projects', () => void (jira.canCreateProjects = false)],
  ])('seeds the open project when the caller %s', async (_case, arrange) => {
    arrange();
    const { result } = await runToEnd();
    expect(result).toMatchObject({
      target: 'current_project',
      projectKey: 'PLAT',
      gates: null,
      workOrders: [{ issueKey: 'PLAT-1' }, { issueKey: 'PLAT-2' }],
    });
    expect(counts()).toMatchObject({ projects: 1, workflows: 0, schemes: 57, issues: 2, devices: 25 });
    const before = counts();
    await runToEnd();
    expect(counts()).toEqual(before);
  });

  it('refuses someone who does not administer the open project', async () => {
    jira.projects[0]!.administer = false;
    expect(await setupDemo(deps, caller)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(jira.writes).toEqual([]);
    expect(db.writes).toEqual([]);
  });
});
