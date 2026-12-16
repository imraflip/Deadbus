import type { IsolationPlan } from '../../../../src/engine';
import type { GateVerdict } from '../../../../src/shared/gateMessage';
import type { Readiness, StepProgress } from '../../../../src/shared/readiness';
import type { JobSnapshot, JobZone } from '../../../../src/shared/types';
import { listDevices } from './deviceLabel';
import { EnergyPill } from './EnergyPill';

interface PlanViewProps {
  snapshot: JobSnapshot;
  zone: JobZone;
  plan: IsolationPlan;
  readiness: Readiness;
  onOpenSheet: () => void;
}

function StepStatus({ progress }: { progress: StepProgress }) {
  return (
    <span className="db-step-status">
      {progress.state === 'next' ? (
        <span className="db-step-flag">Next step</span>
      ) : null}
      {progress.energy ? <EnergyPill state={progress.energy} /> : null}
      {progress.energy === null ||
      (progress.state !== 'done' && progress.energy === 'LIVE') ? (
        <span className="db-step-label">{progress.label}</span>
      ) : null}
    </span>
  );
}

/** The work gate's own verdict, so the panel and a refused transition always agree. */
export function ReadinessSummary({
  gate,
  actionLabel,
  onAction,
}: {
  gate: GateVerdict;
  actionLabel?: string;
  onAction?: () => void;
}) {
  const { ready, reasons } = gate;
  return (
    <div
      className={`db-readiness ${ready ? 'db-readiness-ready' : 'db-readiness-blocked'}`}
      data-testid="gate-readiness"
    >
      <p className="db-readiness-title">
        Gate readiness (Ready to work): {ready ? 'READY' : 'BLOCKED'}
      </p>
      {ready ? (
        <>
          <p className="db-panel-text">No source can reach the work zone.</p>
          <p className="db-panel-text">
            All cut points are locked, tested for dead and grounded. Ready for
            transition to Ready to work.
          </p>
          {onAction && actionLabel ? (
            <div className="db-readiness-actions">
              <button
                type="button"
                className="db-btn db-btn-primary db-btn-small"
                onClick={onAction}
                data-testid="plan-open-sheet-btn"
              >
                {actionLabel}
              </button>
            </div>
          ) : null}
        </>
      ) : (
        <ul className="db-readiness-list">
          {reasons.map((reason, index) => (
            <li key={index}>{reason.text}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** Screen 10: the saved plan, with progress from the locks, tests and grounds on record. */
export function PlanView({
  snapshot,
  zone,
  plan,
  readiness,
  onOpenSheet,
}: PlanViewProps) {
  const { devices } = snapshot;
  const total = readiness.cutPoints.length;
  const locked = readiness.cutPoints.filter((point) => point.state === 'LOCKED').length;
  const progressByIndex = new Map(readiness.steps.map((step) => [step.index, step]));
  const sheetCtaLabel =
    snapshot.role === 'Planner'
      ? 'Generate clearance sheet'
      : 'Open clearance sheet';

  return (
    <section className="db-panel-section" data-testid="plan-view">
      <div className="db-panel-heading-row">
        <h2 className="db-panel-heading">Isolation plan</h2>
        <span className="db-panel-status" data-testid="zone-status">
          Status: <EnergyPill state={readiness.status} />
        </span>
      </div>

      {snapshot.isolationGate ? (
        <ReadinessSummary
          gate={snapshot.isolationGate}
          actionLabel={sheetCtaLabel}
          onAction={onOpenSheet}
        />
      ) : null}

      <p className="db-panel-text" data-testid="plan-zone">
        <strong>Work zone:</strong> {listDevices(devices, zone.deviceIds)}
      </p>
      <p className="db-panel-text" data-testid="plan-cut-points">
        <strong>
          {total === 0
            ? 'Cut points required (0):'
            : locked === total
              ? `Cut points (${locked}/${total} LOCKED):`
              : `Cut points required (${total}):`}
        </strong>{' '}
        {total === 0
          ? 'none, no source connects to this work zone'
          : readiness.cutPoints.map((point) => point.deviceId).join(', ')}
      </p>

      <h3 className="db-panel-subheading">Switching order</h3>
      <ol className="db-steps" data-testid="switching-order">
        {plan.switchingSteps.map((step) => {
          const progress = progressByIndex.get(step.index);
          return (
            <li
              key={step.index}
              className={`db-step${progress ? ` db-step-${progress.state}` : ''}`}
              aria-current={progress?.state === 'next' ? 'step' : undefined}
            >
              <span className="db-step-number">{step.index}.</span>
              <span className="db-step-text">{step.text}</span>
              {progress ? <StepStatus progress={progress} /> : null}
            </li>
          );
        })}
      </ol>

      <h3 className="db-panel-subheading">Restore order (reverse)</h3>
      <ol className="db-steps" data-testid="restore-order">
        {plan.restoreSteps.map((step) => (
          <li key={step.index} className="db-step">
            <span className="db-step-number">{step.index}.</span>
            <span className="db-step-text">{step.text}</span>
          </li>
        ))}
      </ol>
    </section>
  );
}
