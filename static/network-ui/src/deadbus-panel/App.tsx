import { useCallback, useEffect, useRef, useState } from 'react';
import { events, invoke } from '@forge/bridge';
import type { Result } from '../../../../src/shared/result';
import type {
  ClearanceSheetData,
  JobSnapshot,
  UserRole,
} from '../../../../src/shared/types';
import { DeadbusMark } from '../shared/DeadbusMark';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';
import { listDevices } from './deviceLabel';
import { EmptyState } from './EmptyState';
import { EventLog } from './EventLog';
import { PanelTabs, type PanelTabId } from './PanelTabs';
import { PrintableSheet } from './PrintableSheet';
import { ZonePicker } from './ZonePicker';
import { ZoneSection } from './ZoneSections';

const LOAD_ERROR_TITLE = 'Could not load this work order';

function NoNetworkState({ role, hasSite }: { role: UserRole; hasSite: boolean }) {
  return (
    <EmptyState
      testId="no-network-state"
      title={
        hasSite
          ? 'The Deadbus network for this project has no devices yet.'
          : 'This project has no Deadbus network yet.'
      }
      body={
        role === 'Planner'
          ? 'Open Deadbus from the project header and draw, import or seed the network. Then choose the work zone here.'
          : 'Ask a Planner (project administrator) to set up the network on the Deadbus project page.'
      }
    />
  );
}

/** What each section says before a work zone exists. */
function NoZoneSection({
  tab,
  role,
  onChooseZone,
}: {
  tab: Exclude<PanelTabId, 'log'>;
  role: UserRole;
  onChooseZone: () => void;
}) {
  switch (tab) {
    case 'overview':
      return (
        <EmptyState
          testId="no-zone-state"
          title="No work zone set for this work order."
          body={
            role === 'Planner'
              ? 'Choose the equipment to isolate so Deadbus can build the isolation plan and check the work gate.'
              : 'A Planner (project administrator) must pick the work zone before isolation can start.'
          }
          action={
            role === 'Planner' ? (
              <button
                type="button"
                id="db-choose-zone"
                className="db-btn db-btn-primary db-panel-empty-action"
                onClick={onChooseZone}
                data-testid="choose-zone-btn"
              >
                Choose work zone
              </button>
            ) : undefined
          }
        />
      );
    case 'plan':
      return (
        <EmptyState
          testId="no-plan-state"
          title="No isolation plan yet."
          body="Cut points and switching steps appear here after a Planner sets the work zone."
        />
      );
    case 'locks':
      return (
        <EmptyState
          testId="no-locks-state"
          title="No cut points to lock yet."
          body="Crew lock the plan's cut points here after a Planner sets the work zone."
        />
      );
    case 'tests':
      return (
        <EmptyState
          testId="no-tests-state"
          title="Nothing to test for dead yet."
          body="Set the work zone and lock all cut points before testing. Record test for dead before grounding."
        />
      );
    case 'sheet':
      return (
        <EmptyState
          testId="no-sheet-state"
          title="No clearance sheet yet."
          body="Set the work zone first so Deadbus can build the clearance sheet from the plan and event log."
        />
      );
  }
}

export default function App() {
  const [snapshot, setSnapshot] = useState<JobSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [tab, setTab] = useState<PanelTabId>('overview');
  const [picking, setPicking] = useState<boolean>(false);
  const [printingSheet, setPrintingSheet] = useState<boolean>(false);
  const [printableInitialSheet, setPrintableInitialSheet] =
    useState<ClearanceSheetData | null>(null);
  const requestRef = useRef<number>(0);
  const returnFocusRef = useRef<boolean>(false);
  const returnSheetFocusRef = useRef<boolean>(false);

  /** Returns the loaded snapshot, or null when it failed or a newer load took over. */
  const loadJob = useCallback(async (): Promise<JobSnapshot | null> => {
    const request = ++requestRef.current;
    setLoading(true);
    let nextBanner: BannerState | null = null;
    let loaded: JobSnapshot | null = null;
    try {
      const res = (await invoke('getJob')) as Result<JobSnapshot>;
      if (request !== requestRef.current) return null;
      if (res.ok) {
        loaded = res.data;
        setSnapshot(loaded);
      } else if (res.code === 'FORBIDDEN') {
        // Access is gone, so nothing loaded earlier may stay on screen.
        setSnapshot(null);
        nextBanner = {
          kind: 'forbidden',
          title: 'Action not permitted',
          message: res.message,
        };
      } else {
        nextBanner = {
          kind: 'error',
          title: LOAD_ERROR_TITLE,
          message: res.message,
          refCode: res.ref,
        };
      }
    } catch {
      if (request !== requestRef.current) return null;
      nextBanner = {
        kind: 'error',
        title: LOAD_ERROR_TITLE,
        message: 'The request to Deadbus failed. Check your connection and retry.',
      };
    }
    // A "saved" notice stays until it is dismissed or something fails.
    setBanner((current) =>
      nextBanner === null && current?.kind === 'info' ? current : nextBanner,
    );
    setLoading(false);
    return loaded;
  }, []);

  useEffect(() => {
    void loadJob();
    const handleFocus = () => void loadJob();
    window.addEventListener('focus', handleFocus);
    // A status change in Jira (for example Work complete) changes what the panel guides.
    let unsubscribe: (() => void) | null = null;
    let active = true;
    events
      .on('JIRA_ISSUE_CHANGED', () => void loadJob())
      .then((subscription) => {
        if (active) {
          unsubscribe = () => subscription.unsubscribe();
        } else {
          subscription.unsubscribe();
        }
      })
      .catch(() => undefined);
    return () => {
      active = false;
      unsubscribe?.();
      window.removeEventListener('focus', handleFocus);
    };
  }, [loadJob]);

  // The picker replaces the tabs, so closing it hands focus back to them.
  useEffect(() => {
    if (!picking && returnFocusRef.current) {
      returnFocusRef.current = false;
      (
        document.getElementById('db-change-zone') ??
        document.getElementById('db-choose-zone') ??
        document.getElementById('db-tab-overview')
      )?.focus();
    }
  }, [picking]);

  // The printable sheet replaces the tabs, so closing it hands focus back to the sheet tab.
  useEffect(() => {
    if (!printingSheet && returnSheetFocusRef.current) {
      returnSheetFocusRef.current = false;
      (
        document.getElementById('db-open-printable-view') ??
        document.getElementById('db-tab-sheet')
      )?.focus();
    }
  }, [printingSheet]);

  const openPicker = () => {
    setBanner((current) => (current?.kind === 'info' ? null : current));
    setPrintingSheet(false);
    setPicking(true);
  };

  const closePicker = () => {
    returnFocusRef.current = true;
    setTab('overview');
    setPicking(false);
  };

  const openPrintable = (sheet: ClearanceSheetData | null) => {
    setBanner((current) => (current?.kind === 'info' ? null : current));
    setPrintableInitialSheet(sheet);
    setPrintingSheet(true);
  };

  const closePrintable = () => {
    returnSheetFocusRef.current = true;
    setTab('sheet');
    setPrintingSheet(false);
  };

  const showSaved = (saved: JobSnapshot) => {
    // Drop any load that started before this save.
    requestRef.current += 1;
    setLoading(false);
    setSnapshot(saved);
  };

  const handleZoneSaved = (saved: JobSnapshot) => {
    showSaved(saved);
    setBanner({
      kind: 'info',
      title: 'Work zone saved',
      message: `${listDevices(saved.devices, saved.job?.zone?.deviceIds ?? [])}.`,
    });
    closePicker();
  };

  const job = snapshot?.job ?? null;

  return (
    <div className="db-panel">
      <header className="db-panel-bar db-no-print">
        <div className="db-panel-bar-left">
          <DeadbusMark size={18} />
          <h1 className="db-panel-brand">Deadbus</h1>
          {snapshot?.site ? (
            <>
              <span className="db-panel-sep" aria-hidden="true">
                /
              </span>
              <span className="db-panel-site" data-testid="site-name">
                {snapshot.site.name}
              </span>
            </>
          ) : null}
        </div>
        <div className="db-panel-bar-right">
          {snapshot ? (
            <>
              <span className="db-role-badge" data-testid="role-badge">
                {snapshot.role}
              </span>
              <button
                type="button"
                className="db-btn db-btn-subtle db-panel-refresh"
                aria-disabled={loading}
                onClick={() => {
                  if (!loading) void loadJob();
                }}
                data-testid="refresh-btn"
              >
                {loading ? 'Refreshing...' : 'Refresh'}
              </button>
            </>
          ) : null}
        </div>
      </header>

      <main className="db-panel-main">
        <div className="db-no-print">
          <StatusBanner
            banner={banner}
            onReload={() => void loadJob()}
            onDismiss={banner?.kind === 'info' ? () => setBanner(null) : undefined}
          />
        </div>

        {snapshot === null ? (
          loading ? (
            <div className="db-loading-card" role="status" data-testid="loading-state">
              <p className="db-loading-text">Loading work order...</p>
            </div>
          ) : null
        ) : snapshot.devices.length === 0 ? (
          <NoNetworkState role={snapshot.role} hasSite={snapshot.site !== null} />
        ) : picking && job ? (
          <ZonePicker
            snapshot={snapshot}
            job={job}
            onCancel={closePicker}
            onSaved={handleZoneSaved}
            onReload={async () => (await loadJob())?.job?.version ?? null}
          />
        ) : printingSheet && job?.zone && job.plan ? (
          <PrintableSheet
            initialSheet={printableInitialSheet}
            onClose={closePrintable}
          />
        ) : (
          <PanelTabs active={tab} onChange={setTab}>
            {tab === 'log' ? (
              <EventLog snapshot={snapshot} />
            ) : job?.zone && job.plan && snapshot.readiness ? (
              <ZoneSection
                tab={tab}
                snapshot={snapshot}
                job={job}
                zone={job.zone}
                plan={job.plan}
                readiness={snapshot.readiness}
                onChangeZone={openPicker}
                onOpenSheet={() => setTab('sheet')}
                onOpenPrintable={openPrintable}
                onSaved={showSaved}
                onReload={loadJob}
              />
            ) : (
              <NoZoneSection
                tab={tab}
                role={snapshot.role}
                onChooseZone={openPicker}
              />
            )}
          </PanelTabs>
        )}
      </main>
    </div>
  );
}
