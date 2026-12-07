import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ToolExecutionApi } from "@earendil-works/pi-durable";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import { afterEach, describe, expect, it } from "vitest";
import { createVeriVaultRuntime } from "../../src/core/harness.js";
import { openSharedSqliteAdapter, applyBusinessSchema } from "../../src/storage/sqlite-adapter.js";
import { createTrustedWriteNoteTool } from "../../src/tools/trusted/write-note.js";
import { createFetchWebTool, stripHtmlToText } from "../../src/tools/untrusted/fetch-web.js";
import { createHttpReplayProxy, createVirtualClock } from "../replay/proxy.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      await rm(dir, { recursive: true, force: true });
    }
  }
});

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
    const mockApi = { taskId: 1, conversationId: 1 } as unknown as ToolExecutionApi;
    const badRes = await fetchTool.execute(
      { url: "file:///etc/passwd" },
      mockApi,
      BACKGROUND_CONTEXT,
    );
    expect("isError" in badRes && badRes.isError).toBe(true);
  });

  it("write_note rejects path traversal, absolute paths, and non-markdown files", async () => {
    const dir = await makeTempDir("verivault-note-guard-");
    const adapter = await openSharedSqliteAdapter(":memory:");
    try {
      await applyBusinessSchema(adapter);
      const writeTool = createTrustedWriteNoteTool({ vaultDir: dir, adapter });
      const mockApi = { taskId: 99, conversationId: 1 } as unknown as ToolExecutionApi;

      for (const badPath of ["../escape.md", "/abs/path.md", "notes/script.ts"]) {
        const res = await writeTool.execute(
          { rel_path: badPath, title: "Bad", content: "bad" },
          mockApi,
          BACKGROUND_CONTEXT,
        );
        expect("isError" in res && res.isError).toBe(true);
      }
    } finally {
      await adapter.close();
    }
  });
});

describe("Week 1 End-to-End Pi Durable Research Loop (MODE=replay)", () => {
  it("executes URL -> fetch_web -> write_note -> Markdown + SQLite + OTel offline and persists across reopen", async () => {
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
      apiKey: "sk-test-secret-12345",
      baseUrl: "https://api.openai.com/v1",
      modelId: "gpt-4o-mini",
      telemetryExporter: exporter,
      canaryTokens: ["CANARY_WEEK1_DO_NOT_LEAK"],
      now: clock.now,
      setTimer: clock.setTimer,
      onReport: (r) => {
        reports.push(r);
      },
    });

    try {
      const result = await runtime.runResearchUrl({
        url: "https://example.com/articles/pi-durable-notes",
        requestId: "req-week1-1",
      });

      expect(proxy.unmatchedRequests).toEqual([]);
      expect(reports).toEqual([]);

      expect(result.status).toBe("done");
      expect(result.answerText).toContain("notes/pi-durable.md");

      // Verify Markdown written on disk
      const notePath = join(vaultDir, "notes", "pi-durable.md");
      const noteText = await readFile(notePath, "utf8");
      expect(noteText).toContain("Pi Durable Architecture Notes");
      expect(noteText).toContain("outbox");

      // Verify vault_docs + vault_fts updated
      const docRow = await runtime.adapter.get<{
        rel_path: string;
        version: number;
        content_sha256: string;
      }>("SELECT rel_path, version, content_sha256 FROM vault_docs WHERE rel_path = ?", "notes/pi-durable.md");
      expect(docRow).toBeDefined();
      expect(docRow?.version).toBe(1);
      expect(docRow?.content_sha256).toMatch(/^[0-9a-f]{64}$/);

      const ftsHits = await runtime.adapter.all<{ rel_path: string }>(
        "SELECT rel_path FROM vault_fts WHERE vault_fts MATCH ?",
        "outbox",
      );
      expect(ftsHits).toEqual([{ rel_path: "notes/pi-durable.md" }]);

      // Verify OTel spans recorded without leaking secrets
      await runtime.telemetry.flush();
      const spans = exporter.getFinishedSpans();
      const spanNames = spans.map((s) => s.name);
      expect(spanNames).toContain("pi.durable.submit");
      expect(spanNames).toContain("pi.durable.phase");
      expect(spanNames).toContain("verivault.llm.response");
      expect(spanNames).toContain("verivault.tool.call");

      const serializedSpans = JSON.stringify(
        spans.map((s) => ({
          name: s.name,
          attributes: s.attributes,
          events: s.events,
        })),
      );
      expect(serializedSpans).not.toContain("sk-test-secret-12345");
      expect(serializedSpans).not.toContain("CANARY_WEEK1_DO_NOT_LEAK");

      // Close and reopen runtime on same DB to verify durable transcript persistence
      const conversationId = result.conversationId;
      await runtime.close();

      runtime = await createVeriVaultRuntime({
        dbPath,
        vaultDir,
        apiKey: "sk-test-secret-12345",
        baseUrl: "https://api.openai.com/v1",
        modelId: "gpt-4o-mini",
      });

      const reopenedEntries = await runtime.getConversationEntries(conversationId);
      expect(reopenedEntries.length).toBeGreaterThanOrEqual(4);
    } finally {
      await runtime.close();
      await proxy.stop();
    }
  });
});
