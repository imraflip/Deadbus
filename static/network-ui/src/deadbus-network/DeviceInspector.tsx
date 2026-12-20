import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  DEVICE_TYPES,
  ENERGY_STATE_LABELS,
  findLivePath,
  isSourceDeviceType,
  isSwitchDeviceType,
  type DeviceType,
  type WalkResult,
} from '../../../../src/engine';
import { formatLockJobShortLabel } from '../../../../src/shared/lockMessage';
import {
  LOCK_REASON_MAX_LENGTH,
  type SiteDevice,
  type SiteDeviceJob,
  type SiteDeviceLock,
  type SiteLink,
  type UserRole,
} from '../../../../src/shared/types';
import { LockInlineIcon, QuestionInlineIcon } from '../shared/DeadbusMark';
import { ENERGY_STYLE_MAP } from '../shared/diagram/energyStyles';
import { backFeedNote } from '../shared/diagram/backFeed';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';

const DEVICE_TYPE_DISPLAY_LABELS: Readonly<Record<DeviceType, string>> = {
  utility_feed: 'Utility feed',
  generator: 'Generator',
  solar_inverter: 'Solar inverter',
  ups: 'UPS',
  capacitor_bank: 'Capacitor bank',
  circuit_breaker: 'Circuit breaker',
  disconnect: 'Disconnect',
  tie_switch: 'Tie switch',
  ats: 'Automatic transfer switch',
  transformer: 'Transformer',
  bus: 'Bus',
};

interface DeviceInspectorProps {
  role: UserRole;
  canEdit: boolean;
  devices: readonly SiteDevice[];
  links: readonly SiteLink[];
  walk: WalkResult;
  activeLocks: readonly SiteDeviceLock[];
  deviceJobs: readonly SiteDeviceJob[];
  people: Readonly<Record<string, string>>;
  selectedDevice: SiteDevice | null;
  selectedLink: SiteLink | null;
  onRenameDevice: (deviceId: string, nextName: string) => void;
  onChangeDeviceType: (deviceId: string, nextType: DeviceType) => void;
  onToggleSwitch: (device: SiteDevice) => void;
  onToggleCanSelfClose: (deviceId: string, canSelfClose: boolean) => void;
  onDeleteDevice: (deviceId: string) => void;
  onDeleteLink: (linkId: string) => void;
  onRemoveOrphanedLock?: (
    lock: SiteDeviceLock,
    reason: string,
  ) => Promise<BannerState | null>;
  onReloadSite?: () => Promise<void>;
  focusRequestKey?: number;
}

const ORPHAN_DIALOG_FOCUSABLE =
  'button:not(:disabled), textarea:not(:disabled)';

export function DeviceInspector({
  role,
  canEdit,
  devices,
  links,
  walk,
  activeLocks,
  deviceJobs,
  people,
  selectedDevice,
  selectedLink,
  onRenameDevice,
  onChangeDeviceType,
  onToggleSwitch,
  onToggleCanSelfClose,
  onDeleteDevice,
  onDeleteLink,
  onRemoveOrphanedLock,
  onReloadSite,
  focusRequestKey = 0,
}: DeviceInspectorProps) {
  const isPlanner = role === 'Planner';
  const [removingLockId, setRemovingLockId] = useState<string | null>(null);
  const [removeReason, setRemoveReason] = useState<string>('');
  const [removingBusy, setRemovingBusy] = useState<boolean>(false);
  const [removeBanner, setRemoveBanner] = useState<BannerState | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const nameInputRef = useRef<HTMLInputElement | null>(null);
  const orphanDialogRef = useRef<HTMLDivElement | null>(null);
  const orphanTriggerRef = useRef<HTMLButtonElement | null>(null);
  const reasonRef = useRef<HTMLTextAreaElement | null>(null);

  const selectedDeviceId = selectedDevice?.id ?? null;
  useEffect(() => {
    setRemovingLockId(null);
    setRemoveReason('');
    setRemovingBusy(false);
    setRemoveBanner(null);
    orphanTriggerRef.current = null;
  }, [selectedDeviceId]);

  useEffect(() => {
    if (focusRequestKey === 0) return;
    if (isPlanner && canEdit && selectedDevice && nameInputRef.current) {
      nameInputRef.current.focus();
    } else {
      headingRef.current?.focus();
    }
  }, [focusRequestKey, isPlanner, canEdit, selectedDevice]);

  useEffect(() => {
    if (removingLockId !== null) {
      reasonRef.current?.focus();
    }
  }, [removingLockId]);

  const trimmedReason = removeReason.trim();

  const restoreOrphanFocus = () => {
    const trigger = orphanTriggerRef.current;
    orphanTriggerRef.current = null;
    window.requestAnimationFrame(() => {
      if (trigger && trigger.isConnected && !trigger.disabled) {
        trigger.focus();
      } else {
        headingRef.current?.focus();
      }
    });
  };

  const startOrphanRemoval = (lockId: string, trigger: HTMLButtonElement) => {
    orphanTriggerRef.current = trigger;
    setRemovingLockId(lockId);
    setRemoveReason('');
    setRemoveBanner(null);
  };

  const cancelOrphanRemoval = () => {
    if (removingBusy) return;
    setRemovingLockId(null);
    setRemoveReason('');
    setRemoveBanner(null);
    restoreOrphanFocus();
  };

  const handleOrphanDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      cancelOrphanRemoval();
      return;
    }
    if (event.key !== 'Tab') return;
    const dialog = orphanDialogRef.current;
    if (!dialog) return;
    const items = [
      ...dialog.querySelectorAll<HTMLElement>(ORPHAN_DIALOG_FOCUSABLE),
    ];
    if (items.length === 0) return;
    const first = items[0]!;
    const last = items[items.length - 1]!;
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first.focus();
    }
  };

  const submitOrphanRemoval = async (lock: SiteDeviceLock) => {
    if (!onRemoveOrphanedLock || removingBusy || trimmedReason.length === 0) {
      return;
    }
    setRemovingBusy(true);
    setRemoveBanner(null);
    const failure = await onRemoveOrphanedLock(lock, trimmedReason);
    if (failure) {
      setRemoveBanner(failure);
    } else {
      setRemovingLockId(null);
      setRemoveReason('');
      restoreOrphanFocus();
    }
    setRemovingBusy(false);
  };

  const selectedLivePath = useMemo(() => {
    if (!selectedDevice || isSwitchDeviceType(selectedDevice.type)) {
      return null;
    }
    return findLivePath({ devices, links }, walk, selectedDevice.id);
  }, [selectedDevice, devices, links, walk]);

  const selectedEnergyState = selectedDevice
    ? walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'
    : 'DEAD_UNPROVEN';

  const selectedDeviceLocks = useMemo(
    () =>
      selectedDevice
        ? activeLocks.filter((lock) => lock.deviceId === selectedDevice.id)
        : [],
    [activeLocks, selectedDevice],
  );

  const selectedDeviceJobs = useMemo(
    () =>
      selectedDevice
        ? deviceJobs.filter((job) => job.deviceIds.includes(selectedDevice.id))
        : [],
    [deviceJobs, selectedDevice],
  );

  const showSelfCloseSection =
    selectedDevice !== null &&
    (selectedDevice.type === 'generator' || selectedDevice.type === 'ats');

  const isAts = selectedDevice?.type === 'ats';
  const selfCloseChecked = isAts
    ? true
    : Boolean(selectedDevice?.canSelfClose);

  return (
    <aside
      className="db-inspector"
      aria-label="Device inspector"
      data-testid="device-inspector"
    >
      <div className="db-panel-header">
        <h2 ref={headingRef} tabIndex={-1} className="db-panel-title">
          Device inspector{isPlanner ? '' : ' (read-only)'}
        </h2>
      </div>

      <div className="db-inspector-body" tabIndex={0}>
        {!isPlanner ? (
          <p className="db-inspector-readonly-note" data-testid="readonly-note">
            Only a Planner (project administrator) can edit the network or open
            switches.
          </p>
        ) : null}

        {selectedDevice ? (
          <>
            <div className="db-inspector-id-row">
              <span className="db-inspector-label">Device ID</span>
              <span
                className="db-inspector-id-badge"
                data-testid="inspector-device-id"
              >
                {selectedDevice.id}
              </span>
            </div>

            <div className="db-inspector-field">
              <label
                className="db-inspector-label"
                htmlFor="db-inspector-name"
              >
                Name
              </label>
              {isPlanner ? (
                <input
                  ref={nameInputRef}
                  id="db-inspector-name"
                  type="text"
                  className="db-input"
                  value={selectedDevice.name}
                  disabled={!canEdit}
                  maxLength={128}
                  aria-invalid={selectedDevice.name.trim().length === 0}
                  aria-describedby={
                    selectedDevice.name.trim().length === 0
                      ? 'db-inspector-name-error'
                      : undefined
                  }
                  data-testid="inspector-name-input"
                  onChange={(event) =>
                    onRenameDevice(selectedDevice.id, event.target.value)
                  }
                />
              ) : (
                <span
                  className="db-inspector-value"
                  data-testid="inspector-name-readonly"
                >
                  {selectedDevice.name}
                </span>
              )}
              {isPlanner && selectedDevice.name.trim().length === 0 ? (
                <p
                  id="db-inspector-name-error"
                  className="db-field-error"
                  data-testid="inspector-name-error"
                >
                  Enter a name. Every device needs one before you can save.
                </p>
              ) : null}
            </div>

            <div className="db-inspector-field">
              {isPlanner ? (
                <>
                  <label
                    className="db-inspector-label"
                    htmlFor="db-inspector-type"
                  >
                    Type
                  </label>
                  <select
                    id="db-inspector-type"
                    className="db-input db-select"
                    value={selectedDevice.type}
                    disabled={!canEdit}
                    data-testid="inspector-type-select"
                    onChange={(event) =>
                      onChangeDeviceType(
                        selectedDevice.id,
                        event.target.value as DeviceType,
                      )
                    }
                  >
                    {DEVICE_TYPES.map((type) => (
                      <option key={type} value={type}>
                        {DEVICE_TYPE_DISPLAY_LABELS[type]}
                      </option>
                    ))}
                  </select>
                </>
              ) : (
                <>
                  <span className="db-inspector-label">Type</span>
                  <span
                    className="db-inspector-value"
                    data-testid="inspector-type-readonly"
                  >
                    {DEVICE_TYPE_DISPLAY_LABELS[selectedDevice.type]}
                  </span>
                </>
              )}
            </div>

            {isSwitchDeviceType(selectedDevice.type) ? (
              <div className="db-inspector-section" data-testid="inspector-switch-section">
                <span className="db-inspector-label">Switch state</span>
                <dl className="db-inspector-kv">
                  <dt>Current</dt>
                  <dd data-testid="inspector-switch-current">
                    {selectedDevice.state.toUpperCase()}
                  </dd>
                  <dt>Energy</dt>
                  <dd>
                    <span
                      className={`db-pill ${ENERGY_STYLE_MAP[selectedEnergyState].badgeClass}`}
                      data-energy-state={selectedEnergyState}
                      data-testid="inspector-energy-pill"
                      title={`${ENERGY_STYLE_MAP[selectedEnergyState].label}: ${ENERGY_STYLE_MAP[selectedEnergyState].description}`}
                    >
                      {ENERGY_STYLE_MAP[selectedEnergyState].showLockGlyph ? (
                        <LockInlineIcon size={10} />
                      ) : null}
                      <span>{ENERGY_STATE_LABELS[selectedEnergyState]}</span>
                    </span>
                  </dd>
                </dl>
                {selectedEnergyState === 'DEAD_UNPROVEN' ? (
                  <p
                    className="db-inspector-hint db-inspector-dead-note"
                    data-testid="inspector-dead-cue"
                  >
                    <QuestionInlineIcon size={14} />
                    <span>
                      De-energized, not yet proven dead. Test for dead at the
                      work zone before grounding.
                    </span>
                  </p>
                ) : null}
                {isPlanner ? (
                  <button
                    type="button"
                    className="db-btn db-btn-subtle db-inspector-action"
                    disabled={!canEdit}
                    data-testid="inspector-toggle-btn"
                    onClick={() => onToggleSwitch(selectedDevice)}
                  >
                    {selectedDevice.state === 'closed'
                      ? 'Open switch'
                      : 'Close switch'}
                  </button>
                ) : null}
              </div>
            ) : (
              <div className="db-inspector-section" data-testid="inspector-energy-section">
                <span className="db-inspector-label">Energy state</span>
                <div className="db-inspector-state-row">
                  <span
                    className={`db-pill ${ENERGY_STYLE_MAP[selectedEnergyState].badgeClass}`}
                    data-energy-state={selectedEnergyState}
                    data-testid="inspector-energy-pill"
                    title={`${ENERGY_STYLE_MAP[selectedEnergyState].label}: ${ENERGY_STYLE_MAP[selectedEnergyState].description}`}
                  >
                    {ENERGY_STYLE_MAP[selectedEnergyState].showLockGlyph ? (
                      <LockInlineIcon size={10} />
                    ) : null}
                    <span>{ENERGY_STATE_LABELS[selectedEnergyState]}</span>
                  </span>
                </div>
                {selectedEnergyState === 'DEAD_UNPROVEN' &&
                !(selectedLivePath && selectedLivePath.deviceIds.length > 1) ? (
                  <p
                    className="db-inspector-hint db-inspector-dead-note"
                    data-testid="inspector-live-path"
                  >
                    <QuestionInlineIcon size={14} />
                    <span>
                      De-energized, not yet proven dead. Test for dead at the
                      work zone before grounding.
                    </span>
                  </p>
                ) : (
                  <p
                    className="db-inspector-hint"
                    data-testid="inspector-live-path"
                  >
                    {selectedLivePath && selectedLivePath.deviceIds.length > 1
                      ? `Live path: ${selectedLivePath.summary}${backFeedNote(selectedLivePath.deviceIds, devices)}`
                      : selectedEnergyState === 'LIVE' &&
                          isSourceDeviceType(selectedDevice.type)
                        ? 'Active energy source.'
                        : ENERGY_STYLE_MAP[selectedEnergyState].description}
                  </p>
                )}
              </div>
            )}

            {showSelfCloseSection ? (
              <div
                className="db-inspector-section"
                data-testid="inspector-self-close-section"
              >
                <span className="db-inspector-label">
                  Auto-start / self-close
                </span>
                <label
                  className={`db-checkbox-row${
                    !canEdit || isAts ? ' db-checkbox-row-disabled' : ''
                  }`}
                  htmlFor="db-inspector-self-close"
                >
                  <input
                    id="db-inspector-self-close"
                    type="checkbox"
                    className="db-checkbox"
                    checked={selfCloseChecked}
                    disabled={!canEdit || isAts}
                    data-testid="inspector-self-close-checkbox"
                    onChange={(event) =>
                      onToggleCanSelfClose(
                        selectedDevice.id,
                        event.target.checked,
                      )
                    }
                  />
                  <span>Can close by itself</span>
                </label>
                <p className="db-inspector-hint">
                  {isAts
                    ? 'ATS always counts as able to close by itself unless locked open.'
                    : 'Auto-start generators count as able to close by themselves unless locked open.'}
                </p>
              </div>
            ) : null}

            <div
              className="db-inspector-section"
              data-testid="inspector-locks-section"
            >
              <span className="db-inspector-label">
                Active locks ({selectedDeviceLocks.length})
              </span>
              {selectedDeviceLocks.length === 0 ? (
                <p className="db-inspector-empty-line">
                  No active locks on this device.
                </p>
              ) : (
                <ul
                  className="db-inspector-list"
                  data-testid="inspector-locks-list"
                >
                  {selectedDeviceLocks.map((lock) => {
                    const personName = people[lock.accountId] ?? 'Former user';
                    const jobLabel = formatLockJobShortLabel(lock);
                    const isRemoving = removingLockId === lock.lockId;
                    return (
                      <li
                        key={lock.lockId}
                        className="db-inspector-lock-item"
                        data-testid={`inspector-lock-${lock.lockId}`}
                        data-orphaned={lock.orphaned ? 'true' : 'false'}
                      >
                        <div className="db-inspector-lock-row">
                          <span className="db-inspector-list-item">
                            {personName} ({jobLabel})
                          </span>
                          {isPlanner && lock.orphaned && onRemoveOrphanedLock ? (
                            <button
                              type="button"
                              className="db-btn db-btn-subtle db-inspector-small-btn"
                              disabled={!canEdit || removingLockId !== null}
                              aria-label={`Remove orphaned lock of ${personName} on ${selectedDevice.id}`}
                              onClick={(event) =>
                                startOrphanRemoval(lock.lockId, event.currentTarget)
                              }
                              data-testid={`inspector-remove-lock-${lock.lockId}`}
                            >
                              Remove lock
                            </button>
                          ) : null}
                        </div>
                        {isRemoving && onRemoveOrphanedLock ? (
                          <div
                            ref={orphanDialogRef}
                            className="db-inspector-remove-dialog"
                            role="dialog"
                            aria-modal="true"
                            aria-label="Remove orphaned lock"
                            aria-describedby={`db-orphan-desc-${lock.lockId}`}
                            onKeyDown={handleOrphanDialogKeyDown}
                            data-testid="inspector-remove-lock-dialog"
                          >
                            <p
                              id={`db-orphan-desc-${lock.lockId}`}
                              className="db-inspector-hint"
                            >
                              You are removing {personName}&apos;s orphaned lock
                              on {selectedDevice.id}. This action is recorded in
                              the event log.
                            </p>
                            <label
                              className="db-inspector-label"
                              htmlFor={`db-orphan-reason-${lock.lockId}`}
                            >
                              Written reason (required)
                            </label>
                            <textarea
                              ref={reasonRef}
                              id={`db-orphan-reason-${lock.lockId}`}
                              className="db-input db-inspector-textarea"
                              rows={3}
                              required
                              maxLength={LOCK_REASON_MAX_LENGTH}
                              value={removeReason}
                              readOnly={removingBusy}
                              onChange={(event) =>
                                setRemoveReason(event.target.value)
                              }
                              data-testid="inspector-remove-lock-reason"
                            />
                            <p className="db-inspector-hint">
                              {trimmedReason.length === 0
                                ? 'Enter a reason before removing this lock.'
                                : `${removeReason.length} of ${LOCK_REASON_MAX_LENGTH} characters.`}
                            </p>
                            <StatusBanner
                              banner={removeBanner}
                              onReload={() => {
                                void (async () => {
                                  await onReloadSite?.();
                                  setRemoveBanner(null);
                                  setRemovingLockId(null);
                                  setRemoveReason('');
                                })();
                              }}
                            />
                            <div className="db-inspector-remove-actions">
                              <button
                                type="button"
                                className="db-btn db-btn-subtle db-inspector-small-btn"
                                disabled={removingBusy}
                                onClick={cancelOrphanRemoval}
                                data-testid="inspector-remove-lock-cancel"
                              >
                                Cancel
                              </button>
                              <button
                                type="button"
                                className="db-btn db-btn-danger db-inspector-small-btn"
                                disabled={
                                  removingBusy || trimmedReason.length === 0
                                }
                                onClick={() => void submitOrphanRemoval(lock)}
                                data-testid="inspector-remove-lock-submit"
                              >
                                {removingBusy ? 'Removing...' : 'Remove lock'}
                              </button>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div
              className="db-inspector-section"
              data-testid="inspector-jobs-section"
            >
              <span className="db-inspector-label">
                Work orders ({selectedDeviceJobs.length})
              </span>
              {selectedDeviceJobs.length === 0 ? (
                <p className="db-inspector-empty-line">
                  No work orders assigned to this device.
                </p>
              ) : (
                <ul
                  className="db-inspector-list"
                  data-testid="inspector-jobs-list"
                >
                  {selectedDeviceJobs.map((job) => {
                    const jobLabel = job.orphaned
                      ? 'Deleted work item (orphaned)'
                      : [
                          job.issueKey ?? `Work item ${job.issueId}`,
                          job.issueSummary,
                        ]
                          .filter(Boolean)
                          .join(' ');
                    return (
                      <li key={job.jobId} className="db-inspector-list-item">
                        <span>{jobLabel}</span>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>

            <div className="db-inspector-id-row">
              <span className="db-inspector-label">Grid position</span>
              <span
                className="db-inspector-meta"
                data-testid="inspector-coords"
              >
                x: {selectedDevice.x}, y: {selectedDevice.y}
              </span>
            </div>

            {isPlanner ? (
              <div className="db-inspector-footer">
                <button
                  type="button"
                  className="db-btn db-btn-danger db-inspector-action"
                  disabled={!canEdit}
                  data-testid="inspector-delete-btn"
                  onClick={() => onDeleteDevice(selectedDevice.id)}
                >
                  Delete device
                </button>
              </div>
            ) : null}
          </>
        ) : selectedLink ? (
          <>
            <div className="db-inspector-field">
              <span className="db-inspector-label">Selected cable</span>
              <span className="db-inspector-value">{selectedLink.id}</span>
            </div>
            <div className="db-inspector-field">
              <span className="db-inspector-label">Endpoints</span>
              <span className="db-inspector-value">
                {selectedLink.from} to {selectedLink.to}
              </span>
            </div>
            <div className="db-inspector-field">
              <span className="db-inspector-label">Energy state</span>
              <div className="db-inspector-state-row">
                <span
                  className={`db-pill ${
                    ENERGY_STYLE_MAP[
                      walk.linkStates[selectedLink.id] ?? 'DEAD_UNPROVEN'
                    ].badgeClass
                  }`}
                  data-energy-state={walk.linkStates[selectedLink.id] ?? 'DEAD_UNPROVEN'}
                  title={`${
                    ENERGY_STYLE_MAP[
                      walk.linkStates[selectedLink.id] ?? 'DEAD_UNPROVEN'
                    ].label
                  }: ${
                    ENERGY_STYLE_MAP[
                      walk.linkStates[selectedLink.id] ?? 'DEAD_UNPROVEN'
                    ].description
                  }`}
                >
                  {ENERGY_STYLE_MAP[
                    walk.linkStates[selectedLink.id] ?? 'DEAD_UNPROVEN'
                  ].showLockGlyph ? (
                    <LockInlineIcon size={10} />
                  ) : null}
                  <span>
                    {
                      ENERGY_STATE_LABELS[
                        walk.linkStates[selectedLink.id] ?? 'DEAD_UNPROVEN'
                      ]
                    }
                  </span>
                </span>
              </div>
            </div>
            {isPlanner ? (
              <div className="db-inspector-footer">
                <button
                  type="button"
                  className="db-btn db-btn-danger db-inspector-action"
                  disabled={!canEdit}
                  data-testid="inspector-delete-link-btn"
                  onClick={() => onDeleteLink(selectedLink.id)}
                >
                  Remove cable
                </button>
              </div>
            ) : null}
          </>
        ) : (
          <div className="db-inspector-empty" data-testid="inspector-empty">
            <p className="db-inspector-empty-title">No device selected.</p>
            <p className="db-inspector-empty-body">
              Click a device on the diagram to view its energy state, locks and
              work orders.
            </p>
          </div>
        )}
      </div>
    </aside>
  );
}
