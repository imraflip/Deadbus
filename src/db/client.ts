import sql, { type UpdateQueryResponse } from '@forge/sql';

export type SqlParam = string | number | boolean | null;

export interface SqlExecuteResult {
  affectedRows: number;
  insertId?: number;
}

export interface SqlExecutor {
  query<Row extends Record<string, unknown>>(
    statement: string,
    params?: readonly SqlParam[],
  ): Promise<Row[]>;
  execute(
    statement: string,
    params?: readonly SqlParam[],
  ): Promise<SqlExecuteResult>;
  executeDDL(statement: string): Promise<void>;
}

export const forgeSqlClient: SqlExecutor = {
  async query<Row extends Record<string, unknown>>(
    statement: string,
    params: readonly SqlParam[] = [],
  ): Promise<Row[]> {
    const prepared = sql.prepare<Row>(statement);
    if (params.length > 0) {
      prepared.bindParams(...params);
    }
    const result = await prepared.execute();
    return Array.isArray(result.rows) ? (result.rows as Row[]) : [];
  },

  async execute(
    statement: string,
    params: readonly SqlParam[] = [],
  ): Promise<SqlExecuteResult> {
    const prepared = sql.prepare<UpdateQueryResponse>(statement);
    if (params.length > 0) {
      prepared.bindParams(...params);
    }
    const result = await prepared.execute();
    return {
      affectedRows: result.rows?.affectedRows ?? 0,
      insertId: result.rows?.insertId,
    };
  },

  async executeDDL(statement: string): Promise<void> {
    await sql.executeDDL(statement);
  },
};
