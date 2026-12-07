import { readFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue, type StatementSync } from "node:sqlite";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { SqliteDatabase, SqliteExecutor, SqliteValue } from "@earendil-works/chord/sqlite";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

const DEFAULT_WAL_AUTO_CHECKPOINT_PAGES = 1_000;
const DEFAULT_BUSY_TIMEOUT_MS = 5_000;
const STATEMENT_CACHE_LIMIT = 256;
export const PI_DURABLE_TABLE_PREFIX = "pi_";

const noop = () => {};

/**
 * Serializes async and sync database operations on a single `node:sqlite` connection
 * in strict FIFO call order so concurrent tasks never hit SQLITE_BUSY or interleave transactions.
 */
class SerialOperationQueue {
  private tail: Promise<void> = Promise.resolve();
  private pending = 0;

  run<T>(operation: () => T): Promise<T> {
    if (this.pending > 0) {
      return this.enqueue(operation);
    }
    try {
      return Promise.resolve(operation());
    } catch (error) {
      return Promise.reject(error);
    }
  }

  runAsync<T>(operation: () => Promise<T>): Promise<T> {
    if (this.pending > 0) {
      return this.enqueue(operation);
    }
    this.pending += 1;
    const { promise: barrier, resolve: releaseBarrier } = Promise.withResolvers<void>();
    this.tail = barrier;

    let started: Promise<T>;
    try {
      started = operation();
    } catch (error) {
      started = Promise.reject(error);
    }

    return started.finally(() => {
      this.pending -= 1;
      releaseBarrier();
    });
  }

  private enqueue<T>(operation: () => T | Promise<T>): Promise<T> {
    this.pending += 1;
    const result = this.tail.then(operation);
    const settled = result.finally(() => {
      this.pending -= 1;
    });
    this.tail = settled.then(noop, noop);
    return settled;
  }
}

abstract class BaseSqliteExecutor implements SqliteExecutor {
  protected readonly database: DatabaseSync;
  protected readonly statements: Map<string, StatementSync>;

  constructor(database: DatabaseSync, statements: Map<string, StatementSync>) {
    this.database = database;
    this.statements = statements;
  }

  exec(sql: string): Promise<void> {
    return this.runOperation(() => {
      this.database.exec(sql);
    });
  }

  run(sql: string, ...params: SqliteValue[]): Promise<void> {
    return this.runOperation(() => {
      this.prepare(sql).run(...(params as SQLInputValue[]));
    });
  }

  runCounted(sql: string, ...params: SqliteValue[]): Promise<number> {
    return this.runOperation(() => {
      const result = this.prepare(sql).run(...(params as SQLInputValue[]));
      return Number(result.changes);
    });
  }

  get<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T | undefined> {
    return this.runOperation(() => {
      const row = this.prepare(sql).get(...(params as SQLInputValue[]));
      return row as T | undefined;
    });
  }

  all<T extends object>(sql: string, ...params: SqliteValue[]): Promise<T[]> {
    return this.runOperation(() => {
      const rows = this.prepare(sql).all(...(params as SQLInputValue[]));
      return rows as unknown as T[];
    });
  }

  protected abstract runOperation<T>(operation: () => T): Promise<T>;

  private prepare(sql: string): StatementSync {
    const cached = this.statements.get(sql);
    if (cached !== undefined) {
      if (this.statements.size > STATEMENT_CACHE_LIMIT / 2) {
        this.statements.delete(sql);
        this.statements.set(sql, cached);
      }
      return cached;
    }

    const prepared = this.database.prepare(sql);
    this.statements.set(sql, prepared);

    if (this.statements.size > STATEMENT_CACHE_LIMIT) {
      const oldestKey = this.statements.keys().next().value;
      if (oldestKey !== undefined) {
        this.statements.delete(oldestKey);
      }
    }

    return prepared;
  }
}

class TransactionSqliteExecutor extends BaseSqliteExecutor {
  private readonly scope: { active: boolean };

  constructor(
    database: DatabaseSync,
    statements: Map<string, StatementSync>,
    scope: { active: boolean },
  ) {
    super(database, statements);
    this.scope = scope;
  }

  protected async runOperation<T>(operation: () => T): Promise<T> {
    if (!this.scope.active) {
      throw new Error("SQLite transaction handle is no longer active");
    }
    return operation();
  }
}

export type SharedSqliteMode = "read-write" | "read-only";

export interface SharedSqliteAdapterOptions {
  readonly mode?: SharedSqliteMode;
  readonly busyTimeoutMs?: number;
  readonly walAutoCheckpointPages?: number;
}

/**
 * Single-connection asynchronous FIFO queue adapter over Node.js built-in `node:sqlite` (`DatabaseSync`),
 * implementing Pi Durable's `SqliteDatabase` contract so Pi state (`pi_*`) and VeriVault business tables
 * share one database file without lock contention.
 */
export class SharedSqliteAdapter extends BaseSqliteExecutor implements SqliteDatabase {
  private readonly access = new SerialOperationQueue();
  private readonly mode: SharedSqliteMode;
  private closed = false;

  constructor(database: DatabaseSync, mode: SharedSqliteMode = "read-write") {
    super(database, new Map());
    this.mode = mode;
  }

  transaction<T>(callback: (transaction: SqliteExecutor) => Promise<T>): Promise<T> {
    return this.access.runAsync(async () => {
      if (this.closed) {
        throw new Error("SharedSqliteAdapter is closed");
      }
      this.database.exec(this.mode === "read-only" ? "BEGIN" : "BEGIN IMMEDIATE");
      const scope = { active: true };
      const txExecutor = new TransactionSqliteExecutor(this.database, this.statements, scope);

      try {
        const result = await callback(txExecutor);
        scope.active = false;
        this.database.exec("COMMIT");
        return result;
      } catch (error) {
        scope.active = false;
        try {
          this.database.exec("ROLLBACK");
        } catch (rollbackError) {
          throw new AggregateError(
            [error, rollbackError],
            "SQLite transaction failed and rollback failed",
          );
        }
        throw error;
      }
    });
  }

  close(): Promise<void> {
    return this.access.run(() => {
      if (this.closed) {
        return;
      }
      this.closed = true;
      this.statements.clear();
      try {
        if (this.mode === "read-write") {
          this.database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
        }
      } finally {
        this.database.close();
      }
    });
  }

  protected runOperation<T>(operation: () => T): Promise<T> {
    return this.access.run(() => {
      if (this.closed) {
        throw new Error("SharedSqliteAdapter is closed");
      }
      return operation();
    });
  }
}

/**
 * Opens and configures a `SharedSqliteAdapter` with WAL, synchronous=NORMAL, busy_timeout=5000, and foreign_keys=ON.
 */
export async function openSharedSqliteAdapter(
  dbPath: string,
  options: SharedSqliteAdapterOptions = {},
): Promise<SharedSqliteAdapter> {
  const mode = options.mode ?? "read-write";
  const timeout = options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS;
  const walCheckpointPages = options.walAutoCheckpointPages ?? DEFAULT_WAL_AUTO_CHECKPOINT_PAGES;

  if (mode === "read-only") {
    const db = new DatabaseSync(dbPath, { timeout, readOnly: true });
    return new SharedSqliteAdapter(db, "read-only");
  }

  if (dbPath !== ":memory:") {
    await mkdir(dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath, { timeout });
  const adapter = new SharedSqliteAdapter(db, "read-write");

  try {
    await adapter.exec("PRAGMA journal_mode = WAL");
    await adapter.exec("PRAGMA synchronous = NORMAL");
    await adapter.exec(`PRAGMA busy_timeout = ${timeout}`);
    await adapter.exec(`PRAGMA wal_autocheckpoint = ${walCheckpointPages}`);
    await adapter.exec("PRAGMA foreign_keys = ON");
    return adapter;
  } catch (error) {
    try {
      await adapter.close();
    } catch {
      // Preserve configuration failure.
    }
    throw error;
  }
}

let cachedSchemaSql: string | undefined;

export function loadBusinessSchemaSql(): string {
  if (cachedSchemaSql === undefined) {
    cachedSchemaSql = readFileSync(new URL("./schema.sql", import.meta.url), "utf8");
  }
  return cachedSchemaSql;
}

/**
 * Applies VeriVault's business consistency tables (`triage_seen`, `approvals`, `outbox_events`,
 * `vault_docs`, `vault_fts`) idempotently on the shared adapter.
 */
export async function applyBusinessSchema(adapter: SharedSqliteAdapter): Promise<void> {
  await adapter.exec(loadBusinessSchemaSql());
}

export interface SharedSqliteHandle {
  readonly adapter: SharedSqliteAdapter;
  readonly storage: SqliteStorage;
  close(): Promise<void>;
}

/**
 * Opens a shared SQLite database, applies VeriVault business tables, and initializes Pi Durable `SqliteStorage`
 * under `{ prefix: "pi_" }`.
 */
export async function openSharedSqlite(
  dbPath: string,
  options: SharedSqliteAdapterOptions = {},
): Promise<SharedSqliteHandle> {
  const adapter = await openSharedSqliteAdapter(dbPath, options);
  try {
    await applyBusinessSchema(adapter);
    const storage = await SqliteStorage.open(adapter, { prefix: PI_DURABLE_TABLE_PREFIX });
    let closed = false;

    return {
      adapter,
      storage,
      async close(): Promise<void> {
        if (closed) {
          return;
        }
        closed = true;
        // SqliteStorage.close() closes the underlying adapter as well.
        await storage.close(BACKGROUND_CONTEXT);
      },
    };
  } catch (error) {
    await adapter.close();
    throw error;
  }
}
