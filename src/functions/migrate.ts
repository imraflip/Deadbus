import { Queue, type AsyncEvent } from '@forge/events';
import { runMigrations } from '../db/migrations';

const MIGRATION_QUEUE_KEY = 'deadbus-migrate';

interface MigrationEventBody {
  trigger: string;
  enqueuedAt: string;
  [key: string]: unknown;
}

interface LifecycleTriggerEvent {
  eventType?: string;
}

export async function onAppLifecycle(
  event?: LifecycleTriggerEvent,
): Promise<{ queued: true; jobId: string }> {
  const queue = new Queue<MigrationEventBody>({ key: MIGRATION_QUEUE_KEY });
  const pushResult = await queue.push({
    body: {
      trigger: event?.eventType ?? 'lifecycle',
      enqueuedAt: new Date().toISOString(),
    },
  });
  return { queued: true, jobId: pushResult.jobId };
}

export async function consumeMigration(
  _event: AsyncEvent<MigrationEventBody>,
): Promise<{ applied: string[] }> {
  const applied = await runMigrations();
  return { applied };
}
