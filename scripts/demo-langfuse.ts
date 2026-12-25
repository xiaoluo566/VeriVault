import { existsSync } from "node:fs";
import { readdir, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { createVeriVaultRuntime, parseOpenAIApiFormat } from "../src/core/harness.js";
import { resolveLangfuseConfigFromEnv } from "../src/telemetry/otel-langfuse.js";

if (existsSync(".env")) {
  process.loadEnvFile(".env");
}

function readCliUrl(): string | undefined {
  const idx = process.argv.indexOf("--url");
  if (idx !== -1 && process.argv[idx + 1]) {
    return process.argv[idx + 1];
  }
  return undefined;
}

async function listMarkdownFiles(dir: string, base = dir): Promise<string[]> {
  if (!existsSync(dir)) {
    return [];
  }
  const entries = await readdir(dir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listMarkdownFiles(full, base)));
    } else if (entry.name.endsWith(".md")) {
      results.push(full.slice(base.length + 1).replace(/\\/g, "/"));
    }
  }
  return results;
}

const langfuse = resolveLangfuseConfigFromEnv();
const apiFormat = parseOpenAIApiFormat(process.env.OPENAI_API_FORMAT ?? "openai-responses");
const baseUrl = (process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(/\/+$/, "");
const modelId = process.env.VERIVAULT_MODEL_ID ?? "gpt-4o-mini";

const demoDir = resolve(".tmp-test/langfuse-demo");
const dbPath = join(demoDir, "verivault.sqlite");
const vaultDir = join(demoDir, "vault");
await rm(demoDir, { recursive: true, force: true });

let localServer: ReturnType<typeof createServer> | undefined;
let targetUrl = readCliUrl();

if (!targetUrl) {
  localServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(`<!doctype html>
<html>
  <head><title>VeriVault Architecture Brief</title></head>
  <body>
    <h1>VeriVault Architecture Brief</h1>
    <p>VeriVault is a local-first durable async research agent built on Pi Durable 1.8.0 and Node.js SQLite WAL.</p>
    <ul>
      <li>NodeSqliteDatabase serializes Pi Durable (pi_*) and business operations on one connection.</li>
      <li>Immutable source evidence supports evolving notes with citations and protected human annotations.</li>
      <li>Transactional Outbox with idempotency keys prevents duplicate webhooks after SIGKILL recovery.</li>
      <li>Clean-Room sub-conversations use createConversation with zero history and empty tools to block prompt injection.</li>
      <li>OpenTelemetry exports unified W3C traceparent spans with secret redaction to Langfuse Cloud.</li>
    </ul>
  </body>
</html>`);
  });
  await new Promise<void>((resolveListen) => localServer!.listen(0, "127.0.0.1", resolveListen));
  const address = localServer.address();
  if (!address || typeof address === "string") {
    throw new Error("Failed to bind local demo article server");
  }
  targetUrl = `http://127.0.0.1:${address.port}/articles/verivault-brief`;
}

console.log("Demo config:", {
  apiFormat,
  baseUrl,
  modelId,
  langfuseEnabled: Boolean(langfuse),
  langfuseBaseUrl: langfuse?.baseUrl,
  targetUrl,
});

const reports: unknown[] = [];
const runtime = await createVeriVaultRuntime({
  dbPath,
  vaultDir,
  apiFormat,
  baseUrl,
  modelId,
  apiKey: process.env.OPENAI_API_KEY,
  langfuse,
  canaryTokens: ["CANARY_DEMO_DO_NOT_LEAK"],
  onReport: (report) => {
    reports.push({
      kind: report.kind,
      message: report.error instanceof Error ? report.error.message : String(report.error),
    });
  },
});

try {
  const result = await runtime.runResearchUrl({
    url: targetUrl,
    topic: "VeriVault Architecture Brief",
    requestId: `demo-langfuse-${Date.now()}`,
  });

  await runtime.telemetry.flush();
  const savedNotes = await listMarkdownFiles(vaultDir);

  console.log("Demo result:", {
    status: result.status,
    traceId: result.traceId,
    answerText: result.answerText,
    savedNotes,
    reports,
  });

  if (langfuse && result.traceId) {
    console.log(
      `Langfuse Cloud: open ${langfuse.baseUrl} -> Tracing -> Traces -> search traceId: ${result.traceId}`,
    );
  }
} finally {
  await runtime.close();
  if (localServer) {
    await new Promise<void>((resolveClose) => localServer!.close(() => resolveClose()));
  }
}
