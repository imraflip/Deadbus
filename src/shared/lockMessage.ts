import { compareIds } from '../engine/types';
import { joinNames } from './gateMessage';
import type { SiteDeviceLock } from './types';

export type LockedDeviceAction = 'close' | 'delete' | 'retype';

const FALLBACK_USER_NAME = 'Former user';

export function formatLockJobLabel(
  lock: Pick<SiteDeviceLock, 'issueId' | 'issueKey' | 'orphaned'>,
): string {
  if (lock.orphaned) {
    return 'a deleted work item (orphaned)';
  }
  if (lock.issueKey) {
    return lock.issueKey;
  }
  return `work item ${lock.issueId}`;
}

export function formatLockJobShortLabel(
  lock: Pick<SiteDeviceLock, 'issueId' | 'issueKey' | 'orphaned'>,
): string {
  if (lock.orphaned) {
    return 'Deleted work item (orphaned)';
  }
  return lock.issueKey ?? `Work item ${lock.issueId}`;
}

/**
 * Formats the plain-language refusal shown when a Planner attempts to close,
 * delete, or retype a device that still carries one or more active locks.
 */
export function formatLockedDeviceRefusal(
  action: LockedDeviceAction,
  deviceName: string,
  locks: readonly SiteDeviceLock[],
  people: Readonly<Record<string, string>>,
): string {
  const sorted = [...locks].sort((a, b) => {
    const jobDelta = compareIds(
      a.issueKey ?? a.issueId,
      b.issueKey ?? b.issueId,
    );
    if (jobDelta !== 0) return jobDelta;
    const personDelta = compareIds(
      people[a.accountId] ?? FALLBACK_USER_NAME,
      people[b.accountId] ?? FALLBACK_USER_NAME,
    );
    if (personDelta !== 0) return personDelta;
    return compareIds(a.lockId, b.lockId);
  });

  const grouped: Array<{
    key: string;
    person: string;
    lock: SiteDeviceLock;
    count: number;
  }> = [];
  const byKey = new Map<string, (typeof grouped)[number]>();
  for (const lock of sorted) {
    const person = people[lock.accountId] ?? FALLBACK_USER_NAME;
    const jobPart = lock.orphaned ? '__orphaned__' : (lock.issueKey ?? lock.issueId);
    const key = `${person}\0${jobPart}`;
    const existing = byKey.get(key);
    if (existing) {
      existing.count += 1;
    } else {
      const entry = { key, person, lock, count: 1 };
      byKey.set(key, entry);
      grouped.push(entry);
    }
  }

  const holders = joinNames(
    grouped.map(({ person, lock, count }) => {
      if (count === 1) {
        return `${person} on ${formatLockJobLabel(lock)}`;
      }
      if (lock.orphaned) {
        return `${person} on ${count} deleted work items (orphaned)`;
      }
      return `${person} on ${formatLockJobLabel(lock)} (${count} locks)`;
    }),
  );

  const verb =
    action === 'close'
      ? `Cannot close ${deviceName}`
      : action === 'delete'
        ? `Cannot delete ${deviceName}`
        : `Cannot change ${deviceName} to a non-switch`;

  const nextStep =
    sorted.length === 1 ? 'Remove the lock first.' : 'Remove the locks first.';

  return `${verb} while it is locked by ${holders}. ${nextStep}`;
}
