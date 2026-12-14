import { useMemo } from 'react';
import {
  DEVICE_TYPES,
  ENERGY_STATE_LABELS,
  findLivePath,
  isSourceDeviceType,
  isSwitchDeviceType,
  type DeviceType,
  type WalkResult,
} from '../../../../src/engine';
import type { SiteDevice, SiteLink, UserRole } from '../../../../src/shared/types';
import { ENERGY_STYLE_MAP } from '../shared/diagram/energyStyles';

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
  selectedDevice: SiteDevice | null;
  selectedLink: SiteLink | null;
  onRenameDevice: (deviceId: string, nextName: string) => void;
  onChangeDeviceType: (deviceId: string, nextType: DeviceType) => void;
  onToggleSwitch: (device: SiteDevice) => void;
  onToggleCanSelfClose: (deviceId: string, canSelfClose: boolean) => void;
  onDeleteDevice: (deviceId: string) => void;
  onDeleteLink: (linkId: string) => void;
}

export function DeviceInspector({
  role,
  canEdit,
  devices,
  links,
  walk,
  selectedDevice,
  selectedLink,
  onRenameDevice,
  onChangeDeviceType,
  onToggleSwitch,
  onToggleCanSelfClose,
  onDeleteDevice,
  onDeleteLink,
}: DeviceInspectorProps) {
  const isPlanner = role === 'Planner';

  const selectedLivePath = useMemo(() => {
    if (!selectedDevice || isSwitchDeviceType(selectedDevice.type)) {
      return null;
    }
    return findLivePath({ devices, links }, walk, selectedDevice.id);
  }, [selectedDevice, devices, links, walk]);

  const selectedEnergyState = selectedDevice
    ? walk.deviceStates[selectedDevice.id] ?? 'DEAD_UNPROVEN'
    : 'DEAD_UNPROVEN';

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
        <h2 className="db-panel-title">
          Device inspector{isPlanner ? '' : ' (read-only)'}
        </h2>
      </div>

      <div className="db-inspector-body">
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
                  id="db-inspector-name"
                  type="text"
                  className="db-input"
                  value={selectedDevice.name}
                  disabled={!canEdit}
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
                <div className="db-inspector-state-row">
                  <span
                    className="db-inspector-meta"
                    data-testid="inspector-switch-current"
                  >
                    Current: {selectedDevice.state.toUpperCase()}
                  </span>
                  <span className="db-inspector-meta">Energy:</span>
                  <span
                    className={`db-pill ${ENERGY_STYLE_MAP[selectedEnergyState].badgeClass}`}
                    data-testid="inspector-energy-pill"
                  >
                    {ENERGY_STATE_LABELS[selectedEnergyState]}
                  </span>
                </div>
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
                    data-testid="inspector-energy-pill"
                  >
                    {ENERGY_STATE_LABELS[selectedEnergyState]}
                  </span>
                </div>
                <p
                  className="db-inspector-hint"
                  data-testid="inspector-live-path"
                >
                  {selectedLivePath && selectedLivePath.deviceIds.length > 1
                    ? `Live path: ${selectedLivePath.summary}`
                    : selectedEnergyState === 'LIVE' &&
                        isSourceDeviceType(selectedDevice.type)
                      ? 'Active energy source.'
                      : selectedEnergyState === 'DEAD_UNPROVEN'
                        ? 'No live path from any source.'
                        : ENERGY_STYLE_MAP[selectedEnergyState].description}
                </p>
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
              <span className="db-inspector-label">Active locks (0)</span>
              <p className="db-inspector-empty-line">
                No active locks on this device.
              </p>
            </div>

            <div
              className="db-inspector-section"
              data-testid="inspector-jobs-section"
            >
              <span className="db-inspector-label">Work orders (0)</span>
              <p className="db-inspector-empty-line">
                No work orders assigned to this device.
              </p>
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
                >
                  {
                    ENERGY_STATE_LABELS[
                      walk.linkStates[selectedLink.id] ?? 'DEAD_UNPROVEN'
                    ]
                  }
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
