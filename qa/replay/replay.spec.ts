import { createServer } from "node:http";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  canonicalizeRequest,
  createHttpReplayProxy,
  createVirtualClock,
  fingerprintRequest,
  type HttpReplayFixture,
} from "./proxy.js";
import { createRecordingMcpTransport, type McpTransport } from "./mcp-recorder.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "verivault-replay-"));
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

describe("Canonical Request Fingerprinting", () => {
  it("produces identical SHA-256 regardless of key order and strips volatile fields", () => {
    const a = canonicalizeRequest({
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      body: {
        model: "gpt-4o-mini",
        timestamp: 1700000001,
        request_id: "req-1",
        messages: [{ role: "user", content: "hello", id: "msg-1" }],
      },
    });

    const b = canonicalizeRequest({
      method: "post",
      url: "https://api.openai.com/v1/chat/completions",
      body: {
        messages: [{ id: "msg-999", content: "hello", role: "user" }],
        request_id: "req-2",
        timestamp: 1999999999,
        model: "gpt-4o-mini",
      },
    });

    expect(a).toBe(b);
    expect(fingerprintRequest({
      method: "POST",
      url: "https://api.openai.com/v1/chat/completions",
      body: { model: "gpt-4o-mini", timestamp: 1 },
    })).toBe(
      fingerprintRequest({
        method: "POST",
        url: "https://api.openai.com/v1/chat/completions",
        body: { timestamp: 2, model: "gpt-4o-mini" },
      }),
    );
  });
});

describe("HTTP / SSE MSW Replay Proxy", () => {
  it("replays JSON, chunked SSE streams, and 429 responses offline and rejects unhandled URLs", async () => {
    const dir = await makeTempDir();
    const fixturePath = join(dir, "replay-fixture.json");

    const postBody = { model: "gpt-4o-mini", messages: [{ role: "user", content: "ping" }] };
    const fixture: HttpReplayFixture = {
      version: 1,
      entries: [
        {
          fingerprint: fingerprintRequest({
            method: "GET",
            url: "https://example.test/article",
            body: undefined,
          }),
          method: "GET",
          url: "https://example.test/article",
          status: 200,
          headers: { "content-type": "text/html; charset=utf-8" },
          bodyText: "<html><body><h1>Hello</h1></body></html>",
        },
        {
          fingerprint: fingerprintRequest({
            method: "POST",
            url: "https://api.openai.com/v1/chat/completions",
            body: postBody,
          }),
          method: "POST",
          url: "https://api.openai.com/v1/chat/completions",
          status: 200,
          headers: { "content-type": "text/event-stream; charset=utf-8" },
          sseChunks: [
            'data: {"id":"1","choices":[{"delta":{"content":"hel"}}]}\n\n',
            'data: {"id":"1","choices":[{"delta":{"content":"lo"}}]}\n\n',
            "data: [DONE]\n\n",
          ],
        },
        {
          fingerprint: fingerprintRequest({
            method: "POST",
            url: "https://api.openai.com/v1/rate-limited",
            body: { ping: true },
          }),
          method: "POST",
          url: "https://api.openai.com/v1/rate-limited",
          status: 429,
          headers: { "content-type": "application/json", "retry-after": "1" },
          bodyText: JSON.stringify({ error: { message: "rate limited" } }),
        },
      ],
    };

    await writeFile(fixturePath, JSON.stringify(fixture, null, 2), "utf8");

    const proxy = await createHttpReplayProxy({ mode: "replay", fixturePath });
    try {
      const htmlRes = await fetch("https://example.test/article");
      expect(htmlRes.status).toBe(200);
      expect(await htmlRes.text()).toContain("<h1>Hello</h1>");

      const sseRes = await fetch("https://api.openai.com/v1/chat/completions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(postBody),
      });
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const sseText = await sseRes.text();
      expect(sseText).toBe(
        'data: {"id":"1","choices":[{"delta":{"content":"hel"}}]}\n\n' +
          'data: {"id":"1","choices":[{"delta":{"content":"lo"}}]}\n\n' +
          "data: [DONE]\n\n",
      );

      const errRes = await fetch("https://api.openai.com/v1/rate-limited", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ping: true }),
      });
      expect(errRes.status).toBe(429);

      await expect(fetch("https://unregistered.invalid/nope")).rejects.toThrow();
    } finally {
      await proxy.stop();
    }
  });

  it("records JSON and SSE responses against a local server and redacts secrets before saving", async () => {
    const dir = await makeTempDir();
    const fixturePath = join(dir, "recorded.json");

    const server = createServer((req, res) => {
      if (req.url === "/sse") {
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write('data: {"chunk":1}\n\n');
        res.write("data: [DONE]\n\n");
        res.end();
        return;
      }
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, echoedSecret: "sk-super-secret-value-999" }));
    });

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected server address");
    }
    const baseUrl = `http://127.0.0.1:${address.port}`;

    const proxy = await createHttpReplayProxy({ mode: "record", fixturePath });
    try {
      const jsonRes = await fetch(`${baseUrl}/json`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: "Bearer secret-bearer-token-123",
        },
        body: JSON.stringify({ prompt: "test", token: "sk-inline-secret-abc123" }),
      });
      expect(jsonRes.status).toBe(200);
      await jsonRes.text();

      const sseRes = await fetch(`${baseUrl}/sse`);
      expect(sseRes.status).toBe(200);
      await sseRes.text();
    } finally {
      await proxy.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }

    const raw = await readFile(fixturePath, "utf8");
    expect(raw).not.toContain("secret-bearer-token-123");
    expect(raw).not.toContain("sk-super-secret-value-999");

    const parsed = JSON.parse(raw) as HttpReplayFixture;
    expect(parsed.entries).toHaveLength(2);
    expect(parsed.entries[1]?.sseChunks).toBeDefined();
  });

  it("allows passthroughHosts to bypass MSW replay interception", async () => {
    const dir = await makeTempDir();
    const fixturePath = join(dir, "empty-fixture.json");
    await writeFile(fixturePath, JSON.stringify({ version: 1, entries: [] }), "utf8");

    const server = createServer((_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("bypassed-ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      throw new Error("Unexpected server address");
    }

    const proxy = await createHttpReplayProxy({
      mode: "replay",
      fixturePath,
      passthroughHosts: ["127.0.0.1"],
    });
    try {
      const res = await fetch(`http://127.0.0.1:${address.port}/health`);
      expect(res.status).toBe(200);
      expect(await res.text()).toBe("bypassed-ok");
      expect(proxy.unmatchedRequests).toEqual([]);
    } finally {
      await proxy.stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("Virtual Clock & stdio MCP Recorder", () => {
  it("advances virtual clock deterministically and fires scheduled timers in order", () => {
    const clock = createVirtualClock(1_000_000);
    const fired: string[] = [];

    clock.setTimer(() => fired.push("t200"), 200);
    const cancel100 = clock.setTimer(() => fired.push("t100"), 100);
    clock.setTimer(() => fired.push("t50"), 50);

    cancel100();
    clock.advanceBy(49);
    expect(fired).toEqual([]);
    expect(clock.now()).toBe(1_000_049);

    clock.advanceBy(1);
    expect(fired).toEqual(["t50"]);

    clock.advanceBy(150);
    expect(fired).toEqual(["t50", "t200"]);
    expect(clock.now()).toBe(1_000_200);
  });

  it("records stdio MCP JSON-RPC calls and replays offline without invoking inner transport", async () => {
    const dir = await makeTempDir();
    const fixturePath = join(dir, "mcp-fixture.json");

    const innerSend = vi.fn<McpTransport["send"]>(async (req) => ({
      jsonrpc: "2.0",
      id: req.id,
      result: { content: [{ type: "text", text: `fetched:${String(req.params?.url ?? "")}` }] },
    }));
    const innerTransport: McpTransport = { send: innerSend };

    const recorder = await createRecordingMcpTransport({
      mode: "record",
      fixturePath,
      inner: innerTransport,
    });

    const recordedRes = await recorder.send({
      jsonrpc: "2.0",
      id: "rpc-1",
      method: "tools/call",
      params: { name: "read_rss", url: "https://example.com/feed.xml" },
    });
    expect(recordedRes.result).toBeDefined();
    await recorder.save();
    expect(innerSend).toHaveBeenCalledTimes(1);

    const failTransport: McpTransport = {
      send: vi.fn(async () => {
        throw new Error("Inner transport must NOT be called in replay mode");
      }),
    };
    const replayer = await createRecordingMcpTransport({
      mode: "replay",
      fixturePath,
      inner: failTransport,
    });

    const replayedRes = await replayer.send({
      jsonrpc: "2.0",
      id: "different-rpc-id-999",
      method: "tools/call",
      params: { url: "https://example.com/feed.xml", name: "read_rss" },
    });
    expect(replayedRes.id).toBe("different-rpc-id-999");
    expect(replayedRes.result).toEqual(recordedRes.result);

    await expect(
      replayer.send({
        jsonrpc: "2.0",
        id: "rpc-missing",
        method: "tools/call",
        params: { name: "unknown" },
      }),
    ).rejects.toThrow(/missing.*mcp/i);
  });
});
