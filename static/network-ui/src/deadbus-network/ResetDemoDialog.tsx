import { useEffect, useRef, useState, type RefObject } from 'react';
import { invoke } from '@forge/bridge';
import type { Result } from '../../../../src/shared/result';
import type { DemoWorkOrder, SiteSnapshot } from '../../../../src/shared/types';
import { actionBanner, type BannerState } from '../shared/bannerTypes';
import { StatusBanner } from '../shared/StatusBanner';

/** What the resetDemo resolver returns. */
interface ResetDemoResult {
  snapshot: SiteSnapshot;
  workOrders: DemoWorkOrder[];
}

type ResetStep = 'confirm' | 'working' | 'done';

interface ResetDemoDialogProps {
  open: boolean;
  onClose: () => void;
  /** Called as soon as the demo is restored, while the dialog still shows Done. */
  onReset: (snapshot: SiteSnapshot) => void;
  returnFocusRef?: RefObject<HTMLButtonElement>;
}

const MODAL_FOCUSABLE =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])';

const FAILED_TITLE = 'Demo not reset';

export function ResetDemoDialog({
  open,
  onClose,
  onReset,
  returnFocusRef,
}: ResetDemoDialogProps) {
  const [step, setStep] = useState<ResetStep>('confirm');
  const [banner, setBanner] = useState<BannerState | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const doneBtnRef = useRef<HTMLButtonElement | null>(null);
  const wasOpenRef = useRef<boolean>(false);
  const working = step === 'working';

  useEffect(() => {
    if (!open) {
      setStep('confirm');
      setBanner(null);
      if (wasOpenRef.current) {
        wasOpenRef.current = false;
        window.requestAnimationFrame(() => {
          returnFocusRef?.current?.focus();
        });
      }
      return;
    }
    wasOpenRef.current = true;
  }, [open, returnFocusRef]);

  useEffect(() => {
    if (!open) return undefined;
    const timer = window.setTimeout(() => {
      if (step === 'confirm') {
        cancelBtnRef.current?.focus();
      } else if (step === 'done') {
        doneBtnRef.current?.focus();
      } else {
        dialogRef.current?.focus();
      }
    }, 0);
    return () => window.clearTimeout(timer);
  }, [open, step]);

  useEffect(() => {
    if (!open) return undefined;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        if (!working) {
          onClose();
        }
        return;
      }
      if (event.key !== 'Tab') return;
      const dialog = dialogRef.current;
      if (!dialog) return;
      const items = [...dialog.querySelectorAll<HTMLElement>(MODAL_FOCUSABLE)].filter(
        (el) => el.offsetParent !== null,
      );
      if (items.length === 0) {
        event.preventDefault();
        dialog.focus();
        return;
      }
      const first = items[0]!;
      const last = items[items.length - 1]!;
      const active = document.activeElement as HTMLElement | null;
      if (!active || !dialog.contains(active) || active === dialog) {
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
  }, [open, working, onClose]);

  const handleReset = async () => {
    setBanner(null);
    setStep('working');
    try {
      const res = (await invoke('resetDemo')) as Result<ResetDemoResult>;
      if (res.ok) {
        onReset(res.data.snapshot);
        setStep('done');
        return;
      }
      setBanner(actionBanner(res, FAILED_TITLE));
    } catch {
      setBanner({
        kind: 'error',
        title: FAILED_TITLE,
        message:
          'The request to Deadbus failed. Check your connection, then select Reset demo again.',
        showReload: false,
      });
    }
    setStep('confirm');
  };

  if (!open) {
    return null;
  }

  return (
    <div
      className="db-modal-backdrop"
      role="presentation"
      onClick={(event) => {
        if (event.target === event.currentTarget && !working) {
          onClose();
        }
      }}
    >
      <div
        ref={dialogRef}
        className="db-modal-dialog db-reset-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="db-reset-dialog-title"
        aria-describedby="db-reset-dialog-desc"
        aria-busy={working}
        tabIndex={-1}
        data-testid="reset-demo-dialog"
        data-step={step}
      >
        <div className="db-modal-header">
          <h2 id="db-reset-dialog-title" className="db-modal-title">
            Reset demo
          </h2>
          {working ? null : (
            <button
              type="button"
              className="db-btn db-btn-subtle db-btn-compact"
              onClick={onClose}
              data-testid="reset-demo-close"
            >
              Close
            </button>
          )}
        </div>

        <div className="db-modal-body">
          {step === 'confirm' ? (
            <>
              <StatusBanner banner={banner} />
              <p id="db-reset-dialog-desc" className="db-reset-text">
                This removes the current demo network, zones, locks, test-for-dead
                records and grounds for this demo project, then restores the
                hospital substation seed. Other projects are not affected.
              </p>
            </>
          ) : null}
          {working ? (
            <p
              id="db-reset-dialog-desc"
              className="db-reset-text"
              role="status"
              data-testid="reset-demo-working"
            >
              Resetting hospital substation demo...
            </p>
          ) : null}
          {step === 'done' ? (
            <p
              id="db-reset-dialog-desc"
              className="db-reset-text"
              role="status"
              data-testid="reset-demo-done"
            >
              Demo reset complete. The hospital substation and seeded work orders
              are restored.
            </p>
          ) : null}
        </div>

        <div className="db-modal-footer">
          {step === 'done' ? (
            <button
              ref={doneBtnRef}
              type="button"
              className="db-btn db-btn-primary"
              onClick={onClose}
              data-testid="reset-demo-done-close"
            >
              Close
            </button>
          ) : (
            <>
              <button
                ref={cancelBtnRef}
                type="button"
                className="db-btn db-btn-subtle"
                disabled={working}
                onClick={onClose}
                data-testid="reset-demo-cancel"
              >
                Cancel
              </button>
              {working ? null : (
                <button
                  type="button"
                  className="db-btn db-btn-danger"
                  onClick={() => void handleReset()}
                  data-testid="reset-demo-confirm"
                >
                  Reset demo
                </button>
              )}
            </>
          )}
        </div>
      </div>
    </div>
  );
}
