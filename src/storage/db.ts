import { existsSync, readFileSync } from "node:fs";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import {
  openNodeSqliteDatabase,
  type NodeSqliteDatabase,
  type NodeSqliteDatabaseOptions,
} from "@earendil-works/pi-durable/storage/sqlite/node";

export const PI_DURABLE_TABLE_PREFIX = "pi_";

export function loadBusinessSchemaSql(): string {
  const local = new URL("./schema.sql", import.meta.url);
  // tsc emits dist/src/storage/db.js without copying SQL assets.
  const schema = existsSync(local) ? local : new URL("../../../src/storage/schema.sql", import.meta.url);
  return readFileSync(schema, "utf8");
}

export async function applyBusinessSchema(db: NodeSqliteDatabase): Promise<void> {
  await db.exec(loadBusinessSchemaSql());
}

export interface SharedDbHandle {
  readonly db: NodeSqliteDatabase;
  readonly piStorage: SqliteStorage;
  close(): Promise<void>;
}

export async function openSharedDb(
  filePath: string,
  options: NodeSqliteDatabaseOptions = {},
): Promise<SharedDbHandle> {
  const db = await openNodeSqliteDatabase(filePath, {
    ...options,
    busyTimeoutMs: options.busyTimeoutMs ?? 5_000,
  });
  try {
    if (options.mode !== "read-only") {
      await db.exec("PRAGMA foreign_keys = ON");
      await applyBusinessSchema(db);
    }
  } catch (error) {
    await db.close();
    throw error;
  }

  // SqliteStorage.open takes ownership, including cleanup on failure and idempotent close.
  const piStorage = await SqliteStorage.open(db, { prefix: PI_DURABLE_TABLE_PREFIX });
  return { db, piStorage, close: () => piStorage.close(BACKGROUND_CONTEXT) };
}
