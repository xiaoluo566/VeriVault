import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { redactFixtureText, type ReplayMode } from "./proxy.js";

export interface JsonRpcRequest {
  readonly jsonrpc: "2.0";
  readonly id: string | number;
  readonly method: string;
  readonly params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  readonly jsonrpc: "2.0";
  readonly id: string | number;
  readonly result?: unknown;
  readonly error?: {
    readonly code: number;
    readonly message: string;
    readonly data?: unknown;
  };
}

export interface McpTransport {
  send(request: JsonRpcRequest): Promise<JsonRpcResponse>;
}

export interface McpFixtureEntry {
  readonly fingerprint: string;
  readonly method: string;
  readonly response: Omit<JsonRpcResponse, "id">;
}

export interface McpReplayFixture {
  readonly version: 1;
  readonly entries: readonly McpFixtureEntry[];
}

export interface RecordingMcpTransportOptions {
  readonly mode?: ReplayMode;
  readonly fixturePath: string;
  readonly inner: McpTransport;
}

export interface RecordingMcpTransport extends McpTransport {
  save(): Promise<void>;
}

function sortDeep(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(sortDeep);
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    if (obj[key] !== undefined) {
      sorted[key] = sortDeep(obj[key]);
    }
  }
  return sorted;
}

export function fingerprintMcpRequest(request: Pick<JsonRpcRequest, "method" | "params">): string {
  const canonical = JSON.stringify({
    method: request.method,
    params: request.params === undefined ? null : sortDeep(request.params),
  });
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function sanitizeJsonValue(value: unknown): unknown {
  if (typeof value === "string") {
    return redactFixtureText(value);
  }
  if (Array.isArray(value)) {
    return value.map(sanitizeJsonValue);
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = sanitizeJsonValue(v);
    }
    return out;
  }
  return value;
}

/**
 * Wraps a `stdio` (or in-memory) JSON-RPC MCP transport to record/replay interactions
 * without hitting live child processes during offline `MODE=replay` CI runs.
 */
export async function createRecordingMcpTransport(
  options: RecordingMcpTransportOptions,
): Promise<RecordingMcpTransport> {
  const mode: ReplayMode =
    options.mode ?? ((process.env.MODE as ReplayMode | undefined) ?? "replay");

  if (mode === "live") {
    return {
      send: (request) => options.inner.send(request),
      async save() {},
    };
  }

  if (mode === "replay") {
    const raw = await readFile(options.fixturePath, "utf8");
    const fixture = JSON.parse(raw) as McpReplayFixture;
    const buckets = new Map<string, McpFixtureEntry[]>();
    const cursors = new Map<string, number>();

    for (const entry of fixture.entries) {
      const list = buckets.get(entry.fingerprint) ?? [];
      list.push(entry);
      buckets.set(entry.fingerprint, list);
    }

    return {
      async send(request: JsonRpcRequest): Promise<JsonRpcResponse> {
        const fp = fingerprintMcpRequest(request);
        const list = buckets.get(fp);
        if (!list || list.length === 0) {
          throw new Error(
            `[qa/replay] Missing recorded MCP response for method=${request.method} (fingerprint=${fp})`,
          );
        }
        const index = cursors.get(fp) ?? 0;
        const selected = list[Math.min(index, list.length - 1)]!;
        cursors.set(fp, index + 1);
        return {
          ...selected.response,
          id: request.id,
        };
      },
      async save() {},
    };
  }

  // mode === "record"
  const recorded: McpFixtureEntry[] = [];
  return {
    async send(request: JsonRpcRequest): Promise<JsonRpcResponse> {
      const fp = fingerprintMcpRequest(request);
      const response = await options.inner.send(request);
      const { id: _ignored, ...rest } = response;
      recorded.push({
        fingerprint: fp,
        method: request.method,
        response: sanitizeJsonValue(rest) as Omit<JsonRpcResponse, "id">,
      });
      return response;
    },
    async save() {
      await mkdir(dirname(options.fixturePath), { recursive: true });
      const fixture: McpReplayFixture = {
        version: 1,
        entries: recorded,
      };
      await writeFile(options.fixturePath, JSON.stringify(fixture, null, 2), "utf8");
    },
  };
}
