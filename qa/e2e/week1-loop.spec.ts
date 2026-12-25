import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { http, HttpResponse } from "msw";
import { setupServer } from "msw/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createVeriVaultRuntime, parseOpenAIApiFormat } from "../../src/core/harness.js";
import { openSharedDb } from "../../src/storage/db.js";
import { parseFrontmatter, VaultFrontmatterSchema } from "../../src/storage/vault-lint.js";
import { createSaveSourceTool, createTrustedWriteNoteTool } from "../../src/tools/trusted/write-note.js";
import { createFetchWebTool, stripHtmlToText } from "../../src/tools/untrusted/fetch-web.js";
import { createHttpReplayProxy, createVirtualClock } from "../replay/proxy.js";

const mockApi = { taskId: 99, conversationId: 1, now: () => 1_765_000_000_000 } as unknown as ToolExecutionApi;
const url = "https://example.com/articles/pi-durable-notes";
const sourcePath = "sources/pi-durable-notes.md";
const notePath = "notes/pi-durable.md";
const sha256 = (content: string) => createHash("sha256").update(content).digest("hex");

function expectRejected(result: unknown, code: string) {
  expect(result).toMatchObject({
    isError: true,
    output: [{ type: "text", text: expect.stringContaining(code) }],
  });
}

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

beforeEach(() => {
  vi.stubEnv("VAULT_SOURCES_DIR", undefined);
  vi.stubEnv("VAULT_NOTES_DIR", undefined);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

function buildResponsesSse(events: readonly Record<string, unknown>[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(`event: ${String(evt.type)}\ndata: ${JSON.stringify(evt)}\n\n`));
      }
      controller.close();
    },
  });
  return new HttpResponse(stream, {
    status: 200,
    headers: { "content-type": "text/event-stream; charset=utf-8" },
  });
}

describe("Week 1 Tools Unit & Boundary Contracts", () => {
  it("fetch_web strips script/style/HTML tags and rejects invalid protocols", async () => {
    const cleaned = stripHtmlToText(
      "<html><head><style>body{color:red}</style><script>alert(1)</script></head>" +
        "<body><!-- hidden --><h1>Pi Durable</h1><p>SQLite WAL mode.</p></body></html>",
      200,
    );
    expect(cleaned).toContain("Pi Durable");
    expect(cleaned).toContain("SQLite WAL mode.");
    expect(cleaned).not.toContain("alert(1)");
    expect(cleaned).not.toContain("color:red");
    expect(cleaned).not.toContain("hidden");

    const fetchTool = createFetchWebTool({ maxChars: 120 });
    const badRes = await fetchTool.execute(
      { url: "file:///etc/passwd" },
      mockApi,
      BACKGROUND_CONTEXT,
    );
    expect("isError" in badRes && badRes.isError).toBe(true);
  });

  it("fetch_web returns validators and the SHA-256 of cleaned text", async () => {
    const headers = { etag: '"v1"', "last-modified": "Wed, 03 Dec 2025 12:00:00 GMT" };
    const server = setupServer(http.get(url, () => HttpResponse.html("<p>A &amp; B</p>", { headers })));
    server.listen({ onUnhandledRequest: "error" });
    try {
      const result = await createFetchWebTool().execute({ url }, mockApi, BACKGROUND_CONTEXT);
      expect(result).toMatchObject({
        output: [{ type: "text", text: "A & B" }],
        details: { etag: headers.etag, lastModified: headers["last-modified"], contentSha256: sha256("A & B") },
      });
    } finally {
      server.close();
    }
  });

  it("save_source normalizes slugs and only permits identical replays", async () => {
    const vaultDir = await makeTempDir("verivault-source-");
    const shared = await openSharedDb(":memory:");
    try {
      const tool = createSaveSourceTool({ vaultDir, db: shared.db });
      const args = { slug: "pi-durable-notes", title: "Pi", source_url: url, content: "Original" };
      const save = (overrides: Partial<typeof args>) =>
        tool.execute({ ...args, ...overrides }, mockApi, BACKGROUND_CONTEXT);
      for (const slug of ["../escape", "nested/doc", "nested\\doc", ".."]) {
        expectRejected(await save({ slug }), "INVALID_PATH");
      }
      await save({});
      const path = join(vaultDir, sourcePath);
      const original = await readFile(path, "utf8");
      expect(parseFrontmatter(original)?.data).toMatchObject({ content_sha256: sha256(args.content) });
      expect(await save({ slug: "pi-durable-notes.md" })).toMatchObject({ details: { already_exists: true } });
      expectRejected(await save({ content: "Changed" }), "SOURCE_OVERWRITE_FORBIDDEN");
      expect(await readFile(path, "utf8")).toBe(original);
      expect(await shared.db.all("SELECT version FROM vault_docs")).toEqual([{ version: 1 }]);
    } finally {
      await shared.close();
    }
  });

  it("write_note rejects unsafe paths, invalid frontmatter, and missing citations", async () => {
    const vaultDir = await makeTempDir("verivault-guard-");
    const shared = await openSharedDb(":memory:");
    try {
      const tool = createTrustedWriteNoteTool({ vaultDir, db: shared.db });
      const write = (rel_path: string, content = "bad", sources: string[] = []) =>
        tool.execute({ rel_path, title: "Bad", content, sources }, mockApi, BACKGROUND_CONTEXT);
      for (const path of ["../escape.md", "/abs/path.md", "notes/script.ts", "sources/doc.md"]) {
        expectRejected(await write(path), "INVALID_PATH");
      }
      expectRejected(await write(notePath, "---\r\ntitle: Bad\r\n---\r\nBad"), "INVALID_FRONTMATTER");
      expectRejected(await write(notePath, "Bad", [sourcePath]), "DANGLING_SOURCE_LINK");
      expectRejected(await write(notePath), "MISSING_SOURCE_CITATION");
      expect(await shared.db.all("SELECT rel_path FROM vault_docs")).toEqual([]);
    } finally {
      await shared.close();
    }
  });

  it("write_note preserves manual bytes on edits and rejects tampered full documents", async () => {
    const vaultDir = await makeTempDir("verivault-edit-");
    const shared = await openSharedDb(":memory:");
    try {
      const layout = { notesDir: "wiki", protectedHumanNotesHeading: "## Personal" };
      const tool = createTrustedWriteNoteTool({ vaultDir, db: shared.db, layout });
      const rel_path = "wiki/draft.md";
      const write = (content: string) =>
        tool.execute({ rel_path, title: "Pi", content, status: "draft" }, mockApi, BACKGROUND_CONTEXT);
      await write("First");
      const path = join(vaultDir, rel_path);
      const initial = await readFile(path, "utf8");
      expect(initial).toContain("## Personal");
      const manual = "<!-- human-notes:start -->\r\n  Mine  \r\n<!-- human-notes:end -->";
      const edited = initial.replace(/<!-- human-notes:start -->[\s\S]*?<!-- human-notes:end -->/, manual);
      await writeFile(path, edited);
      await write("Second");
      const updated = await readFile(path, "utf8");
      expect(updated).toContain("Second");
      expect(updated).toContain(manual);
      expectRejected(await write(updated.replace("Mine ", "Mine")), "HUMAN_NOTES_TAMPERED");
      expect(await readFile(path, "utf8")).toBe(updated);
      expect(await shared.db.all("SELECT version FROM vault_docs")).toEqual([{ version: 2 }]);
      expect(await shared.db.all("SELECT rel_path FROM vault_fts")).toEqual([{ rel_path }]);

      // Lossy UTF-8 decoding would turn the original byte into a replacement character.
      const [before, after] = updated.split("Mine");
      const damaged = Buffer.concat([Buffer.from(before!), Buffer.of(0xff), Buffer.from(after!)]);
      await writeFile(path, damaged);
      expectRejected(await write("Third"), "HUMAN_NOTES_TAMPERED");
      expect(await readFile(path)).toEqual(damaged);
      expect(await shared.db.all("SELECT version FROM vault_docs")).toEqual([{ version: 2 }]);
    } finally {
      await shared.close();
    }
  });

  it("parses supported OpenAI API format names deterministically", () => {
    expect(parseOpenAIApiFormat(undefined)).toBe("openai-completions");
    expect(parseOpenAIApiFormat("completions")).toBe("openai-completions");
    expect(parseOpenAIApiFormat("openai-completions")).toBe("openai-completions");
    expect(parseOpenAIApiFormat("responses")).toBe("openai-responses");
    expect(parseOpenAIApiFormat("openai-responses")).toBe("openai-responses");
  });
});

describe("Week 1 End-to-End Pi Durable Research Loop (MODE=replay)", () => {
  it("executes URL -> fetch_web -> save_source -> write_note -> Markdown + SQLite + unified OTel trace offline and persists across reopen", async () => {
    const workDir = await makeTempDir("verivault-week1-e2e-");
    const dbPath = join(workDir, "verivault.sqlite");
    const vaultDir = join(workDir, "vault");
    const fixturePath = resolve("qa/replay/fixtures/week1-research-loop.json");

    const proxy = await createHttpReplayProxy({ mode: "replay", fixturePath });
    const exporter = new InMemorySpanExporter();
    const clock = createVirtualClock(1_765_000_000_000);
    const reports: unknown[] = [];

    let runtime = await createVeriVaultRuntime({
      dbPath,
      vaultDir,
      apiFormat: "openai-completions",
      apiKey: "sk-test-secret-12345",
      baseUrl: "https://api.openai.com/v1",
      modelId: "gpt-4o-mini",
      telemetryExporter: exporter,
      enableEnvLangfuse: false,
      // Use a phrase in the mocked article to exercise redaction on actual tool output.
      canaryTokens: ["SQLite WAL checkpoints"],
      now: clock.now,
      setTimer: clock.setTimer,
      onReport: (r) => {
        reports.push(r);
      },
    });

    try {
      const result = await runtime.runResearchUrl({
        url,
        requestId: "req-week1-1",
      });

      expect(proxy.unmatchedRequests).toEqual([]);
      expect(reports).toEqual([]);

      expect(result.status).toBe("done");
      expect(result.answerText).toContain(notePath);
      expect(result.answerText).toContain(sourcePath);
      expect(proxy.entries.map((entry) => entry.method)).toEqual(["POST", "GET", "POST", "POST", "POST"]);
      expect(runtime.vaultLayout).toMatchObject({ notesDir: "notes", sourcesDir: "sources" });

      const note = await readFile(join(vaultDir, notePath), "utf8");
      const source = await readFile(join(vaultDir, sourcePath), "utf8");
      const parse = (markdown: string) => VaultFrontmatterSchema.parse(parseFrontmatter(markdown)?.data);
      expect(parse(source)).toMatchObject({ kind: "source", status: "active", source_url: url });
      expect(parse(note)).toMatchObject({
        kind: "note", status: "active", sources: [sourcePath], title: "Pi Durable Architecture Notes",
      });
      expect(source).toContain("outbox");
      expect(note).toContain("outbox");
      expect(note).toContain("[[sources/pi-durable-notes]]");
      expect(note).toContain("<!-- human-notes:start -->");
      expect(note).toContain("<!-- human-notes:end -->");

      const docsSql = "SELECT rel_path, kind, status, version, content_sha256 FROM vault_docs ORDER BY rel_path";
      const docs = await runtime.db.all(docsSql);
      expect(docs).toEqual([
        { rel_path: notePath, kind: "note", status: "active", version: 1, content_sha256: sha256(note) },
        { rel_path: sourcePath, kind: "source", status: "active", version: 1, content_sha256: sha256(source) },
      ]);
      const search = "SELECT rel_path FROM vault_fts WHERE vault_fts MATCH ?";
      expect(await runtime.db.all(search + " ORDER BY rel_path", "outbox")).toEqual([
        { rel_path: notePath }, { rel_path: sourcePath },
      ]);
      expect(await runtime.db.all(search + " AND kind = ?", "outbox", "note")).toEqual([{ rel_path: notePath }]);

      // Verify OTel spans share ONE unified traceId without leaking secrets
      await runtime.telemetry.flush();
      const spans = exporter.getFinishedSpans();
      const spanNames = spans.map((s) => s.name);
      expect(spanNames).toContain("pi.durable.submit");
      expect(spanNames).toContain("pi.durable.phase");
      expect(spanNames.filter((name) => name === "verivault.llm.response")).toHaveLength(4);
      const tools = spans.filter((s) => s.name === "verivault.tool.call");
      expect(tools.map((s) => s.attributes["verivault.tool.name"])).toEqual(["fetch_web", "save_source", "write_note"]);
      expect(tools.every((s) => s.attributes["verivault.tool.is_error"] === false)).toBe(true);

      const traceIds = new Set(
        spans
          .filter((s) =>
            ["pi.durable.submit", "pi.durable.phase", "verivault.llm.response", "verivault.tool.call"].includes(
              s.name,
            ),
          )
          .map((s) => s.spanContext().traceId),
      );
      expect(traceIds.size).toBe(1);

      const serializedSpans = JSON.stringify(
        spans.map((s) => ({
          name: s.name,
          attributes: s.attributes,
          events: s.events,
        })),
      );
      expect(serializedSpans).not.toContain("sk-test-secret-12345");
      expect(serializedSpans).not.toContain("SQLite WAL checkpoints");
      expect(tools[0]?.attributes["verivault.tool.output_preview"]).toContain("[REDACTED]");

      // Close and reopen runtime on same DB to verify durable transcript persistence
      const conversationId = result.conversationId;
      const transcript = await runtime.getConversationEntries(conversationId);
      await runtime.close();

      runtime = await createVeriVaultRuntime({
        dbPath,
        vaultDir,
        apiKey: "sk-test-secret-12345",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-4o-mini",
        enableEnvLangfuse: false,
      });

      const reopenedEntries = await runtime.getConversationEntries(conversationId);
      expect(reopenedEntries.length).toBeGreaterThanOrEqual(8);
      expect(reopenedEntries).toEqual(transcript);
      expect(await runtime.db.all(docsSql)).toEqual(docs);
    } finally {
      await runtime.close();
      await proxy.stop();
    }
  });

  it("supports openai-responses API format end-to-end with tool calls and unified OTel trace", async () => {
    const workDir = await makeTempDir("verivault-responses-e2e-");
    const dbPath = join(workDir, "verivault.sqlite");
    const vaultDir = join(workDir, "vault");
    const exporter = new InMemorySpanExporter();
    const clock = createVirtualClock(1_765_000_000_000);
    let turn = 0;
    const requests: { tools: { name: string }[] }[] = [];

    const server = setupServer(
      http.get("https://example.com/articles/responses-api", () =>
        new HttpResponse("<html><body><h1>Responses API</h1><p>Unified OTel trace.</p></body></html>", {
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
        }),
      ),
      http.post("https://api.openai.com/v1/responses", async ({ request }) => {
        requests.push(await request.json() as { tools: { name: string }[] });
        turn += 1;
        if (turn === 1) {
          const args = JSON.stringify({ url: "https://example.com/articles/responses-api" });
          return buildResponsesSse([
            {
              type: "response.created",
              response: { id: "resp_1", status: "in_progress", output: [] },
            },
            {
              type: "response.output_item.added",
              output_index: 0,
              item: {
                id: "fc_1",
                type: "function_call",
                call_id: "call_resp_fetch_1",
                name: "fetch_web",
                arguments: "",
                status: "in_progress",
              },
            },
            {
              type: "response.function_call_arguments.delta",
              item_id: "fc_1",
              output_index: 0,
              delta: args,
            },
            {
              type: "response.output_item.done",
              output_index: 0,
              item: {
                id: "fc_1",
                type: "function_call",
                call_id: "call_resp_fetch_1",
                name: "fetch_web",
                arguments: args,
                status: "completed",
              },
            },
            {
              type: "response.completed",
              response: {
                id: "resp_1",
                status: "completed",
                usage: {
                  input_tokens: 90,
                  output_tokens: 20,
                  total_tokens: 110,
                  input_tokens_details: { cached_tokens: 0 },
                },
              },
            },
          ]);
        }

        const text = "Responses API summary complete: fetched Unified OTel trace.";
        return buildResponsesSse([
          {
            type: "response.created",
            response: { id: "resp_2", status: "in_progress", output: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              status: "in_progress",
              content: [],
            },
          },
          {
            type: "response.content_part.added",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            part: { type: "output_text", text: "" },
          },
          {
            type: "response.output_text.delta",
            item_id: "msg_1",
            output_index: 0,
            content_index: 0,
            delta: text,
          },
          {
            type: "response.output_item.done",
            output_index: 0,
            item: {
              id: "msg_1",
              type: "message",
              role: "assistant",
              status: "completed",
              content: [{ type: "output_text", text }],
            },
          },
          {
            type: "response.completed",
            response: {
              id: "resp_2",
              status: "completed",
              usage: {
                input_tokens: 140,
                output_tokens: 15,
                total_tokens: 155,
                input_tokens_details: { cached_tokens: 64 },
              },
            },
          },
        ]);
      }),
    );

    server.listen({ onUnhandledRequest: "error" });
    const runtime = await createVeriVaultRuntime({
      dbPath,
      vaultDir,
      apiFormat: "openai-responses",
      vaultLayout: { sourcesDir: "evidence", notesDir: "wiki" },
      apiKey: "sk-resp-secret-12345",
      baseUrl: "https://api.openai.com/v1",
      modelId: "gpt-4o-mini",
      telemetryExporter: exporter,
      enableEnvLangfuse: false,
      now: clock.now,
      setTimer: clock.setTimer,
    });

    try {
      const result = await runtime.runResearchUrl({
        url: "https://example.com/articles/responses-api",
        requestId: "req-resp-1",
      });

      expect(result.status).toBe("done");
      expect(result.answerText).toContain("Responses API summary complete");
      expect(turn).toBe(2);
      expect(JSON.stringify(requests[0])).toContain("evidence/");
      expect(JSON.stringify(requests[0])).toContain("wiki/");
      for (const request of requests) {
        expect(request.tools.map((tool) => tool.name).sort()).toEqual(["fetch_web", "save_source", "write_note"]);
      }

      await runtime.telemetry.flush();
      const spans = exporter.getFinishedSpans();
      const llmSpans = spans.filter((s) => s.name === "verivault.llm.response");
      expect(llmSpans).toHaveLength(2);
      expect(llmSpans[0]?.attributes["langfuse.observation.type"]).toBe("generation");
      expect(llmSpans[1]?.attributes["verivault.usage.cache_read_tokens"]).toBe(64);

      const traceIds = new Set(spans.map((s) => s.spanContext().traceId));
      expect(traceIds.size).toBe(1);
    } finally {
      await runtime.close();
      server.close();
    }
  });
});
