import type { UserRole } from '../../../../src/shared/types';

export type FirstRunAction = 'idle' | 'seeding' | 'creating_blank';

interface FirstRunViewProps {
  role: UserRole;
  action: FirstRunAction;
  onSeedDemo: () => void;
  onStartBlank: () => void;
}

export function FirstRunView({
  role,
  action,
  onSeedDemo,
  onStartBlank,
}: FirstRunViewProps) {
  const isBusy = action !== 'idle';
  const isPlanner = role === 'Planner';

  return (
    <section className="db-first-run" data-testid="first-run-view">
      <div className="db-first-run-card">
        <h2 className="db-first-run-heading">
          Prove equipment is dead before work starts
        </h2>

        <p className="db-first-run-body">
          Model your site as a single-line diagram. Deadbus traces every energy
          source, builds the isolation plan and holds the Jira work order until
          every cut point is locked, tested for dead and grounded.
        </p>

        {action === 'seeding' ? (
          <div className="db-first-run-progress" role="status">
            <p className="db-first-run-progress-title">
              Seeding hospital substation...
            </p>
            <p className="db-first-run-progress-desc">
              Creating buses, sources, switches and links.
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
            (project administrator) can seed or create a site network.
          </p>
        ) : null}

        <div className="db-first-run-actions">
          <button
            type="button"
            className={isPlanner ? 'db-btn db-btn-primary' : 'db-btn db-btn-subtle'}
            disabled={isBusy}
            onClick={onSeedDemo}
            data-testid="seed-demo-btn"
          >
            Seed a hospital substation
          </button>
          <button
            type="button"
            className="db-btn db-btn-subtle"
            disabled={isBusy}
            onClick={onStartBlank}
            data-testid="start-blank-btn"
          >
            Start blank
          </button>
        </div>

        <p className="db-safety-note">
          Deadbus is a planning aid that supports your site&apos;s lockout
          procedure and qualified people, not a replacement for them.
        </p>
      </div>
    </section>
  );
}
