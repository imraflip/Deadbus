import type { UserRole } from '../../../../src/shared/types';

export type SaveIndicator = 'idle' | 'unsaved' | 'saving' | 'saved';

interface NetworkToolbarProps {
  siteName: string | null;
  role: UserRole | null;
  showEditorActions: boolean;
  hasUnsavedChanges: boolean;
  isSaving: boolean;
  isSavingSite: boolean;
  saveIndicator: SaveIndicator;
  legendOpen: boolean;
  onSave?: () => void;
  onImportCsv?: () => void;
  onToggleLegend: () => void;
}

export function NetworkToolbar({
  siteName,
  role,
  showEditorActions,
  hasUnsavedChanges,
  isSaving,
  isSavingSite,
  saveIndicator,
  legendOpen,
  onSave,
  onImportCsv,
  onToggleLegend,
}: NetworkToolbarProps) {
  const isPlanner = role === 'Planner';
  const isReadOnly = role !== null && !isPlanner;
  const showSaveButton = isPlanner && showEditorActions && Boolean(onSave);
  const showSavingBadge =
    saveIndicator === 'saving' && !(showSaveButton && isSavingSite);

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

        {saveIndicator === 'unsaved' ? (
          <span
            className="db-save-status db-save-status-unsaved"
            role="status"
            data-testid="save-status"
          >
            Unsaved changes
          </span>
        ) : null}

        {showSavingBadge ? (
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

        {isPlanner && showEditorActions && onImportCsv ? (
          <button
            type="button"
            className="db-btn db-btn-subtle"
            disabled={isSaving}
            onClick={onImportCsv}
            data-testid="import-csv-btn"
          >
            Import CSV
          </button>
        ) : null}

        {showSaveButton && onSave ? (
          <button
            type="button"
            className="db-btn db-btn-primary"
            disabled={!hasUnsavedChanges || isSaving}
            onClick={onSave}
            data-testid="save-site-btn"
          >
            {isSavingSite ? 'Saving...' : 'Save'}
          </button>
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
