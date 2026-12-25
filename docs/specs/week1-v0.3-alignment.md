# Week 1 v0.3 Alignment Specification (SDD Baseline)

> Derived from `docs/DESIGN.md` (**v0.3 定稿**) — align existing Week 1 implementation (`4dbefa8`) to eliminate v0.2 → v0.3 drift before starting Week 2.

---

## 1. Scope & Non-Goals

### In Scope
1. Remove `@earendil-works/pi-codemode` from direct `dependencies` in `package.json` (retain exact `1.8.0` pins for `chord`, `pi-ai`, `pi-durable`, `pi-schema`, `pi-telemetry`).
2. Add `verivault.config.example.json` and `src/storage/vault-config.ts`.
3. Replace hand-rolled `src/storage/sqlite-adapter.ts` with `src/storage/db.ts` directly reusing official `openNodeSqliteDatabase` from `@earendil-works/pi-durable/storage/sqlite/node` + `SqliteStorage.open(db, { prefix: "pi_" })`.
4. Upgrade `src/storage/schema.sql` verbatim to v0.3 §4.1.
5. Add `src/storage/vault-lint.ts` with YAML frontmatter Zod validation, byte-level `<!-- human-notes -->` protection, wikilink & path-safety checks, dangling source-link detection, non-draft citation rule, and immutable `sources/` overwrite protection.
6. Replace `qa/storage/sqlite-conformance.spec.ts` with `qa/storage/shared-db.spec.ts` covering official conformance, interleaved Pi + business FIFO queue access, v0.3 PRAGMAs & schema, FTS5 `kind` filtering, and all `vault-lint.ts` error codes.
7. Upgrade `src/tools/untrusted/fetch-web.ts`, `src/tools/trusted/write-note.ts` (adding `save_source` + v0.3 `write_note`), `src/core/harness.ts`, `qa/replay/fixtures/week1-research-loop.json`, `qa/e2e/week1-loop.spec.ts`, and `scripts/demo-langfuse.ts` to use `openSharedDb` and the dual-layer `sources/` + `notes/` flow.

### Out of Scope
- Do NOT touch `.env`, `.gitignore`, `docs/DESIGN.md`, or `README.md`.
- Do NOT implement Week 2 modules (`triage.ts`, `occ-vault.ts`, `synthesis-policy.ts`, `outbox-relay.ts`, `hitl-gate.ts`, `src/server/app.ts`, `occ-fuzz.spec.ts`).
- Do NOT run `git commit` / `git push` inside Codex.

---

## 2. Config & Dependencies

### `package.json`
- Remove `"@earendil-works/pi-codemode": "1.8.0"` from `dependencies`.
- Keep exact `"1.8.0"` pins for `@earendil-works/chord`, `@earendil-works/pi-ai`, `@earendil-works/pi-durable`, `@earendil-works/pi-schema`, `@earendil-works/pi-telemetry`.
- Keep `--no-warnings=ExperimentalWarning` in all Node test/demo scripts.

### `verivault.config.example.json`
```json
{
  "vaultDir": "./vault",
  "sourcesDir": "sources",
  "notesDir": "notes",
  "protectedHumanNotesHeading": "## My Notes"
}
```

### `src/storage/vault-config.ts`
- Export `VaultLayoutConfig`:
  - `sourcesDir: string` (default `"sources"`)
  - `notesDir: string` (default `"notes"`)
  - `protectedHumanNotesHeading: string` (default `"## My Notes"`)
- Export `DEFAULT_VAULT_LAYOUT: VaultLayoutConfig`.
- Export `resolveVaultLayout(override?: Partial<VaultLayoutConfig>): VaultLayoutConfig` reading defaults, then `process.env.VAULT_SOURCES_DIR` / `process.env.VAULT_NOTES_DIR` (if non-empty), then `override`. Normalize slashes and reject empty segments, leading slashes, Windows drive letters, or `..` traversal.

---

## 3. Official Shared SQLite Storage (`src/storage/db.ts` & `src/storage/schema.sql`)

### `src/storage/schema.sql` (verbatim v0.3 §4.1)
1. `triage_seen`:
   - `url_hash TEXT PRIMARY KEY`, `source_url TEXT NOT NULL`, `etag TEXT`, `last_modified TEXT`, `last_content_sha256 TEXT`, `last_decision TEXT NOT NULL`, `last_reason TEXT`, `last_request_id TEXT`, `updated_at INTEGER NOT NULL`
2. `approvals`:
   - `action_type TEXT NOT NULL` comment `'OVERWRITE_EVERGREEN' | 'RESOLVE_CONTRADICTION' | 'SEND_NOTIFY'` (all other columns preserved verbatim from v0.3 §4.1)
3. `outbox_events`:
   - `event_type TEXT NOT NULL` comment `'WEBHOOK_NOTIFY' | 'DIGEST_PUSH'` (all other columns preserved verbatim from v0.3 §4.1)
4. `vault_docs`:
   - `rel_path TEXT PRIMARY KEY`, `kind TEXT NOT NULL`, `status TEXT NOT NULL`, `content_sha256 TEXT NOT NULL`, `pending_sha256 TEXT`, `version INTEGER NOT NULL DEFAULT 1`, `frontmatter_json TEXT`, `updated_by_task TEXT`, `updated_at INTEGER NOT NULL`
5. `vault_fts` (FTS5):
   - `rel_path UNINDEXED, kind UNINDEXED, title, body, tags`

### `src/storage/db.ts`
- Export `PI_DURABLE_TABLE_PREFIX = "pi_"`.
- Export `loadBusinessSchemaSql(): string`.
- Export `applyBusinessSchema(db: NodeSqliteDatabase): Promise<void>`.
- Export `SharedDbHandle = { readonly db: NodeSqliteDatabase; readonly piStorage: SqliteStorage; close(): Promise<void> }`.
- Export `openSharedDb(filePath: string, options?: { busyTimeoutMs?: number; walAutoCheckpointPages?: number; mode?: "read-write" | "read-only" }): Promise<SharedDbHandle>`:
  - Calls `openNodeSqliteDatabase(filePath, { busyTimeoutMs: options.busyTimeoutMs ?? 5_000, ... })`.
  - When `mode !== "read-only"`, executes `await db.exec("PRAGMA foreign_keys = ON")` and `await applyBusinessSchema(db)`.
  - Calls `await SqliteStorage.open(db, { prefix: PI_DURABLE_TABLE_PREFIX })`.
  - `close()` is idempotent and calls `await piStorage.close(BACKGROUND_CONTEXT)` (which closes the underlying `db` cleanly — do NOT double-close).
  - If initialization fails after opening `db`, closes `db` before rethrowing.
- Remove `src/storage/sqlite-adapter.ts` after all callers switch to `src/storage/db.ts`.

---

## 4. Vault Hard Lint Gate (`src/storage/vault-lint.ts`)

### Constants & Types
- `HUMAN_NOTES_START = "<!-- human-notes:start -->"`
- `HUMAN_NOTES_END = "<!-- human-notes:end -->"`
- `VaultLintErrorCode`:
  - `"INVALID_PATH"`
  - `"INVALID_FRONTMATTER"`
  - `"HUMAN_NOTES_TAMPERED"`
  - `"INVALID_WIKILINK"`
  - `"DANGLING_SOURCE_LINK"`
  - `"MISSING_SOURCE_CITATION"`
  - `"SOURCE_OVERWRITE_FORBIDDEN"`
- `VaultLintIssue = { readonly code: VaultLintErrorCode; readonly message: string }`
- `VaultFrontmatterSchema` (Zod):
  - `id: z.string().min(1)`
  - `title: z.string().min(1)`
  - `kind: z.enum(["source", "note"])`
  - `status: z.enum(["draft", "active", "disputed", "evergreen"])`
  - `tags: z.array(z.string().min(1))`
  - `sources: z.array(z.string().min(1))`
  - `updated_at: z.string().regex(/^\d{4}-\d{2}-\d{2}/)`
  - Allows optional source metadata fields (`source_url`, `etag`, `last_modified`, `content_sha256`, `fetched_at`) via `.passthrough()`.

### Functions
1. `validateVaultRelPath(vaultDir: string, rawPath: string)` — rejects empty, absolute, Windows drive letters, `..`, empty segments, non-`.md`, and vault escape paths.
2. `parseFrontmatter(markdown: string)` — parses leading `---\n...\n---` block (handling quoted/unquoted strings, dates, inline `[a, b]` arrays, and multiline `- item` arrays) and returns `{ raw, data, body } | undefined`.
3. `extractHumanNotesBlock(markdown: string)` — returns exact substring from `HUMAN_NOTES_START` through `HUMAN_NOTES_END` inclusive (or `{ malformed: true }` if unbalanced/reversed/duplicated).
4. `lintVaultWrite(input: { vaultDir: string; relPath: string; content: string; previousContent?: string; existingSourcePaths?: ReadonlySet<string>; layout?: Partial<VaultLayoutConfig> })`:
   - Checks path validity (`INVALID_PATH`).
   - Checks frontmatter exists and passes `VaultFrontmatterSchema` (`INVALID_FRONTMATTER`).
   - Checks `relPath` prefix matches `kind` (`sourcesDir/` for `source`, `notesDir/` for `note`, otherwise `INVALID_PATH`).
   - Checks immutable `source` rule: if `kind === "source"` and `previousContent !== undefined`, returns `SOURCE_OVERWRITE_FORBIDDEN`.
   - Checks human-notes byte-level integrity: if `previousContent` contains a valid human-notes block, `content` must contain the **byte-for-byte identical** block (even a single space or newline diff returns `HUMAN_NOTES_TAMPERED`). Also rejects malformed/unbalanced markers in `content` (`HUMAN_NOTES_TAMPERED`).
   - Checks `[[...]]` wikilinks in body: rejects empty `[[]]`, unclosed `[[`, and `..` traversal (`INVALID_WIKILINK`).
   - Checks every `sources` entry and every `[[${sourcesDir}/...]]` link exists (either in `existingSourcePaths` or on disk under `vaultDir`, checking both with and without `.md` suffix normalized to `.md`); otherwise returns `DANGLING_SOURCE_LINK`.
   - Checks evolution citation rule: if `kind === "note"` and `status !== "draft"`, `sources.length >= 1` AND body must reference at least one valid source (or `sources` non-empty with valid file); enforce `sources.length >= 1` (`MISSING_SOURCE_CITATION`).
   - Returns `{ ok: true, frontmatter, normalizedRelPath, body }` or `{ ok: false, errors }`.

---

## 5. Dual-Layer Tools & Harness

### `src/tools/untrusted/fetch-web.ts`
- Preserve `stripHtmlToText` and protocol validation (`http:` / `https:`).
- Add `etag`, `lastModified`, and `contentSha256` (SHA-256 of cleaned text) to `details` (and compact JSON-free text summary or keep plain text output clean for model).

### `src/tools/trusted/write-note.ts`
- Export `createSaveSourceTool({ vaultDir, db, layout? })` (`name: "save_source"`, `replay: "safe"`):
  - Params: `slug` (string), `title` (string), `source_url` (string), `content` (string), `tags?` (string[]), `etag?` (string), `last_modified?` (string).
  - Validates `slug` (no `/`, `\`, `..`, normalized to `.md` under `${layout.sourcesDir}/${slug}.md`).
  - Computes `content_sha256` of source body text.
  - Checks existing file on disk:
    - If exists AND its `content_sha256` matches the new content hash, returns idempotent success (`already_exists: true`) without overwriting.
    - If exists AND content hash differs, runs `lintVaultWrite` with `previousContent` and returns `{ isError: true }` containing `SOURCE_OVERWRITE_FORBIDDEN`.
  - Renders v0.3 `kind: source` frontmatter + body, lints with `lintVaultWrite`, writes atomically via `.tmp.<uuid>` + `rename`, and upserts `vault_docs` (`kind='source'`, `status='active'`) + `vault_fts` (`kind='source'`) inside one `db.transaction`.
- Update `createTrustedWriteNoteTool({ vaultDir, db, layout? })` (`name: "write_note"`, `replay: "safe"`):
  - Params: `rel_path` (string), `title` (string), `content` (string), `status?` (`"draft" | "active" | "disputed" | "evergreen"`, default `"active"`), `tags?` (string[]), `sources?` (string[]).
  - Normalizes `rel_path` (must reside under `${layout.notesDir}/` and end with `.md`).
  - Reads `previousContent` if the target file exists.
  - If `content` already starts with `---\n` / `---\r\n`, passes `content` directly to `lintVaultWrite` (so caller-supplied tampered human-notes blocks or invalid frontmatter are strictly rejected with structured error codes!).
  - Otherwise renders v0.3 frontmatter (`id`, `title`, `kind: note`, `status`, `tags`, `sources`, `updated_at`), appends default `${layout.protectedHumanNotesHeading}\n\n${HUMAN_NOTES_START}\n${HUMAN_NOTES_END}` for new notes (or preserves the existing human-notes block from `previousContent` when updating), and ensures `sources` are passed into frontmatter before linting.
  - Runs `lintVaultWrite` with `previousContent` and `layout`; on failure returns `{ isError: true, output: [{ type: "text", text: JSON.stringify(lint.errors) }] }`.
  - Atomically writes `.tmp.<uuid>` + `rename`, and updates `vault_docs` (`kind`, `status`, `content_sha256`, `version`, `frontmatter_json`) + `vault_fts` (`rel_path`, `kind`, `title`, `body`, `tags`) inside one `db.transaction`.

### `src/core/harness.ts`
- Replace `openSharedSqlite` / `SharedSqliteAdapter` with `openSharedDb` / `NodeSqliteDatabase`.
- Expose `readonly db: NodeSqliteDatabase` and `readonly vaultLayout: VaultLayoutConfig` on `VeriVaultRuntime`.
- Accept optional `readonly vaultLayout?: Partial<VaultLayoutConfig>` in `VeriVaultRuntimeOptions`.
- Install `fetch_web`, `save_source`, and `write_note` in the `verivault-research` extension.
- Update the `role` prompt section to clearly instruct:
  1. Fetch URL with `fetch_web`,
  2. Persist immutable source evidence with `save_source`,
  3. Synthesize and save the theme note with `write_note` referencing `sources` and `[[sources/...]]`,
  4. Reply with the saved relative paths.

### `scripts/demo-langfuse.ts`
- Update any references if `runtime.adapter` was used (currently it uses only `runtime.runResearchUrl`, `runtime.telemetry`, `runtime.close`). Verify TypeScript compiles cleanly.

---

## 6. Test & Fixture Requirements (TDD)

1. **`qa/storage/shared-db.spec.ts`** (replaces `sqlite-conformance.spec.ts`):
   - Runs official `registerStorageConformance({ describe, it, expect }, "openNodeSqliteDatabase + SqliteStorage (prefix: pi_)", ...)` over `openSharedDb`.
   - Verifies PRAGMAs (`journal_mode = wal`, `busy_timeout = 5000`, `foreign_keys = 1`).
   - Verifies `pi_*` prefix isolation and v0.3 business tables (`triage_seen` with `url_hash`/`etag`/`last_content_sha256`, `approvals`, `outbox_events`, `vault_docs` with `kind`/`status`, `vault_fts` with `kind`).
   - Verifies `vault_fts` MATCH queries filtered by `kind`.
   - Verifies interleaved concurrent `db.transaction()` + standalone `db.run()` FIFO serialization, rollback on error, expired handle rejection, and idempotent `close()`.
   - Full `vault-lint.ts` unit suite covering:
     - Valid `source` and valid `note` (both inline and multiline YAML arrays, with and without `human-notes` block),
     - `INVALID_PATH` (traversal, absolute, wrong dir prefix, non-`.md`),
     - `INVALID_FRONTMATTER` (missing frontmatter, missing required field, invalid status/kind),
     - `HUMAN_NOTES_TAMPERED` (single space/character change, deletion, unbalanced markers),
     - `INVALID_WIKILINK` (empty `[[]]`, unclosed `[[`, `..`),
     - `DANGLING_SOURCE_LINK` (in `frontmatter.sources` and in body `[[sources/...]]`),
     - `MISSING_SOURCE_CITATION` (non-`draft` note with empty `sources`, while `draft` note allows empty `sources`),
     - `SOURCE_OVERWRITE_FORBIDDEN` (existing `source` file),
     - Custom `vaultLayout` directories (`evidence/` and `wiki/`).
2. **`qa/e2e/week1-loop.spec.ts` & `qa/replay/fixtures/week1-research-loop.json`**:
   - Offline `MODE=replay` fixture executes 4 LLM turns + 1 HTTP GET:
     1. Turn 1 → `fetch_web("https://example.com/articles/pi-durable-notes")`
     2. Turn 2 → `save_source({ slug: "pi-durable-notes", ... })` → `sources/pi-durable-notes.md`
     3. Turn 3 → `write_note({ rel_path: "notes/pi-durable.md", status: "active", sources: ["sources/pi-durable-notes.md"], content: "... [[sources/pi-durable-notes]] ..." })`
     4. Turn 4 → final confirmation mentioning both `sources/pi-durable-notes.md` and `notes/pi-durable.md`.
   - E2E assertions:
     - `sources/pi-durable-notes.md` and `notes/pi-durable.md` both exist with v0.3 frontmatter; `notes/pi-durable.md` contains `<!-- human-notes:start -->` and `<!-- human-notes:end -->`.
     - `vault_docs` holds both rows (`kind='source'` and `kind='note'`, `version=1`).
     - `vault_fts` MATCH `'outbox'` finds both docs and filters cleanly by `kind='note'`.
     - Unified `traceId` across `pi.durable.submit`, `pi.durable.phase`, `verivault.llm.response`, and `verivault.tool.call`, zero secret/canary leakage, and transcript persistence across reopen.
     - Direct tool guards: `save_source` idempotency on identical content vs `SOURCE_OVERWRITE_FORBIDDEN` on changed content; `write_note` rejecting `HUMAN_NOTES_TAMPERED`, `DANGLING_SOURCE_LINK`, `MISSING_SOURCE_CITATION`, and path traversal.
     - `openai-responses` E2E test passes with updated tool declarations (`fetch_web`, `save_source`, `write_note`).
