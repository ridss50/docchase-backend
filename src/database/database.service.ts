import { AsyncLocalStorage } from 'node:async_hooks';
import { Injectable, Logger, type OnModuleDestroy } from '@nestjs/common';
import { Pool, types, type PoolClient, type QueryResult, type QueryResultRow } from 'pg';
import { AppConfig } from '../config/app-config';

types.setTypeParser(1082, (v) => v); // date stays "YYYY-MM-DD": a calendar date has no timezone
types.setTypeParser(20, Number); // bigint counts and sizes stay well below 2^53
types.setTypeParser(1700, Number); // numeric averages

export type SqlValue = string | number | boolean | Date | null | undefined | string[] | number[] | Record<string, unknown> | unknown[];
/** `afterCommit` collects work for after the outermost COMMIT; a savepoint that rolls back drops its own entries. */
export interface TxState { client: PoolClient; depth: number; afterCommit: (() => Promise<void>)[] }

const cache = new Map<string, string>();
const camel = (key: string): string => {
  let out = cache.get(key);
  if (!out) { out = key.replace(/_([a-z0-9])/g, (_, c: string) => c.toUpperCase()); cache.set(key, out); }
  return out;
};
const mapRow = (row: QueryResultRow): QueryResultRow => Object.fromEntries(Object.entries(row).map(([k, v]) => [camel(k), v]));

/** Every query goes through here. Inside a transaction it automatically uses the checked-out connection. */
@Injectable()
export class DatabaseService implements OnModuleDestroy {
  readonly pool: Pool;
  readonly tx = new AsyncLocalStorage<TxState>();

  constructor(config: AppConfig) {
    this.pool = new Pool({ connectionString: config.env.DATABASE_URL, max: config.env.DATABASE_POOL_MAX, idleTimeoutMillis: 30_000 });
    this.pool.on('error', (e) => new Logger('Database').error(`Idle connection error: ${e.message}`));
  }
  async raw(sql: string, values: readonly unknown[] = []): Promise<QueryResult> {
    return (this.tx.getStore()?.client ?? this.pool).query(sql, values as unknown[]);
  }
  async many<T>(sql: string, values: readonly SqlValue[] = []): Promise<T[]> {
    return (await this.raw(sql, values)).rows.map(mapRow) as T[];
  }
  async one<T>(sql: string, values: readonly SqlValue[] = []): Promise<T | null> {
    return (await this.many<T>(sql, values))[0] ?? null;
  }
  /** For statements that always return a row, such as INSERT ... RETURNING. */
  async get<T>(sql: string, values: readonly SqlValue[] = []): Promise<T> {
    const row = await this.one<T>(sql, values);
    if (!row) throw new Error('Expected a row but the query returned none');
    return row;
  }
  async exec(sql: string, values: readonly SqlValue[] = []): Promise<number> {
    return (await this.raw(sql, values)).rowCount ?? 0;
  }
  async onModuleDestroy(): Promise<void> { await this.pool.end(); }
}
