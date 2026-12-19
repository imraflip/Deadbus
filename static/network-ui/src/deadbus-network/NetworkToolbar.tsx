import type { RefObject } from 'react';
import type { UserRole } from '../../../../src/shared/types';
import {
  DeadbusMark,
  LegendIcon,
  SaveIcon,
  UploadIcon,
} from '../shared/DeadbusMark';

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
  /** Shown only to a Planner on the Deadbus Demo project. */
  onResetDemo?: () => void;
  onToggleLegend: () => void;
  importCsvBtnRef?: RefObject<HTMLButtonElement>;
  resetDemoBtnRef?: RefObject<HTMLButtonElement>;
  legendBtnRef?: RefObject<HTMLButtonElement>;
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
  onResetDemo,
  onToggleLegend,
  importCsvBtnRef,
  resetDemoBtnRef,
  legendBtnRef,
}: NetworkToolbarProps) {
  const isPlanner = role === 'Planner';
  const isReadOnly = role !== null && !isPlanner;
  const showSaveButton = isPlanner && showEditorActions && Boolean(onSave);
  const showSavingBadge =
    saveIndicator === 'saving' && !(showSaveButton && isSavingSite);

  return (
    <header className="db-toolbar">
      <div className="db-toolbar-left">
        <DeadbusMark size={20} />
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
            ref={importCsvBtnRef}
            type="button"
            className="db-btn db-btn-subtle"
            disabled={isSaving}
            onClick={onImportCsv}
            data-testid="import-csv-btn"
          >
            <UploadIcon size={14} />
            <span>Import CSV</span>
          </button>
        ) : null}

        {isPlanner && showEditorActions && onResetDemo ? (
          <button
            ref={resetDemoBtnRef}
            type="button"
            className="db-btn db-btn-subtle"
            disabled={isSaving}
            onClick={onResetDemo}
            data-testid="reset-demo-btn"
          >
            <span>Reset demo</span>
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
            <SaveIcon size={14} />
            <span>{isSavingSite ? 'Saving...' : 'Save'}</span>
          </button>
        ) : null}

        <button
          ref={legendBtnRef}
          type="button"
          className="db-btn db-btn-subtle"
          aria-expanded={legendOpen}
          aria-controls={legendOpen ? 'db-energy-legend' : undefined}
          onClick={onToggleLegend}
          data-testid="legend-toggle"
        >
          <LegendIcon size={14} />
          <span>Legend</span>
        </button>
      </div>
    </header>
  );
}
