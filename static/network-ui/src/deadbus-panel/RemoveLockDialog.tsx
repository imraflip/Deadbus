import { useEffect, useId, useRef, useState, type KeyboardEvent } from 'react';
import {
  LOCK_REASON_MAX_LENGTH,
  type JobSnapshot,
  type LockRecord,
} from '../../../../src/shared/types';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';

interface RemoveLockDialogProps {
  /** The lock as stored now. It can come off while the dialog is open. */
  lock: LockRecord;
  ownerName: string;
  /** True when this is the owner's only lock on the work order. */
  isLastLock: boolean;
  groundsOn: boolean;
  /** Removes the lock. Returns the banner to show, or null when it worked. */
  onRemove: (reason: string) => Promise<BannerState | null>;
  /** Loads the newest work order, or returns null when that fails. */
  onReload: () => Promise<JobSnapshot | null>;
  onClose: () => void;
}

const FOCUSABLE = 'button:not(:disabled), textarea:not(:disabled)';

/**
 * Screen 13. It sits in the page next to the lock's row: an overlay could land
 * off screen, because the panel's frame is as tall as its content.
 */
export function RemoveLockDialog({
  lock,
  ownerName,
  isLastLock,
  groundsOn,
  onRemove,
  onReload,
  onClose,
}: RemoveLockDialogProps) {
  const [reason, setReason] = useState<string>('');
  const [saving, setSaving] = useState<boolean>(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [submitted, setSubmitted] = useState<{ reason: string; leftCrew: boolean } | null>(
    null,
  );
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const reasonRef = useRef<HTMLTextAreaElement | null>(null);
  const doneRef = useRef<HTMLButtonElement | null>(null);
  const id = useId();

  const trimmed = reason.trim();
  const alreadyOff = submitted === null && !saving && lock.removedAt !== null;
  const finished = submitted !== null || alreadyOff;

  useEffect(() => {
    (finished ? doneRef.current : reasonRef.current)?.focus();
  }, [finished]);

  const close = () => {
    if (!saving) onClose();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.key !== 'Tab') return;
    const items = [
      ...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? []),
    ];
    const first = items[0];
    const last = items.at(-1);
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault();
      last?.focus();
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault();
      first?.focus();
    }
  };

  const submit = async () => {
    if (saving || trimmed.length === 0) return;
    setSaving(true);
    setBanner(null);
    const leftCrew = isLastLock;
    const failure = await onRemove(trimmed);
    if (failure) {
      setBanner(failure);
    } else {
      setSubmitted({ reason: trimmed, leftCrew });
    }
    setSaving(false);
  };

  const reload = async () => {
    if (await onReload()) {
      setBanner(null);
      reasonRef.current?.focus();
    }
  };

  return (
    <div
      ref={dialogRef}
      className="db-dialog"
      role="dialog"
      aria-modal="true"
      aria-labelledby={`${id}-title`}
      aria-describedby={`${id}-text`}
      onKeyDown={handleKeyDown}
      data-testid="remove-lock-dialog"
    >
      <div className="db-panel-heading-row">
        <h3 id={`${id}-title`} className="db-panel-heading">
          Remove personal lock
        </h3>
        {!finished ? (
          <button
            type="button"
            className="db-btn db-btn-subtle db-btn-small"
            onClick={close}
            aria-disabled={saving}
          >
            Close
          </button>
        ) : null}
      </div>

      {submitted ? (
        <div id={`${id}-text`} role="status" data-testid="remove-lock-done">
          <p className="db-panel-text">
            Lock removed for {ownerName} on {lock.deviceId}.
          </p>
          {submitted.leftCrew ? (
            <p className="db-panel-text">{ownerName} is no longer in the crew.</p>
          ) : null}
          <p className="db-panel-text">
            Reason recorded in event log: &quot;{submitted.reason}&quot;
          </p>
        </div>
      ) : alreadyOff ? (
        <p id={`${id}-text`} className="db-panel-text" role="status">
          {ownerName}&apos;s lock on {lock.deviceId} is already off. There is nothing
          left to remove.
        </p>
      ) : (
        <>
          <div id={`${id}-text`}>
            <p className="db-panel-text">
              You are removing {ownerName}&apos;s lock on {lock.deviceId}. This action is
              recorded in the event log.
            </p>
            {isLastLock ? (
              <p className="db-panel-text">
                This is their last lock here, so they also leave the crew.
              </p>
            ) : null}
          </div>
          {groundsOn ? (
            <p className="db-panel-warning">
              Grounds are still on. The restore order removes grounds before locks.
            </p>
          ) : null}
          <label className="db-field-label" htmlFor={`${id}-reason`}>
            Written reason (required)
          </label>
          <textarea
            ref={reasonRef}
            id={`${id}-reason`}
            className="db-input db-textarea"
            rows={3}
            required
            maxLength={LOCK_REASON_MAX_LENGTH}
            value={reason}
            readOnly={saving}
            onChange={(event) => setReason(event.target.value)}
            aria-describedby={`${id}-hint`}
            data-testid="remove-lock-reason"
          />
          <p id={`${id}-hint`} className="db-panel-note">
            {trimmed.length === 0
              ? 'Enter a reason before removing this lock.'
              : `${reason.length} of ${LOCK_REASON_MAX_LENGTH} characters.`}
          </p>
          <StatusBanner banner={banner} onReload={() => void reload()} />
        </>
      )}

      <div className="db-dialog-actions">
        {finished ? (
          <button
            ref={doneRef}
            type="button"
            className="db-btn db-btn-subtle"
            onClick={close}
            data-testid="remove-lock-close"
          >
            Close
          </button>
        ) : (
          <>
            <button
              type="button"
              className="db-btn db-btn-subtle"
              onClick={close}
              aria-disabled={saving}
              data-testid="remove-lock-cancel"
            >
              Cancel
            </button>
            <button
              type="button"
              className="db-btn db-btn-danger"
              onClick={() => void submit()}
              disabled={trimmed.length === 0}
              aria-disabled={saving}
              data-testid="remove-lock-submit"
            >
              {saving ? 'Removing...' : 'Remove lock'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
