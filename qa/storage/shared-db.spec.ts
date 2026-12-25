import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { registerStorageConformance } from "@earendil-works/pi-durable/testing";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSharedDb } from "../../src/storage/db.js";
import { resolveVaultLayout } from "../../src/storage/vault-config.js";
import {
  HUMAN_NOTES_END, HUMAN_NOTES_START, lintVaultWrite, type VaultLintErrorCode,
} from "../../src/storage/vault-lint.js";

function tempDir() {
  return mkdtemp(join(tmpdir(), "verivault-storage-"));
}

registerStorageConformance(
  { describe, it, expect },
  "openNodeSqliteDatabase + SqliteStorage (prefix: pi_)",
  async (use) => {
    const dir = await tempDir();
    try {
      const handle = await openSharedDb(join(dir, "conformance.sqlite"));
      try {
        await use(handle.piStorage);
      } finally {
        await handle.close();
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  },
);

describe("official shared connection", () => {
  it("configures file pragmas and isolates Pi tables from the v0.3 schema", async ({ onTestFinished }) => {
    const dir = await tempDir();
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    const { db, close } = await openSharedDb(join(dir, "vault.sqlite"));
    onTestFinished(close);
    expect(await db.get("PRAGMA journal_mode")).toEqual({ journal_mode: "wal" });
    expect(await db.get("PRAGMA synchronous")).toEqual({ synchronous: 1 });
    expect(await db.get("PRAGMA busy_timeout")).toEqual({ timeout: 5000 });
    expect(await db.get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
    const rows = await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'");
    const names = rows.map(({ name }) => name);
    expect(names).toEqual(expect.arrayContaining([
      "pi_durable_metadata", "pi_tasks", "triage_seen", "approvals", "outbox_events", "vault_docs", "vault_fts",
    ]));
    expect(names).not.toContain("tasks");
    const columns = async (table: string) =>
      (await db.all<{ name: string }>("SELECT name FROM pragma_table_info(?)", table)).map(row => row.name);
    expect(await columns("triage_seen")).toEqual([
      "url_hash", "source_url", "etag", "last_modified", "last_content_sha256",
      "last_decision", "last_reason", "last_request_id", "updated_at",
    ]);
    expect(await columns("vault_docs")).toEqual([
      "rel_path", "kind", "status", "content_sha256", "pending_sha256", "version",
      "frontmatter_json", "updated_by_task", "updated_at",
    ]);
    expect(await columns("vault_fts")).toEqual(["rel_path", "kind", "title", "body", "tags"]);
  });

  it("applies custom connection options and filters MATCH hits by kind", async ({ onTestFinished }) => {
    const { db, close } = await openSharedDb(":memory:", { busyTimeoutMs: 123, walAutoCheckpointPages: 75 });
    onTestFinished(close);
    expect(await db.get("PRAGMA busy_timeout")).toEqual({ timeout: 123 });
    expect(await db.get("PRAGMA wal_autocheckpoint")).toEqual({ wal_autocheckpoint: 75 });
    await db.exec("INSERT INTO vault_fts(kind, body) VALUES ('note', 'outbox'), ('source', 'outbox')");
    expect(await db.all("SELECT kind FROM vault_fts WHERE vault_fts MATCH ? AND kind=?", "outbox", "note"))
      .toEqual([{ kind: "note" }]);
  });

  it("queues Pi commits between transactions and standalone statements in FIFO order", async ({ onTestFinished }) => {
    const { db, piStorage, close } = await openSharedDb(":memory:");
    onTestFinished(close);
    await db.exec("CREATE TABLE steps (step TEXT, seq INTEGER)");
    const insert = "INSERT INTO steps SELECT ?, next_seq FROM pi_durable_metadata";
    const before = await db.get<{ seq: number }>("SELECT next_seq AS seq FROM pi_durable_metadata");
    const rounds = Array.from({ length: 20 }, (_, i) => i);
    await Promise.all(rounds.flatMap(i => [
      db.transaction(async tx => {
        await tx.run(insert, "start" + i);
        await tx.run(insert, "end" + i);
      }),
      piStorage.commit([[]], () => {}, BACKGROUND_CONTEXT),
      db.run(insert, "single" + i),
    ]));
    expect(await db.all("SELECT * FROM steps ORDER BY rowid")).toEqual(rounds.flatMap(i => [
      { step: "start" + i, seq: before!.seq + i },
      { step: "end" + i, seq: before!.seq + i },
      { step: "single" + i, seq: before!.seq + i + 1 },
    ]));
  });

  it("rolls back, expires transaction handles, and safely closes twice", async ({ onTestFinished }) => {
    const { db, close } = await openSharedDb(":memory:");
    onTestFinished(close);
    let expired: Parameters<Parameters<typeof db.transaction>[0]>[0] | undefined;
    await expect(db.transaction(async tx => {
      expired = tx;
      await tx.run("INSERT INTO vault_fts(kind) VALUES ('note')");
      throw new Error("rollback");
    })).rejects.toThrow("rollback");
    expect(await db.all("SELECT * FROM vault_fts")).toEqual([]);
    await expect(expired!.run("DELETE FROM vault_fts")).rejects.toThrow(/no longer active/i);
    await Promise.all([close(), close()]);
    await expect(db.get("SELECT 1")).rejects.toThrow();
  });
});

describe("vault layout", () => {
  afterEach(() => vi.unstubAllEnvs());

  it("normalizes paths, prioritizes overrides and ignores empty environment values", () => {
    vi.stubEnv("VAULT_SOURCES_DIR", "raw\\sources");
    vi.stubEnv("VAULT_NOTES_DIR", "");
    expect(resolveVaultLayout()).toEqual({
      sourcesDir: "raw/sources", notesDir: "notes", protectedHumanNotesHeading: "## My Notes",
    });
    vi.stubEnv("VAULT_NOTES_DIR", "wiki");
    expect(resolveVaultLayout({ sourcesDir: "evidence" })).toMatchObject({ sourcesDir: "evidence", notesDir: "wiki" });
  });

  it.each(["", "/raw", "C:raw", "a/../b", "a//b", "a/"])("rejects unsafe layout %j", sourcesDir => {
    expect(() => resolveVaultLayout({ sourcesDir })).toThrow();
  });

  it("keeps evidence outside the writable note tree, including case aliases", () => {
    expect(() => resolveVaultLayout({ sourcesDir: "Wiki/raw", notesDir: "wiki" })).toThrow();
  });
});

describe("vault lint gate", () => {
  const vaultDir = join(tmpdir(), "verivault-virtual");
  const relPath = "notes/topic.md";
  const existingSourcePaths = new Set(["sources/article.md"]);
  const block = HUMAN_NOTES_START + "\r\nMy words\r\n" + HUMAN_NOTES_END;
  const header = [
    "---", "id: topic", 'title: "Topic: 1"', "kind: note", "status: active",
    "tags: [yaml, text]", "sources:", "  - sources/article.md", "updated_at: 2026-12-25", "---", "",
  ].join("\n");
  const content = header + "See [[sources/article]]\n" + block;
  const input = { vaultDir, relPath, content, existingSourcePaths };
  const source = {
    vaultDir, relPath: "sources/article.md",
    content: header.replace("kind: note", "kind: source").replace("sources:\n  - sources/article.md", "sources: []") + "Evidence",
  };
  function rejects(code: VaultLintErrorCode, overrides: Partial<Parameters<typeof lintVaultWrite>[0]>) {
    expect(lintVaultWrite({ ...input, ...overrides })).toMatchObject({
      ok: false, errors: expect.arrayContaining([expect.objectContaining({ code })]),
    });
  }

  it("parses source and note YAML, inline and multiline arrays, unquoted dates, and literal CRLF", () => {
    expect(lintVaultWrite(source)).toMatchObject({ ok: true, body: "Evidence" });
    expect(lintVaultWrite(input)).toMatchObject({
      ok: true, normalizedRelPath: relPath, body: "See [[sources/article]]\n" + block,
      frontmatter: { title: "Topic: 1", tags: ["yaml", "text"], sources: ["sources/article.md"], updated_at: "2026-12-25" },
    });
    expect(lintVaultWrite({ ...input, previousContent: content, content: content.replace("See", "Read") }).ok).toBe(true);
  });

  it("supports custom directories and extensionless citations", () => {
    const layout = { sourcesDir: "evidence", notesDir: "wiki" };
    expect(lintVaultWrite({
      ...input, layout, relPath: "wiki/topic.md", existingSourcePaths: new Set(["evidence/article"]),
      content: content.replaceAll("sources/", "evidence/"),
    }).ok).toBe(true);
  });

  it.each(["", "../topic.md", "notes/../topic.md", "/topic.md", "C:\\topic.md", "notes//topic.md", "notes/a.txt", "sources/a.md"])(
    "rejects path %j", path => rejects("INVALID_PATH", { relPath: path }),
  );

  it("rejects a directory junction escaping the vault", async ({ onTestFinished }) => {
    const dir = await tempDir();
    const outside = await tempDir();
    onTestFinished(() => rm(outside, { recursive: true, force: true }));
    onTestFinished(() => rm(dir, { recursive: true, force: true }));
    await symlink(outside, join(dir, "notes"), "junction");
    rejects("INVALID_PATH", { vaultDir: dir });
  });

  it.each([
    "body", header.replace("id: topic", ""), header.replace("active", "bad"),
    header.replace("kind: note", "kind: bad"), header.replace("[yaml, text]", "["),
  ])(
    "rejects invalid frontmatter %#", markdown => rejects("INVALID_FRONTMATTER", { content: markdown }),
  );

  it.each([
    block.replace("My", "My "), block.replace("My", "my"), block.replaceAll("\r", ""), "",
    HUMAN_NOTES_START, HUMAN_NOTES_END, HUMAN_NOTES_END + HUMAN_NOTES_START, block + block,
  ])(
    "blocks protected-region change %#", replacement => {
      rejects("HUMAN_NOTES_TAMPERED", { previousContent: content, content: content.replace(block, replacement) });
    },
  );

  it.each(["[[]]", "[[", "[[../other]]"])("rejects invalid link %s", link => {
    rejects("INVALID_WIKILINK", { content: header + link });
  });

  it("checks source existence independently in YAML and Markdown", () => {
    rejects("DANGLING_SOURCE_LINK", { content: header.replace("article.md", "missing.md") });
    rejects("DANGLING_SOURCE_LINK", { content: header + "[[sources/missing]]" });
  });

  it("validates source path segments before inferring the Markdown extension", () => {
    rejects("DANGLING_SOURCE_LINK", {
      content: header.replace("article.md", ".."),
      existingSourcePaths: new Set(["sources/...md"]),
    });
  });

  it("requires citations on every non-draft note", () => {
    const uncited = header.replace("sources:\n  - sources/article.md", "sources: []");
    for (const status of ["active", "disputed", "evergreen"]) {
      rejects("MISSING_SOURCE_CITATION", { content: uncited.replace("active", status) });
    }
    expect(lintVaultWrite({ ...input, content: uncited.replace("active", "draft") }).ok).toBe(true);
  });

  it("never permits a source rewrite through lint", () => {
    rejects("SOURCE_OVERWRITE_FORBIDDEN", { ...source, previousContent: source.content });
  });
});
