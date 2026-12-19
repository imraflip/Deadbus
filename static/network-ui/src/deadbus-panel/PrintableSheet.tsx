import { useCallback, useEffect, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import type { EnergyState } from '../../../../src/engine';
import type { Result } from '../../../../src/shared/result';
import type {
  ClearanceSheetData,
  ClearanceSheetSnapshot,
} from '../../../../src/shared/types';
import {
  ENERGY_STYLE_MAP,
  LOCK_GLYPH_SHACKLE_PATH,
} from '../shared/diagram/energyStyles';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';
import { actionBanner, requestFailedBanner } from './actionBanner';

const LOAD_ERROR_TITLE = 'Could not load the clearance sheet';
const PRINT_BLOCKED_NOTE =
  'Browser printing was blocked inside this panel. Use your browser print shortcut (Ctrl+P or Cmd+P) to print this clearance sheet.';

function pad2(value: number): string {
  return String(value).padStart(2, '0');
}

function formatUtc(iso: string): string {
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    return iso;
  }
  return (
    `${parsed.getUTCFullYear()}-${pad2(parsed.getUTCMonth() + 1)}-${pad2(parsed.getUTCDate())} ` +
    `${pad2(parsed.getUTCHours())}:${pad2(parsed.getUTCMinutes())}:${pad2(parsed.getUTCSeconds())} UTC`
  );
}

function formatDeviceTitle(name: string, id: string): string {
  return name.includes(id) ? name : `${name} (${id})`;
}

/** Compact grayscale-safe line-style swatch paired with the text state label. */
function SheetEnergySwatch({ state }: { state: EnergyState }) {
  const spec = ENERGY_STYLE_MAP[state];
  return (
    <svg
      className="db-print-swatch"
      viewBox="0 0 40 16"
      width={40}
      height={16}
      aria-hidden="true"
    >
      {spec.isDoubleLine ? (
        <>
          <line x1={2} y1={5.5} x2={38} y2={5.5} className={spec.lineClass} />
          <line x1={2} y1={10.5} x2={38} y2={10.5} className={spec.lineClass} />
        </>
      ) : (
        <line x1={2} y1={8} x2={38} y2={8} className={spec.lineClass} />
      )}
      {spec.showLockGlyph ? (
        <g transform="translate(20, 7.5) scale(0.75)">
          <circle cx={0} cy={1} r={8} className="db-lock-badge-bg" />
          <path d={LOCK_GLYPH_SHACKLE_PATH} className="db-lock-shackle" />
          <rect
            x={-4.5}
            y={0}
            width={9}
            height={6.5}
            rx={1.5}
            className="db-lock-body"
          />
        </g>
      ) : null}
    </svg>
  );
}

interface PrintableSheetProps {
  initialSheet: ClearanceSheetData | null;
  onClose: () => void;
}

/** Screen 18: printable clearance sheet view with grayscale-safe energy states. */
export function PrintableSheet({ initialSheet, onClose }: PrintableSheetProps) {
  const [sheet, setSheet] = useState<ClearanceSheetData | null>(initialSheet);
  const [loading, setLoading] = useState<boolean>(initialSheet === null);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [printNote, setPrintNote] = useState<string | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const requestRef = useRef<number>(0);

  const loadSheet = useCallback(async () => {
    const request = ++requestRef.current;
    setLoading(true);
    try {
      const res = (await invoke(
        'getClearanceSheet',
      )) as Result<ClearanceSheetSnapshot>;
      if (request !== requestRef.current) return;
      if (res.ok) {
        setSheet(res.data.sheet);
        setBanner(null);
      } else {
        if (res.code === 'FORBIDDEN') {
          setSheet(null);
        }
        setBanner(actionBanner(res, LOAD_ERROR_TITLE));
      }
    } catch {
      if (request !== requestRef.current) return;
      setBanner(requestFailedBanner(LOAD_ERROR_TITLE));
    } finally {
      if (request === requestRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    headingRef.current?.focus();
    void loadSheet();
    return () => {
      requestRef.current += 1;
    };
  }, [loadSheet]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [onClose]);

  const handlePrint = () => {
    setPrintNote(null);
    try {
      window.print();
    } catch {
      setPrintNote(PRINT_BLOCKED_NOTE);
    }
  };

  return (
    <article
      className="db-printable"
      aria-label="Printable clearance sheet"
      data-testid="printable-sheet"
    >
      <header className="db-printable-header">
        <div className="db-printable-title-row">
          <h2
            ref={headingRef}
            tabIndex={-1}
            className="db-printable-title"
          >
            CLEARANCE SHEET
          </h2>
          <div className="db-printable-actions db-no-print">
            <button
              type="button"
              className="db-btn db-btn-primary db-btn-small"
              disabled={!sheet}
              onClick={handlePrint}
              data-testid="printable-print-btn"
            >
              Print
            </button>
            <button
              type="button"
              className="db-btn db-btn-subtle db-btn-small"
              onClick={onClose}
              data-testid="printable-close-btn"
            >
              Close
            </button>
          </div>
        </div>

        {sheet ? (
          <div className="db-printable-meta" data-testid="printable-meta">
            <p className="db-printable-meta-line">
              <strong>Work order:</strong> {sheet.issueKey}
              {sheet.issueTitle ? `  ${sheet.issueTitle}` : ''}
            </p>
            <p className="db-printable-meta-line">
              <strong>Site:</strong> {sheet.siteName}
              {' · '}
              <strong>Generated:</strong> {formatUtc(sheet.generatedAt)}
            </p>
            <p
              className="db-printable-meta-line db-printable-status"
              data-testid="printable-status"
            >
              <strong>Status:</strong>{' '}
              <span className="db-print-state-inline">
                <SheetEnergySwatch state={sheet.status} />
                <span>{sheet.statusSummary}</span>
              </span>
            </p>
          </div>
        ) : null}
      </header>

      <div className="db-no-print">
        <StatusBanner
          banner={banner}
          onReload={() => void loadSheet()}
          onDismiss={banner?.kind === 'info' ? () => setBanner(null) : undefined}
        />
      </div>

      {printNote ? (
        <p
          className="db-panel-warning db-no-print"
          role="status"
          data-testid="printable-print-note"
        >
          {printNote}
        </p>
      ) : null}

      {loading && !sheet ? (
        <div className="db-loading-card" role="status" data-testid="printable-loading">
          <p className="db-loading-text">Loading clearance sheet...</p>
        </div>
      ) : !sheet ? (
        <p className="db-panel-text" data-testid="printable-empty">
          No clearance sheet is available for this work order yet. Set a work
          zone first.
        </p>
      ) : (
        <div className="db-printable-body">
          <section className="db-printable-section" data-testid="printable-section-zone">
            <h3 className="db-printable-section-title">1. Work zone</h3>
            <p className="db-printable-text">
              {sheet.zoneDevices.length > 0
                ? sheet.zoneDevices
                    .map((device) => formatDeviceTitle(device.name, device.deviceId))
                    .join(', ')
                : 'None'}
            </p>
          </section>

          <section className="db-printable-section" data-testid="printable-section-energy">
            <h3 className="db-printable-section-title">2. Energy state table</h3>
            <p className="db-printable-caption">
              Line style and text labels distinguish every state in grayscale.
            </p>
            <div
              className="db-printable-table-wrap"
              role="region"
              aria-label="Energy state table"
              tabIndex={0}
            >
              <table className="db-table db-printable-table db-printable-energy-table">
                <thead>
                  <tr>
                    <th scope="col">Device</th>
                    <th scope="col">Type</th>
                    <th scope="col">Energy state</th>
                    <th scope="col">Locks</th>
                    <th scope="col">Role</th>
                  </tr>
                </thead>
                <tbody>
                  {sheet.energyTable.map((row) => {
                    const roles: string[] = [];
                    if (row.inZone) roles.push('Work zone');
                    if (row.isCutPoint) roles.push('Cut point');
                    return (
                      <tr key={row.deviceId}>
                        <td>
                          <code className="db-printable-code">{row.deviceId}</code>{' '}
                          <span>{row.name}</span>
                        </td>
                        <td>{row.typeLabel}</td>
                        <td>
                          <span
                            className="db-print-state-cell"
                            data-energy-state={row.state}
                          >
                            <SheetEnergySwatch state={row.state} />
                            <strong>{row.stateLabel}</strong>
                            <span className="db-print-cue">({row.lineStyleCue})</span>
                          </span>
                        </td>
                        <td>{row.activeLockCount}</td>
                        <td>{roles.length > 0 ? roles.join(', ') : '—'}</td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </section>

          <section
            className="db-printable-section"
            data-testid="printable-section-switching"
          >
            <h3 className="db-printable-section-title">
              3. Switching order and personal locks
            </h3>
            {sheet.switchingSteps.length > 0 ? (
              <ol className="db-printable-list">
                {sheet.switchingSteps.map((step) => (
                  <li key={step.index}>
                    {step.text}
                    {step.statusLabel ? (
                      <span className="db-printable-step-status">
                        {' '}
                        [{step.statusLabel}]
                      </span>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="db-printable-text">No switching steps.</p>
            )}

            {sheet.cutPoints.length > 0 ? (
              <div
                className="db-printable-table-wrap"
                role="region"
                aria-label="Switching order and personal locks table"
                tabIndex={0}
              >
                <table className="db-table db-printable-table">
                  <thead>
                    <tr>
                      <th scope="col">#</th>
                      <th scope="col">Cut point</th>
                      <th scope="col">Opened by and when</th>
                      <th scope="col">Personal locks</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.cutPoints.map((point) => (
                      <tr key={point.deviceId}>
                        <td>{point.stepIndex}</td>
                        <td>
                          <strong>{formatDeviceTitle(point.name, point.deviceId)}</strong>
                          <div className="db-printable-subtext">
                            {point.typeLabel} · {point.energyStateLabel}
                          </div>
                        </td>
                        <td>{point.openedSummary}</td>
                        <td>
                          {point.locks.length === 0 ? (
                            'No personal locks recorded'
                          ) : (
                            <ul className="db-printable-sublist">
                              {point.locks.map((lock) => (
                                <li key={lock.lockId}>
                                  {lock.ownerName} — applied {formatUtc(lock.appliedAt)}
                                  {lock.active
                                    ? ' (active)'
                                    : `; removed by ${lock.removedByName ?? 'Former user'} at ${
                                        lock.removedAt ? formatUtc(lock.removedAt) : ''
                                      }${
                                        lock.removalReason
                                          ? ` — reason: "${lock.removalReason}"`
                                          : ''
                                      }`}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="db-printable-text">No cut points required.</p>
            )}

            {sheet.dischargeSteps.length > 0 ? (
              <div className="db-printable-discharge">
                <h4 className="db-printable-subheading">Stored-energy discharge</h4>
                <ul className="db-printable-sublist">
                  {sheet.dischargeSteps.map((step) => (
                    <li key={step.stepIndex}>
                      Step {step.stepIndex}: {step.text}
                    </li>
                  ))}
                </ul>
              </div>
            ) : null}
          </section>

          <section className="db-printable-section" data-testid="printable-section-tests">
            <h3 className="db-printable-section-title">4. Test for dead</h3>
            {sheet.tests.length > 0 ? (
              <div
                className="db-printable-table-wrap"
                role="region"
                aria-label="Test for dead records"
                tabIndex={0}
              >
                <table className="db-table db-printable-table">
                  <thead>
                    <tr>
                      <th scope="col">Location</th>
                      <th scope="col">Result</th>
                      <th scope="col">Status</th>
                      <th scope="col">Tester</th>
                      <th scope="col">Recorded at</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.tests.map((test) => (
                      <tr key={test.testId}>
                        <td>{formatDeviceTitle(test.locationName, test.locationId)}</td>
                        <td>
                          <strong>{test.resultLabel}</strong>
                        </td>
                        <td>{test.validityLabel}</td>
                        <td>{test.testerName}</td>
                        <td>{formatUtc(test.recordedAt)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="db-printable-text">No test for dead recorded.</p>
            )}
          </section>

          <section
            className="db-printable-section"
            data-testid="printable-section-grounds"
          >
            <h3 className="db-printable-section-title">5. Grounds</h3>
            {sheet.grounds.length > 0 ? (
              <div
                className="db-printable-table-wrap"
                role="region"
                aria-label="Ground records"
                tabIndex={0}
              >
                <table className="db-table db-printable-table">
                  <thead>
                    <tr>
                      <th scope="col">Location</th>
                      <th scope="col">Applied by</th>
                      <th scope="col">Applied at</th>
                      <th scope="col">Removed by</th>
                      <th scope="col">Removed at</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.grounds.map((ground) => (
                      <tr key={ground.groundId}>
                        <td>
                          {formatDeviceTitle(ground.locationName, ground.locationId)}
                        </td>
                        <td>{ground.appliedByName}</td>
                        <td>{formatUtc(ground.appliedAt)}</td>
                        <td>{ground.removedByName ?? 'Active'}</td>
                        <td>
                          {ground.removedAt ? formatUtc(ground.removedAt) : 'Active'}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="db-printable-text">No grounds recorded.</p>
            )}
          </section>

          <section
            className="db-printable-section"
            data-testid="printable-section-removals"
          >
            <h3 className="db-printable-section-title">
              6. Supervisor lock removals
            </h3>
            {sheet.supervisorRemovals.length > 0 ? (
              <div
                className="db-printable-table-wrap"
                role="region"
                aria-label="Supervisor lock removals"
                tabIndex={0}
              >
                <table className="db-table db-printable-table">
                  <thead>
                    <tr>
                      <th scope="col">Device</th>
                      <th scope="col">Lock owner</th>
                      <th scope="col">Removed by</th>
                      <th scope="col">Removed at</th>
                      <th scope="col">Reason</th>
                    </tr>
                  </thead>
                  <tbody>
                    {sheet.supervisorRemovals.map((removal) => (
                      <tr key={removal.lockId}>
                        <td>
                          {formatDeviceTitle(removal.deviceName, removal.deviceId)}
                        </td>
                        <td>{removal.lockOwnerName}</td>
                        <td>{removal.removedByName}</td>
                        <td>{formatUtc(removal.removedAt)}</td>
                        <td>{removal.reason}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            ) : (
              <p className="db-printable-text">None.</p>
            )}
          </section>

          <section
            className="db-printable-section"
            data-testid="printable-section-restore"
          >
            <h3 className="db-printable-section-title">7. Restore order</h3>
            {sheet.restoreSteps.length > 0 ? (
              <ol className="db-printable-list">
                {sheet.restoreSteps.map((step) => (
                  <li
                    key={step.index}
                    className={
                      step.kind === 'hold_open'
                        ? 'db-printable-step-hold'
                        : undefined
                    }
                    data-step-kind={step.kind}
                  >
                    {step.text}
                    {step.kind === 'hold_open' ? (
                      <span className="db-printable-step-status">
                        {' '}
                        [Hold open]
                      </span>
                    ) : null}
                  </li>
                ))}
              </ol>
            ) : (
              <p className="db-printable-text">No restore steps.</p>
            )}
          </section>

          <section
            className="db-printable-section db-printable-signoff"
            data-testid="printable-section-signoff"
          >
            <h3 className="db-printable-section-title">8. Sign-off</h3>
            <div className="db-signoff-grid">
              <div className="db-signoff-row">
                <span className="db-signoff-role">Planner:</span>
                <span className="db-signoff-line" aria-hidden="true" />
                <span className="db-signoff-date-label">Date/Time:</span>
                <span
                  className="db-signoff-line db-signoff-date-line"
                  aria-hidden="true"
                />
              </div>
              <div className="db-signoff-row">
                <span className="db-signoff-role">Crew:</span>
                <span className="db-signoff-line" aria-hidden="true" />
                <span className="db-signoff-date-label">Date/Time:</span>
                <span
                  className="db-signoff-line db-signoff-date-line"
                  aria-hidden="true"
                />
              </div>
            </div>
          </section>

          <footer className="db-printable-footer" data-testid="printable-disclaimer">
            {sheet.disclaimer}
          </footer>
        </div>
      )}
    </article>
  );
}
