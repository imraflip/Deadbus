import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type RefObject,
} from 'react';
import {
  DEVICE_TYPES,
  walkNetwork,
  type WalkResult,
} from '../../../../src/engine';
import {
  layoutNetwork,
  TERMINAL_BUS_HALF_WIDTH,
  type BusGeometry,
  type Point,
  type RoutedLink,
} from '../../../../src/engine/layout';
import {
  parseNetworkCsv,
  SAMPLE_NETWORK_CSV,
  type CsvRowError,
  type ParsedCsvDevice,
  type ParsedCsvLink,
} from '../../../../src/shared/csv';
import type {
  SaveSiteDeviceInput,
  SaveSiteLinkInput,
} from '../../../../src/shared/types';
import { DeviceGlyph } from '../shared/diagram/DeviceGlyph';
import { ENERGY_STYLE_MAP } from '../shared/diagram/energyStyles';

export interface CsvImportPayload {
  siteName: string;
  devices: SaveSiteDeviceInput[];
  links: SaveSiteLinkInput[];
}

interface CsvImportDialogProps {
  open: boolean;
  isImporting: boolean;
  importError: string | null;
  onClose: () => void;
  onImport: (payload: CsvImportPayload) => Promise<void>;
  returnFocusRef?: RefObject<HTMLButtonElement>;
  currentSiteName: string;
}

const MODAL_FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex]:not([tabindex="-1"])';

interface PreviewData {
  devices: Array<ParsedCsvDevice & { x: number; y: number }>;
  links: ParsedCsvLink[];
  busGeometries: Map<string, BusGeometry>;
  routes: RoutedLink[];
  walk: WalkResult;
}

function pointsToPath(points: readonly Point[]): string {
  if (points.length < 2) return '';
  return points
    .map((pt, idx) => `${idx === 0 ? 'M' : 'L'} ${pt.x} ${pt.y}`)
    .join(' ');
}

function computePreviewBounds(
  devices: ReadonlyArray<ParsedCsvDevice & { x: number; y: number }>,
  busGeometries: ReadonlyMap<string, BusGeometry>,
  routes: readonly RoutedLink[],
): { x: number; y: number; width: number; height: number } {
  if (devices.length === 0) {
    return { x: 0, y: 0, width: 640, height: 320 };
  }

  let minX = Number.POSITIVE_INFINITY;
  let maxX = Number.NEGATIVE_INFINITY;
  let minY = Number.POSITIVE_INFINITY;
  let maxY = Number.NEGATIVE_INFINITY;

  for (const device of devices) {
    if (device.type === 'bus') {
      const geom = busGeometries.get(device.id);
      const left = geom ? geom.x1 : device.x - TERMINAL_BUS_HALF_WIDTH;
      const right = geom ? geom.x2 : device.x + TERMINAL_BUS_HALF_WIDTH;
      minX = Math.min(minX, left - 24);
      maxX = Math.max(maxX, right + 24);
      minY = Math.min(minY, device.y - 44);
      maxY = Math.max(maxY, device.y + 48);
    } else {
      minX = Math.min(minX, device.x - 36);
      maxX = Math.max(maxX, device.x + 128);
      minY = Math.min(minY, device.y - 36);
      maxY = Math.max(maxY, device.y + 44);
    }
  }

  for (const route of routes) {
    for (const pt of route.points) {
      minX = Math.min(minX, pt.x - 16);
      maxX = Math.max(maxX, pt.x + 16);
      minY = Math.min(minY, pt.y - 16);
      maxY = Math.max(maxY, pt.y + 16);
    }
  }

  const padding = 20;
  return {
    x: minX - padding,
    y: minY - padding,
    width: Math.max(480, maxX - minX + padding * 2),
    height: Math.max(260, maxY - minY + padding * 2),
  };
}

export function CsvImportDialog({
  open,
  isImporting,
  importError,
  onClose,
  onImport,
  returnFocusRef,
  currentSiteName,
}: CsvImportDialogProps) {
  const [csvText, setCsvText] = useState<string>('');
  const [siteName, setSiteName] = useState<string>(currentSiteName);
  const [step, setStep] = useState<'paste' | 'preview'>('paste');
  const [errors, setErrors] = useState<CsvRowError[]>([]);
  const [preview, setPreview] = useState<PreviewData | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const importBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef<boolean>(false);

  useEffect(() => {
    if (!open) {
      setStep('paste');
      setErrors([]);
      setPreview(null);
      setSiteName(currentSiteName);
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        window.requestAnimationFrame(() => {
          returnFocusRef?.current?.focus();
        });
      }
      return;
    }
    wasOpenRef.current = true;
    const timer = window.setTimeout(() => {
      textareaRef.current?.focus();
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, returnFocusRef, currentSiteName]);

  useEffect(() => {
    if (!open) return;
    if (step === 'preview') {
      importBtnRef.current?.focus();
    } else if (step === 'paste') {
      textareaRef.current?.focus();
    }
  }, [open, step]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !isImporting) {
        event.preventDefault();
        event.stopPropagation();
        onClose();
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const items = [...dialog.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE)].filter(
        (el) => el.offsetParent !== null,
      );
      if (items.length === 0) return;
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (!active || !dialog.contains(active)) {
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      } else if (event.shiftKey && active === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, isImporting, onClose]);

  const handlePreview = useCallback(() => {
    const parsed = parseNetworkCsv(csvText);
    if (!parsed.ok) {
      setErrors(parsed.errors);
      setPreview(null);
      setStep('paste');
      return;
    }

    const laidOut = layoutNetwork({
      devices: parsed.devices,
      links: parsed.links,
    });
    const walk = walkNetwork({
      devices: laidOut.devices,
      links: laidOut.links,
    });

    setErrors([]);
    setPreview({
      devices: laidOut.devices,
      links: laidOut.links,
      busGeometries: laidOut.busGeometries,
      routes: laidOut.routes,
      walk,
    });
    setStep('preview');
  }, [csvText]);

  const handleBack = useCallback(() => {
    if (isImporting) return;
    setStep('paste');
  }, [isImporting]);

  const handleConfirmImport = useCallback(async () => {
    const trimmedName = siteName.trim();
    if (!preview || isImporting || trimmedName.length === 0) return;
    await onImport({
      siteName: trimmedName,
      devices: preview.devices.map((device) => ({
        id: device.id,
        type: device.type,
        name: device.name,
        x: device.x,
        y: device.y,
        normalState: device.normalState,
        state: device.state,
        canSelfClose: device.canSelfClose,
      })),
      links: preview.links.map((link) => ({
        id: link.id,
        from: link.from,
        to: link.to,
        kind: link.kind,
      })),
    });
  }, [preview, isImporting, onImport, siteName]);

  const previewBounds = useMemo(() => {
    if (!preview) {
      return { x: 0, y: 0, width: 640, height: 320 };
    }
    return computePreviewBounds(
      preview.devices,
      preview.busGeometries,
      preview.routes,
    );
  }, [preview]);

  const previewFontSize = useMemo(() => {
    const scale = Math.min(600 / previewBounds.width, 220 / previewBounds.height);
    if (scale <= 0) return 14;
    return Number(Math.max(13, Math.min(28, 12 / Math.max(scale, 0.25))).toFixed(1));
  }, [previewBounds]);

  if (!open) {
    return null;
  }

  const siteNameMissing = siteName.trim().length === 0;
  const deviceCount = preview?.devices.length ?? 0;
  const linkCount = preview?.links.length ?? 0;

  return (
    <div
      className="db-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !isImporting) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="db-modal-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="db-csv-dialog-title"
        data-testid="csv-import-dialog"
      >
        <div className="db-modal-header">
          <h2 id="db-csv-dialog-title" className="db-modal-title">
            Import network from CSV
          </h2>
          <button
            type="button"
            className="db-btn db-btn-subtle db-btn-compact"
            disabled={isImporting}
            onClick={onClose}
            data-testid="csv-import-close"
          >
            Close
          </button>
        </div>

        <div className="db-modal-body">
          {step === 'paste' ? (
            <>
              <p className="db-modal-desc">
                Paste devices and links CSV. Existing network is replaced on
                import.
              </p>

              <details className="db-csv-format-help">
                <summary className="db-csv-format-summary">
                  CSV format and allowed device types
                </summary>
                <div className="db-csv-format-content">
                  <p className="db-csv-format-line">
                    <strong>Devices header:</strong>{' '}
                    <code>id,type,name,normal_state</code> (optional 5th column:{' '}
                    <code>can_self_close</code> with <code>true</code> or{' '}
                    <code>false</code>).
                  </p>
                  <p className="db-csv-format-line">
                    <strong>Links header:</strong> <code>from,to</code>
                  </p>
                  <p className="db-csv-format-line">
                    <strong>Allowed types:</strong>{' '}
                    <code>{DEVICE_TYPES.join(', ')}</code>
                  </p>
                  <p className="db-csv-format-line">
                    <strong>Normal state:</strong> <code>open</code> or{' '}
                    <code>closed</code>
                  </p>
                  <button
                    type="button"
                    className="db-btn db-btn-subtle db-btn-compact"
                    onClick={() => {
                      setCsvText(SAMPLE_NETWORK_CSV);
                      setErrors([]);
                    }}
                    data-testid="csv-insert-example"
                  >
                    Insert example CSV
                  </button>
                </div>
              </details>

              {errors.length > 0 ? (
                <div
                  className="db-csv-error-box"
                  role="alert"
                  data-testid="csv-import-errors"
                >
                  <p className="db-csv-error-heading">
                    Import blocked. Fix these rows and try again:
                  </p>
                  <ul
                    className="db-csv-error-list"
                    tabIndex={0}
                    aria-label="CSV validation errors"
                  >
                    {errors.map((error, index) => (
                      <li key={`${error.row}-${index}`}>
                        Row {error.row}: {error.message}
                      </li>
                    ))}
                  </ul>
                </div>
              ) : null}

              <label htmlFor="db-csv-textarea" className="db-inspector-label">
                CSV input
              </label>
              <textarea
                ref={textareaRef}
                id="db-csv-textarea"
                className="db-csv-textarea"
                rows={11}
                spellCheck={false}
                value={csvText}
                placeholder={SAMPLE_NETWORK_CSV}
                onChange={(event) => {
                  setCsvText(event.target.value);
                  if (errors.length > 0) {
                    setErrors([]);
                  }
                }}
                data-testid="csv-import-textarea"
              />
            </>
          ) : preview ? (
            <>
              <p
                className="db-csv-preview-summary"
                data-testid="csv-import-preview-summary"
              >
                Ready to import: {deviceCount}{' '}
                {deviceCount === 1 ? 'device' : 'devices'}, {linkCount}{' '}
                {linkCount === 1 ? 'link' : 'links'}.
              </p>
              <div className="db-csv-site-name">
                <label htmlFor="db-csv-site-name" className="db-inspector-label">
                  Site name
                </label>
                <input
                  id="db-csv-site-name"
                  type="text"
                  className="db-input"
                  value={siteName}
                  maxLength={128}
                  disabled={isImporting}
                  aria-invalid={siteNameMissing}
                  aria-describedby={siteNameMissing ? 'db-csv-site-name-error' : undefined}
                  onChange={(event) => setSiteName(event.target.value)}
                  data-testid="csv-import-site-name"
                />
                {siteNameMissing ? (
                  <p
                    id="db-csv-site-name-error"
                    className="db-field-error"
                    data-testid="csv-import-site-name-error"
                  >
                    Enter a site name to import.
                  </p>
                ) : null}
              </div>
              <p className="db-modal-desc">
                Layout preview (auto-laid-out on 16-unit grid, no overlaps):
              </p>

              {importError ? (
                <div
                  className="db-csv-error-box"
                  role="alert"
                  data-testid="csv-import-submit-error"
                >
                  <p className="db-csv-error-heading">{importError}</p>
                </div>
              ) : null}

              <div className="db-csv-preview-stage">
                <svg
                  className="db-csv-preview-svg"
                  viewBox={`${previewBounds.x} ${previewBounds.y} ${previewBounds.width} ${previewBounds.height}`}
                  preserveAspectRatio="xMidYMid meet"
                  role="img"
                  aria-label={`Auto-layout preview of ${deviceCount} devices and ${linkCount} links`}
                  data-testid="csv-import-preview-svg"
                >
                  <g className="db-layer-cables">
                    {preview.routes.map((route) => {
                      const state =
                        preview.walk.linkStates[route.linkId] ??
                        'DEAD_UNPROVEN';
                      const spec = ENERGY_STYLE_MAP[state];
                      return (
                        <path
                          key={route.linkId}
                          d={pointsToPath(route.points)}
                          className={spec.lineClass}
                        />
                      );
                    })}
                  </g>

                  <g className="db-layer-devices">
                    {preview.devices.map((device) => {
                      const state =
                        preview.walk.deviceStates[device.id] ?? 'DEAD_UNPROVEN';
                      const spec = ENERGY_STYLE_MAP[state];

                      if (device.type === 'bus') {
                        const geom = preview.busGeometries.get(device.id) ?? {
                          x1: device.x - TERMINAL_BUS_HALF_WIDTH,
                          x2: device.x + TERMINAL_BUS_HALF_WIDTH,
                          y: device.y,
                          labelX: device.x,
                          labelAbove: false,
                        };
                        const labelY = geom.labelAbove
                          ? geom.y - Math.max(14, previewFontSize * 0.85)
                          : geom.y + Math.max(20, previewFontSize * 1.25);
                        return (
                          <g key={device.id}>
                            <line
                              x1={geom.x1}
                              y1={geom.y}
                              x2={geom.x2}
                              y2={geom.y}
                              className={spec.busClass}
                            />
                            <text
                              x={geom.labelX}
                              y={labelY}
                              textAnchor="middle"
                              fontSize={previewFontSize}
                              className="db-node-id"
                            >
                              {device.id}
                            </text>
                          </g>
                        );
                      }

                      const isTie = device.type === 'tie_switch';
                      return (
                        <g
                          key={device.id}
                          transform={`translate(${device.x}, ${device.y})`}
                        >
                          <DeviceGlyph device={device} energyState={state} />
                          <text
                            x={isTie ? 0 : 22}
                            y={isTie ? -Math.max(20, previewFontSize * 1.1) : Math.round(previewFontSize * 0.32)}
                            textAnchor={isTie ? 'middle' : 'start'}
                            fontSize={previewFontSize}
                            className="db-node-id"
                          >
                            {device.id}
                          </text>
                        </g>
                      );
                    })}
                  </g>
                </svg>
              </div>
            </>
          ) : null}
        </div>

        <div className="db-modal-footer">
          {step === 'paste' ? (
            <>
              <button
                type="button"
                className="db-btn db-btn-subtle"
                disabled={isImporting}
                onClick={onClose}
                data-testid="csv-import-cancel"
              >
                Cancel
              </button>
              <button
                type="button"
                className="db-btn db-btn-primary"
                disabled={isImporting}
                onClick={handlePreview}
                data-testid="csv-import-preview-btn"
              >
                Preview
              </button>
            </>
          ) : (
            <>
              <button
                type="button"
                className="db-btn db-btn-subtle"
                disabled={isImporting}
                onClick={handleBack}
                data-testid="csv-import-back"
              >
                Back
              </button>
              <button
                ref={importBtnRef}
                type="button"
                className="db-btn db-btn-primary"
                disabled={isImporting || siteNameMissing}
                onClick={() => void handleConfirmImport()}
                data-testid="csv-import-confirm-btn"
              >
                {isImporting ? 'Importing...' : 'Import network'}
              </button>
            </>
          )}
        </div>
      </div>
    </div>
  );
}
