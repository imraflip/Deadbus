import type { DemoStep, UserRole } from '../../../../src/shared/types';
import { DeadbusMark, LockInlineIcon } from '../shared/DeadbusMark';
import { ENERGY_STYLE_MAP, LEGEND_ORDER } from '../shared/diagram/energyStyles';

export type FirstRunAction = 'idle' | 'seeding' | 'creating_blank';

const STEP_TEXT: Record<DemoStep, string> = {
  workflow: 'Creating the work order workflow.',
  assign_workflow: 'Assigning the workflow to Deadbus Demo.',
  network: 'Creating buses, sources, switches and links.',
  bay_3_work_order: 'Creating the work order "Bay 3 breaker replacement".',
  ups_work_order: 'Creating the work order "Theatre UPS service".',
};

interface FirstRunViewProps {
  role: UserRole;
  action: FirstRunAction;
  /** Null until the server has settled which project the demo goes into. */
  demoStep: DemoStep | null;
  onSeedDemo: () => void;
  onStartBlank: () => void;
}

export function FirstRunView({
  role,
  action,
  demoStep,
  onSeedDemo,
  onStartBlank,
}: FirstRunViewProps) {
  const isBusy = action !== 'idle';
  const isPlanner = role === 'Planner';

  return (
    <section className="db-first-run" data-testid="first-run-view">
      <div className="db-first-run-card">
        <div className="db-first-run-header">
          <DeadbusMark size={36} />
          <h2 className="db-first-run-heading">
            Prove equipment is dead before work starts
          </h2>
        </div>

        <p className="db-first-run-body">
          Model your site as a single-line diagram. Deadbus traces every energy
          source, builds the isolation plan and holds the Jira work order until
          every cut point is locked, tested for dead and grounded.
        </p>

        <ul
          className="db-first-run-states"
          aria-label="Energy state summary"
        >
          {LEGEND_ORDER.map((state) => {
            const spec = ENERGY_STYLE_MAP[state];
            return (
              <li key={state} className="db-first-run-state-item">
                <span
                  className={`db-pill ${spec.badgeClass}`}
                  data-energy-state={state}
                >
                  {spec.showLockGlyph ? <LockInlineIcon size={10} /> : null}
                  <span>{spec.label}</span>
                </span>
              </li>
            );
          })}
        </ul>

        {action === 'seeding' ? (
          <div className="db-first-run-progress" role="status">
            <p className="db-first-run-progress-title">
              Seeding hospital substation...
            </p>
            <p className="db-first-run-progress-desc">
              {demoStep ? STEP_TEXT[demoStep] : 'Opening or creating the demo project.'}
            </p>
          </div>
        ) : null}

        {action === 'creating_blank' ? (
          <div className="db-first-run-progress" role="status">
            <p className="db-first-run-progress-title">
              Creating blank site...
            </p>
          </div>
        ) : null}

        {!isPlanner ? (
          <p className="db-first-run-readonly-note">
            No substation network exists for this project yet. Only a Planner
            (project administrator) can set up the demo or start a blank network.
          </p>
        ) : null}

        <div className="db-first-run-actions">
          <button
            type="button"
            className={isPlanner ? 'db-btn db-btn-primary' : 'db-btn db-btn-subtle'}
            disabled={isBusy || !isPlanner}
            onClick={onSeedDemo}
            data-testid="seed-demo-btn"
          >
            Set up hospital demo
          </button>
          <button
            type="button"
            className="db-btn db-btn-subtle"
            disabled={isBusy || !isPlanner}
            onClick={onStartBlank}
            data-testid="start-blank-btn"
          >
            Start blank
          </button>
        </div>

        <div className="db-first-run-footer">
          <p className="db-safety-note">
            Deadbus is a planning aid that supports your site&apos;s lockout
            procedure and qualified people, not a replacement for them.
          </p>
        </div>
      </div>
    </section>
  );
}
