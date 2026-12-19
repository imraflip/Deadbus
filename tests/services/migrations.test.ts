import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { beforeEach, describe, expect, it, vi } from 'vitest';

interface DdlResult {
  rows: Record<string, unknown>[];
}

interface ParsedTable {
  name: string;
  columns: Map<string, string>;
  primaryKey: string[];
  indexes: string[];
}

const MIGRATIONS_TABLE = '__migrations';

/**
 * In-memory stand-in for an empty Forge SQL (MySQL) database. It understands the
 * statements the @forge/sql migration runner sends and the CREATE TABLE statements
 * in src/db/migrations.ts, and refuses anything else, so a malformed or
 * non-idempotent statement fails the run the same way it would in production.
 */
class EmptyDatabase {
  readonly tables = new Map<string, ParsedTable>();
  readonly migrationRows: { id: number; name: string; migratedAt: string }[] = [];
  readonly ddl: string[] = [];
  migrationsTableCreated = false;

  async executeDDL(statement: string): Promise<DdlResult> {
    this.ddl.push(statement);
    const text = statement.trim();
    if (text.startsWith(`CREATE TABLE IF NOT EXISTS ${MIGRATIONS_TABLE}`)) {
      this.migrationsTableCreated = true;
      return { rows: [] };
    }
    if (text.startsWith('SELECT id, name, migratedAt FROM __migrations')) {
      if (!this.migrationsTableCreated) {
        throw new Error(`Table '${MIGRATIONS_TABLE}' doesn't exist`);
      }
      return { rows: this.migrationRows.map((row) => ({ ...row })) };
    }
    if (/^CREATE TABLE IF NOT EXISTS\s/.test(text)) {
      const table = parseCreateTable(text);
      if (!this.tables.has(table.name)) {
        this.tables.set(table.name, table);
      }
      return { rows: [] };
    }
    throw new Error(`Unexpected DDL: ${text.slice(0, 60)}`);
  }

  prepare(query: string): { bindParams: (...params: unknown[]) => { execute: () => Promise<DdlResult> } } {
    return {
      bindParams: (...params: unknown[]) => ({
        execute: async () => {
          if (query !== 'INSERT INTO __migrations (name) VALUES (?);') {
            throw new Error(`Unexpected prepared query: ${query}`);
          }
          if (!this.migrationsTableCreated) {
            throw new Error(`Table '${MIGRATIONS_TABLE}' doesn't exist`);
          }
          this.migrationRows.push({
            id: this.migrationRows.length + 1,
            name: String(params[0]),
            migratedAt: new Date(0).toISOString(),
          });
          return { rows: [] };
        },
      }),
    };
  }
}

function splitTopLevel(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const char of body) {
    if (char === '(') depth += 1;
    if (char === ')') depth -= 1;
    if (depth < 0) throw new Error('Unbalanced parentheses');
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (depth !== 0) throw new Error('Unbalanced parentheses');
  if (current.trim()) parts.push(current.trim());
  return parts;
}

const COLUMN_TYPE = /^(VARCHAR\(\d+\)|INT|TINYINT\(1\)|TEXT|MEDIUMTEXT)(\s|$)/;

function parseCreateTable(statement: string): ParsedTable {
  const match = /^CREATE TABLE IF NOT EXISTS (\w+) \(([\s\S]*)\)$/.exec(statement.trim());
  if (!match) throw new Error(`Not a CREATE TABLE IF NOT EXISTS statement: ${statement}`);
  const name = match[1]!;
  const body = match[2]!;
  const table: ParsedTable = { name, columns: new Map(), primaryKey: [], indexes: [] };
  for (const part of splitTopLevel(body)) {
    const key = /^PRIMARY KEY \(([^)]+)\)$/.exec(part);
    if (key) {
      table.primaryKey = key[1]!.split(',').map((column) => column.trim());
      continue;
    }
    const index = /^(?:UNIQUE KEY|INDEX) (\w+) \(([^)]+)\)$/.exec(part);
    if (index) {
      table.indexes.push(index[1]!);
      for (const column of index[2]!.split(',')) {
        if (!table.columns.has(column.trim())) {
          throw new Error(`Index ${index[1]} names unknown column ${column.trim()}`);
        }
      }
      continue;
    }
    const column = /^(\w+) (.+)$/.exec(part);
    if (!column) throw new Error(`Cannot read column definition: ${part}`);
    const columnName = column[1]!;
    const definition = column[2]!;
    if (!COLUMN_TYPE.test(definition)) {
      throw new Error(`Unknown column type in ${name}.${columnName}: ${definition}`);
    }
    if (table.columns.has(columnName)) throw new Error(`Duplicate column ${name}.${columnName}`);
    table.columns.set(columnName, definition);
    if (/\bPRIMARY KEY\b/.test(definition)) table.primaryKey = [columnName];
  }
  for (const column of table.primaryKey) {
    if (!table.columns.has(column)) throw new Error(`Primary key names unknown column ${column}`);
  }
  return table;
}

let database = new EmptyDatabase();

vi.mock('@forge/sql', async () => {
  const actual = await vi.importActual<typeof import('@forge/sql/out/migration')>(
    '@forge/sql/out/migration',
  );
  return {
    get migrationRunner() {
      return new actual.MigrationRunner(database as never);
    },
  };
});

async function loadMigrations(): Promise<typeof import('../../src/db/migrations')> {
  vi.resetModules();
  return import('../../src/db/migrations');
}

const FROZEN_MIGRATIONS = [
  'v001_create_sites',
  'v001_create_devices',
  'v001_create_links',
  'v001_create_events',
  'v002_create_jobs',
  'v002_create_locks',
  'v002_create_tests',
  'v002_create_grounds',
];

const TABLES = ['sites', 'devices', 'links', 'events', 'jobs', 'locks', 'tests', 'grounds'];

const root = resolve(__dirname, '../..');
const manifest = readFileSync(resolve(root, 'manifest.yml'), 'utf8');

describe('schema freeze', () => {
  beforeEach(() => {
    database = new EmptyDatabase();
  });

  it('holds exactly the eight frozen v001 and v002 migrations, each an idempotent CREATE TABLE', async () => {
    const { SCHEMA_MIGRATIONS } = await loadMigrations();
    expect(SCHEMA_MIGRATIONS.map((migration) => migration.name)).toEqual(FROZEN_MIGRATIONS);
    for (const migration of SCHEMA_MIGRATIONS) {
      expect(migration.name).toMatch(/^v00[12]_create_[a-z]+$/);
      expect(migration.statement.trim()).toMatch(/^CREATE TABLE IF NOT EXISTS \w+ \(/);
      expect(migration.statement).not.toMatch(/\b(DROP|ALTER|UPDATE|DELETE|INSERT|TRUNCATE)\b/i);
      const table = migration.name.replace(/^v00[12]_create_/, '');
      expect(migration.statement).toContain(`CREATE TABLE IF NOT EXISTS ${table} (`);
    }
  });

  it('runs every migration cleanly on an empty database and creates all eight tables', async () => {
    const { runMigrations } = await loadMigrations();
    const applied = await runMigrations();

    expect(applied).toEqual(FROZEN_MIGRATIONS);
    expect([...database.tables.keys()]).toEqual(TABLES);
    expect(database.migrationRows.map((row) => row.name)).toEqual(FROZEN_MIGRATIONS);
    for (const table of database.tables.values()) {
      expect(table.primaryKey.length, `${table.name} primary key`).toBeGreaterThan(0);
    }
  });

  it('gives every mutable table a version column and keeps events append-only', async () => {
    const { runMigrations } = await loadMigrations();
    await runMigrations();

    for (const name of ['sites', 'devices', 'jobs']) {
      expect(database.tables.get(name)?.columns.get('version')).toBe('INT NOT NULL DEFAULT 1');
    }
    const events = database.tables.get('events');
    expect(events?.columns.has('version')).toBe(false);
    expect(events?.indexes).toContain('idx_events_site_at');
    expect([...(events?.columns.keys() ?? [])]).toEqual([
      'id',
      'site_id',
      'job_id',
      'kind',
      'actor',
      'at',
      'payload_json',
    ]);
  });

  it('is idempotent: a second run on the same database applies nothing and changes no table', async () => {
    const first = await loadMigrations();
    await first.runMigrations();
    const tablesAfterFirst = [...database.tables.keys()];

    const second = await loadMigrations();
    const appliedAgain = await second.runMigrations();

    expect(appliedAgain).toEqual([]);
    expect([...database.tables.keys()]).toEqual(tablesAfterFirst);
    expect(database.migrationRows).toHaveLength(FROZEN_MIGRATIONS.length);
  });

  it('re-running each statement directly against existing tables is harmless', async () => {
    const { SCHEMA_MIGRATIONS, runMigrations } = await loadMigrations();
    await runMigrations();
    for (const migration of SCHEMA_MIGRATIONS) {
      await expect(database.executeDDL(migration.statement)).resolves.toEqual({ rows: [] });
    }
    expect(database.tables.size).toBe(TABLES.length);
  });

  it('ensureSchemaReady runs the migrations once per instance and retries after a failure', async () => {
    const { ensureSchemaReady } = await loadMigrations();
    const original = database.executeDDL.bind(database);
    let failNext = true;
    database.executeDDL = async (statement: string) => {
      if (failNext && statement.includes('CREATE TABLE IF NOT EXISTS sites')) {
        failNext = false;
        throw new Error('temporary outage');
      }
      return original(statement);
    };

    await expect(ensureSchemaReady()).rejects.toThrow();
    await ensureSchemaReady();
    const ddlCount = database.ddl.length;
    await ensureSchemaReady();

    expect(database.ddl.length).toBe(ddlCount);
    expect(database.migrationRows.map((row) => row.name)).toEqual(FROZEN_MIGRATIONS);
  });
});

describe('manifest wiring for migrations', () => {
  it('runs migrations from install and upgrade events through the deadbus-migrate queue', () => {
    expect(manifest).toMatch(
      /- key: deadbus-lifecycle\n\s+function: deadbus-lifecycle-fn\n\s+events:\n\s+- avi:forge:installed:app\n\s+- avi:forge:upgraded:app/,
    );
    expect(manifest).toMatch(
      /- key: deadbus-migrate-consumer\n\s+queue: deadbus-migrate\n\s+function: deadbus-migrate-fn/,
    );
    expect(manifest).toMatch(/- key: deadbus-lifecycle-fn\n\s+handler: functions\/migrate\.onAppLifecycle/);
    expect(manifest).toMatch(/- key: deadbus-migrate-fn\n\s+handler: functions\/migrate\.consumeMigration/);
    expect(manifest).toMatch(/sql:\n\s+- key: main\n\s+engine: mysql/);

    const migrate = readFileSync(resolve(root, 'src/functions/migrate.ts'), 'utf8');
    expect(migrate).toContain("const MIGRATION_QUEUE_KEY = 'deadbus-migrate';");
    expect(migrate).toContain('runMigrations()');
  });
});

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return path.endsWith('.ts') ? [path] : [];
  });
}

describe('manifest lock-down', () => {
  const source = sourceFiles(resolve(root, 'src'))
    .map((path) => readFileSync(path, 'utf8'))
    .join('\n');

  const SCOPE_USES: Record<string, RegExp[]> = {
    'read:jira-work': [
      /route`\/rest\/api\/3\/mypermissions\?/,
      /route`\/rest\/api\/3\/issue\/\$\{[^}]+\}\?fields=/,
      /route`\/rest\/api\/3\/issue\/bulkfetch`/,
      /route`\/rest\/api\/3\/project\/search\?/,
      /route`\/rest\/api\/3\/search\/jql`/,
    ],
    'write:jira-work': [/route`\/rest\/api\/3\/issue`/, /jira\('DELETE', route`\/rest\/api\/3\/issue\/\$\{[^}]+\}`/],
    'read:jira-user': [/route`\/rest\/api\/3\/user\/bulk\?/],
    'manage:jira-configuration': [
      /route`\/rest\/api\/3\/project`/,
      /route`\/rest\/api\/3\/workflows\/create`/,
      /route`\/rest\/api\/3\/workflowscheme\/project`/,
      /route`\/rest\/api\/3\/project\/\$\{projectId\}\/role\/\$\{roleId\}`/,
    ],
    'storage:app': [/from '@forge\/sql'/],
    'read:space:confluence': [/route`\/wiki\/api\/v2\/spaces\?/],
    'read:page:confluence': [/route`\/wiki\/api\/v2\/spaces\/\$\{spaceId\}\/pages\?/],
    'write:page:confluence': [/route`\/wiki\/api\/v2\/pages`/],
  };

  it('declares exactly the eight scopes the code uses', () => {
    const scopes = /permissions:\n\s+scopes:\n((?:\s+- [\w:-]+\n)+)/.exec(manifest)?.[1] ?? '';
    const declared = scopes
      .split('\n')
      .map((line) => line.replace(/^\s*-\s*/, '').trim())
      .filter(Boolean);
    expect(declared).toEqual(Object.keys(SCOPE_USES));
  });

  it.each(Object.entries(SCOPE_USES))('scope %s is used by named calls in src', (_scope, uses) => {
    for (const use of uses) {
      expect(use.test(source), String(use)).toBe(true);
    }
  });

  it('allows no external egress, no remotes and no content security relaxations', () => {
    expect(manifest).not.toMatch(/^\s+external:/m);
    expect(manifest).not.toMatch(/^\s+content:/m);
    expect(manifest).not.toMatch(/^remotes:/m);
    expect(manifest).not.toMatch(/https?:\/\//);
    expect(/\bfetch\(/.test(source)).toBe(false);
  });
});
