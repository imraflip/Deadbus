import { randomUUID } from 'node:crypto';
import type { SqlExecutor } from '../db/client';
import { insertEvent, listEventsBySite } from '../db/queries';
import type { EventRecord } from '../shared/types';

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

export async function getSiteEvents(
  db: SqlExecutor,
  siteId: string,
): Promise<EventRecord[]> {
  return listEventsBySite(db, siteId);
}
