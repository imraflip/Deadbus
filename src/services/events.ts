import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../db/client';
import {
  insertEvent,
  listEventsByJob,
  listEventsBySite,
  listSiteEventsSince,
} from '../db/queries';
import { makeErrorRef } from '../shared/errors';
import { err, type ErrResult } from '../shared/result';
import type { EventRecord, JobRecord } from '../shared/types';

export interface AppendEventInput {
  siteId: string;
  jobId?: string | null;
  kind: string;
  actor: string;
  payload: Record<string, unknown>;
  at?: string;
  id?: string;
}

export async function appendEvent(
  db: SqlExecutor,
  input: AppendEventInput,
): Promise<EventRecord> {
  const record: EventRecord = {
    id: input.id ?? randomUUID(),
    siteId: input.siteId,
    jobId: input.jobId ?? null,
    kind: input.kind,
    actor: input.actor,
    at: input.at ?? new Date().toISOString(),
    payload: input.payload,
  };
  await insertEvent(db, record);
  return record;
}

/**
 * Logs a work order change that is already stored. A failed insert is tried
 * once more with the same id, so a lost reply cannot log the change twice.
 * Returns null on success, or the error to show.
 */
export async function recordJobEvent(
  db: SqlExecutor,
  input: AppendEventInput,
): Promise<ErrResult | null> {
  const event = {
    ...input,
    id: input.id ?? randomUUID(),
    at: input.at ?? new Date().toISOString(),
  };
  try {
    await appendEvent(db, event);
    return null;
  } catch {
    try {
      await appendEvent(db, event);
      return null;
    } catch (error: unknown) {
      if (/duplicate/i.test(error instanceof Error ? error.message : '')) {
        return null;
      }
      return err(
        'INTERNAL_ERROR',
        'The change was saved, but its event log entry was not. Reload the work order before you continue.',
        makeErrorRef(),
      );
    }
  }
}

const loggedInternalErrors = new WeakSet<ErrResult>();

export interface InternalErrorEventInput {
  siteId: string;
  jobId?: string | null;
  actor: string;
  action: string;
  message: string;
  detail?: string;
  ref?: string;
}

/**
 * Returns a typed `INTERNAL_ERROR` with an 8-character reference code and
 * records a matching `resolver_error` row in the append-only `events` table.
 */
export async function recordInternalError(
  db: SqlExecutor,
  input: InternalErrorEventInput,
): Promise<ErrResult> {
  const ref = input.ref ?? makeErrorRef();
  const detail = (input.detail ?? input.message).slice(0, 500);
  try {
    await appendEvent(db, {
      siteId: input.siteId,
      jobId: input.jobId ?? null,
      kind: 'resolver_error',
      actor: input.actor,
      payload: {
        action: input.action,
        ref,
        detail,
      },
    });
  } catch {
    // Best-effort logging; never mask the typed error result.
  }
  const result = err('INTERNAL_ERROR', input.message, ref);
  loggedInternalErrors.add(result);
  return result;
}

export function wasInternalErrorLogged(result: ErrResult): boolean {
  return loggedInternalErrors.has(result);
}

export async function getSiteEvents(
  db: SqlExecutor,
  siteId: string,
): Promise<EventRecord[]> {
  return listEventsBySite(db, siteId);
}

function textList(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : [];
}

function versionOf(event: EventRecord, field: string): number {
  const version = event.payload[field];
  return typeof version === 'number' ? version : 0;
}

/** Newest first. Versions settle the order of entries from the same millisecond. */
function compareNewestFirst(a: EventRecord, b: EventRecord): number {
  if (a.at !== b.at) {
    return a.at < b.at ? 1 : -1;
  }
  return (
    versionOf(b, 'jobVersion') - versionOf(a, 'jobVersion') ||
    versionOf(b, 'nextVersion') - versionOf(a, 'nextVersion') ||
    (a.id < b.id ? 1 : -1)
  );
}

/**
 * The history of one work order, newest first: its own events, plus switch
 * changes on the equipment that was its zone or a cut point at that moment.
 * Each saved zone covers the time until the next one, so choosing a new zone
 * never takes entries out of the log.
 */
export async function listJobHistory(
  db: SqlExecutor,
  job: JobRecord,
): Promise<EventRecord[]> {
  const jobEvents = await listEventsByJob(db, job.siteId, job.id);
  const zones = jobEvents
    .filter((event) => event.kind === 'zone_set')
    .map((event) => ({
      from: event.at,
      deviceIds: [
        ...textList(event.payload.deviceIds),
        ...textList(event.payload.cutPointIds),
      ],
    }));
  // The saved zone counts even when its own entry could not be written.
  if (job.zone) {
    zones.push({
      from: job.zone.savedAt,
      deviceIds: [
        ...job.zone.deviceIds,
        ...(job.plan?.cutPoints.map((point) => point.deviceId) ?? []),
      ],
    });
  }
  zones.sort((a, b) => (a.from === b.from ? 0 : a.from < b.from ? 1 : -1));

  const oldest = zones.at(-1);
  const siteEvents = oldest
    ? await listSiteEventsSince(db, job.siteId, oldest.from)
    : [];
  const relevant = siteEvents.filter((event) => {
    if (event.kind === 'device_toggled') {
      return zones
        .find((zone) => zone.from <= event.at)
        ?.deviceIds.includes(String(event.payload.deviceId));
    }
    return (
      event.jobId === null &&
      (event.kind === 'site_saved' || event.kind === 'site_imported')
    );
  });
  return [...jobEvents, ...relevant].sort(compareNewestFirst);
}
