import type { EventRecord, SiteDevice } from '../../../../src/shared/types';
import { deviceLabel, listDevices } from './deviceLabel';

export const EVENT_TYPES = [
  { id: 'zone', label: 'Work zone' },
  { id: 'switch', label: 'Switch changes' },
  { id: 'network', label: 'Network changes' },
  { id: 'crew', label: 'Crew' },
  { id: 'lock', label: 'Locks' },
  { id: 'test', label: 'Tests for dead' },
  { id: 'ground', label: 'Grounds' },
  { id: 'sheet', label: 'Clearance sheet' },
] as const;

export type EventTypeId = (typeof EVENT_TYPES)[number]['id'];

export interface EventText {
  /** One entry can be two things: a first lock also joins the crew. */
  types: EventTypeId[];
  title: string;
  equipment: string;
  details: string[];
}

function text(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/** Turns a stored event into the words of the log. */
export function describeEvent(
  { kind, actor, payload }: EventRecord,
  devices: readonly SiteDevice[],
  nameOf: (accountId: string) => string,
): EventText {
  const place = (value: unknown) => {
    const id = text(value);
    return id ? deviceLabel(devices, id) : '';
  };
  switch (kind) {
    case 'zone_set': {
      const ids = (value: unknown) => (Array.isArray(value) ? value.map(String) : []);
      const cutPoints = ids(payload.cutPointIds);
      return {
        types: ['zone'],
        title: 'Zone set',
        equipment: listDevices(devices, ids(payload.deviceIds)),
        details: [
          cutPoints.length > 0
            ? `Cut points: ${cutPoints.join(', ')}.`
            : 'The plan has no cut points.',
        ],
      };
    }
    case 'device_toggled':
      return {
        types: ['switch'],
        title: payload.nextState === 'open' ? 'Device opened' : 'Device closed',
        equipment: place(payload.deviceId),
        details: [],
      };
    case 'site_saved':
    case 'site_imported':
      return {
        types: ['network'],
        title: kind === 'site_imported' ? 'Network imported' : 'Network saved',
        equipment: text(payload.siteName) ?? '',
        details: ['Earlier tests for dead must be repeated.'],
      };
    case 'crew_joined':
      return { types: ['crew'], title: 'Joined crew', equipment: '', details: [] };
    case 'crew_left':
      return { types: ['crew'], title: 'Left crew', equipment: '', details: [] };
    case 'lock_applied':
      return {
        types: payload.joinedCrew === true ? ['lock', 'crew'] : ['lock'],
        title: 'Lock applied',
        equipment: place(payload.deviceId),
        details: payload.joinedCrew === true ? ['Joined the crew with this lock.'] : [],
      };
    case 'lock_removed': {
      const owner = text(payload.lockOwner);
      const reason = text(payload.reason);
      const byOther = owner !== null && owner !== actor;
      return {
        types: payload.leftCrew === true ? ['lock', 'crew'] : ['lock'],
        title: 'Lock removed',
        equipment: place(payload.deviceId),
        details: [
          ...(byOther ? [`Lock of ${nameOf(owner)}.`] : []),
          ...(payload.orphaned === true
            ? ['Orphaned lock from a deleted work item.']
            : []),
          ...(reason ? [`Reason: "${reason}"`] : []),
          ...(byOther && payload.leftCrew === true
            ? [`${nameOf(owner)} is no longer in the crew.`]
            : []),
        ],
      };
    }
    case 'test_recorded':
      return {
        types: ['test'],
        title: `Test for dead: ${payload.result === 'dead' ? 'DEAD' : 'NOT DEAD'}`,
        equipment: place(payload.location),
        details: [],
      };
    case 'ground_applied':
      return {
        types: ['ground'],
        title: 'Ground applied',
        equipment: place(payload.location),
        details: [],
      };
    case 'ground_removed': {
      const appliedBy = text(payload.appliedBy);
      return {
        types: ['ground'],
        title: 'Ground removed',
        equipment: place(payload.location),
        details:
          appliedBy !== null && appliedBy !== actor
            ? [`Applied by ${nameOf(appliedBy)}.`]
            : [],
      };
    }
    case 'clearance_sheet_saved': {
      const version =
        typeof payload.version === 'number' && Number.isInteger(payload.version)
          ? `v${payload.version}`
          : null;
      const actionLabel =
        payload.action === 'updated'
          ? 'Clearance sheet updated'
          : 'Clearance sheet created';
      const spaceName = text(payload.spaceName);
      const spaceKey = text(payload.spaceKey);
      const title = text(payload.title);
      const spaceLabel =
        spaceName && spaceKey
          ? `${spaceName} (${spaceKey})`
          : (spaceName ?? spaceKey ?? '');
      return {
        types: ['sheet'],
        title: version ? `${actionLabel} (${version})` : actionLabel,
        equipment: spaceLabel,
        details: title ? [`"${title}"`] : [],
      };
    }
    default:
      return { types: [], title: kind.replaceAll('_', ' '), equipment: '', details: [] };
  }
}
