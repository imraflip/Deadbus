import type { UserRole } from '../../../../src/shared/types';

export type SaveIndicator = 'idle' | 'saving' | 'saved';

interface NetworkToolbarProps {
  siteName: string | null;
  role: UserRole | null;
  saveIndicator: SaveIndicator;
  legendOpen: boolean;
  onToggleLegend: () => void;
}

export function NetworkToolbar({
  siteName,
  role,
  saveIndicator,
  legendOpen,
  onToggleLegend,
}: NetworkToolbarProps) {
  const isReadOnly = role !== null && role !== 'Planner';

  return (
    <header className="db-toolbar">
      <div className="db-toolbar-left">
        <h1 className="db-toolbar-brand">Deadbus</h1>
        {siteName ? (
          <>
            <span className="db-toolbar-sep" aria-hidden="true">
              /
            </span>
            <span className="db-toolbar-site" data-testid="site-name">
              {siteName}
            </span>
          </>
        ) : null}
      </div>

      <div className="db-toolbar-right">
        {isReadOnly ? (
          <span className="db-role-badge" data-testid="role-badge">
            {role === 'Viewer' ? 'Viewer: read-only' : 'Crew: read-only'}
          </span>
        ) : null}

        {saveIndicator === 'saving' ? (
          <span
            className="db-save-status db-save-status-saving"
            role="status"
            data-testid="save-status"
          >
            Saving...
          </span>
        ) : null}

        {saveIndicator === 'saved' ? (
          <span
            className="db-save-status db-save-status-saved"
            role="status"
            data-testid="save-status"
          >
            Saved
          </span>
        ) : null}

        <button
          type="button"
          className="db-btn db-btn-subtle"
          aria-expanded={legendOpen}
          onClick={onToggleLegend}
          data-testid="legend-toggle"
        >
          Legend
        </button>
      </div>
    </header>
  );
}
