import { migrationRunner } from '@forge/sql';

export const CREATE_SITES_TABLE = `
CREATE TABLE IF NOT EXISTS sites (
  id VARCHAR(64) PRIMARY KEY,
  project_id VARCHAR(64) NOT NULL UNIQUE,
  name VARCHAR(128) NOT NULL,
  version INT NOT NULL DEFAULT 1,
  updated_at VARCHAR(40) NOT NULL,
  updated_by VARCHAR(128) NOT NULL
)`;

export const CREATE_DEVICES_TABLE = `
CREATE TABLE IF NOT EXISTS devices (
  site_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  type VARCHAR(32) NOT NULL,
  name VARCHAR(128) NOT NULL,
  x INT NOT NULL,
  y INT NOT NULL,
  normal_state VARCHAR(16) NOT NULL,
  state VARCHAR(16) NOT NULL,
  can_self_close TINYINT(1) NOT NULL DEFAULT 0,
  version INT NOT NULL DEFAULT 1,
  PRIMARY KEY (site_id, id)
)`;

export const CREATE_LINKS_TABLE = `
CREATE TABLE IF NOT EXISTS links (
  site_id VARCHAR(64) NOT NULL,
  id VARCHAR(64) NOT NULL,
  from_device VARCHAR(64) NOT NULL,
  to_device VARCHAR(64) NOT NULL,
  kind VARCHAR(32) NOT NULL,
  PRIMARY KEY (site_id, id)
)`;

export const CREATE_EVENTS_TABLE = `
CREATE TABLE IF NOT EXISTS events (
  id VARCHAR(64) PRIMARY KEY,
  site_id VARCHAR(64) NOT NULL,
  job_id VARCHAR(64) NULL,
  kind VARCHAR(64) NOT NULL,
  actor VARCHAR(128) NOT NULL,
  at VARCHAR(40) NOT NULL,
  payload_json TEXT NOT NULL,
  INDEX idx_events_site_at (site_id, at)
)`;

export const CREATE_JOBS_TABLE = `
CREATE TABLE IF NOT EXISTS jobs (
  id VARCHAR(64) PRIMARY KEY,
  site_id VARCHAR(64) NOT NULL,
  issue_id VARCHAR(64) NOT NULL,
  zone_json MEDIUMTEXT NULL,
  crew_json MEDIUMTEXT NULL,
  plan_json MEDIUMTEXT NULL,
  plan_hash VARCHAR(64) NULL,
  version INT NOT NULL DEFAULT 1,
  UNIQUE KEY uq_jobs_site_issue (site_id, issue_id)
)`;

export const CREATE_LOCKS_TABLE = `
CREATE TABLE IF NOT EXISTS locks (
  id VARCHAR(64) PRIMARY KEY,
  job_id VARCHAR(64) NOT NULL,
  device_id VARCHAR(64) NOT NULL,
  account_id VARCHAR(128) NOT NULL,
  applied_at VARCHAR(40) NOT NULL,
  removed_at VARCHAR(40) NULL,
  removed_by VARCHAR(128) NULL,
  removal_reason TEXT NULL,
  INDEX idx_locks_job_device (job_id, device_id)
)`;

export const CREATE_TESTS_TABLE = `
CREATE TABLE IF NOT EXISTS tests (
  id VARCHAR(64) PRIMARY KEY,
  job_id VARCHAR(64) NOT NULL,
  account_id VARCHAR(128) NOT NULL,
  location VARCHAR(128) NOT NULL,
  result VARCHAR(16) NOT NULL,
  recorded_at VARCHAR(40) NOT NULL,
  INDEX idx_tests_job_at (job_id, recorded_at)
)`;

export const CREATE_GROUNDS_TABLE = `
CREATE TABLE IF NOT EXISTS grounds (
  id VARCHAR(64) PRIMARY KEY,
  job_id VARCHAR(64) NOT NULL,
  location VARCHAR(128) NOT NULL,
  applied_by VARCHAR(128) NOT NULL,
  applied_at VARCHAR(40) NOT NULL,
  removed_by VARCHAR(128) NULL,
  removed_at VARCHAR(40) NULL,
  INDEX idx_grounds_job_at (job_id, applied_at)
)`;

export interface MigrationDefinition {
  readonly name: string;
  readonly statement: string;
}

export const SCHEMA_MIGRATIONS: readonly MigrationDefinition[] = [
  { name: 'v001_create_sites', statement: CREATE_SITES_TABLE },
  { name: 'v001_create_devices', statement: CREATE_DEVICES_TABLE },
  { name: 'v001_create_links', statement: CREATE_LINKS_TABLE },
  { name: 'v001_create_events', statement: CREATE_EVENTS_TABLE },
  { name: 'v002_create_jobs', statement: CREATE_JOBS_TABLE },
  { name: 'v002_create_locks', statement: CREATE_LOCKS_TABLE },
  { name: 'v002_create_tests', statement: CREATE_TESTS_TABLE },
  { name: 'v002_create_grounds', statement: CREATE_GROUNDS_TABLE },
];

let schemaReadyPromise: Promise<void> | null = null;

export async function runMigrations(): Promise<string[]> {
  let runner = migrationRunner;
  for (const migration of SCHEMA_MIGRATIONS) {
    runner = runner.enqueue(migration.name, migration.statement);
  }
  return runner.run();
}

export async function ensureSchemaReady(): Promise<void> {
  if (!schemaReadyPromise) {
    schemaReadyPromise = runMigrations()
      .then(() => undefined)
      .catch((error: unknown) => {
        schemaReadyPromise = null;
        throw error;
      });
  }
  await schemaReadyPromise;
}
