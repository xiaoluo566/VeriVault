# Week 1 Technical Specification (SDD Baseline)

> Derived from `docs/DESIGN.md` (v0.2) — **阶段一（第 1 周）：共享存储契约 + 全链路回放地基**

---

## 1. Module 1: `SharedSqliteAdapter` & `schema.sql`

### Files
- `src/storage/schema.sql`
- `src/storage/sqlite-adapter.ts`

### Contracts & Invariants
1. **Single-connection serialized FIFO queue**:
   - Opens one `node:sqlite` `DatabaseSync` instance (supporting file paths and `:memory:`).
   - Configures PRAGMAs on `read-write` open:
     - `PRAGMA journal_mode = WAL;`
     - `PRAGMA synchronous = NORMAL;`
     - `PRAGMA busy_timeout = 5000;`
     - `PRAGMA foreign_keys = ON;`
   - Implements `@earendil-works/chord/sqlite` `SqliteDatabase` (`exec`, `run`, `runCounted`, `get`, `all`, `transaction`, `close`).
   - All operations run through a strict FIFO `SerialOperationQueue`. Concurrent `transaction()` and top-level SQL operations never interleave on the connection.
2. **Scoped Transaction Handle**:
   - `transaction(cb)` acquires `BEGIN IMMEDIATE` (`read-write`) or `BEGIN` (`read-only`).
   - Passes a scoped `SqliteExecutor` whose `active` flag is cleared immediately after `cb` resolves or rejects; calling any method on an expired handle throws.
   - On error inside `cb`, runs `ROLLBACK` and rethrows the original error; if `ROLLBACK` itself throws, throws an `AggregateError([originalError, rollbackError])`.
3. **Prepared Statement LRU Cache**:
   - Caches `StatementSync` instances keyed by SQL string up to `256` entries to avoid unbounded memory growth.
4. **Pi Table Namespace + Business Schema**:
   - `applyBusinessSchema(adapter)` executes `src/storage/schema.sql` (`triage_seen`, `approvals`, `outbox_events`, `vault_docs`, `vault_fts`).
   - `openSharedSqlite(dbPath, options)` opens `SharedSqliteAdapter`, applies `schema.sql`, and opens `SqliteStorage.open(adapter, { prefix: "pi_" })`.
   - `close()` is idempotent and checkpoints WAL (`PRAGMA wal_checkpoint(TRUNCATE)`) before closing `DatabaseSync`.

### Verification (`qa/storage/sqlite-conformance.spec.ts`)
- Official `@earendil-works/pi-durable/testing` `registerStorageConformance` suite passes 100%.
- PRAGMAs verified (`busy_timeout = 5000`, `foreign_keys = 1`, `journal_mode = wal` on file DB).
- `pi_*` prefix isolation + business tables (`triage_seen`, `approvals`, `outbox_events`, `vault_docs`, `vault_fts`) verified.
- `vault_fts` FTS5 full-text insert and `MATCH` query verified.
- Concurrent `transaction()` + `run()` FIFO ordering verified.
- Transaction rollback, expired handle rejection, and idempotent `close()` verified.

---

## 2. Module 2: Deterministic Replay Engine (`qa/replay/`)

### Files
- `qa/replay/proxy.ts`
- `qa/replay/mcp-recorder.ts`

### Contracts & Invariants
1. **Canonical Request Fingerprinting**:
   - `canonicalizeRequest({ method, url, body })` strips volatile fields (`timestamp`, `created_at`, `request_id`, `x-request-id`, `id`, `date`) recursively and sorts object keys deterministically.
   - `fingerprintRequest` hashes the canonical JSON with SHA-256.
2. **MSW HTTP/SSE Dual-Mode Proxy (`proxy.ts`)**:
   - Supports `mode: "replay" | "record" | "live"`.
   - In `"replay"` mode: intercepts all HTTP requests via MSW `setupServer(...handlers)` with `onUnhandledRequest: "error"`. Supports JSON/HTML responses, chunked `text/event-stream` SSE streams, and error status codes (e.g. `429`).
   - In `"record"` mode: uses `bypass` to execute the real request, records status, headers, body / SSE chunks, and canonical fingerprint, redacts secrets (`Authorization`, `x-api-key`, `sk-...`, `pk-lf-...`, `sk-lf-...`, `gho_...`), and saves the fixture JSON on `stop()`.
3. **Virtual Clock (`createVirtualClock`)**:
   - Deterministic `now()` and Pi Durable-compatible `setTimer(ms, fn)` with `advanceBy(ms)`.
4. **`stdio` MCP Transport Recorder (`mcp-recorder.ts`)**:
   - Wraps any JSON-RPC `McpTransport` (`send(request) -> Promise<response>`).
   - Strips volatile JSON-RPC `id` when fingerprinting `(method, params)`.
   - In `"record"` mode: delegates to inner transport, records interactions, saves fixture on `save()`.
   - In `"replay"` mode: never invokes inner transport; replays recorded response in sequence or throws if missing.

---

## 3. Module 3: OTel + Hook Redaction Bridge (`src/telemetry/otel-langfuse.ts`)

### Files
- `src/telemetry/otel-langfuse.ts`

### Contracts & Invariants
1. **Secret & Canary Redaction**:
   - `redactSensitiveText(text, extraPatterns?)` masks `Bearer <token>`, `sk-...`, `pk-lf-...`, `sk-lf-...`, `gho_...`, and any registered `canaryTokens` with `[REDACTED]`, and truncates long strings cleanly.
2. **OTel Adapter (`TelemetryContext`)**:
   - `buildLangfuseOtlpConfig({ publicKey, secretKey, baseUrl })` constructs `${baseUrl}/api/public/otel/v1/traces` and Basic auth header.
   - `createOtelLangfuseTelemetry(options)` creates an OTel `BasicTracerProvider` (accepting a custom `SpanExporter` such as `InMemorySpanExporter` for offline tests or `OTLPTraceExporter` when Langfuse keys are configured) and returns `{ telemetry: TelemetryContext, tracerProvider, flush, shutdown }`.
   - `startSpan(options, cb)` preserves parent-child OTel span context across nested calls, records attributes/events/errors, and propagates `status`.
3. **Hook Bridge Extension (`createTelemetryBridgeExtension`)**:
   - Hooks `GenerationTask.afterResponse` to record redacted assistant summary, stopReason, and `usage` / cache hit tokens.
   - Hooks `ToolTask.afterTool` to record redacted tool output summary and `isError` / duration metadata.

---

## 4. Module 4: Minimal Pi Durable Research Loop

### Files
- `src/tools/untrusted/fetch-web.ts`
- `src/tools/trusted/write-note.ts`
- `src/core/harness.ts`

### Contracts & Invariants
1. **`fetch_web` Tool**:
   - Fetches HTTP/HTTPS URL, strips `<script>`, `<style>`, and HTML tags into clean plain text, truncates to `maxChars` (default `12_000`), and returns bounded text + `structuredOutput`.
2. **`write_note` Tool**:
   - Rejects path traversal (`..`, absolute paths, non-`.md` extensions) cleanly with `isError: true`.
   - Writes atomically via temp file + `rename` inside `vaultDir`.
   - Updates `vault_docs` (with `content_sha256`, `version`, `updated_by_task`) and `vault_fts` inside a single `adapter.transaction(...)`.
3. **Durable Harness Runtime (`createVeriVaultRuntime`)**:
   - Opens `SharedSqlite` (`prefix: "pi_"`), registers `fetch_web`, `write_note`, and `createTelemetryBridgeExtension`, opens `Harness` with `TelemetryContext` and `Models`.
   - `runResearchUrl({ url, requestId })` submits a research prompt using deterministic `requestId`, awaits settlement, and returns `{ conversationId, submissionId, status, answerText }`.
   - Closing and reopening on the same SQLite path preserves durable conversation history and transcript entries.
