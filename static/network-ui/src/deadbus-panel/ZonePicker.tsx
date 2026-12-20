import { useEffect, useRef, useState } from 'react';
import { invoke } from '@forge/bridge';
import type { LivePath } from '../../../../src/engine';
import type { Result } from '../../../../src/shared/result';
import type {
  JobRecord,
  JobSnapshot,
  SetZoneInput,
  SiteDevice,
} from '../../../../src/shared/types';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';
import { actionBanner, requestFailedBanner } from './actionBanner';
import { deviceLabel, listDevices } from './deviceLabel';
import { PanelDiagram } from './PanelDiagram';

interface ZonePickerProps {
  snapshot: JobSnapshot;
  job: JobRecord;
  onCancel: () => void;
  onSaved: (snapshot: JobSnapshot) => void;
  /** Loads the newest work order and returns its version, or null when that fails. */
  onReload: () => Promise<number | null>;
}

/** Screen 9. Picks stay put when the work order reloads in the background. */
export function ZonePicker({
  snapshot,
  job,
  onCancel,
  onSaved,
  onReload,
}: ZonePickerProps) {
  const [picked, setPicked] = useState<string[]>(job.zone?.deviceIds ?? []);
  // The version these picks were based on. Only an explicit Reload moves it on,
  // so a background refresh cannot hide someone else's change.
  const [baseVersion, setBaseVersion] = useState<number>(job.version);
  const [saving, setSaving] = useState<boolean>(false);
  const [banner, setBanner] = useState<BannerState | null>(null);
  const [blockingPath, setBlockingPath] = useState<LivePath | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  const { devices } = snapshot;
  const chosen = picked.filter((id) => devices.some((device) => device.id === id));

  const togglePick = (device: SiteDevice) => {
    if (saving) return;
    setBanner(null);
    setBlockingPath(null);
    setPicked((ids) =>
      ids.includes(device.id)
        ? ids.filter((id) => id !== device.id)
        : [...ids, device.id],
    );
  };

  const save = async () => {
    if (saving || chosen.length === 0) return;
    setSaving(true);
    setBanner(null);
    setBlockingPath(null);
    const input: SetZoneInput = { deviceIds: chosen, version: baseVersion };
    try {
      const res = (await invoke('setZone', { ...input })) as Result<JobSnapshot>;
      if (res.ok) {
        onSaved(res.data);
        return;
      }
      setBlockingPath(res.detail?.path ?? null);
      setBanner(
        res.code === 'INFEASIBLE'
          ? {
              kind: 'error',
              title: 'This work zone cannot be isolated',
              message: res.message,
              showReload: false,
            }
          : actionBanner(res, 'Work zone not confirmed'),
      );
    } catch {
      setBanner(requestFailedBanner('Work zone not confirmed'));
    }
    setSaving(false);
  };

  const reload = async () => {
    const version = await onReload();
    if (version !== null) {
      setBaseVersion(version);
      setBanner(null);
    }
  };

  return (
    <section className="db-panel-section" data-testid="zone-picker">
      <h2 ref={headingRef} tabIndex={-1} className="db-panel-heading">
        Choose work zone
      </h2>
      <p className="db-panel-text" data-testid="zone-picker-hint">
        {job.zone
          ? 'The saved work zone is already selected. Clicking a device adds it to the zone, and clicking a selected device takes it out. Cancel keeps the saved zone.'
          : 'Click devices on the diagram to include in the work zone.'}
      </p>
      <PanelDiagram
        snapshot={snapshot}
        zoneDeviceIds={chosen}
        highlightPath={blockingPath}
        onPickDevice={togglePick}
      />
      <p className="db-panel-text" aria-live="polite" data-testid="zone-selection">
        <strong>Selected ({chosen.length}):</strong>{' '}
        {chosen.length === 0 ? 'none yet' : listDevices(devices, chosen)}
      </p>
      {job.zone ? (
        <p className="db-panel-note" data-testid="zone-current">
          Saved work zone:{' '}
          {job.zone.deviceIds.map((id) => deviceLabel(devices, id)).join(', ')}
        </p>
      ) : null}
      <StatusBanner banner={banner} onReload={() => void reload()} />
      <div className="db-panel-actions">
        <button
          type="button"
          className="db-btn db-btn-subtle"
          onClick={onCancel}
          disabled={saving}
          data-testid="zone-cancel-btn"
        >
          Cancel
        </button>
        <button
          type="button"
          className="db-btn db-btn-primary"
          onClick={() => void save()}
          disabled={saving || chosen.length === 0}
          data-testid="zone-save-btn"
        >
          {saving ? 'Saving...' : 'Save work zone'}
        </button>
      </div>
    </section>
  );
}
