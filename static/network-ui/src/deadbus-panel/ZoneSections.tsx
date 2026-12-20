import type { IsolationPlan } from '../../../../src/engine';
import { activeGrounds, activeLocks, type Readiness } from '../../../../src/shared/readiness';
import type {
  ClearanceSheetData,
  JobRecord,
  JobSnapshot,
  JobZone,
} from '../../../../src/shared/types';
import { ClearanceSheetTab } from './ClearanceSheetTab';
import { listDevices, missingDevices } from './deviceLabel';
import { ZoneStatus } from './EnergyPill';
import { LocksTab } from './LocksTab';
import type { PanelTabId } from './PanelTabs';
import { PlanView } from './PlanView';
import { TestGroundsTab } from './TestGroundsTab';
import { WhyLive } from './WhyLive';

interface ZoneSectionProps {
  tab: Exclude<PanelTabId, 'log'>;
  snapshot: JobSnapshot;
  job: JobRecord;
  zone: JobZone;
  plan: IsolationPlan;
  readiness: Readiness;
  onChangeZone: () => void;
  onOpenSheet: () => void;
  onOpenPrintable: (sheet: ClearanceSheetData | null) => void;
  /** Shows the work order a write returned. */
  onSaved: (snapshot: JobSnapshot) => void;
  onReload: () => Promise<JobSnapshot | null>;
}

function Overview({
  snapshot,
  zone,
  readiness,
  onChangeZone,
}: Pick<ZoneSectionProps, 'snapshot' | 'zone' | 'readiness' | 'onChangeZone'>) {
  const held =
    activeLocks(snapshot.locks).length > 0 ||
    activeGrounds(snapshot.grounds).length > 0;
  const missing = missingDevices(snapshot.devices, zone.deviceIds);
  return (
    <div className="db-panel-stack" data-testid="zone-overview">
      <section className="db-panel-section">
        <div className="db-panel-heading-row">
          <h2 className="db-panel-heading">Work zone</h2>
          <span className="db-panel-status" data-testid="zone-status">
            Status: <ZoneStatus state={readiness.status} missing={missing.length > 0} />
          </span>
        </div>
        {snapshot.issueStatus ? (
          <p className="db-panel-note" data-testid="issue-status">
            Work order status: {snapshot.issueStatus}
          </p>
        ) : null}
        <div className="db-panel-heading-row">
          <p className="db-panel-text" data-testid="zone-names">
            {listDevices(snapshot.devices, zone.deviceIds)}
          </p>
          {snapshot.role === 'Planner' ? (
            <button
              type="button"
              id="db-change-zone"
              className="db-btn db-btn-subtle db-btn-small"
              disabled={held}
              onClick={onChangeZone}
              data-testid="change-zone-btn"
            >
              Change work zone
            </button>
          ) : null}
        </div>
        {held && snapshot.role === 'Planner' ? (
          <p className="db-panel-note">
            Remove every lock and ground before changing the work zone.
          </p>
        ) : null}
        {missing.length > 0 ? (
          <p className="db-panel-warning" role="status" data-testid="zone-missing">
            {missing.join(', ')} {missing.length === 1 ? 'is' : 'are'} no longer in the
            network, so Deadbus cannot tell whether the work zone is live.{' '}
            {snapshot.role === 'Planner'
              ? 'Open Change work zone and choose the equipment again.'
              : 'A Planner must choose the work zone again.'}
          </p>
        ) : null}
        {!readiness.planCurrent && missing.length === 0 ? (
          <p className="db-panel-warning" role="status" data-testid="plan-outdated">
            The network changed after this plan was made.{' '}
            {snapshot.role === 'Planner'
              ? 'Open Change work zone and save it again to rebuild the plan.'
              : 'A Planner must save the work zone again.'}
          </p>
        ) : null}
      </section>
      <WhyLive snapshot={snapshot} zone={zone} readiness={readiness} />
    </div>
  );
}

/** What each tab shows once the work order has a work zone. */
export function ZoneSection(props: ZoneSectionProps) {
  const {
    tab,
    snapshot,
    job,
    zone,
    plan,
    readiness,
    onOpenSheet,
    onOpenPrintable,
    onSaved,
    onReload,
  } = props;
  switch (tab) {
    case 'overview':
      return <Overview {...props} />;
    case 'plan':
      return (
        <PlanView
          snapshot={snapshot}
          zone={zone}
          plan={plan}
          readiness={readiness}
          onOpenSheet={onOpenSheet}
        />
      );
    case 'locks':
      return (
        <LocksTab
          snapshot={snapshot}
          job={job}
          plan={plan}
          readiness={readiness}
          onSaved={onSaved}
          onReload={onReload}
        />
      );
    case 'tests':
      return (
        <TestGroundsTab
          snapshot={snapshot}
          job={job}
          plan={plan}
          readiness={readiness}
          onSaved={onSaved}
          onReload={onReload}
        />
      );
    case 'sheet':
      return (
        <ClearanceSheetTab
          snapshot={snapshot}
          onOpenPrintable={onOpenPrintable}
          onSaved={onSaved}
          onReload={onReload}
        />
      );
  }
}
