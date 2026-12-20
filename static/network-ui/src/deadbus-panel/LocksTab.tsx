import { Fragment, useEffect, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import type { IsolationPlan } from '../../../../src/engine';
import { formatLockJobShortLabel } from '../../../../src/shared/lockMessage';
import {
  activeGrounds,
  activeLocks,
  type CutPointStatus,
  type Readiness,
} from '../../../../src/shared/readiness';
import type { Result } from '../../../../src/shared/result';
import type {
  JobRecord,
  JobSnapshot,
  LockRecord,
  ToggleDeviceInput,
} from '../../../../src/shared/types';
import { isRestoreStage, workStageOf } from '../../../../src/shared/workStage';
import { LockInlineIcon } from '../shared/DeadbusMark';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';
import { actionBanner, requestFailedBanner, sendJobAction } from './actionBanner';
import { deviceLabel } from './deviceLabel';
import { EnergyPill } from './EnergyPill';
import { RemoveLockDialog } from './RemoveLockDialog';

interface LocksTabProps {
  snapshot: JobSnapshot;
  job: JobRecord;
  plan: IsolationPlan;
  readiness: Readiness;
  /** Shows the work order a write returned. */
  onSaved: (snapshot: JobSnapshot) => void;
  onReload: () => Promise<JobSnapshot | null>;
}

interface RemovalTarget {
  lockId: string;
  trigger: HTMLElement;
}

/** What to check before opening this switch now, from the order the plan gives. */
function openCautions(
  deviceId: string,
  plan: IsolationPlan,
  cutPoints: readonly CutPointStatus[],
): string[] {
  const steps = plan.switchingSteps.filter((step) => step.kind === 'open');
  const own = steps.find((step) => step.deviceIds.includes(deviceId));
  if (!own) return [];
  const stillClosed = steps
    .filter((step) => step.index < own.index)
    .flatMap((step) => step.deviceIds)
    .filter((id) => cutPoints.some((point) => point.deviceId === id && !point.open));
  return [
    ...(stillClosed.length > 0
      ? [`The plan opens ${stillClosed.join(', ')} before ${deviceId}.`]
      : []),
    ...(own.offLoad === false ? [own.text] : []),
  ];
}

/** Screen 12, locks: who has locked which cut point, and the caller's own locks. */
export function LocksTab({
  snapshot,
  job,
  plan,
  readiness,
  onSaved,
  onReload,
}: LocksTabProps) {
  const [pending, setPending] = useState<string | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [notice, setNotice] = useState<string>('');
  const [confirmOpenId, setConfirmOpenId] = useState<string | null>(null);
  const [removal, setRemoval] = useState<RemovalTarget | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  /** What to focus once the buttons have changed. */
  const nextFocusRef = useRef<string | null>(null);

  // Acting on a row replaces the button that was pressed. Focus stays with the row.
  useEffect(() => {
    const selector = nextFocusRef.current;
    if (pending !== null || selector === null) return;
    nextFocusRef.current = null;
    (sectionRef.current?.querySelector<HTMLElement>(selector) ?? headingRef.current)?.focus();
  }, [pending, confirmOpenId, snapshot]);

  // Bring conflict or error banners into view when acting near the bottom of the locks table.
  // Centred, so Jira's sticky issue header (about 96 px) never covers the banner's top lines.
  useEffect(() => {
    if (!banner) return;
    sectionRef.current
      ?.querySelector<HTMLElement>('.db-banner')
      ?.scrollIntoView({ block: 'center' });
  }, [banner]);

  const { role, accountId, devices, people, otherJobLocks } = snapshot;
  const { cutPoints } = readiness;
  const canAct = role !== 'Viewer';
  const locks = activeLocks(snapshot.locks);
  const groundsOn = activeGrounds(snapshot.grounds).length > 0;
  const nameOf = (id: string) => people[id] ?? 'Former user';

  const inCrew = job.crew.some((member) => member.accountId === accountId);
  const ownLocks = locks.filter((lock) => lock.accountId === accountId);
  const cutPointIds = cutPoints.map((point) => point.deviceId);
  const zoneDeviceIds = job.zone?.deviceIds ?? [];
  const otherLocksByDevice = (deviceId: string) =>
    otherJobLocks.filter((lock) => lock.deviceId === deviceId);
  const relevantOtherLocks = otherJobLocks.filter(
    (lock) =>
      cutPointIds.includes(lock.deviceId) || zoneDeviceIds.includes(lock.deviceId),
  );
  const columns = [
    ...new Set([
      ...job.crew.map((member) => member.accountId),
      ...locks
        .filter((lock) => cutPointIds.includes(lock.deviceId))
        .map((lock) => lock.accountId),
    ]),
  ];
  const findLock = (deviceId: string, owner: string) =>
    locks.find((lock) => lock.deviceId === deviceId && lock.accountId === owner);

  const removalLock = removal
    ? snapshot.locks.find((lock) => lock.id === removal.lockId)
    : undefined;
  const strayLocks = snapshot.locks.filter(
    (lock) =>
      !cutPointIds.includes(lock.deviceId) &&
      (lock.removedAt === null || lock.id === removalLock?.id),
  );
  const missingLocks = cutPoints.flatMap((point) => {
    const who = job.crew.filter((member) => !point.lockedBy.includes(member.accountId));
    return who.length > 0
      ? [`${who.map((member) => nameOf(member.accountId)).join(', ')} on ${point.deviceId}`]
      : [];
  });
  const lockedCount = cutPoints.filter((point) => point.state === 'LOCKED').length;
  // One button stands out: the next switch to open, then the caller's next lock.
  // Once the work is complete it is the caller's next lock to take off, in restore order.
  const restoring = isRestoreStage(workStageOf(snapshot.issueStatus));
  const closedIds = cutPoints.filter((point) => !point.open).map((point) => point.deviceId);
  const nextOpenId =
    role === 'Planner' && !restoring
      ? (plan.switchingSteps
          .flatMap((step) => (step.kind === 'open' ? step.deviceIds : []))
          .find((id) => closedIds.includes(id)) ?? closedIds[0])
      : undefined;
  const nextLockId =
    nextOpenId === undefined && !restoring
      ? cutPoints.find((point) => point.open && !point.lockedBy.includes(accountId))
          ?.deviceId
      : undefined;
  const ownLockIds = ownLocks.map((lock) => lock.deviceId);
  const nextRemoveId =
    restoring && !groundsOn
      ? (readiness.restoreSteps
          .flatMap((step) => (step.kind === 'remove_lock' ? step.deviceIds : []))
          .find((id) => ownLockIds.includes(id)) ?? ownLockIds[0])
      : undefined;
  // While the dialog is open it is the only thing to act on.
  const busy = pending !== null || removal !== null;

  const run = async (
    key: string,
    action: string,
    payload: Record<string, unknown>,
    failTitle: string,
  ): Promise<BannerState | null> => {
    setPending(key);
    setBanner(null);
    setNotice('');
    const failure = await sendJobAction(
      action,
      { ...payload, version: job.version },
      failTitle,
      onSaved,
    );
    setPending(null);
    return failure;
  };

  const act = async (
    key: string,
    action: string,
    payload: Record<string, unknown>,
    doneText: string,
    failTitle: string,
  ) => {
    if (busy) return;
    const failure = await run(key, action, payload, failTitle);
    if (failure) {
      setBanner(failure);
    } else {
      setNotice(doneText);
    }
  };

  const focusRow = (deviceId: string) => {
    nextFocusRef.current = `[data-testid="lock-row-${deviceId}"] td:last-child button:not(:disabled)`;
  };

  const openDevice = async (deviceId: string) => {
    const device = devices.find((item) => item.id === deviceId);
    if (busy || !device) return;
    setPending(`open-${deviceId}`);
    setBanner(null);
    setNotice('');
    focusRow(deviceId);
    const title = `Could not open ${deviceId}`;
    const input: ToggleDeviceInput = {
      deviceId,
      nextState: 'open',
      version: device.version,
    };
    try {
      const res = (await invoke('toggleDevice', { ...input })) as Result<unknown>;
      if (res.ok) {
        setConfirmOpenId(null);
        await onReload();
        setNotice(`${deviceId} is open.`);
      } else {
        setBanner(actionBanner(res, title));
      }
    } catch {
      setBanner(requestFailedBanner(title));
    }
    setPending(null);
  };

  const askToOpen = (deviceId: string) => {
    if (busy) return;
    if (openCautions(deviceId, plan, cutPoints).length > 0) {
      nextFocusRef.current = '[data-testid="confirm-open-cancel"]';
      setConfirmOpenId(deviceId);
    } else {
      void openDevice(deviceId);
    }
  };

  const startRemoval = (lock: LockRecord, trigger: HTMLElement) => {
    if (busy) return;
    setBanner(null);
    setNotice('');
    setConfirmOpenId(null);
    setRemoval({
      lockId: lock.id,
      trigger,
    });
  };

  const endRemoval = () => {
    const trigger = removal?.trigger;
    setRemoval(null);
    // The button is gone once the lock is off, so fall back to the heading.
    window.requestAnimationFrame(() => {
      (trigger?.isConnected ? trigger : headingRef.current)?.focus();
    });
  };

  const reload = async () => {
    if (await onReload()) setBanner(null);
  };

  const removeOwn = (lock: LockRecord) => {
    if (busy) return;
    focusRow(lock.deviceId);
    void act(
      `remove-${lock.id}`,
      'removeLock',
      { lockId: lock.id },
      `Your lock on ${lock.deviceId} is off.`,
      'Lock not removed',
    );
  };

  const removeOwnButton = (lock: LockRecord) => (
    <button
      type="button"
      className={`db-btn db-btn-small ${
        lock.deviceId === nextRemoveId ? 'db-btn-primary' : 'db-btn-subtle'
      }`}
      aria-label={`Remove my lock on ${lock.deviceId}`}
      aria-disabled={busy}
      onClick={() => removeOwn(lock)}
      data-testid={`remove-own-${lock.deviceId}`}
    >
      {pending === `remove-${lock.id}` ? 'Removing...' : 'Remove my lock'}
    </button>
  );

  const removeOtherButton = (lock: LockRecord) => (
    <button
      type="button"
      className="db-btn db-btn-subtle db-btn-small"
      aria-label={`Remove lock of ${nameOf(lock.accountId)} on ${lock.deviceId}`}
      aria-disabled={busy}
      onClick={(event) => startRemoval(lock, event.currentTarget)}
      data-testid="remove-other-lock"
    >
      Remove lock
    </button>
  );

  const removalDialog =
    removal && removalLock ? (
      <RemoveLockDialog
        key={removal.lockId}
        lock={removalLock}
        ownerName={nameOf(removalLock.accountId)}
        isLastLock={
          !locks.some(
            (lock) =>
              lock.id !== removalLock.id && lock.accountId === removalLock.accountId,
          )
        }
        groundsOn={groundsOn}
        onRemove={(reason) =>
          run(
            `remove-${removal.lockId}`,
            'removeLock',
            { lockId: removal.lockId, reason },
            'Lock not removed',
          )
        }
        onReload={onReload}
        onClose={endRemoval}
      />
    ) : null;

  const rowAction = (point: CutPointStatus) => {
    const own = findLock(point.deviceId, accountId);
    if (own) {
      return removeOwnButton(own);
    }
    const reasonId = `db-closed-${point.deviceId}`;
    return (
      <>
        {!point.open && role === 'Planner' ? (
          <button
            type="button"
            className={`db-btn db-btn-small ${
              point.deviceId === nextOpenId ? 'db-btn-primary' : 'db-btn-subtle'
            }`}
            aria-disabled={busy}
            onClick={() => askToOpen(point.deviceId)}
            data-testid={`open-${point.deviceId}`}
          >
            {pending === `open-${point.deviceId}`
              ? 'Opening...'
              : `Open ${point.deviceId}`}
          </button>
        ) : null}
        <button
          type="button"
          className={`db-btn db-btn-small ${
            point.deviceId === nextLockId ? 'db-btn-primary' : 'db-btn-subtle'
          }`}
          disabled={!point.open}
          aria-label={`Apply my lock on ${point.deviceId}`}
          aria-describedby={point.open ? undefined : reasonId}
          aria-disabled={busy}
          onClick={() => {
            if (busy) return;
            focusRow(point.deviceId);
            void act(
              `apply-${point.deviceId}`,
              'applyLock',
              { deviceId: point.deviceId },
              `Your lock is on ${point.deviceId}.`,
              'Lock not applied',
            );
          }}
          data-testid={`apply-${point.deviceId}`}
        >
          {pending === `apply-${point.deviceId}` ? 'Applying...' : 'Apply my lock'}
        </button>
        {!point.open ? (
          <span id={reasonId} className="db-panel-note">
            {role === 'Planner'
              ? 'Open it before locking.'
              : 'A Planner must open it first.'}
          </span>
        ) : null}
      </>
    );
  };

  const columnCount = 2 + columns.length + (canAct ? 1 : 0);

  return (
    <section ref={sectionRef} className="db-panel-section db-locks" data-testid="locks-tab">
      <div className="db-panel-heading-row">
        <h2 ref={headingRef} tabIndex={-1} className="db-panel-heading">
          Locks
        </h2>
        <span className="db-panel-status" data-testid="locks-count">
          {cutPoints.length > 0
            ? `Cut points: ${lockedCount}/${cutPoints.length} LOCKED`
            : null}
        </span>
      </div>

      <StatusBanner
        banner={banner}
        onReload={() => void reload()}
        onDismiss={() => setBanner(null)}
      />

      {!readiness.planCurrent ? (
        <p className="db-panel-warning" role="status">
          The network changed after this plan was made.{' '}
          {role === 'Planner'
            ? 'Remove every lock and ground, then save the work zone again.'
            : 'A Planner must save the work zone again.'}
        </p>
      ) : null}
      {groundsOn && ownLocks.length > 0 && canAct ? (
        <p className="db-panel-warning" data-testid="grounds-on-warning">
          Grounds are still on. The restore order removes grounds before locks.
        </p>
      ) : null}

      <div className="db-panel-heading-row db-crew-bar">
        <p className="db-panel-text" data-testid="crew-list">
          <strong>Crew:</strong>{' '}
          {job.crew.length === 0
            ? 'nobody has joined yet'
            : job.crew.map((member) => nameOf(member.accountId)).join(', ')}
        </p>
        {canAct ? (
          <button
            type="button"
            className="db-btn db-btn-subtle db-btn-small"
            disabled={inCrew && ownLocks.length > 0}
            aria-describedby={inCrew && ownLocks.length > 0 ? 'db-leave-note' : undefined}
            aria-disabled={busy}
            onClick={() =>
              void (inCrew
                ? act('crew', 'leaveCrew', {}, 'You left the crew.', 'Could not leave the crew')
                : act('crew', 'joinCrew', {}, 'You joined the crew.', 'Could not join the crew'))
            }
            data-testid={inCrew ? 'leave-crew-btn' : 'join-crew-btn'}
          >
            {inCrew
              ? pending === 'crew'
                ? 'Leaving...'
                : 'Leave crew'
              : pending === 'crew'
                ? 'Joining...'
                : 'Join crew'}
          </button>
        ) : null}
      </div>
      {canAct && inCrew && ownLocks.length > 0 ? (
        <p id="db-leave-note" className="db-panel-note">
          Remove your locks before leaving the crew.
        </p>
      ) : null}

      {cutPoints.length === 0 ? (
        <p className="db-panel-text">
          This plan has no cut points. No source connects to the work zone.
        </p>
      ) : (
        <div
          className="db-grid-scroll"
          role="region"
          aria-label="Crew locks by cut point"
          tabIndex={0}
        >
          <table className="db-table db-crew-grid" data-testid="crew-grid">
            <thead>
              <tr>
                <th scope="col">Cut point</th>
                <th scope="col">Status</th>
                {columns.map((id) => (
                  <th key={id} scope="col">
                    {nameOf(id)}
                    {id === accountId ? ' (you)' : ''}
                  </th>
                ))}
                {canAct ? <th scope="col">Action</th> : null}
              </tr>
            </thead>
            <tbody>
              {cutPoints.map((point) => (
                <Fragment key={point.deviceId}>
                  <tr data-testid={`lock-row-${point.deviceId}`}>
                    <th scope="row" title={point.name}>
                      {point.deviceId}
                    </th>
                    <td className="db-grid-status">
                      <div className="db-grid-cell">
                        <EnergyPill state={point.state} />
                        {point.open && point.state === 'LIVE' ? (
                          <span className="db-panel-note">
                            Open, can close until locked
                          </span>
                        ) : null}
                        {!point.open && point.lockedBy.length > 0 ? (
                          <span className="db-panel-note">Locked but closed</span>
                        ) : null}
                        {otherLocksByDevice(point.deviceId).map((otherLock) => (
                          <span
                            key={otherLock.lockId}
                            className="db-other-lock-badge"
                            data-testid={`other-lock-${point.deviceId}`}
                          >
                            <LockInlineIcon size={10} />
                            <span>
                              {formatLockJobShortLabel(otherLock)}:{' '}
                              {nameOf(otherLock.accountId)}
                            </span>
                          </span>
                        ))}
                      </div>
                    </td>
                    {columns.map((id) => {
                      const lock = findLock(point.deviceId, id);
                      return (
                        <td
                          key={id}
                          data-label={`${nameOf(id)}${id === accountId ? ' (you)' : ''}`}
                        >
                          {lock ? (
                            <div className="db-grid-cell">
                              <span className="db-grid-locked">Locked</span>
                              {role === 'Planner' && id !== accountId
                                ? removeOtherButton(lock)
                                : null}
                            </div>
                          ) : (
                            <span className="db-grid-missing">Not locked</span>
                          )}
                        </td>
                      );
                    })}
                    {canAct ? (
                      <td className="db-grid-action">
                        <div className="db-grid-cell">{rowAction(point)}</div>
                      </td>
                    ) : null}
                  </tr>
                  {confirmOpenId === point.deviceId && !point.open ? (
                    <tr>
                      <td colSpan={columnCount} className="db-grid-inset">
                        <div
                          className="db-confirm"
                          role="group"
                          aria-label={`Confirm opening ${point.deviceId}`}
                          onKeyDown={(event) => {
                            if (event.key === 'Escape' && !busy) {
                              event.preventDefault();
                              event.stopPropagation();
                              focusRow(point.deviceId);
                              setConfirmOpenId(null);
                            }
                          }}
                          data-testid="confirm-open"
                        >
                          {openCautions(point.deviceId, plan, cutPoints).map((text) => (
                            <p key={text} className="db-panel-text">
                              {text}
                            </p>
                          ))}
                          <div className="db-dialog-actions">
                            <button
                              type="button"
                              className="db-btn db-btn-subtle db-btn-small"
                              aria-disabled={busy}
                              onClick={() => {
                                if (busy) return;
                                focusRow(point.deviceId);
                                setConfirmOpenId(null);
                              }}
                              data-testid="confirm-open-cancel"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              className="db-btn db-btn-danger db-btn-small"
                              aria-disabled={busy}
                              onClick={() => void openDevice(point.deviceId)}
                              data-testid="confirm-open-btn"
                            >
                              Open {point.deviceId} now
                            </button>
                          </div>
                        </div>
                      </td>
                    </tr>
                  ) : null}
                  {removalLock?.deviceId === point.deviceId ? (
                    <tr>
                      <td colSpan={columnCount} className="db-grid-inset">
                        {removalDialog}
                      </td>
                    </tr>
                  ) : null}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}

      {cutPoints.length > 0 && job.crew.length > 0 && !isRestoreStage(workStageOf(snapshot.issueStatus)) ? (
        <p className="db-panel-text" data-testid="missing-locks">
          {missingLocks.length > 0 ? (
            <>
              <strong>Missing locks:</strong> {missingLocks.join('; ')}.
            </>
          ) : (
            'Every crew member has locked every cut point.'
          )}
        </p>
      ) : null}

      {relevantOtherLocks.length > 0 ? (
        <div className="db-panel-section" data-testid="other-job-locks">
          <h3 className="db-panel-subheading">Locks from other work orders</h3>
          <p className="db-panel-note">
            Read-only. Locks from other work orders keep these switches locked
            and can only be removed from their own work order.
          </p>
          <ul className="db-other-locks-list">
            {relevantOtherLocks.map((otherLock) => (
              <li key={otherLock.lockId} className="db-other-locks-item">
                <span className="db-other-locks-row db-panel-text">
                  <LockInlineIcon size={12} className="db-other-locks-icon" />
                  <span>
                    <strong>{otherLock.deviceId}</strong> —{' '}
                    {nameOf(otherLock.accountId)} (
                    {formatLockJobShortLabel(otherLock)})
                  </span>
                </span>
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {strayLocks.length > 0 ? (
        <div className="db-panel-section" data-testid="stray-locks">
          <h3 className="db-panel-subheading">Locks outside this plan</h3>
          <p className="db-panel-text">
            These are not cut points of the current plan. Remove them.
          </p>
          <ul className="db-stray-list">
            {strayLocks.map((lock) => (
              <li key={lock.id}>
                <div className="db-panel-heading-row">
                  <span className="db-panel-text">
                    {deviceLabel(devices, lock.deviceId)}, locked by{' '}
                    {nameOf(lock.accountId)}
                  </span>
                  {lock.removedAt !== null
                    ? null
                    : canAct && lock.accountId === accountId
                      ? removeOwnButton(lock)
                      : role === 'Planner'
                        ? removeOtherButton(lock)
                        : null}
                </div>
                {removalLock?.id === lock.id ? removalDialog : null}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      <p className="db-panel-note" role="status" data-testid="locks-notice">
        {notice}
      </p>
    </section>
  );
}
