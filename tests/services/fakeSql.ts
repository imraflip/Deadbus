import type {
  SqlExecuteResult,
  SqlExecutor,
  SqlParam,
} from '../../src/db/client';

type Row = Record<string, SqlParam>;

const TABLES = [
  'sites',
  'devices',
  'links',
  'jobs',
  'locks',
  'tests',
  'grounds',
  'events',
] as const;
type TableName = (typeof TABLES)[number];

const UNIQUE_KEYS: Partial<Record<TableName, readonly string[][]>> = {
  jobs: [['id'], ['site_id', 'issue_id']],
};

function splitColumns(text: string): string[] {
  return text.split(',').map((part) => part.trim());
}

/** Supports `column = ?`, `column >= ?`, `column IN (?, ...)` and `column IS NULL`, joined with AND. */
function parseConditions(
  text: string,
  params: readonly SqlParam[],
): (row: Row) => boolean {
  let used = 0;
  const checks = text.split(' AND ').map((part) => {
    const nullColumn = /^(\w+) IS NULL$/.exec(part)?.[1];
    if (nullColumn) {
      return (row: Row) => (row[nullColumn] ?? null) === null;
    }
    const inMatch = /^(\w+) IN \((\?(?:, \?)*)\)$/.exec(part);
    if (inMatch) {
      const column = inMatch[1]!;
      const count = inMatch[2]!.split(',').length;
      const values = new Set(params.slice(used, used + count));
      used += count;
      return (row: Row) => values.has(row[column] ?? null);
    }
    const [, column, operator] = /^(\w+) (=|>=) \?$/.exec(part) ?? [];
    if (!column) {
      throw new Error(`Unsupported condition: ${part}`);
    }
    const value = params[used++]!;
    return operator === '='
      ? (row: Row) => row[column] === value
      : (row: Row) => String(row[column]) >= String(value);
  });
  return (row) => checks.every((check) => check(row));
}

/**
 * In-memory stand-in for Forge SQL. It runs the simple single-table SELECT,
 * INSERT and UPDATE statements in src/db/queries.ts and rejects anything it cannot parse,
 * a placeholder mismatch, or a change to an existing event.
 */
export class FakeSql implements SqlExecutor {
  readonly tables = Object.fromEntries(
    TABLES.map((name) => [name, [] as Row[]]),
  ) as Record<TableName, Row[]>;
  readonly history: string[] = [];

  private record(statement: string, params: readonly SqlParam[]): string {
    const text = statement.replace(/\s+/g, ' ').trim();
    if ((text.match(/\?/g) ?? []).length !== params.length) {
      throw new Error(`Placeholder mismatch: ${text}`);
    }
    if (/^(UPDATE|DELETE)\b.*\bevents\b/i.test(text)) {
      throw new Error(`Append-only violation: ${text}`);
    }
    this.history.push(text);
    return text;
  }

  get writes(): string[] {
    return this.history.filter((text) => !text.startsWith('SELECT'));
  }

  async executeDDL(): Promise<void> {}

  async query<R extends Record<string, unknown>>(
    statement: string,
    params: readonly SqlParam[] = [],
  ): Promise<R[]> {
    const text = this.record(statement, params);
    const match =
      /^SELECT (.+) FROM (\w+) WHERE (.+?)(?: ORDER BY (.+))?$/.exec(text);
    if (!match) {
      throw new Error(`Unsupported query: ${text}`);
    }
    const columns = splitColumns(match[1]!);
    const matches = parseConditions(match[3]!, params);
    const order = match[4]
      ? splitColumns(match[4]).map((part) => part.replace(/ ASC$/, ''))
      : [];
    return this.tables[match[2] as TableName]
      .filter(matches)
      .sort((a, b) => {
        for (const column of order) {
          const left = String(a[column]);
          const right = String(b[column]);
          if (left !== right) return left < right ? -1 : 1;
        }
        return 0;
      })
      .map((row) =>
        Object.fromEntries(
          columns.map((column) => [column, row[column] ?? null]),
        ),
      ) as unknown as R[];
  }

  async execute(
    statement: string,
    params: readonly SqlParam[] = [],
  ): Promise<SqlExecuteResult> {
    const text = this.record(statement, params);
    if (text.startsWith('UPDATE ')) {
      return this.update(text, params);
    }
    if (text.startsWith('DELETE ')) {
      const del = /^DELETE FROM (\w+) WHERE (.+)$/.exec(text);
      if (!del) {
        throw new Error(`Unsupported delete: ${text}`);
      }
      const table = del[1] as TableName;
      const matches = parseConditions(del[2]!, params);
      const before = this.tables[table].length;
      this.tables[table] = this.tables[table].filter((row) => !matches(row));
      return { affectedRows: before - this.tables[table].length };
    }
    const match = /^INSERT (IGNORE )?INTO (\w+) \((.+?)\) VALUES/.exec(text);
    if (!match) {
      throw new Error(`Unsupported statement: ${text}`);
    }
    const table = match[2] as TableName;
    const columns = splitColumns(match[3]!);
    let affectedRows = 0;
    for (let i = 0; i < params.length; i += columns.length) {
      const row: Row = Object.fromEntries(
        columns.map((column, offset) => [column, params[i + offset]!]),
      );
      const keys = UNIQUE_KEYS[table] ?? [];
      const taken = this.tables[table].some((existing) =>
        keys.some((key) => key.every((column) => existing[column] === row[column])),
      );
      if (taken) {
        if (match[1]) continue;
        throw new Error(`Duplicate key in ${table}`);
      }
      this.tables[table].push(row);
      affectedRows += 1;
    }
    return { affectedRows };
  }

  private update(text: string, params: readonly SqlParam[]): SqlExecuteResult {
    const match = /^UPDATE (\w+) SET (.+) WHERE (.+)$/.exec(text);
    if (!match) {
      throw new Error(`Unsupported update: ${text}`);
    }
    let used = 0;
    const changes = splitColumns(match[2]!).map((part) => {
      const column = /^(\w+) = \?$/.exec(part)?.[1];
      if (column) {
        const value = params[used++]!;
        return (row: Row) => {
          row[column] = value;
        };
      }
      const counter = /^(\w+) = \1 \+ 1$/.exec(part)?.[1];
      if (!counter) {
        throw new Error(`Unsupported assignment: ${part}`);
      }
      return (row: Row) => {
        row[counter] = Number(row[counter]) + 1;
      };
    });
    const rows = this.tables[match[1] as TableName].filter(
      parseConditions(match[3]!, params.slice(used)),
    );
    for (const row of rows) {
      for (const change of changes) change(row);
    }
    return { affectedRows: rows.length };
  }
}
