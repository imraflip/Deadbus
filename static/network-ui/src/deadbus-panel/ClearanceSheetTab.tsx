import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke, router } from '@forge/bridge';
import type { Result } from '../../../../src/shared/result';
import type {
  ClearanceSheetData,
  ClearanceSheetPageRef,
  ClearanceSheetSnapshot,
  ConfluenceSpacesResult,
  GenerateClearanceSheetResult,
  JobSnapshot,
} from '../../../../src/shared/types';
import { CheckCircleIcon } from '../shared/DeadbusMark';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';
import { actionBanner, requestFailedBanner } from './actionBanner';

const LOAD_SHEET_ERROR = 'Could not load clearance sheet status';
const LOAD_SPACES_ERROR = 'Could not load Confluence spaces';
const GENERATE_ERROR = 'Could not generate the clearance sheet';

interface ClearanceSheetTabProps {
  snapshot: JobSnapshot;
  onOpenPrintable: (sheet: ClearanceSheetData | null) => void;
  onSaved: (snapshot: JobSnapshot) => void;
  onReload: () => Promise<JobSnapshot | null>;
}

function formatSpaceOption(
  name: string | null,
  key: string | null,
  id: string,
): string {
  if (name && key) return `${name} (${key})`;
  return name ?? key ?? id;
}

/** Screen 17: Confluence space picker, page status, and printable fallback. */
export function ClearanceSheetTab({
  snapshot,
  onOpenPrintable,
  onSaved,
  onReload,
}: ClearanceSheetTabProps) {
  const isPlanner = snapshot.role === 'Planner';
  const [sheetData, setSheetData] = useState<ClearanceSheetData | null>(null);
  const [savedPage, setSavedPage] = useState<ClearanceSheetPageRef | null>(null);
  const [sheetJobVersion, setSheetJobVersion] = useState<number | null>(
    snapshot.job?.version ?? null,
  );
  const [lastAction, setLastAction] = useState<'created' | 'updated' | null>(null);
  const [loadingSheet, setLoadingSheet] = useState<boolean>(true);
  const [initializedSheet, setInitializedSheet] = useState<boolean>(false);
  const [spacesResult, setSpacesResult] = useState<ConfluenceSpacesResult | null>(
    null,
  );
  const [loadingSpaces, setLoadingSpaces] = useState<boolean>(isPlanner);
  const [selectedSpaceId, setSelectedSpaceId] = useState<string>('');
  const [generating, setGenerating] = useState<boolean>(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const sheetRequestRef = useRef<number>(0);
  const spacesRequestRef = useRef<number>(0);

  const loadSheetStatus = useCallback(async (): Promise<boolean> => {
    const request = ++sheetRequestRef.current;
    setLoadingSheet(true);
    try {
      const res = (await invoke(
        'getClearanceSheet',
      )) as Result<ClearanceSheetSnapshot>;
      if (request !== sheetRequestRef.current) return false;
      if (res.ok) {
        setSheetData(res.data.sheet);
        setSavedPage(res.data.page);
        if (res.data.jobVersion !== null) {
          setSheetJobVersion(res.data.jobVersion);
        }
        setBanner((current) =>
          current?.title === LOAD_SHEET_ERROR || current?.kind === 'conflict'
            ? null
            : current,
        );
        return true;
      } else {
        setBanner(actionBanner(res, LOAD_SHEET_ERROR));
        return false;
      }
    } catch {
      if (request !== sheetRequestRef.current) return false;
      setBanner(requestFailedBanner(LOAD_SHEET_ERROR));
      return false;
    } finally {
      if (request === sheetRequestRef.current) {
        setLoadingSheet(false);
        setInitializedSheet(true);
      }
    }
  }, []);

  const loadSpaces = useCallback(async () => {
    if (!isPlanner) {
      setLoadingSpaces(false);
      return;
    }
    const request = ++spacesRequestRef.current;
    setLoadingSpaces(true);
    try {
      const res = (await invoke(
        'listConfluenceSpaces',
      )) as Result<ConfluenceSpacesResult>;
      if (request !== spacesRequestRef.current) return;
      if (res.ok) {
        setSpacesResult(res.data);
        setSelectedSpaceId((current) => {
          if (current && res.data.spaces.some((space) => space.id === current)) {
            return current;
          }
          return res.data.spaces[0]?.id ?? '';
        });
        setBanner((current) =>
          current?.title === LOAD_SPACES_ERROR ? null : current,
        );
      } else {
        setSpacesResult(null);
        setBanner(actionBanner(res, LOAD_SPACES_ERROR));
      }
    } catch {
      if (request !== spacesRequestRef.current) return;
      setSpacesResult(null);
      setBanner(requestFailedBanner(LOAD_SPACES_ERROR));
    } finally {
      if (request === spacesRequestRef.current) {
        setLoadingSpaces(false);
      }
    }
  }, [isPlanner]);

  useEffect(() => {
    void loadSheetStatus();
    return () => {
      sheetRequestRef.current += 1;
    };
  }, [loadSheetStatus, snapshot]);

  useEffect(() => {
    void loadSpaces();
    return () => {
      spacesRequestRef.current += 1;
    };
  }, [loadSpaces]);

  const handleGenerate = async () => {
    const targetSpaceId = savedPage?.spaceId ?? selectedSpaceId;
    const version = snapshot.job?.version ?? sheetJobVersion;
    if ((!targetSpaceId && !savedPage) || version === null || generating) return;
    setGenerating(true);
    setBanner(null);
    try {
      const res = (await invoke('generateClearanceSheet', {
        ...(targetSpaceId ? { spaceId: targetSpaceId } : {}),
        version,
      })) as Result<GenerateClearanceSheetResult>;
      if (res.ok) {
        setSavedPage(res.data.page);
        setSheetData(res.data.sheet);
        setSheetJobVersion(res.data.jobVersion);
        setLastAction(res.data.action);
        if (snapshot.job) {
          onSaved({
            ...snapshot,
            job: { ...snapshot.job, version: res.data.jobVersion },
          });
        }
      } else {
        setBanner(actionBanner(res, GENERATE_ERROR));
      }
    } catch {
      setBanner(requestFailedBanner(GENERATE_ERROR));
    } finally {
      setGenerating(false);
    }
  };

  const handleOpenPage = (page: ClearanceSheetPageRef) => {
    void router.open(page.webUrl);
  };

  const spaces = spacesResult?.spaces ?? [];
  const connectedWithSpaces =
    spacesResult?.status === 'connected' && spaces.length > 0;
  const lockedSpaceId = savedPage?.spaceId ?? null;
  const activeSpaceId = lockedSpaceId ?? selectedSpaceId;
  const hasLockedSpaceInList =
    lockedSpaceId !== null &&
    spaces.some((space) => space.id === lockedSpaceId);
  const loadingInitial =
    (!initializedSheet && loadingSheet) ||
    (isPlanner && loadingSpaces && spacesResult === null);

  const isUpdatedDisplay =
    savedPage !== null &&
    (lastAction === 'updated' ||
      (lastAction === null && savedPage.version > 1));

  return (
    <section className="db-panel-section" data-testid="clearance-sheet-tab">
      <div className="db-panel-heading-row">
        <h2 className="db-panel-heading">Clearance sheet</h2>
      </div>

      <StatusBanner
        banner={banner}
        onReload={() => {
          void (async () => {
            const loadedJob = await onReload();
            const okSheet = await loadSheetStatus();
            if (isPlanner) {
              await loadSpaces();
            }
            if (loadedJob && okSheet) {
              setBanner(null);
            }
          })();
        }}
        onDismiss={banner?.kind === 'info' ? () => setBanner(null) : undefined}
      />

      {loadingInitial ? (
        <div
          className="db-loading-card"
          role="status"
          data-testid="sheet-spaces-loading"
        >
          <p className="db-loading-text">Loading clearance sheet...</p>
        </div>
      ) : !isPlanner ? (
        <div className="db-sheet-card" data-testid="sheet-readonly-card">
          <p className="db-panel-text">
            Only a Planner (project administrator) can generate or update the
            Confluence clearance sheet. You can still open the printable view.
          </p>
          <div className="db-sheet-actions">
            <button
              type="button"
              id="db-open-printable-view"
              className="db-btn db-btn-primary"
              onClick={() => onOpenPrintable(sheetData)}
              data-testid="open-printable-view-btn"
            >
              Open printable view
            </button>
          </div>
        </div>
      ) : !connectedWithSpaces ? (
        <div className="db-sheet-card" data-testid="sheet-fallback-card">
          <p className="db-panel-text" data-testid="sheet-fallback-message">
            {spacesResult?.message ??
              'Confluence is not connected to Deadbus on this site. Use the printable view instead.'}
          </p>
          <div className="db-sheet-actions">
            <button
              type="button"
              id="db-open-printable-view"
              className="db-btn db-btn-primary"
              onClick={() => onOpenPrintable(sheetData)}
              data-testid="open-printable-view-btn"
            >
              Open printable view
            </button>
            <button
              type="button"
              className="db-btn db-btn-subtle"
              onClick={() => void loadSpaces()}
              data-testid="sheet-retry-spaces-btn"
            >
              Retry Confluence
            </button>
          </div>
        </div>
      ) : (
        <div className="db-sheet-card" data-testid="sheet-controls">
          <div className="db-sheet-field">
            <label className="db-field-label" htmlFor="db-confluence-space">
              Confluence space
            </label>
            <select
              id="db-confluence-space"
              className="db-input db-select"
              value={activeSpaceId}
              disabled={generating || lockedSpaceId !== null}
              onChange={(event) => setSelectedSpaceId(event.target.value)}
              data-testid="confluence-space-select"
            >
              {lockedSpaceId !== null && !hasLockedSpaceInList && savedPage ? (
                <option value={lockedSpaceId}>
                  {formatSpaceOption(
                    savedPage.spaceName,
                    savedPage.spaceKey,
                    savedPage.spaceId,
                  )}
                </option>
              ) : null}
              {spaces.map((space) => (
                <option key={space.id} value={space.id}>
                  {space.name} ({space.key})
                </option>
              ))}
            </select>
            {lockedSpaceId !== null ? (
              <p className="db-panel-note">
                Linked to this space so regenerating updates the same page.
              </p>
            ) : null}
          </div>

          <div className="db-sheet-actions">
            <button
              type="button"
              className="db-btn db-btn-primary"
              disabled={!activeSpaceId || generating}
              onClick={() => void handleGenerate()}
              data-testid="generate-sheet-btn"
            >
              {generating
                ? savedPage
                  ? 'Regenerating...'
                  : 'Generating...'
                : savedPage
                  ? 'Regenerate clearance sheet'
                  : 'Generate clearance sheet'}
            </button>
            <button
              type="button"
              id="db-open-printable-view"
              className="db-btn db-btn-subtle"
              onClick={() => onOpenPrintable(sheetData)}
              data-testid="open-printable-view-btn"
            >
              Open printable view
            </button>
          </div>
        </div>
      )}

      {savedPage ? (
        <div
          className="db-sheet-result"
          role="status"
          data-testid="sheet-saved-result"
        >
          <div className="db-sheet-result-header">
            <CheckCircleIcon size={16} className="db-sheet-result-icon" />
            <p className="db-panel-text db-sheet-result-heading">
              {isUpdatedDisplay
                ? `Updated Confluence page (v${savedPage.version}) from latest events:`
                : `Created Confluence page (v${savedPage.version}):`}
            </p>
          </div>
          <div className="db-sheet-page-row">
            <span className="db-panel-text" data-testid="sheet-page-title">
              &ldquo;{savedPage.title}&rdquo;
            </span>
            <button
              type="button"
              className="db-btn db-btn-subtle db-btn-small"
              onClick={() => handleOpenPage(savedPage)}
              data-testid="open-confluence-page-btn"
            >
              Open in Confluence
            </button>
          </div>
          {!isUpdatedDisplay ? (
            <p className="db-panel-note">
              Contents: energy state table, numbered switching steps, personal
              locks with names and times, test for dead, grounds, restore order
              and sign-off lines.
            </p>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}
