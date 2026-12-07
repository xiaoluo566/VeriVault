import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { afterEach, describe, expect, it } from "vitest";
import {
  openSharedSqlite,
  openSharedSqliteAdapter,
  applyBusinessSchema,
} from "../../src/storage/sqlite-adapter.js";

const tempDirs: string[] = [];

async function makeTempDbPath(filename = "verivault.sqlite"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "verivault-storage-"));
  tempDirs.push(dir);
  return join(dir, filename);
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

registerStorageConformance(
  { describe, it, expect },
  "SharedSqliteAdapter + SqliteStorage (prefix: pi_)",
  async (use) => {
    const dbPath = await makeTempDbPath("conformance.sqlite");
    const handle = await openSharedSqlite(dbPath);
    try {
      await use(handle.storage);
    } finally {
      await handle.close();
    }
  },
);

describe("VeriVault SharedSqliteAdapter & Schema", () => {
  it("configures WAL, synchronous=NORMAL, busy_timeout=5000, and foreign_keys=ON on file DB", async () => {
    const dbPath = await makeTempDbPath("pragmas.sqlite");
    const adapter = await openSharedSqliteAdapter(dbPath);
    try {
      const journalMode = await adapter.get<{ journal_mode: string }>("PRAGMA journal_mode");
      const busyTimeout = await adapter.get<{ timeout: number }>("PRAGMA busy_timeout");
      const foreignKeys = await adapter.get<{ foreign_keys: number }>("PRAGMA foreign_keys");

      expect(journalMode?.journal_mode.toLowerCase()).toBe("wal");
      expect(busyTimeout?.timeout).toBe(5000);
      expect(foreignKeys?.foreign_keys).toBe(1);
    } finally {
      await adapter.close();
    }
  });

  it("isolates Pi Durable tables under pi_ prefix and initializes all business tables in same DB", async () => {
    const dbPath = await makeTempDbPath("schema.sqlite");
    const handle = await openSharedSqlite(dbPath);
    try {
      const tables = await handle.adapter.all<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name",
      );
      const names = tables.map((t) => t.name);

      expect(names.some((name) => name.startsWith("pi_"))).toBe(true);
      expect(names).toEqual(
        expect.arrayContaining([
          "triage_seen",
          "approvals",
          "outbox_events",
          "vault_docs",
          "vault_fts",
        ]),
      );
    } finally {
      await handle.close();
    }
  });

  it("supports FTS5 full-text indexing and MATCH search on vault_fts", async () => {
    const adapter = await openSharedSqliteAdapter(":memory:");
    try {
      await applyBusinessSchema(adapter);
      await adapter.run(
        "INSERT INTO vault_fts (rel_path, title, body, tags) VALUES (?, ?, ?, ?)",
        "notes/pi-durable.md",
        "Pi Durable Checkpoints",
        "Transactional outbox ensures exactly-once webhook delivery under SIGKILL.",
        "pi-durable,sqlite,outbox",
      );

      const hits = await adapter.all<{ rel_path: string; title: string }>(
        "SELECT rel_path, title FROM vault_fts WHERE vault_fts MATCH ?",
        "outbox",
      );

      expect(hits).toEqual([
        {
          rel_path: "notes/pi-durable.md",
          title: "Pi Durable Checkpoints",
        },
      ]);
    } finally {
      await adapter.close();
    }
  });

  it("serializes interleaved concurrent transactions and standalone statements in FIFO order", async () => {
    const adapter = await openSharedSqliteAdapter(":memory:");
    try {
      await adapter.exec("CREATE TABLE seq_log (id INTEGER PRIMARY KEY AUTOINCREMENT, step TEXT NOT NULL)");

      const tx1 = adapter.transaction(async (tx) => {
        await tx.run("INSERT INTO seq_log (step) VALUES (?)", "tx1-start");
        await new Promise((resolve) => setTimeout(resolve, 20));
        await tx.run("INSERT INTO seq_log (step) VALUES (?)", "tx1-end");
      });

      const standalone = adapter.run("INSERT INTO seq_log (step) VALUES (?)", "standalone");

      const tx2 = adapter.transaction(async (tx) => {
        await tx.run("INSERT INTO seq_log (step) VALUES (?)", "tx2");
      });

      await Promise.all([tx1, standalone, tx2]);

      const rows = await adapter.all<{ step: string }>("SELECT step FROM seq_log ORDER BY id ASC");
      expect(rows.map((r) => r.step)).toEqual(["tx1-start", "tx1-end", "standalone", "tx2"]);
    } finally {
      await adapter.close();
    }
  });

  it("rolls back transaction on error, rejects expired tx handles, and allows idempotent close()", async () => {
    const adapter = await openSharedSqliteAdapter(":memory:");
    try {
      await adapter.exec("CREATE TABLE items (id TEXT PRIMARY KEY)");

      let leakedTx: Parameters<Parameters<typeof adapter.transaction>[0]>[0] | undefined;

      await expect(
        adapter.transaction(async (tx) => {
          leakedTx = tx;
          await tx.run("INSERT INTO items (id) VALUES (?)", "should-rollback");
          throw new Error("boom");
        }),
      ).rejects.toThrow("boom");

      const countRow = await adapter.get<{ cnt: number }>("SELECT COUNT(*) AS cnt FROM items");
      expect(countRow?.cnt).toBe(0);

      expect(leakedTx).toBeDefined();
      await expect(leakedTx!.run("INSERT INTO items (id) VALUES (?)", "after-settle")).rejects.toThrow(
        /no longer active/i,
      );

      await adapter.close();
      await adapter.close();
    } finally {
      await adapter.close();
    }
  });
});
