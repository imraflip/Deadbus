import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { invoke, router } from '@forge/bridge';
import {
  walkNetwork,
  type DeviceType,
  type SwitchState,
  type WalkResult,
} from '../../../../src/engine';
import type { Result } from '../../../../src/shared/result';
import type {
  DemoSetupResult,
  DemoStep,
  SaveSiteResult,
  SiteDevice,
  SiteLink,
  SiteSnapshot,
  ToggleDeviceResult,
} from '../../../../src/shared/types';
import {
  DiagramCanvas,
  type PaletteDropRequest,
} from '../shared/diagram/DiagramCanvas';
import { EnergyLegend } from '../shared/diagram/EnergyLegend';
import { CsvImportDialog, type CsvImportPayload } from './CsvImportDialog';
import { DeviceInspector } from './DeviceInspector';
import { DevicePalette, type PaletteDragState } from './DevicePalette';
import {
  addDeviceToDraft,
  changeDeviceTypeInDraft,
  connectDevicesInDraft,
  deleteDeviceFromDraft,
  deleteLinkFromDraft,
  moveDeviceInDraft,
  renameDeviceInDraft,
  setDeviceCanSelfCloseInDraft,
  toggleDeviceInDraft,
} from './editorState';
import { FirstRunView, type FirstRunAction } from './FirstRunView';
import { NetworkToolbar, type SaveIndicator } from './NetworkToolbar';
import { StatusBanner, type BannerState } from '../shared/StatusBanner';

const FORBIDDEN_DEFAULT_MESSAGE =
  'Only a Planner (project administrator) can edit the network or open switches. Contact a project administrator if you need Planner access.';

function demoReadyBanner(
  setup: DemoSetupResult,
  openProjectKey: string | null,
): BannerState {
  if (setup.target === 'current_project') {
    return {
      kind: 'info',
      title: 'Hospital substation seeded',
      message:
        'Click any switch to open or close it, or open a seeded work order to plan an isolation. The Deadbus Demo project and its workflow were not created, because that needs a Jira administrator. The setup guide, docs/setup-for-judges.md, shows how to add the work gates to your own workflow.',
    };
  }
  const gates =
    setup.gates?.isolation && setup.gates.restore
      ? 'Both work gates are on its workflow.'
      : 'A work gate is missing from its workflow. The setup guide, docs/setup-for-judges.md, shows how to add it.';
  if (setup.projectKey === openProjectKey) {
    return {
      kind: 'info',
      title: 'Hospital substation seeded',
      message: `Click any switch to open or close it, or open a seeded work order to plan an isolation. ${gates}`,
    };
  }
  const { pagePath } = setup;
  return {
    kind: 'info',
    title: 'Deadbus Demo is ready',
    message: `The project ${setup.projectKey} has the hospital substation and two work orders: ${setup.workOrders
      .map((order) => `${order.issueKey} ${order.summary}`)
      .join(' and ')}. Find them on its List tab. ${gates}`,
    ...(pagePath
      ? {
          action: {
            label: 'Open Deadbus Demo',
            onSelect: () => void router.navigate(pagePath),
          },
        }
      : {}),
  };
}

export default function App() {
  const [snapshot, setSnapshot] = useState<SiteSnapshot | null>(null);
  const [draftDevices, setDraftDevices] = useState<SiteDevice[]>([]);
  const [draftLinks, setDraftLinks] = useState<SiteLink[]>([]);
  const [draftWalk, setDraftWalk] = useState<WalkResult | null>(null);
  const [hasUnsavedChanges, setHasUnsavedChanges] = useState<boolean>(false);

  const [loading, setLoading] = useState<boolean>(true);
  const [firstRunAction, setFirstRunAction] = useState<FirstRunAction>('idle');
  const [demoStep, setDemoStep] = useState<DemoStep | null>(null);
  const [pendingDeviceId, setPendingDeviceId] = useState<string | null>(null);
  const [isSavingSite, setIsSavingSite] = useState<boolean>(false);
  const [saveIndicator, setSaveIndicator] = useState<SaveIndicator>('idle');
  const [legendOpen, setLegendOpen] = useState<boolean>(false);
  const [importDialogOpen, setImportDialogOpen] = useState<boolean>(false);
  const [importError, setImportError] = useState<string | null>(null);
  const [banner, setBanner] = useState<BannerState | null>(null);

  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const [selectedLinkId, setSelectedLinkId] = useState<string | null>(null);
  const [connectMode, setConnectMode] = useState<boolean>(false);
  const [connectFromId, setConnectFromId] = useState<string | null>(null);
  const [paletteDrag, setPaletteDrag] = useState<PaletteDragState | null>(null);
  const [paletteDropRequest, setPaletteDropRequest] =
    useState<PaletteDropRequest | null>(null);
  const dropCounterRef = useRef<number>(0);

  const syncFromSnapshot = useCallback((next: SiteSnapshot) => {
    setSnapshot(next);
    setDraftDevices(next.devices);
    setDraftLinks(next.links);
    setDraftWalk(next.walk);
    setHasUnsavedChanges(false);
    setConnectMode(false);
    setConnectFromId(null);
    setSelectedDeviceId((prev) =>
      prev && next.devices.some((d) => d.id === prev) ? prev : null,
    );
    setSelectedLinkId((prev) =>
      prev && next.links.some((l) => l.id === prev) ? prev : null,
    );
  }, []);

  const loadSite = useCallback(async () => {
    setLoading(true);
    try {
      const res = (await invoke('getSite')) as Result<SiteSnapshot>;
      if (res.ok) {
        syncFromSnapshot(res.data);
        setSaveIndicator('idle');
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
  }, [syncFromSnapshot]);

  useEffect(() => {
    void loadSite();
  }, [loadSite]);

  const handleSetupDemo = useCallback(async () => {
    const failed = (message: string, refCode?: string) =>
      setBanner({
        kind: 'error',
        title: 'Could not finish the hospital demo',
        message,
        refCode,
        showReload: false,
        action: { label: 'Retry', onSelect: () => void handleSetupDemoRef.current() },
      });

    setFirstRunAction('seeding');
    setDemoStep(null);
    setBanner(null);
    try {
      let current: DemoStep | null = null;
      for (;;) {
        const res = (await invoke('setupDemo')) as Result<DemoSetupResult>;
        if (!res.ok) {
          if (res.code === 'FORBIDDEN') {
            setBanner({
              kind: 'forbidden',
              title: 'Action not permitted',
              message: res.message || FORBIDDEN_DEFAULT_MESSAGE,
            });
          } else {
            failed(res.message, res.ref);
          }
          return;
        }
        const setup = res.data;
        if (setup.done) {
          if (setup.projectKey === snapshot?.projectKey) {
            await loadSite();
          }
          setBanner(demoReadyBanner(setup, snapshot?.projectKey ?? null));
          return;
        }
        if (setup.step === current) {
          failed('Jira is taking longer than usual. Select Retry to continue the setup.');
          return;
        }
        current = setup.step;
        setDemoStep(current);
      }
    } catch {
      failed('The request to Deadbus failed. Select Retry to continue the setup.');
    } finally {
      setFirstRunAction('idle');
      setDemoStep(null);
    }
  }, [loadSite, snapshot?.projectKey]);

  const handleSetupDemoRef = useRef(handleSetupDemo);
  useEffect(() => {
    handleSetupDemoRef.current = handleSetupDemo;
  }, [handleSetupDemo]);

  const handleStartBlank = useCallback(async () => {
    setFirstRunAction('creating_blank');
    setBanner(null);
    try {
      const res = (await invoke('createBlankSite')) as Result<SiteSnapshot>;
      if (res.ok) {
        syncFromSnapshot(res.data);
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
  }, [syncFromSnapshot]);

  const isPlanner = snapshot?.role === 'Planner';
  const isSaving = isSavingSite || pendingDeviceId !== null;
  const canEdit = isPlanner && !isSaving;

  const handleSaveSite = useCallback(async () => {
    if (!snapshot || !snapshot.site || !isPlanner || isSaving) {
      return;
    }

    setIsSavingSite(true);
    setSaveIndicator('saving');
    setBanner((prev) => (prev?.kind === 'info' ? null : prev));

    try {
      const res = (await invoke('saveSite', {
        name: snapshot.site.name,
        version: snapshot.site.version,
        devices: draftDevices.map((device) => ({
          id: device.id,
          type: device.type,
          name: device.name,
          x: device.x,
          y: device.y,
          normalState: device.normalState,
          state: device.state,
          canSelfClose: device.canSelfClose,
        })),
        links: draftLinks.map((link) => ({
          id: link.id,
          from: link.from,
          to: link.to,
          kind: link.kind,
        })),
        source: 'editor',
      })) as Result<SaveSiteResult>;

      if (res.ok) {
        syncFromSnapshot({
          ...snapshot,
          site: res.data.site,
          devices: res.data.devices,
          links: res.data.links,
          walk: res.data.walk,
        });
        setSaveIndicator('saved');
        setBanner(null);
      } else if (res.code === 'CONFLICT') {
        setSaveIndicator('unsaved');
        setBanner({
          kind: 'conflict',
          title: 'Save conflict',
          message: res.message,
        });
      } else if (res.code === 'FORBIDDEN') {
        setSaveIndicator('idle');
        setBanner({
          kind: 'forbidden',
          title: 'Action not permitted',
          message: res.message || FORBIDDEN_DEFAULT_MESSAGE,
        });
      } else if (res.code === 'VALIDATION_ERROR') {
        setSaveIndicator('unsaved');
        setBanner({
          kind: 'error',
          title: 'Could not save network',
          message: res.message,
          refCode: res.ref,
          showReload: false,
        });
      } else {
        setSaveIndicator('unsaved');
        setBanner({
          kind: 'error',
          title: 'Could not save network',
          message: res.message,
          refCode: res.ref,
        });
      }
    } catch {
      setSaveIndicator('unsaved');
      setBanner({
        kind: 'error',
        title: 'Could not save network',
        message: 'The request to Deadbus failed. Reload the panel to try again.',
      });
    } finally {
      setIsSavingSite(false);
    }
  }, [snapshot, isPlanner, isSaving, draftDevices, draftLinks, syncFromSnapshot]);

  const handleImportCsv = useCallback(
    async (payload: CsvImportPayload) => {
      if (!snapshot || !snapshot.site || !isPlanner || isSaving) {
        return;
      }

      setIsSavingSite(true);
      setSaveIndicator('saving');
      setImportError(null);

      try {
        const res = (await invoke('saveSite', {
          name: snapshot.site.name,
          version: snapshot.site.version,
          devices: payload.devices,
          links: payload.links,
          source: 'csv_import',
        })) as Result<SaveSiteResult>;

        if (res.ok) {
          syncFromSnapshot({
            ...snapshot,
            site: res.data.site,
            devices: res.data.devices,
            links: res.data.links,
            walk: res.data.walk,
          });
          setImportDialogOpen(false);
          setSaveIndicator('saved');
          const deviceCount = res.data.devices.length;
          const linkCount = res.data.links.length;
          setBanner({
            kind: 'info',
            title: 'Network imported',
            message: `Network imported: ${deviceCount} ${
              deviceCount === 1 ? 'device' : 'devices'
            }, ${linkCount} ${linkCount === 1 ? 'link' : 'links'} laid out.`,
          });
        } else if (res.code === 'CONFLICT') {
          setImportDialogOpen(false);
          setSaveIndicator('idle');
          setBanner({
            kind: 'conflict',
            title: 'Save conflict',
            message: res.message,
          });
        } else if (res.code === 'FORBIDDEN') {
          setImportDialogOpen(false);
          setSaveIndicator('idle');
          setBanner({
            kind: 'forbidden',
            title: 'Action not permitted',
            message: res.message || FORBIDDEN_DEFAULT_MESSAGE,
          });
        } else {
          setSaveIndicator(hasUnsavedChanges ? 'unsaved' : 'idle');
          setImportError(
            res.ref ? `${res.message} (Ref: ${res.ref})` : res.message,
          );
        }
      } catch {
        setSaveIndicator(hasUnsavedChanges ? 'unsaved' : 'idle');
        setImportError(
          'The request to Deadbus failed. Check your connection and try again.',
        );
      } finally {
        setIsSavingSite(false);
      }
    },
    [snapshot, isPlanner, isSaving, hasUnsavedChanges, syncFromSnapshot],
  );

  const handleAddDevice = useCallback(
    (type: DeviceType) => {
      if (!canEdit) return;
      const result = addDeviceToDraft(draftDevices, draftLinks, type);
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
      setConnectMode(false);
      setConnectFromId(null);
      setSelectedLinkId(null);
      setSelectedDeviceId(result.device.id);
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handleDropPaletteDevice = useCallback(
    (type: DeviceType, x: number, y: number) => {
      if (!canEdit) return;
      const result = addDeviceToDraft(draftDevices, draftLinks, type, { x, y });
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
      setConnectMode(false);
      setConnectFromId(null);
      setSelectedLinkId(null);
      setSelectedDeviceId(result.device.id);
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handlePaletteDragDrop = useCallback((drag: PaletteDragState) => {
    dropCounterRef.current += 1;
    setPaletteDropRequest({
      id: dropCounterRef.current,
      type: drag.type,
      clientX: drag.clientX,
      clientY: drag.clientY,
    });
  }, []);

  const handleMoveDevice = useCallback(
    (deviceId: string, x: number, y: number) => {
      if (!canEdit) return;
      const result = moveDeviceInDraft(draftDevices, draftLinks, deviceId, x, y);
      if (!result.changed) return;
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handleRenameDevice = useCallback(
    (deviceId: string, nextName: string) => {
      if (!canEdit) return;
      const result = renameDeviceInDraft(
        draftDevices,
        draftLinks,
        deviceId,
        nextName,
      );
      if (!result.changed) return;
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handleChangeDeviceType = useCallback(
    (deviceId: string, nextType: DeviceType) => {
      if (!canEdit) return;
      const result = changeDeviceTypeInDraft(
        draftDevices,
        draftLinks,
        deviceId,
        nextType,
      );
      if (!result.changed) return;
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handleToggleCanSelfClose = useCallback(
    (deviceId: string, canSelfClose: boolean) => {
      if (!canEdit) return;
      const result = setDeviceCanSelfCloseInDraft(
        draftDevices,
        draftLinks,
        deviceId,
        canSelfClose,
      );
      if (!result.changed) return;
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handleDeleteDevice = useCallback(
    (deviceId: string) => {
      if (!canEdit) return;
      const result = deleteDeviceFromDraft(draftDevices, draftLinks, deviceId);
      if (!result.changed) return;
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
      setSelectedDeviceId((prev) => (prev === deviceId ? null : prev));
      setConnectFromId((prev) => (prev === deviceId ? null : prev));
      setSelectedLinkId((prev) =>
        prev && result.links.some((l) => l.id === prev) ? prev : null,
      );
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handleDeleteLink = useCallback(
    (linkId: string) => {
      if (!canEdit) return;
      const result = deleteLinkFromDraft(draftDevices, draftLinks, linkId);
      if (!result.changed) return;
      setDraftDevices(result.devices);
      setDraftLinks(result.links);
      setDraftWalk(result.walk);
      setHasUnsavedChanges(true);
      setSaveIndicator('unsaved');
      setSelectedLinkId((prev) => (prev === linkId ? null : prev));
    },
    [canEdit, draftDevices, draftLinks],
  );

  const handleToggleConnectMode = useCallback(() => {
    if (!canEdit) return;
    setConnectMode((prev) => {
      if (prev) {
        setConnectFromId(null);
      }
      return !prev;
    });
  }, [canEdit]);

  const handleExitConnectMode = useCallback(() => {
    setConnectMode(false);
    setConnectFromId(null);
  }, []);

  const handleConnectDevice = useCallback(
    (device: SiteDevice) => {
      if (!canEdit) return;
      if (!connectFromId) {
        setConnectFromId(device.id);
        setSelectedLinkId(null);
        setSelectedDeviceId(device.id);
        return;
      }

      if (connectFromId === device.id) {
        setConnectFromId(null);
        return;
      }

      const result = connectDevicesInDraft(
        draftDevices,
        draftLinks,
        connectFromId,
        device.id,
      );
      setConnectFromId(null);

      if (result.changed && result.link) {
        setDraftDevices(result.devices);
        setDraftLinks(result.links);
        setDraftWalk(result.walk);
        setHasUnsavedChanges(true);
        setSaveIndicator('unsaved');
        setSelectedDeviceId(null);
        setSelectedLinkId(result.link.id);
        setBanner((prev) => (prev?.kind === 'info' ? null : prev));
      } else if (result.reason === 'duplicate') {
        setBanner({
          kind: 'info',
          title: 'Cable already exists',
          message: `${connectFromId} and ${device.id} are already connected.`,
        });
      }
    },
    [canEdit, connectFromId, draftDevices, draftLinks],
  );

  const handleToggleSwitch = useCallback(
    async (device: SiteDevice) => {
      if (!snapshot || !snapshot.site || isSaving) {
        return;
      }

      // When local structural edits exist, toggle switches in draft state with instant walk.
      if (snapshot.role === 'Planner' && hasUnsavedChanges) {
        const result = toggleDeviceInDraft(draftDevices, draftLinks, device.id);
        if (result.changed) {
          setDraftDevices(result.devices);
          setDraftLinks(result.links);
          setDraftWalk(result.walk);
          setSaveIndicator('unsaved');
        }
        return;
      }

      const nextState: SwitchState = device.state === 'closed' ? 'open' : 'closed';
      const previousSnapshot = snapshot;

      // For Planners, recolour immediately using the shared engine in the same interaction.
      // For non-Planners, leave the diagram unchanged and let the server return FORBIDDEN.
      if (snapshot.role === 'Planner') {
        const optimisticDevices = draftDevices.map((item) =>
          item.id === device.id ? { ...item, state: nextState } : item,
        );
        const optimisticWalk = walkNetwork({
          devices: optimisticDevices,
          links: draftLinks,
        });
        setDraftDevices(optimisticDevices);
        setDraftWalk(optimisticWalk);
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
          const updated: SiteSnapshot = {
            ...snapshot,
            site: res.data.site,
            devices: res.data.devices,
            links: res.data.links,
            walk: res.data.walk,
          };
          setSnapshot(updated);
          setDraftDevices(res.data.devices);
          setDraftLinks(res.data.links);
          setDraftWalk(res.data.walk);
          setSaveIndicator('saved');
          setBanner(null);
        } else if (res.code === 'CONFLICT') {
          syncFromSnapshot(previousSnapshot);
          setSaveIndicator('idle');
          setBanner({
            kind: 'conflict',
            title: 'Save conflict',
            message: res.message,
          });
        } else if (res.code === 'FORBIDDEN') {
          syncFromSnapshot(previousSnapshot);
          setSaveIndicator('idle');
          setBanner({
            kind: 'forbidden',
            title: 'Action not permitted',
            message: res.message || FORBIDDEN_DEFAULT_MESSAGE,
          });
        } else {
          syncFromSnapshot(previousSnapshot);
          setSaveIndicator('idle');
          setBanner({
            kind: 'error',
            title: 'Could not save switch change',
            message: res.message,
            refCode: res.ref,
          });
        }
      } catch {
        syncFromSnapshot(previousSnapshot);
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
    [
      snapshot,
      isSaving,
      hasUnsavedChanges,
      draftDevices,
      draftLinks,
      syncFromSnapshot,
    ],
  );

  const selectedDevice = useMemo(
    () =>
      selectedDeviceId
        ? draftDevices.find((device) => device.id === selectedDeviceId) ?? null
        : null,
    [draftDevices, selectedDeviceId],
  );

  const selectedLink = useMemo(
    () =>
      selectedLinkId
        ? draftLinks.find((link) => link.id === selectedLinkId) ?? null
        : null,
    [draftLinks, selectedLinkId],
  );

  const hasSite = snapshot !== null && snapshot.site !== null;
  const showWorkbench = hasSite && draftWalk !== null;

  return (
    <div className="db-app">
      <NetworkToolbar
        siteName={snapshot?.site?.name ?? null}
        role={snapshot?.role ?? null}
        showEditorActions={showWorkbench}
        hasUnsavedChanges={hasUnsavedChanges}
        isSaving={isSaving}
        isSavingSite={isSavingSite}
        saveIndicator={saveIndicator}
        legendOpen={legendOpen}
        onSave={() => void handleSaveSite()}
        onImportCsv={() => {
          setImportError(null);
          setImportDialogOpen(true);
        }}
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
        ) : !snapshot ? null : !showWorkbench ? (
          <FirstRunView
            role={snapshot.role}
            action={firstRunAction}
            demoStep={demoStep}
            onSeedDemo={() => void handleSetupDemo()}
            onStartBlank={() => void handleStartBlank()}
          />
        ) : (
          <>
            <div
              className={`db-workbench${
                isPlanner ? '' : ' db-workbench-readonly'
              }`}
              data-testid="network-workbench"
            >
              {isPlanner ? (
                <DevicePalette
                  disabled={!canEdit}
                  connectMode={connectMode}
                  draggingType={paletteDrag?.type ?? null}
                  onAddDevice={handleAddDevice}
                  onToggleConnectMode={handleToggleConnectMode}
                  onDragUpdate={setPaletteDrag}
                  onDragDrop={handlePaletteDragDrop}
                />
              ) : null}

              <DiagramCanvas
                siteName={snapshot.site!.name}
                devices={draftDevices}
                links={draftLinks}
                walk={draftWalk!}
                role={snapshot.role}
                canEdit={canEdit}
                pendingDeviceId={pendingDeviceId}
                selectedDeviceId={selectedDeviceId}
                selectedLinkId={selectedLinkId}
                connectMode={connectMode}
                connectFromId={connectFromId}
                paletteDrag={paletteDrag}
                paletteDropRequest={paletteDropRequest}
                onSelectDevice={setSelectedDeviceId}
                onSelectLink={setSelectedLinkId}
                onToggleSwitch={(device) => void handleToggleSwitch(device)}
                onMoveDevice={handleMoveDevice}
                onDeleteDevice={handleDeleteDevice}
                onDeleteLink={handleDeleteLink}
                onConnectDevice={handleConnectDevice}
                onExitConnectMode={handleExitConnectMode}
                onDropPaletteDevice={handleDropPaletteDevice}
              />

              <DeviceInspector
                role={snapshot.role}
                canEdit={canEdit}
                devices={draftDevices}
                links={draftLinks}
                walk={draftWalk!}
                selectedDevice={selectedDevice}
                selectedLink={selectedLink}
                onRenameDevice={handleRenameDevice}
                onChangeDeviceType={handleChangeDeviceType}
                onToggleSwitch={(device) => void handleToggleSwitch(device)}
                onToggleCanSelfClose={handleToggleCanSelfClose}
                onDeleteDevice={handleDeleteDevice}
                onDeleteLink={handleDeleteLink}
              />
            </div>

            <p className="db-safety-note">
              Deadbus is a planning aid that supports your site&apos;s lockout
              procedure and qualified people, not a replacement for them.
            </p>
          </>
        )}
      </main>

      <CsvImportDialog
        open={importDialogOpen}
        isImporting={isSavingSite}
        importError={importError}
        onClose={() => {
          if (!isSavingSite) {
            setImportDialogOpen(false);
            setImportError(null);
          }
        }}
        onImport={handleImportCsv}
      />
    </div>
  );
}
