import { useCallback, useEffect, useState } from 'react';
import { invoke } from '@forge/bridge';
import { walkNetwork, type SwitchState } from '../../../../src/engine';
import type { Result } from '../../../../src/shared/result';
import type {
  SiteDevice,
  SiteSnapshot,
  ToggleDeviceResult,
} from '../../../../src/shared/types';
import { DiagramCanvas } from '../shared/diagram/DiagramCanvas';
import { EnergyLegend } from '../shared/diagram/EnergyLegend';
import { FirstRunView, type FirstRunAction } from './FirstRunView';
import { NetworkToolbar, type SaveIndicator } from './NetworkToolbar';
import { StatusBanner, type BannerState } from './StatusBanner';

const FORBIDDEN_DEFAULT_MESSAGE =
  'Only a Planner (project administrator) can edit the network or open switches. Contact a project administrator if you need Planner access.';

export default function App() {
  const [snapshot, setSnapshot] = useState<SiteSnapshot | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [firstRunAction, setFirstRunAction] = useState<FirstRunAction>('idle');
  const [pendingDeviceId, setPendingDeviceId] = useState<string | null>(null);
  const [saveIndicator, setSaveIndicator] = useState<SaveIndicator>('idle');
  const [legendOpen, setLegendOpen] = useState<boolean>(false);
  const [banner, setBanner] = useState<BannerState | null>(null);

  const loadSite = useCallback(async () => {
    setLoading(true);
    try {
      const res = (await invoke('getSite')) as Result<SiteSnapshot>;
      if (res.ok) {
        setSnapshot(res.data);
        setBanner(null);
      } else if (res.code === 'FORBIDDEN') {
        setBanner({
          kind: 'forbidden',
          title: 'Action not permitted',
          message: res.message,
        });
      } else {
        setBanner({
          kind: 'error',
          title: 'Could not load network data',
          message: res.message,
          refCode: res.ref,
        });
      }
    } catch {
      setBanner({
        kind: 'error',
        title: 'Could not load network data',
        message: 'The request to Deadbus failed. Reload the panel to try again.',
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadSite();
  }, [loadSite]);

  const handleSeedDemo = useCallback(async () => {
    setFirstRunAction('seeding');
    setBanner(null);
    try {
      const res = (await invoke('seedDemo')) as Result<SiteSnapshot>;
      if (res.ok) {
        setSnapshot(res.data);
        setSaveIndicator('idle');
        setBanner({
          kind: 'info',
          title: 'Hospital substation seeded',
          message: 'Click any switch to open or close it.',
        });
      } else if (res.code === 'FORBIDDEN') {
        setBanner({
          kind: 'forbidden',
          title: 'Action not permitted',
          message: res.message || FORBIDDEN_DEFAULT_MESSAGE,
        });
      } else {
        setBanner({
          kind: 'error',
          title: 'Could not seed hospital substation',
          message: res.message,
          refCode: res.ref,
        });
      }
    } catch {
      setBanner({
        kind: 'error',
        title: 'Could not seed hospital substation',
        message: 'The request to Deadbus failed. Reload the panel to try again.',
      });
    } finally {
      setFirstRunAction('idle');
    }
  }, []);

  const handleStartBlank = useCallback(async () => {
    setFirstRunAction('creating_blank');
    setBanner(null);
    try {
      const res = (await invoke('createBlankSite')) as Result<SiteSnapshot>;
      if (res.ok) {
        setSnapshot(res.data);
        setSaveIndicator('idle');
      } else if (res.code === 'FORBIDDEN') {
        setBanner({
          kind: 'forbidden',
          title: 'Action not permitted',
          message: res.message || FORBIDDEN_DEFAULT_MESSAGE,
        });
      } else {
        setBanner({
          kind: 'error',
          title: 'Could not create blank site',
          message: res.message,
          refCode: res.ref,
        });
      }
    } catch {
      setBanner({
        kind: 'error',
        title: 'Could not create blank site',
        message: 'The request to Deadbus failed. Reload the panel to try again.',
      });
    } finally {
      setFirstRunAction('idle');
    }
  }, []);

  const handleToggleSwitch = useCallback(
    async (device: SiteDevice) => {
      if (!snapshot || !snapshot.site || pendingDeviceId !== null) {
        return;
      }

      const nextState: SwitchState = device.state === 'closed' ? 'open' : 'closed';
      const previousSnapshot = snapshot;

      // For Planners, recolour immediately using the shared engine in the same interaction.
      // For non-Planners, leave the diagram unchanged and let the server return FORBIDDEN.
      if (snapshot.role === 'Planner') {
        const optimisticDevices = snapshot.devices.map((item) =>
          item.id === device.id ? { ...item, state: nextState } : item,
        );
        const optimisticWalk = walkNetwork({
          devices: optimisticDevices,
          links: snapshot.links,
        });
        setSnapshot({
          ...snapshot,
          devices: optimisticDevices,
          walk: optimisticWalk,
        });
        setSaveIndicator('saving');
      }

      setPendingDeviceId(device.id);
      setBanner((prev) => (prev?.kind === 'info' ? null : prev));

      try {
        const res = (await invoke('toggleDevice', {
          deviceId: device.id,
          nextState,
          version: device.version,
        })) as Result<ToggleDeviceResult>;

        if (res.ok) {
          setSnapshot((prev) =>
            prev
              ? {
                  ...prev,
                  site: res.data.site,
                  devices: res.data.devices,
                  links: res.data.links,
                  walk: res.data.walk,
                }
              : prev,
          );
          setSaveIndicator('saved');
          setBanner(null);
        } else if (res.code === 'CONFLICT') {
          setSnapshot(previousSnapshot);
          setSaveIndicator('idle');
          setBanner({
            kind: 'conflict',
            title: 'Save conflict',
            message: res.message,
          });
        } else if (res.code === 'FORBIDDEN') {
          setSnapshot(previousSnapshot);
          setSaveIndicator('idle');
          setBanner({
            kind: 'forbidden',
            title: 'Action not permitted',
            message: res.message || FORBIDDEN_DEFAULT_MESSAGE,
          });
        } else {
          setSnapshot(previousSnapshot);
          setSaveIndicator('idle');
          setBanner({
            kind: 'error',
            title: 'Could not save switch change',
            message: res.message,
            refCode: res.ref,
          });
        }
      } catch {
        setSnapshot(previousSnapshot);
        setSaveIndicator('idle');
        setBanner({
          kind: 'error',
          title: 'Could not save switch change',
          message: 'The request to Deadbus failed. Reload the panel to try again.',
        });
      } finally {
        setPendingDeviceId(null);
      }
    },
    [snapshot, pendingDeviceId],
  );

  const hasSite = snapshot !== null && snapshot.site !== null;
  const hasDevices = hasSite && snapshot.devices.length > 0 && snapshot.walk !== null;

  return (
    <div className="db-app">
      <NetworkToolbar
        siteName={snapshot?.site?.name ?? null}
        role={snapshot?.role ?? null}
        saveIndicator={saveIndicator}
        legendOpen={legendOpen}
        onToggleLegend={() => setLegendOpen((open) => !open)}
      />

      <main className="db-content">
        <StatusBanner
          banner={banner}
          onReload={() => void loadSite()}
          onDismiss={() => setBanner(null)}
        />

        <EnergyLegend open={legendOpen} onClose={() => setLegendOpen(false)} />

        {loading ? (
          <section className="db-loading-card" role="status" data-testid="loading-state">
            <p className="db-loading-text">Loading substation network...</p>
          </section>
        ) : !snapshot ? null : !hasSite ? (
          <FirstRunView
            role={snapshot.role}
            action={firstRunAction}
            onSeedDemo={() => void handleSeedDemo()}
            onStartBlank={() => void handleStartBlank()}
          />
        ) : !hasDevices ? (
          <section className="db-blank-site-card" data-testid="blank-site-view">
            <h2 className="db-blank-heading">{snapshot.site!.name}</h2>
            <p className="db-blank-desc">
              This site has no devices yet. Seed the hospital substation to
              explore a full single-line diagram with live energy tracing.
            </p>
            <button
              type="button"
              className={
                snapshot.role === 'Planner'
                  ? 'db-btn db-btn-primary'
                  : 'db-btn db-btn-subtle'
              }
              disabled={firstRunAction !== 'idle'}
              onClick={() => void handleSeedDemo()}
              data-testid="seed-demo-btn"
            >
              {firstRunAction === 'seeding'
                ? 'Seeding hospital substation...'
                : 'Seed a hospital substation'}
            </button>
          </section>
        ) : (
          <>
            <DiagramCanvas
              siteName={snapshot.site!.name}
              devices={snapshot.devices}
              links={snapshot.links}
              walk={snapshot.walk!}
              role={snapshot.role}
              pendingDeviceId={pendingDeviceId}
              onToggleSwitch={(device) => void handleToggleSwitch(device)}
            />
            <p className="db-safety-note">
              Deadbus is a planning aid that supports your site&apos;s lockout
              procedure and qualified people, not a replacement for them.
            </p>
          </>
        )}
      </main>
    </div>
  );
}
