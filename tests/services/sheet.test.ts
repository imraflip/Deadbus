import { describe, expect, it } from 'vitest';
import { planIsolation } from '../../src/engine';
import type { ConfluenceHttpResponse, ConfluenceRequester } from '../../src/services/confluence';
import { getJob, setZone } from '../../src/services/jobs';
import { applyLock, removeLock } from '../../src/services/locks';
import { buildHospitalSeedData } from '../../src/services/seed';
import {
  buildClearanceSheet,
  CLEARANCE_SHEET_DISCLAIMER,
  extractLatestSavedPage,
  formatUtcTimestamp,
  generateClearanceSheet,
  getClearanceSheet,
  renderConfluenceStorage,
  type SheetServiceDeps,
} from '../../src/services/sheet';
import { toggleDevice } from '../../src/services/sites';
import { applyGround, recordTest, removeGround } from '../../src/services/tests';
import { evaluateJob } from '../../src/shared/readiness';
import type {
  ClearanceSheetData,
  DeadTestRecord,
  EventRecord,
  GroundRecord,
  JobRecord,
  LockRecord,
  SiteDevice,
  SiteLink,
} from '../../src/shared/types';
import {
  describeEvent,
  EVENT_TYPES,
} from '../../static/network-ui/src/deadbus-panel/eventText';
import { caller, NAMES, setup } from './jobHarness';

function jsonResponse(status: number, body: unknown): ConfluenceHttpResponse {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  };
}

/**
 * Small deterministic network for exact fixture comparison (G3):
 * UTIL-1 -> CB-1 -> BUS-1 <- TIE-1 <- GEN-1
 * BUS-1 -> BAY-1 (work zone)
 * CB-1 starts closed and is opened by an event; TIE-1 starts open with no switch event.
 */
function buildFixedFixture() {
  const devices: SiteDevice[] = [
    {
      id: 'UTIL-1',
      type: 'utility_feed',
      name: 'Utility Feed 1',
      x: 0,
      y: 0,
      normalState: 'closed',
      state: 'closed',
      canSelfClose: false,
      version: 1,
    },
    {
      id: 'CB-1',
      type: 'circuit_breaker',
      name: 'Feeder Breaker 1',
      x: 100,
      y: 0,
      normalState: 'closed',
      state: 'open',
      canSelfClose: false,
      version: 2,
    },
    {
      id: 'BUS-1',
      type: 'bus',
      name: 'Main Bus 1',
      x: 200,
      y: 0,
      normalState: 'closed',
      state: 'closed',
      canSelfClose: false,
      version: 1,
    },
    {
      id: 'TIE-1',
      type: 'tie_switch',
      name: 'Bus Tie 1',
      x: 300,
      y: 0,
      normalState: 'open',
      state: 'open',
      canSelfClose: false,
      version: 1,
    },
    {
      id: 'GEN-1',
      type: 'generator',
      name: 'Standby Generator 1',
      x: 400,
      y: 0,
      normalState: 'closed',
      state: 'closed',
      canSelfClose: true,
      version: 1,
    },
  ];
  const links: SiteLink[] = [
    { id: 'L1', from: 'UTIL-1', to: 'CB-1', kind: 'cable' },
    { id: 'L2', from: 'CB-1', to: 'BUS-1', kind: 'cable' },
    { id: 'L3', from: 'BUS-1', to: 'TIE-1', kind: 'cable' },
    { id: 'L4', from: 'TIE-1', to: 'GEN-1', kind: 'cable' },
  ];

  // Plan created when CB-1 was closed and TIE-1 was already open.
  const planDevices = devices.map((d) =>
    d.id === 'CB-1' ? { ...d, state: 'closed' as const } : d,
  );
  const plan = planIsolation(
    { devices: planDevices, links },
    { deviceIds: ['BUS-1'], linkIds: [] },
    { lockedDeviceIds: [] },
  );
  if (!plan.ok) {
    throw new Error(`Expected feasible plan: ${plan.message}`);
  }

  const job: JobRecord = {
    id: 'job-fixed',
    siteId: 'site-fixed',
    issueId: '10042',
    zone: {
      deviceIds: ['BUS-1'],
      linkIds: [],
      savedAt: '2026-12-15T08:00:00.000Z',
      savedBy: 'acc-planner',
    },
    crew: [{ accountId: 'acc-crew', joinedAt: '2026-12-15T08:05:00.000Z' }],
    plan,
    planHash: 'fixed-hash',
    version: 6,
  };

  const locks: LockRecord[] = [
    {
      id: 'lock-1',
      jobId: job.id,
      deviceId: 'CB-1',
      accountId: 'acc-crew',
      appliedAt: '2026-12-15T08:06:00.000Z',
      removedAt: null,
      removedBy: null,
      removalReason: null,
    },
    {
      id: 'lock-2',
      jobId: job.id,
      deviceId: 'TIE-1',
      accountId: 'acc-crew',
      appliedAt: '2026-12-15T08:07:00.000Z',
      removedAt: null,
      removedBy: null,
      removalReason: null,
    },
    {
      id: 'lock-3',
      jobId: job.id,
      deviceId: 'CB-1',
      accountId: 'acc-ben',
      appliedAt: '2026-12-15T08:06:30.000Z',
      removedAt: '2026-12-15T08:09:00.000Z',
      removedBy: 'acc-planner',
      removalReason: 'Shift handover confirmed by phone',
    },
  ];

  const tests: DeadTestRecord[] = [
    {
      id: 'test-1',
      jobId: job.id,
      accountId: 'acc-crew',
      location: 'BUS-1',
      result: 'dead',
      recordedAt: '2026-12-15T08:10:00.000Z',
    },
  ];

  const grounds: GroundRecord[] = [
    {
      id: 'ground-1',
      jobId: job.id,
      location: 'BUS-1',
      appliedBy: 'acc-crew',
      appliedAt: '2026-12-15T08:12:00.000Z',
      removedBy: null,
      removedAt: null,
    },
  ];

  const events: EventRecord[] = [
    {
      id: 'evt-1',
      siteId: 'site-fixed',
      jobId: job.id,
      kind: 'zone_set',
      actor: 'acc-planner',
      at: '2026-12-15T08:00:00.000Z',
      payload: { deviceIds: ['BUS-1'], cutPointIds: ['CB-1', 'TIE-1'] },
    },
    {
      id: 'evt-2',
      siteId: 'site-fixed',
      jobId: null,
      kind: 'device_toggled',
      actor: 'acc-planner',
      at: '2026-12-15T08:02:00.000Z',
      payload: { deviceId: 'CB-1', prevState: 'closed', nextState: 'open' },
    },
  ];

  const people: Record<string, string> = {
    'acc-planner': 'Pat Lee',
    'acc-crew': 'Ana Silva',
    'acc-ben': 'Ben Sato',
  };

  const evaluated = evaluateJob({
    devices,
    links,
    zone: job.zone!,
    plan,
    planCurrent: true,
    crew: job.crew,
    locks,
    tests,
    grounds,
    siteEvents: [],
    people,
  });

  return {
    site: { id: 'site-fixed', name: 'North Substation' },
    devices,
    links,
    job,
    locks,
    tests,
    grounds,
    events,
    walk: evaluated.walk,
    readiness: evaluated.readiness,
    people,
    issueId: '10042',
    issueKey: 'DEMO-1',
    issueTitle: 'Main bus inspection',
    generatedAt: '2026-12-15T08:15:00.000Z',
  };
}

describe('buildClearanceSheet (pure builder against fixed fixture)', () => {
  it('matches the exact expected sheet data where every line traces to stored records', () => {
    const fixture = buildFixedFixture();
    const sheet = buildClearanceSheet(fixture);

    const expected: ClearanceSheetData = {
      title: 'Clearance sheet: DEMO-1 Main bus inspection',
      issueKey: 'DEMO-1',
      issueTitle: 'Main bus inspection',
      siteName: 'North Substation',
      generatedAt: '2026-12-15T08:15:00.000Z',
      status: 'PROVEN_DEAD',
      statusLabel: 'PROVEN DEAD',
      statusSummary: 'PROVEN DEAD (all cut points locked, tested and grounded)',
      ready: true,
      planCurrent: true,
      diagramMode: 'table',
      zoneDevices: [{ deviceId: 'BUS-1', name: 'Main Bus 1' }],
      energyTable: [
        {
          deviceId: 'BUS-1',
          name: 'Main Bus 1',
          type: 'bus',
          typeLabel: 'Bus',
          state: 'PROVEN_DEAD',
          stateLabel: 'PROVEN DEAD',
          lineStyleCue: 'Double line',
          activeLockCount: 0,
          inZone: true,
          isCutPoint: false,
        },
        {
          deviceId: 'CB-1',
          name: 'Feeder Breaker 1',
          type: 'circuit_breaker',
          typeLabel: 'Circuit breaker',
          state: 'LOCKED',
          stateLabel: 'LOCKED',
          lineStyleCue: 'Solid thin + lock',
          activeLockCount: 1,
          inZone: false,
          isCutPoint: true,
        },
        {
          deviceId: 'GEN-1',
          name: 'Standby Generator 1',
          type: 'generator',
          typeLabel: 'Generator',
          state: 'LIVE',
          stateLabel: 'LIVE',
          lineStyleCue: 'Solid thick',
          activeLockCount: 0,
          inZone: false,
          isCutPoint: false,
        },
        {
          deviceId: 'TIE-1',
          name: 'Bus Tie 1',
          type: 'tie_switch',
          typeLabel: 'Tie switch',
          state: 'LOCKED',
          stateLabel: 'LOCKED',
          lineStyleCue: 'Solid thin + lock',
          activeLockCount: 1,
          inZone: false,
          isCutPoint: true,
        },
        {
          deviceId: 'UTIL-1',
          name: 'Utility Feed 1',
          type: 'utility_feed',
          typeLabel: 'Utility feed',
          state: 'LIVE',
          stateLabel: 'LIVE',
          lineStyleCue: 'Solid thick',
          activeLockCount: 0,
          inZone: false,
          isCutPoint: false,
        },
      ],
      switchingSteps: [
        {
          index: 1,
          kind: 'open',
          deviceIds: ['CB-1'],
          text: 'Open Feeder Breaker 1',
          statusLabel: 'Done',
        },
        {
          index: 2,
          kind: 'lock',
          deviceIds: ['CB-1'],
          text: 'Lock and tag Feeder Breaker 1',
          statusLabel: 'Done',
        },
        {
          index: 3,
          kind: 'lock',
          deviceIds: ['TIE-1'],
          text: 'Lock open Bus Tie 1',
          statusLabel: 'Done',
        },
        {
          index: 4,
          kind: 'test',
          deviceIds: ['BUS-1'],
          text: 'Test for dead at Main Bus 1',
          statusLabel: 'Done',
        },
        {
          index: 5,
          kind: 'ground',
          deviceIds: ['BUS-1'],
          text: 'Apply grounds on every side at Main Bus 1',
          statusLabel: 'On',
        },
      ],
      cutPoints: [
        {
          stepIndex: 1,
          deviceId: 'CB-1',
          name: 'Feeder Breaker 1',
          type: 'circuit_breaker',
          typeLabel: 'Circuit breaker',
          switchState: 'open',
          energyState: 'LOCKED',
          energyStateLabel: 'LOCKED',
          openStepText: 'Open Feeder Breaker 1',
          lockStepText: 'Lock and tag Feeder Breaker 1',
          openedStatus: 'event',
          openedBy: 'Pat Lee',
          openedAt: '2026-12-15T08:02:00.000Z',
          openedSummary: 'Opened by Pat Lee at 2026-12-15 08:02:00 UTC',
          locks: [
            {
              lockId: 'lock-1',
              deviceId: 'CB-1',
              deviceName: 'Feeder Breaker 1',
              ownerName: 'Ana Silva',
              appliedAt: '2026-12-15T08:06:00.000Z',
              removedAt: null,
              removedByName: null,
              removalReason: null,
              active: true,
            },
            {
              lockId: 'lock-3',
              deviceId: 'CB-1',
              deviceName: 'Feeder Breaker 1',
              ownerName: 'Ben Sato',
              appliedAt: '2026-12-15T08:06:30.000Z',
              removedAt: '2026-12-15T08:09:00.000Z',
              removedByName: 'Pat Lee',
              removalReason: 'Shift handover confirmed by phone',
              active: false,
            },
          ],
        },
        {
          stepIndex: 2,
          deviceId: 'TIE-1',
          name: 'Bus Tie 1',
          type: 'tie_switch',
          typeLabel: 'Tie switch',
          switchState: 'open',
          energyState: 'LOCKED',
          energyStateLabel: 'LOCKED',
          openStepText: null,
          lockStepText: 'Lock open Bus Tie 1',
          openedStatus: 'initial_open',
          openedBy: null,
          openedAt: null,
          openedSummary: 'Open (initial state — no switch event recorded)',
          locks: [
            {
              lockId: 'lock-2',
              deviceId: 'TIE-1',
              deviceName: 'Bus Tie 1',
              ownerName: 'Ana Silva',
              appliedAt: '2026-12-15T08:07:00.000Z',
              removedAt: null,
              removedByName: null,
              removalReason: null,
              active: true,
            },
          ],
        },
      ],
      dischargeSteps: [],
      tests: [
        {
          testId: 'test-1',
          locationId: 'BUS-1',
          locationName: 'Main Bus 1',
          result: 'dead',
          resultLabel: 'DEAD',
          validity: 'current',
          validityLabel: 'Current',
          testerName: 'Ana Silva',
          recordedAt: '2026-12-15T08:10:00.000Z',
        },
      ],
      grounds: [
        {
          groundId: 'ground-1',
          locationId: 'BUS-1',
          locationName: 'Main Bus 1',
          appliedByName: 'Ana Silva',
          appliedAt: '2026-12-15T08:12:00.000Z',
          removedByName: null,
          removedAt: null,
          active: true,
        },
      ],
      supervisorRemovals: [
        {
          lockId: 'lock-3',
          deviceId: 'CB-1',
          deviceName: 'Feeder Breaker 1',
          lockOwnerName: 'Ben Sato',
          removedByName: 'Pat Lee',
          removedAt: '2026-12-15T08:09:00.000Z',
          reason: 'Shift handover confirmed by phone',
        },
      ],
      restoreSteps: [
        {
          index: 1,
          kind: 'remove_ground',
          deviceIds: ['BUS-1'],
          text: 'Remove grounds at Main Bus 1',
        },
        {
          index: 2,
          kind: 'remove_lock',
          deviceIds: ['TIE-1'],
          text: 'Remove lock and tag from Bus Tie 1',
        },
        {
          index: 3,
          kind: 'remove_lock',
          deviceIds: ['CB-1'],
          text: 'Remove lock and tag from Feeder Breaker 1',
        },
        {
          index: 4,
          kind: 'close',
          deviceIds: ['CB-1'],
          text: 'Close Feeder Breaker 1',
        },
      ],
      disclaimer: CLEARANCE_SHEET_DISCLAIMER,
    };

    expect(sheet).toEqual(expected);

    const html = renderConfluenceStorage(sheet);
    // Confluence shows the page title above the body, so the body has no title heading.
    expect(html).not.toContain('<h1>');
    expect(html).not.toContain('Clearance sheet: DEMO-1 Main bus inspection');
    expect(html).toContain('PROVEN DEAD (all cut points locked, tested and grounded)');
    expect(html).toContain('<strong>PROVEN DEAD</strong> (Double line)');
    expect(html).toContain('<strong>LOCKED</strong> (Solid thin + lock)');
    expect(html).toContain('<strong>LIVE</strong> (Solid thick)');
    expect(html).toContain('Opened by Pat Lee at 2026-12-15 08:02:00 UTC');
    expect(html).toContain('Open (initial state — no switch event recorded)');
    expect(html).toContain('Shift handover confirmed by phone');
    expect(html).toContain('Remove grounds at Main Bus 1');
    expect(html).toContain('Close Feeder Breaker 1');
    expect(html).toContain('<h2>8. Sign-off</h2>');
    expect(html).toContain(CLEARANCE_SHEET_DISCLAIMER);
    // No raw account IDs anywhere in the rendered Confluence storage XHTML.
    expect(html).not.toContain('acc-planner');
    expect(html).not.toContain('acc-crew');
    expect(html).not.toContain('acc-ben');
  });

  it('handles closed switches, outdated & superseded tests, discharge steps, and empty sections', () => {
    const seed = buildHospitalSeedData();
    const plan = planIsolation(
      { devices: seed.devices, links: seed.links },
      { deviceIds: ['UPS-1'], linkIds: [] },
      { lockedDeviceIds: [] },
    );
    if (!plan.ok) throw new Error(plan.message);

    const job: JobRecord = {
      id: 'job-ups',
      siteId: 'site-1',
      issueId: '10099',
      zone: {
        deviceIds: ['UPS-1'],
        linkIds: [],
        savedAt: '2026-12-15T09:00:00.000Z',
        savedBy: 'acc-planner',
      },
      crew: [],
      plan,
      planHash: 'hash',
      version: 2,
    };

    const tests: DeadTestRecord[] = [
      {
        id: 't-old',
        jobId: job.id,
        accountId: 'acc-missing',
        location: 'UPS-1',
        result: 'dead',
        recordedAt: '2026-12-15T08:50:00.000Z', // before zone.savedAt
      },
      {
        id: 't-1',
        jobId: job.id,
        accountId: 'acc-crew',
        location: 'UPS-1',
        result: 'not_dead',
        recordedAt: '2026-12-15T09:05:00.000Z', // superseded by t-2
      },
      {
        id: 't-2',
        jobId: job.id,
        accountId: 'acc-crew',
        location: 'UPS-1',
        result: 'dead',
        recordedAt: '2026-12-15T09:10:00.000Z', // outdated because cut points unlocked
      },
    ];

    const evaluated = evaluateJob({
      devices: seed.devices,
      links: seed.links,
      zone: job.zone!,
      plan,
      planCurrent: true,
      crew: [],
      locks: [],
      tests,
      grounds: [],
      siteEvents: [],
      people: { 'acc-crew': 'Ana Silva' },
    });

    const sheet = buildClearanceSheet({
      site: { id: 'site-1', name: 'Hospital Substation' },
      devices: seed.devices,
      links: seed.links,
      job,
      locks: [],
      tests,
      grounds: [],
      events: [],
      walk: evaluated.walk,
      readiness: evaluated.readiness,
      people: { 'acc-crew': 'Ana Silva' },
      issueId: '10099',
      issueKey: null,
      issueTitle: null,
      generatedAt: '2026-12-15T09:15:00.000Z',
    });

    expect(sheet.title).toBe('Clearance sheet: 10099');
    expect(sheet.dischargeSteps).toEqual([
      {
        stepIndex: 5,
        deviceIds: ['UPS-1'],
        text: 'Discharge stored energy in Operating Theatre UPS-1',
      },
    ]);
    expect(sheet.cutPoints.map((c) => c.openedSummary)).toEqual([
      'Closed (not opened)',
      'Closed (not opened)',
    ]);
    expect(sheet.tests.map((t) => [t.testId, t.validity, t.validityLabel, t.testerName])).toEqual([
      ['t-old', 'outdated', 'Outdated (before current work zone)', 'Former user'],
      ['t-1', 'superseded', 'Superseded by newer test', 'Ana Silva'],
      ['t-2', 'outdated', 'Outdated (network or locks changed)', 'Ana Silva'],
    ]);
    expect(sheet.supervisorRemovals).toEqual([]);

    const html = renderConfluenceStorage(sheet);
    expect(html).toContain('<h3>Stored-energy discharge</h3>');
    expect(html).toContain('Discharge stored energy in Operating Theatre UPS-1');
    expect(html).toContain('<p>No grounds recorded.</p>');
    expect(html).toContain('<h2>6. Supervisor lock removals</h2><p>None</p>');
    expect(html).not.toContain('acc-missing');
  });

  it('XML-escapes all dynamic fields in Confluence storage XHTML', () => {
    const fixture = buildFixedFixture();
    fixture.issueTitle = 'Bay 3 <Breaker> & "Tie" \'Test\'';
    fixture.site.name = 'Plant <A & B>';
    fixture.people['acc-planner'] = 'Pat <Admin> & Co';
    fixture.locks[2]!.removalReason = 'Owner left <early> & "signed" off';

    const sheet = buildClearanceSheet(fixture);
    const html = renderConfluenceStorage(sheet);

    expect(html).toContain(
      'DEMO-1 — Bay 3 &lt;Breaker&gt; &amp; &quot;Tie&quot; &#39;Test&#39;',
    );
    expect(html).toContain('Plant &lt;A &amp; B&gt;');
    expect(html).toContain('Pat &lt;Admin&gt; &amp; Co');
    expect(html).toContain('Owner left &lt;early&gt; &amp; &quot;signed&quot; off');
    expect(html).not.toContain('<Breaker>');
    expect(html).not.toContain('<Admin>');
    expect(html).not.toContain('<early>');
  });

  it('extracts the newest saved Confluence page ref regardless of event ordering', () => {
    const events: EventRecord[] = [
      {
        id: 'e2',
        siteId: 's1',
        jobId: 'j1',
        kind: 'clearance_sheet_saved',
        actor: 'acc-planner',
        at: '2026-12-15T10:05:00.000Z',
        payload: {
          pageId: '501',
          spaceId: '10',
          spaceKey: 'OPS',
          spaceName: 'Electrical Ops',
          title: 'Clearance sheet: DEMO-1 Bay 3',
          version: 2,
          webUrl: 'https://demo.atlassian.net/wiki/spaces/OPS/pages/501/Sheet',
          diagramMode: 'table',
          action: 'updated',
        },
      },
      {
        id: 'e1',
        siteId: 's1',
        jobId: 'j1',
        kind: 'clearance_sheet_saved',
        actor: 'acc-planner',
        at: '2026-12-15T10:00:00.000Z',
        payload: {
          pageId: '501',
          spaceId: '10',
          spaceKey: 'OPS',
          spaceName: 'Electrical Ops',
          title: 'Clearance sheet: DEMO-1 Bay 3',
          version: 1,
          webUrl: 'https://demo.atlassian.net/wiki/spaces/OPS/pages/501/Sheet',
          diagramMode: 'table',
          action: 'created',
        },
      },
    ];
    expect(extractLatestSavedPage(events)).toMatchObject({
      pageId: '501',
      version: 2,
      spaceKey: 'OPS',
      savedAt: '2026-12-15T10:05:00.000Z',
    });
    expect(formatUtcTimestamp('2026-12-15T10:05:00.000Z')).toBe(
      '2026-12-15 10:05:00 UTC',
    );
  });
});

describe('getClearanceSheet and generateClearanceSheet orchestration', () => {
  it('reads sheet without SQL writes, resolves switch-opener names, and refuses strangers', async () => {
    const { db, deps } = await setup();
    let tick = 0;
    const nextTime = () => new Date(Date.UTC(2026, 11, 15, 3, ++tick)).toISOString();
    deps.now = nextTime;

    await getJob(deps, caller('acc-planner'));
    await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    const row = db.tables.devices.find((d) => d.id === 'CB-UPS-IN')!;
    await toggleDevice(
      {
        db,
        now: nextTime,
        checkPermissions: async () => ({
          administerProjects: true,
          editIssues: true,
          browseProjects: true,
        }),
      },
      caller('acc-planner'),
      { deviceId: 'CB-UPS-IN', nextState: 'open', version: Number(row.version) },
    );

    const sheetDeps: SheetServiceDeps = {
      ...deps,
      fetchIssueSummary: async () => 'Theatre UPS service',
    };

    db.history.length = 0;
    const viewerRes = await getClearanceSheet(sheetDeps, caller('acc-viewer'));
    expect(viewerRes.ok).toBe(true);
    expect(db.writes).toEqual([]);
    if (viewerRes.ok) {
      expect(viewerRes.data.hasZone).toBe(true);
      expect(viewerRes.data.page).toBeNull();
      expect(viewerRes.data.sheet?.title).toBe('Clearance sheet: PLAT-1 Theatre UPS service');
      const cbIn = viewerRes.data.sheet?.cutPoints.find((c) => c.deviceId === 'CB-UPS-IN');
      expect(cbIn?.openedBy).toBe(NAMES['acc-planner']);
      expect(cbIn?.openedStatus).toBe('event');
    }

    const strangerRes = await getClearanceSheet(sheetDeps, caller('acc-stranger'));
    expect(strangerRes).toMatchObject({ ok: false, code: 'FORBIDDEN' });
  });

  it('creates v1, updates same pageId on regenerate with live version + 1 after new events, and never creates a second page', async () => {
    const { db, deps } = await setup();
    let tick = 0;
    const nextTime = () => new Date(Date.UTC(2026, 11, 15, 4, ++tick)).toISOString();
    deps.now = nextTime;

    await getJob(deps, caller('acc-planner'));
    await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    // Open both UPS breakers.
    for (const deviceId of ['CB-UPS-IN', 'CB-UPS-OUT']) {
      const row = db.tables.devices.find((d) => d.id === deviceId)!;
      await toggleDevice(
        {
          db,
          now: nextTime,
          checkPermissions: async () => ({
            administerProjects: true,
            editIssues: true,
            browseProjects: true,
          }),
        },
        caller('acc-planner'),
        { deviceId, nextState: 'open', version: Number(row.version) },
      );
    }

    // Fake Confluence store tracking all pages created.
    const pages = new Map<
      string,
      { id: string; spaceId: string; title: string; version: number; html: string }
    >();
    let nextPageNum = 500;
    let createCalls = 0;
    let updateCalls = 0;

    const requestConfluence: ConfluenceRequester = async (path, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path.value === '/wiki/api/v2/spaces/10') {
        return jsonResponse(200, {
          id: '10',
          key: 'OPS',
          name: 'Electrical Ops',
          _links: { base: 'https://demo.atlassian.net/wiki' },
        });
      }
      if (method === 'GET' && path.value.startsWith('/wiki/api/v2/spaces/10/pages')) {
        return jsonResponse(200, {
          results: [...pages.values()].map((p) => ({
            id: p.id,
            spaceId: p.spaceId,
            title: p.title,
            version: { number: p.version },
            _links: { webui: `/spaces/OPS/pages/${p.id}/Sheet` },
          })),
          _links: { base: 'https://demo.atlassian.net/wiki' },
        });
      }
      if (method === 'POST' && path.value === '/wiki/api/v2/pages') {
        createCalls += 1;
        const body = JSON.parse(String(init?.body)) as {
          spaceId: string;
          title: string;
          body: { value: string };
        };
        const id = String(++nextPageNum);
        pages.set(id, {
          id,
          spaceId: body.spaceId,
          title: body.title,
          version: 1,
          html: body.body.value,
        });
        return jsonResponse(200, {
          id,
          spaceId: body.spaceId,
          title: body.title,
          version: { number: 1 },
          _links: {
            base: 'https://demo.atlassian.net/wiki',
            webui: `/spaces/OPS/pages/${id}/Sheet`,
          },
        });
      }
      if (method === 'GET' && path.value.startsWith('/wiki/api/v2/pages/')) {
        const id = path.value.split('/').pop()!;
        const found = pages.get(id);
        if (!found) return jsonResponse(404, { message: 'Not found' });
        return jsonResponse(200, {
          id: found.id,
          spaceId: found.spaceId,
          title: found.title,
          version: { number: found.version },
          _links: { webui: `/spaces/OPS/pages/${found.id}/Sheet` },
        });
      }
      if (method === 'PUT' && path.value.startsWith('/wiki/api/v2/pages/')) {
        updateCalls += 1;
        const id = path.value.split('/').pop()!;
        const found = pages.get(id);
        if (!found) return jsonResponse(404, { message: 'Not found' });
        const body = JSON.parse(String(init?.body)) as {
          title: string;
          body: { value: string };
          version: { number: number };
        };
        expect(body.version.number).toBe(found.version + 1);
        found.title = body.title;
        found.version = body.version.number;
        found.html = body.body.value;
        return jsonResponse(200, {
          id: found.id,
          spaceId: found.spaceId,
          title: found.title,
          version: { number: found.version },
          _links: { webui: `/spaces/OPS/pages/${found.id}/Sheet` },
        });
      }
      return jsonResponse(404, {});
    };

    const sheetDeps: SheetServiceDeps = {
      ...deps,
      requestConfluence,
      fetchIssueSummary: async () => 'Theatre UPS service',
    };

    // First Generate -> creates v1.
    const first = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '10',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.data.action).toBe('created');
    expect(first.data.page).toMatchObject({
      pageId: '501',
      spaceId: '10',
      spaceKey: 'OPS',
      spaceName: 'Electrical Ops',
      version: 1,
      webUrl: 'https://demo.atlassian.net/wiki/spaces/OPS/pages/501/Sheet',
      diagramMode: 'table',
    });
    expect(createCalls).toBe(1);
    expect(updateCalls).toBe(0);

    // Crew applies locks, records dead test, applies and removes ground, Planner overrides a lock.
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    await applyLock(deps, caller('acc-crew'), {
      deviceId: 'CB-UPS-OUT',
      version: Number(db.tables.jobs[0]!.version),
    });
    await applyLock(deps, caller('acc-ben'), {
      deviceId: 'CB-UPS-IN',
      version: Number(db.tables.jobs[0]!.version),
    });
    const benLockId = String(db.tables.locks.at(-1)!.id);
    await removeLock(deps, caller('acc-planner'), {
      lockId: benLockId,
      reason: 'Called out to another ward',
      version: Number(db.tables.jobs[0]!.version),
    });
    await recordTest(deps, caller('acc-crew'), {
      location: 'UPS-1',
      result: 'dead',
      version: Number(db.tables.jobs[0]!.version),
    });
    await applyGround(deps, caller('acc-crew'), {
      location: 'UPS-1',
      version: Number(db.tables.jobs[0]!.version),
    });
    const groundId = String(db.tables.grounds[0]!.id);
    await removeGround(deps, caller('acc-crew'), {
      groundId,
      version: Number(db.tables.jobs[0]!.version),
    });

    // Simulate someone manually editing the Confluence page to v3 before Regenerate.
    pages.get('501')!.version = 3;

    // Regenerate -> reads live v3, updates SAME pageId 501 to v4, even if another spaceId is passed.
    const second = await generateClearanceSheet(sheetDeps, caller('acc-planner'), {
      spaceId: '999',
      version: Number(db.tables.jobs[0]!.version),
    });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.data.action).toBe('updated');
    expect(second.data.page.pageId).toBe('501');
    expect(second.data.page.version).toBe(4);
    expect(second.data.page.webUrl).toBe(
      'https://demo.atlassian.net/wiki/spaces/OPS/pages/501/Sheet',
    );
    expect(createCalls).toBe(1);
    expect(updateCalls).toBe(1);
    expect(pages.size).toBe(1);

    const updatedHtml = pages.get('501')!.html;
    expect(updatedHtml).toContain('Called out to another ward');
    expect(updatedHtml).toContain('Ana Silva');
    expect(updatedHtml).toContain('Ben Sato');

    // getClearanceSheet now returns the stored v4 page reference.
    const reloaded = await getClearanceSheet(sheetDeps, caller('acc-viewer'));
    expect(reloaded.ok && reloaded.data.page).toMatchObject({
      pageId: '501',
      version: 4,
    });
  });

  it('recovers cleanly on retry when Confluence already created the page before the local event was saved', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    let postCalled = false;
    let putCalled = false;
    const requestConfluence: ConfluenceRequester = async (path, init) => {
      const method = init?.method ?? 'GET';
      if (method === 'GET' && path.value === '/wiki/api/v2/spaces/10') {
        return jsonResponse(200, {
          id: '10',
          key: 'OPS',
          name: 'Electrical Ops',
          _links: { base: 'https://demo.atlassian.net/wiki' },
        });
      }
      if (method === 'GET' && path.value.startsWith('/wiki/api/v2/spaces/10/pages')) {
        return jsonResponse(200, {
          results: [
            {
              id: '777',
              spaceId: '10',
              title: 'Clearance sheet: PLAT-1 Theatre UPS service',
              version: { number: 1 },
              _links: { webui: '/spaces/OPS/pages/777/Sheet' },
            },
          ],
          _links: { base: 'https://demo.atlassian.net/wiki' },
        });
      }
      if (method === 'POST') {
        postCalled = true;
        return jsonResponse(400, { message: 'Duplicate title' });
      }
      if (method === 'PUT' && path.value === '/wiki/api/v2/pages/777') {
        putCalled = true;
        return jsonResponse(200, {
          id: '777',
          spaceId: '10',
          title: 'Clearance sheet: PLAT-1 Theatre UPS service',
          version: { number: 2 },
          _links: { webui: '/spaces/OPS/pages/777/Sheet' },
        });
      }
      return jsonResponse(404, {});
    };

    const res = await generateClearanceSheet(
      {
        ...deps,
        requestConfluence,
        fetchIssueSummary: async () => 'Theatre UPS service',
      },
      caller('acc-planner'),
      { spaceId: '10', version: Number(db.tables.jobs[0]!.version) },
    );
    expect(res.ok).toBe(true);
    expect(postCalled).toBe(false);
    expect(putCalled).toBe(true);
    if (res.ok) {
      expect(res.data.action).toBe('updated');
      expect(res.data.page.pageId).toBe('777');
      expect(res.data.page.version).toBe(2);
    }
  });

  it('maps Confluence 403, 404 deleted page, and not-connected errors to plain messages without raw API text', async () => {
    const { db, deps } = await setup();
    await getJob(deps, caller('acc-planner'));
    await setZone(deps, caller('acc-planner'), {
      deviceIds: ['UPS-1'],
      version: Number(db.tables.jobs[0]!.version),
    });

    const forbidden = await generateClearanceSheet(
      {
        ...deps,
        fetchIssueSummary: async () => 'Theatre UPS service',
        requestConfluence: async () =>
          jsonResponse(403, { error: 'RAW_CONFLUENCE_FORBIDDEN_TOKEN' }),
      },
      caller('acc-planner'),
      { spaceId: '10', version: Number(db.tables.jobs[0]!.version) },
    );
    expect(forbidden).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    if (!forbidden.ok) {
      expect(forbidden.message).not.toContain('RAW_CONFLUENCE_FORBIDDEN_TOKEN');
      expect(forbidden.message).toContain('printable view');
    }

    const notConnected = await generateClearanceSheet(
      {
        ...deps,
        fetchIssueSummary: async () => 'Theatre UPS service',
        requestConfluence: async () => {
          const e = new Error('Product confluence not allowed');
          e.name = 'RequestProductNotAllowedError';
          throw e;
        },
      },
      caller('acc-planner'),
      { spaceId: '10', version: Number(db.tables.jobs[0]!.version) },
    );
    expect(notConnected).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (!notConnected.ok) {
      expect(notConnected.message).not.toContain('RequestProductNotAllowedError');
      expect(notConnected.message).toContain('not connected');
    }

    // Record a saved page event, then simulate the Confluence page being deleted (404).
    const first = await generateClearanceSheet(
      {
        ...deps,
        fetchIssueSummary: async () => 'Theatre UPS service',
        requestConfluence: async (path, init) => {
          const method = init?.method ?? 'GET';
          if (method === 'GET' && path.value === '/wiki/api/v2/spaces/10') {
            return jsonResponse(200, {
              id: '10',
              key: 'OPS',
              name: 'Electrical Ops',
              _links: { base: 'https://demo.atlassian.net/wiki' },
            });
          }
          if (method === 'GET' && path.value.startsWith('/wiki/api/v2/spaces/10/pages')) {
            return jsonResponse(200, { results: [] });
          }
          return jsonResponse(200, {
            id: '888',
            spaceId: '10',
            title: 'Clearance sheet: PLAT-1 Theatre UPS service',
            version: { number: 1 },
            _links: {
              base: 'https://demo.atlassian.net/wiki',
              webui: '/spaces/OPS/pages/888/Sheet',
            },
          });
        },
      },
      caller('acc-planner'),
      { spaceId: '10', version: Number(db.tables.jobs[0]!.version) },
    );
    expect(first.ok).toBe(true);

    const errorOnly = await generateClearanceSheet(
      {
        ...deps,
        fetchIssueSummary: async () => 'Theatre UPS service',
        requestConfluence: async () =>
          jsonResponse(500, { message: 'RAW_500' }),
      },
      caller('acc-planner'),
      { spaceId: '10', version: Number(db.tables.jobs[0]!.version) },
    );
    expect(errorOnly).toMatchObject({ ok: false });
    if (!errorOnly.ok) {
      expect(errorOnly.message).not.toContain('RAW_500');
    }

    // The linked page 888 was deleted in Confluence, so it sits in the trash: Confluence
    // still returns it with status "trashed" and refuses updates (404). Regenerating
    // recreates it in the same space.
    const calls: string[] = [];
    const recreated = await generateClearanceSheet(
      {
        ...deps,
        fetchIssueSummary: async () => 'Theatre UPS service',
        requestConfluence: async (path, init) => {
          const method = init?.method ?? 'GET';
          calls.push(`${method} ${path.value}`);
          if (method === 'GET' && path.value === '/wiki/api/v2/pages/888') {
            return jsonResponse(200, {
              id: '888',
              spaceId: '10',
              status: 'trashed',
              title: 'Clearance sheet: PLAT-1 Theatre UPS service',
              version: { number: 1 },
              _links: {
                base: 'https://demo.atlassian.net/wiki',
                webui: '/spaces/OPS/pages/888/Sheet',
              },
            });
          }
          if (method === 'PUT' && path.value === '/wiki/api/v2/pages/888') {
            return jsonResponse(404, { message: 'Page 888 is in the trash RAW_404' });
          }
          if (method === 'GET' && path.value === '/wiki/api/v2/spaces/10') {
            return jsonResponse(200, {
              id: '10',
              key: 'OPS',
              name: 'Electrical Ops',
              _links: { base: 'https://demo.atlassian.net/wiki' },
            });
          }
          if (method === 'GET' && path.value.startsWith('/wiki/api/v2/spaces/10/pages')) {
            return jsonResponse(200, { results: [] });
          }
          if (method === 'POST' && path.value === '/wiki/api/v2/pages') {
            return jsonResponse(200, {
              id: '999',
              spaceId: '10',
              title: 'Clearance sheet: PLAT-1 Theatre UPS service',
              version: { number: 1 },
              _links: {
                base: 'https://demo.atlassian.net/wiki',
                webui: '/spaces/OPS/pages/999/Sheet',
              },
            });
          }
          return jsonResponse(500, { message: 'unexpected' });
        },
      },
      caller('acc-planner'),
      { version: Number(db.tables.jobs[0]!.version) },
    );
    expect(recreated.ok).toBe(true);
    if (recreated.ok) {
      expect(recreated.data.action).toBe('created');
      expect(recreated.data.page.pageId).toBe('999');
      expect(recreated.data.page.spaceKey).toBe('OPS');
    }
    expect(calls).toContain('POST /wiki/api/v2/pages');
    expect(calls.some((c) => c.startsWith('PUT '))).toBe(false);

    // The space is gone too: a plain message, no raw API text.
    const spaceGone = await generateClearanceSheet(
      {
        ...deps,
        fetchIssueSummary: async () => 'Theatre UPS service',
        requestConfluence: async () =>
          jsonResponse(404, { message: 'Gone RAW_404' }),
      },
      caller('acc-planner'),
      { version: Number(db.tables.jobs[0]!.version) },
    );
    expect(spaceGone).toMatchObject({ ok: false, code: 'NOT_FOUND' });
    if (!spaceGone.ok) {
      expect(spaceGone.message).not.toContain('RAW_404');
      expect(spaceGone.message).toContain('could not be found');
    }
  });
});

describe('eventText clearance_sheet_saved formatting and filter', () => {
  it('registers the Clearance sheet filter and formats created and updated events', () => {
    expect(EVENT_TYPES).toContainEqual({ id: 'sheet', label: 'Clearance sheet' });

    const created = describeEvent(
      {
        id: 'e1',
        siteId: 's1',
        jobId: 'j1',
        kind: 'clearance_sheet_saved',
        actor: 'acc-planner',
        at: '2026-12-15T10:00:00.000Z',
        payload: {
          action: 'created',
          version: 1,
          spaceName: 'Electrical Ops',
          spaceKey: 'OPS',
          title: 'Clearance sheet: DEMO-1 Bay 3 breaker replacement',
        },
      },
      [],
      (id) => NAMES[id] ?? id,
    );
    expect(created).toEqual({
      types: ['sheet'],
      title: 'Clearance sheet created (v1)',
      equipment: 'Electrical Ops (OPS)',
      details: ['"Clearance sheet: DEMO-1 Bay 3 breaker replacement"'],
    });

    const updated = describeEvent(
      {
        id: 'e2',
        siteId: 's1',
        jobId: 'j1',
        kind: 'clearance_sheet_saved',
        actor: 'acc-planner',
        at: '2026-12-15T10:05:00.000Z',
        payload: {
          action: 'updated',
          version: 2,
          spaceName: 'Electrical Ops',
          spaceKey: 'OPS',
          title: 'Clearance sheet: DEMO-1 Bay 3 breaker replacement',
        },
      },
      [],
      (id) => NAMES[id] ?? id,
    );
    expect(updated).toEqual({
      types: ['sheet'],
      title: 'Clearance sheet updated (v2)',
      equipment: 'Electrical Ops (OPS)',
      details: ['"Clearance sheet: DEMO-1 Bay 3 breaker replacement"'],
    });
  });
});

describe('partial restore in clearance sheet and Confluence storage format', () => {
  it('emits live partial restore steps in getClearanceSheet and renderConfluenceStorage when another open job needs a switch', async () => {
    const { db, deps: baseDeps } = await setup();
    let tick = 0;
    const now = () => new Date(Date.UTC(2026, 11, 16, 11, ++tick)).toISOString();
    let jobBStatus = 'Isolating';
    let jobBCategory = 'indeterminate';

    const lookupIssues = async (issueIds: readonly string[]) =>
      Object.fromEntries(
        issueIds.flatMap((id) =>
          id === '10002'
            ? [
                [
                  id,
                  {
                    issueId: '10002',
                    key: 'DEADBUS-2',
                    summary: 'Theatre UPS service',
                    status: jobBStatus,
                    statusCategoryKey: jobBCategory,
                    orphaned: false,
                  },
                ],
              ]
            : [],
        ),
      );

    const jobDeps = { ...baseDeps, now, lookupIssues };
    const jobAPlanner = {
      ...caller('acc-planner'),
      issueId: '10001',
      issueKey: 'DEADBUS-1',
    };
    const jobBPlanner = {
      ...caller('acc-planner'),
      issueId: '10002',
      issueKey: 'DEADBUS-2',
    };
    const jobBCrew = {
      ...caller('acc-ben'),
      issueId: '10002',
      issueKey: 'DEADBUS-2',
    };

    const versionOf = (issueId: string) =>
      Number(db.tables.jobs.find((row) => row.issue_id === issueId)!.version);

    await getJob(jobDeps, jobAPlanner);
    await setZone(jobDeps, jobAPlanner, {
      deviceIds: ['CB-F3'],
      version: versionOf('10001'),
    });
    await getJob(jobDeps, jobBPlanner);
    await setZone(jobDeps, jobBPlanner, {
      deviceIds: ['UPS-1'],
      version: versionOf('10002'),
    });

    for (const id of ['ATS-1', 'CB-UPS-IN', 'DS-SOLAR', 'TIE-1', 'CB-UPS-OUT']) {
      db.tables.devices.find((row) => row.id === id)!.state = 'open';
    }
    await applyLock(jobDeps, jobBCrew, {
      deviceId: 'CB-UPS-IN',
      version: versionOf('10002'),
    });

    const sheetDeps: SheetServiceDeps = {
      db,
      fetchIssuePermissions: baseDeps.fetchIssuePermissions,
      fetchIssueSummary: async () => 'Bay 3 breaker replacement',
      lookupNames: async () => NAMES,
      lookupIssues,
      now,
    };

    const activeRes = await getClearanceSheet(sheetDeps, jobAPlanner);
    expect(activeRes.ok).toBe(true);
    if (!activeRes.ok) return;
    const sheet = activeRes.data.sheet!;

    expect(sheet.restoreSteps.slice(-3)).toEqual([
      {
        index: 6,
        kind: 'close',
        deviceIds: ['DS-SOLAR'],
        text: 'Close Solar Disconnect DS-SOLAR',
      },
      {
        index: 7,
        kind: 'close',
        deviceIds: ['ATS-1'],
        text: 'Close Transfer Switch ATS-1',
      },
      {
        index: 8,
        kind: 'hold_open',
        deviceIds: ['CB-UPS-IN'],
        text: 'Leave CB-UPS-IN open: DEADBUS-2 still needs it',
        heldBy: ['DEADBUS-2'],
      },
    ]);
    // Energy table reflects cross-job active lock on CB-UPS-IN.
    expect(
      sheet.energyTable.find((row) => row.deviceId === 'CB-UPS-IN')?.activeLockCount,
    ).toBe(1);

    const html = renderConfluenceStorage(sheet);
    expect(html).toContain(
      '<li><strong>[Hold open]</strong> Leave CB-UPS-IN open: DEADBUS-2 still needs it</li>',
    );
    expect(html).toContain('<li>Close Solar Disconnect DS-SOLAR</li>');
    expect(html).toContain('<li>Close Transfer Switch ATS-1</li>');

    // Once Job B removes its lock and moves to Done, Job A's sheet restores CB-UPS-IN normally.
    const lockId = String(db.tables.locks[0]!.id);
    await removeLock(jobDeps, jobBCrew, {
      lockId,
      version: versionOf('10002'),
    });
    jobBStatus = 'Done';
    jobBCategory = 'done';

    const doneRes = await getClearanceSheet(sheetDeps, jobAPlanner);
    expect(doneRes.ok).toBe(true);
    if (!doneRes.ok) return;
    expect(doneRes.data.sheet!.restoreSteps.at(-1)).toEqual({
      index: 8,
      kind: 'close',
      deviceIds: ['CB-UPS-IN'],
      text: 'Close UPS Input Breaker CB-UPS-IN',
    });

    // Untouched Planned Job B with zero locks also does not hold switches open.
    jobBStatus = 'Planned';
    jobBCategory = 'new';
    const plannedRes = await getClearanceSheet(sheetDeps, jobAPlanner);
    expect(plannedRes.ok).toBe(true);
    if (!plannedRes.ok) return;
    expect(
      plannedRes.data.sheet!.restoreSteps.some((step) => step.kind === 'hold_open'),
    ).toBe(false);
  });
});
