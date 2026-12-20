import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { SetTimer } from "@earendil-works/pi-durable";
import { bypass, http, HttpResponse, passthrough } from "msw";
import { setupServer } from "msw/node";

export type ReplayMode = "replay" | "record" | "live";

const VOLATILE_FIELDS = new Set([
  "timestamp",
  "created_at",
  "request_id",
  "x-request-id",
  "id",
  "date",
  "prompt_cache_key",
  "session_id",
]);

const SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._\-/+=]+/gi,
  /\bsk-[A-Za-z0-9_\-]{8,}\b/g,
  /\b(?:pk|sk)-lf-[A-Za-z0-9_\-]{6,}\b/g,
  /\bgho_[A-Za-z0-9_]{8,}\b/g,
];

export function redactFixtureText(text: string): string {
  let out = text;
  for (const pattern of SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }
  return out;
}

function normalizeValue(value: unknown): unknown {
  if (value === null || typeof value !== "object") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => normalizeValue(item));
  }
  const record = value as Record<string, unknown>;
  const sortedKeys = Object.keys(record).sort();
  const normalized: Record<string, unknown> = {};
  for (const key of sortedKeys) {
    if (VOLATILE_FIELDS.has(key.toLowerCase())) {
      continue;
    }
    const fieldValue = record[key];
    if (fieldValue !== undefined) {
      normalized[key] = normalizeValue(fieldValue);
    }
  }
  return normalized;
}

export interface RequestFingerprintInput {
  readonly method: string;
  readonly url: string;
  readonly body?: unknown;
}

/**
 * Produces a canonical JSON representation of an HTTP request after stripping volatile fields
 * and sorting object keys recursively.
 */
export function canonicalizeRequest(input: RequestFingerprintInput): string {
  let parsedBody: unknown = input.body;
  if (typeof input.body === "string") {
    const trimmed = input.body.trim();
    if (trimmed.length === 0) {
      parsedBody = undefined;
    } else {
      try {
        parsedBody = JSON.parse(trimmed);
      } catch {
        parsedBody = input.body;
      }
    }
  }

  return JSON.stringify({
    method: input.method.toUpperCase(),
    url: input.url,
    body: parsedBody === undefined ? null : normalizeValue(parsedBody),
  });
}

export function fingerprintRequest(input: RequestFingerprintInput): string {
  return createHash("sha256").update(canonicalizeRequest(input), "utf8").digest("hex");
}

export interface HttpReplayEntry {
  readonly fingerprint: string;
  readonly method: string;
  readonly url: string;
  readonly status: number;
  readonly headers: Record<string, string>;
  readonly bodyText?: string;
  readonly sseChunks?: readonly string[];
}

export interface HttpReplayFixture {
  readonly version: 1;
  readonly entries: readonly HttpReplayEntry[];
}

export interface HttpReplayProxyOptions {
  readonly mode?: ReplayMode;
  readonly fixturePath: string;
  readonly passthroughHosts?: readonly string[];
}

export interface HttpReplayProxyHandle {
  readonly mode: ReplayMode;
  readonly entries: readonly HttpReplayEntry[];
  readonly unmatchedRequests: readonly string[];
  stop(): Promise<void>;
}

function splitSseChunks(raw: string): string[] {
  const parts = raw.split(/(?<=\n\n)/);
  return parts.filter((chunk) => chunk.length > 0);
}

function sanitizeHeaders(headers: Headers): Record<string, string> {
  const result: Record<string, string> = {};
  headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (
      lower === "authorization" ||
      lower === "x-api-key" ||
      lower === "api-key" ||
      lower === "set-cookie"
    ) {
      result[lower] = "[REDACTED]";
    } else if (lower !== "content-length" && lower !== "content-encoding" && lower !== "transfer-encoding") {
      result[lower] = redactFixtureText(value);
    }
  });
  return result;
}

function buildReplayResponse(entry: HttpReplayEntry): Response {
  const headers = new Headers(entry.headers);

  if (entry.sseChunks && entry.sseChunks.length > 0) {
    const encoder = new TextEncoder();
    const chunks = entry.sseChunks;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) {
          controller.enqueue(encoder.encode(chunk));
        }
        controller.close();
      },
    });
    if (!headers.has("content-type")) {
      headers.set("content-type", "text/event-stream; charset=utf-8");
    }
    return new HttpResponse(stream, {
      status: entry.status,
      headers,
    });
  }

  return new HttpResponse(entry.bodyText ?? "", {
    status: entry.status,
    headers,
  });
}

/**
 * Starts an MSW-backed HTTP/SSE replay/record proxy.
 * - `replay`: completely offline, throws on any unregistered outbound request.
 * - `record`: forwards via `bypass`, redacts secrets, and writes fixture JSON on `stop()`.
 * - `live`: no-op passthrough.
 */
export async function createHttpReplayProxy(
  options: HttpReplayProxyOptions,
): Promise<HttpReplayProxyHandle> {
  const mode: ReplayMode =
    options.mode ?? ((process.env.MODE as ReplayMode | undefined) ?? "replay");

  if (mode === "live") {
    return {
      mode,
      entries: [],
      unmatchedRequests: [],
      async stop() {},
    };
  }

  const recordedEntries: HttpReplayEntry[] = [];
  const unmatchedRequests: string[] = [];
  const passthroughHostSet = new Set(
    (options.passthroughHosts ?? []).map((host) => host.trim().toLowerCase()).filter(Boolean),
  );

  const shouldPassthrough = (url: string): boolean => {
    if (passthroughHostSet.size === 0) {
      return false;
    }
    try {
      const hostname = new URL(url).hostname.toLowerCase();
      return passthroughHostSet.has(hostname);
    } catch {
      return false;
    }
  };

  if (mode === "replay") {
    const raw = await readFile(options.fixturePath, "utf8");
    const fixture = JSON.parse(raw) as HttpReplayFixture;
    const buckets = new Map<string, HttpReplayEntry[]>();
    const cursors = new Map<string, number>();

    for (const entry of fixture.entries) {
      const list = buckets.get(entry.fingerprint) ?? [];
      list.push(entry);
      buckets.set(entry.fingerprint, list);
    }

    const replayServer = setupServer(
      http.all("*", async ({ request }) => {
        if (shouldPassthrough(request.url)) {
          return passthrough();
        }
        const bodyText =
          request.method === "GET" || request.method === "HEAD"
            ? undefined
            : await request.clone().text();
        const fp = fingerprintRequest({
          method: request.method,
          url: request.url,
          body: bodyText,
        });
        const list = buckets.get(fp);
        if (!list || list.length === 0) {
          unmatchedRequests.push(`${request.method} ${request.url} (fingerprint=${fp})`);
          return HttpResponse.error();
        }
        const index = cursors.get(fp) ?? 0;
        const selected = list[Math.min(index, list.length - 1)]!;
        cursors.set(fp, index + 1);
        return buildReplayResponse(selected);
      }),
    );

    replayServer.listen({ onUnhandledRequest: "error" });

    return {
      mode,
      entries: fixture.entries,
      unmatchedRequests,
      async stop() {
        replayServer.close();
      },
    };
  }

  // mode === "record"
  const recordServer = setupServer(
    http.all("*", async ({ request }) => {
      if (shouldPassthrough(request.url)) {
        return passthrough();
      }
      const bodyText =
        request.method === "GET" || request.method === "HEAD"
          ? undefined
          : await request.clone().text();
      const fp = fingerprintRequest({
        method: request.method,
        url: request.url,
        body: bodyText,
      });

      const upstreamRes = await fetch(bypass(request));
      const contentType = upstreamRes.headers.get("content-type") ?? "";
      const rawResponseText = await upstreamRes.text();
      const sanitizedText = redactFixtureText(rawResponseText);
      const sanitizedHeaders = sanitizeHeaders(upstreamRes.headers);

      const entry: HttpReplayEntry = contentType.includes("text/event-stream")
        ? {
            fingerprint: fp,
            method: request.method.toUpperCase(),
            url: request.url,
            status: upstreamRes.status,
            headers: sanitizedHeaders,
            sseChunks: splitSseChunks(sanitizedText),
          }
        : {
            fingerprint: fp,
            method: request.method.toUpperCase(),
            url: request.url,
            status: upstreamRes.status,
            headers: sanitizedHeaders,
            bodyText: sanitizedText,
          };

      recordedEntries.push(entry);
      return buildReplayResponse(entry);
    }),
  );

  recordServer.listen({ onUnhandledRequest: "error" });

  return {
    mode,
    entries: recordedEntries,
    unmatchedRequests,
    async stop() {
      recordServer.close();
      await mkdir(dirname(options.fixturePath), { recursive: true });
      const fixture: HttpReplayFixture = {
        version: 1,
        entries: recordedEntries,
      };
      await writeFile(options.fixturePath, JSON.stringify(fixture, null, 2), "utf8");
    },
  };
}

export interface VirtualClock {
  now(): number;
  setTimer: (
    callback: () => void,
    delayMs: number,
    options?: { readonly background: boolean },
  ) => () => void;
  advanceBy(ms: number): void;
}

/**
 * Deterministic virtual clock & timer scheduler compatible with Pi Durable `HarnessOptions.now` / `setTimer`.
 */
export function createVirtualClock(initialMs = 1_700_000_000_000): VirtualClock {
  let currentMs = initialMs;
  let nextId = 1;
  const timers = new Map<number, { runAt: number; callback: () => void }>();

  const setTimer = (
    callback: () => void,
    delayMs: number,
    _options?: { readonly background: boolean },
  ): (() => void) => {
    const id = nextId++;
    const runAt = currentMs + Math.max(0, delayMs);
    timers.set(id, { runAt, callback });
    return () => {
      timers.delete(id);
    };
  };

  const advanceBy = (ms: number): void => {
    if (ms < 0) {
      throw new RangeError("VirtualClock.advanceBy requires non-negative ms");
    }
    const targetMs = currentMs + ms;
    while (true) {
      let earliestId: number | undefined;
      let earliestAt = Infinity;
      for (const [id, entry] of timers) {
        if (entry.runAt <= targetMs && entry.runAt < earliestAt) {
          earliestAt = entry.runAt;
          earliestId = id;
        }
      }
      if (earliestId === undefined) {
        break;
      }
      const entry = timers.get(earliestId);
      timers.delete(earliestId);
      if (entry) {
        currentMs = Math.max(currentMs, entry.runAt);
        entry.callback();
      }
    }
    currentMs = targetMs;
  };

  // Ensure type compatibility with Pi Durable SetTimer
  const _checkSetTimer: SetTimer = setTimer;
  void _checkSetTimer;

  return {
    now: () => currentMs,
    setTimer,
    advanceBy,
  };
}
