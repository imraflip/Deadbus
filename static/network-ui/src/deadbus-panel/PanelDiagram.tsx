import { useMemo, useState } from 'react';
import type { LivePath } from '../../../../src/engine';
import { activeLocks } from '../../../../src/shared/readiness';
import type { JobSnapshot, SiteDevice } from '../../../../src/shared/types';
import { DiagramCanvas } from '../shared/diagram/DiagramCanvas';

interface PanelDiagramProps {
  snapshot: JobSnapshot;
  zoneDeviceIds: readonly string[];
  highlightPath?: Pick<LivePath, 'deviceIds' | 'linkIds'> | null;
  /** Given while choosing the work zone; without it the diagram only shows details. */
  onPickDevice?: (device: SiteDevice) => void;
}

const ignore = () => {};

/** The project page's diagram without its editing tools. It never switches a device. */
export function PanelDiagram({
  snapshot,
  zoneDeviceIds,
  highlightPath = null,
  onPickDevice,
}: PanelDiagramProps) {
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  const lockCounts = useMemo(() => {
    const counts: Record<string, number> = {};
    for (const lock of activeLocks(snapshot.locks)) {
      counts[lock.deviceId] = (counts[lock.deviceId] ?? 0) + 1;
    }
    for (const lock of snapshot.otherJobLocks) {
      counts[lock.deviceId] = (counts[lock.deviceId] ?? 0) + 1;
    }
    return counts;
  }, [snapshot.locks, snapshot.otherJobLocks]);

  if (!snapshot.site || !snapshot.walk) {
    return null;
  }
  return (
    <div className="db-panel-diagram">
      <DiagramCanvas
        siteName={snapshot.site.name}
        devices={snapshot.devices}
        links={snapshot.links}
        walk={snapshot.walk}
        role={snapshot.role}
        canEdit={false}
        pendingDeviceId={null}
        selectedDeviceId={selectedDeviceId}
        selectedLinkId={null}
        connectMode={false}
        connectFromId={null}
        paletteDrag={null}
        paletteDropRequest={null}
        onSelectDevice={setSelectedDeviceId}
        onSelectLink={ignore}
        onToggleSwitch={ignore}
        onMoveDevice={ignore}
        onDeleteDevice={ignore}
        onDeleteLink={ignore}
        onConnectDevice={ignore}
        onExitConnectMode={ignore}
        onDropPaletteDevice={ignore}
        mode={onPickDevice ? 'select' : 'view'}
        onPickDevice={onPickDevice}
        zoneDeviceIds={zoneDeviceIds}
        highlightPath={highlightPath}
        lockCounts={lockCounts}
      />
    </div>
  );
}
