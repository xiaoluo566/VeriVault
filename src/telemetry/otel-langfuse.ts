import {
  context as otelContext,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type AttributeValue,
  type Context as OtelContext,
  type Span as OtelSpan,
  type Tracer,
} from "@opentelemetry/api";
import { OTLPTraceExporter } from "@opentelemetry/exporter-trace-otlp-http";
import {
  BasicTracerProvider,
  BatchSpanProcessor,
  SimpleSpanProcessor,
  type SpanExporter,
  type SpanProcessor,
} from "@opentelemetry/sdk-trace-base";
import {
  defineExtension,
  GenerationTask,
  hook,
  ToolTask,
  type Extension,
} from "@earendil-works/pi-durable";
import type {
  AttributeValue as PiAttributeValue,
  SpanAttributes,
  SpanLink,
  SpanOptions,
  SpanStatus,
  TelemetryCarrier,
  TelemetryContext,
  TelemetryPropagation,
  TelemetrySpan,
} from "@earendil-works/pi-telemetry";

const DEFAULT_MAX_PREVIEW_LENGTH = 512;
const MAX_STORED_INPUT_PREVIEWS = 256;
const W3C_TRACEPARENT_PATTERN = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/i;
const INVALID_TRACE_ID = "00000000000000000000000000000000";
const INVALID_SPAN_ID = "0000000000000000";

const BUILTIN_SECRET_PATTERNS: readonly RegExp[] = [
  /Bearer\s+[A-Za-z0-9._\-/+=]+/gi,
  /\bsk-[A-Za-z0-9_\-]{8,}\b/g,
  /\b(?:pk|sk)-lf-[A-Za-z0-9_\-]{6,}\b/g,
  /\bgho_[A-Za-z0-9_]{8,}\b/g,
];

export interface RedactOptions {
  readonly canaryTokens?: readonly string[];
  readonly maxLength?: number;
}

function escapeRegExp(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripWrappingQuotes(raw: string | undefined): string {
  if (!raw) {
    return "";
  }
  const trimmed = raw.trim();
  if (
    trimmed.length >= 2 &&
    ((trimmed.startsWith('"') && trimmed.endsWith('"')) ||
      (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

/**
 * Redacts API keys, Bearer tokens, Langfuse keys, GitHub tokens, and registered canary tokens,
 * then truncates long text cleanly for telemetry safety.
 */
export function redactSensitiveText(text: string, options: RedactOptions = {}): string {
  let out = text;
  for (const pattern of BUILTIN_SECRET_PATTERNS) {
    out = out.replace(pattern, "[REDACTED]");
  }

  for (const token of options.canaryTokens ?? []) {
    if (token.length > 0) {
      out = out.replace(new RegExp(escapeRegExp(token), "g"), "[REDACTED]");
    }
  }

  const maxLength = options.maxLength ?? DEFAULT_MAX_PREVIEW_LENGTH;
  if (out.length > maxLength) {
    return `${out.slice(0, maxLength)}...`;
  }
  return out;
}

function redactAttributeValue(
  value: PiAttributeValue | undefined,
  options: RedactOptions,
): AttributeValue | undefined {
  if (value === undefined) {
    return undefined;
  }
  if (typeof value === "string") {
    return redactSensitiveText(value, options);
  }
  if (Array.isArray(value)) {
    return value.map((item) =>
      typeof item === "string" ? redactSensitiveText(item, options) : item,
    ) as AttributeValue;
  }
  return value as AttributeValue;
}

export function redactAttributes(
  attributes: SpanAttributes | undefined,
  options: RedactOptions = {},
): Attributes {
  if (!attributes) {
    return {};
  }
  const out: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    const cleaned = redactAttributeValue(value, options);
    if (cleaned !== undefined) {
      out[key] = cleaned;
    }
  }
  return out;
}

export interface LangfuseOtlpInput {
  readonly publicKey: string;
  readonly secretKey: string;
  readonly baseUrl?: string;
}

export interface LangfuseOtlpConfig {
  readonly url: string;
  readonly headers: {
    readonly Authorization: string;
  };
}

export function buildLangfuseOtlpConfig(input: LangfuseOtlpInput): LangfuseOtlpConfig {
  const publicKey = stripWrappingQuotes(input.publicKey);
  const secretKey = stripWrappingQuotes(input.secretKey);
  const rawBase = stripWrappingQuotes(input.baseUrl) || "https://cloud.langfuse.com";
  const base = rawBase.replace(/\/+$/, "");
  const basic = Buffer.from(`${publicKey}:${secretKey}`, "utf8").toString("base64");
  return {
    url: `${base}/api/public/otel/v1/traces`,
    headers: {
      Authorization: `Basic ${basic}`,
    },
  };
}

/**
 * Resolves Langfuse Cloud OTLP credentials from environment variables, stripping wrapping quotes.
 * Returns `undefined` when either `LANGFUSE_PUBLIC_KEY` or `LANGFUSE_SECRET_KEY` is missing.
 */
export function resolveLangfuseConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): LangfuseOtlpInput | undefined {
  const publicKey = stripWrappingQuotes(env.LANGFUSE_PUBLIC_KEY);
  const secretKey = stripWrappingQuotes(env.LANGFUSE_SECRET_KEY);
  if (publicKey.length === 0 || secretKey.length === 0) {
    return undefined;
  }
  const baseUrl = (stripWrappingQuotes(env.LANGFUSE_BASE_URL) || "https://cloud.langfuse.com").replace(
    /\/+$/,
    "",
  );
  return {
    publicKey,
    secretKey,
    baseUrl,
  };
}

class OtelTelemetryBridgeContext implements TelemetryContext {
  protected readonly tracer: Tracer;
  protected readonly activeContext: OtelContext;
  protected readonly redactOptions: RedactOptions;
  protected readonly onTraceId?: (traceId: string) => void;
  readonly propagation: TelemetryPropagation;

  constructor(
    tracer: Tracer,
    activeContext: OtelContext,
    redactOptions: RedactOptions,
    propagation?: TelemetryPropagation,
    onTraceId?: (traceId: string) => void,
  ) {
    this.tracer = tracer;
    this.activeContext = activeContext;
    this.redactOptions = redactOptions;
    this.onTraceId = onTraceId;
    this.propagation = propagation ?? createW3cPropagation(tracer, redactOptions, onTraceId);
  }

  getOtelContext(): OtelContext {
    return this.activeContext;
  }

  startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    const span = this.tracer.startSpan(
      options.name,
      { attributes: redactAttributes(options.attributes, this.redactOptions) },
      this.activeContext,
    );
    const spanCtx = span.spanContext();
    if (spanCtx.traceId && spanCtx.traceId !== INVALID_TRACE_ID) {
      this.onTraceId?.(spanCtx.traceId);
    }

    const childContext = trace.setSpan(this.activeContext, span);
    const wrapper = new OtelTelemetrySpanWrapper(
      this.tracer,
      childContext,
      span,
      this.redactOptions,
      this.propagation,
      this.onTraceId,
    );

    return otelContext.with(childContext, async () => {
      try {
        return await callback(wrapper);
      } catch (error) {
        span.recordException(error instanceof Error ? error : new Error(String(error)));
        span.setStatus({
          code: SpanStatusCode.ERROR,
          message: redactSensitiveText(
            error instanceof Error ? error.message : String(error),
            this.redactOptions,
          ),
        });
        throw error;
      } finally {
        span.end();
      }
    });
  }
}

class OtelTelemetrySpanWrapper extends OtelTelemetryBridgeContext implements TelemetrySpan {
  private readonly span: OtelSpan;

  constructor(
    tracer: Tracer,
    activeContext: OtelContext,
    span: OtelSpan,
    redactOptions: RedactOptions,
    propagation: TelemetryPropagation,
    onTraceId?: (traceId: string) => void,
  ) {
    super(tracer, activeContext, redactOptions, propagation, onTraceId);
    this.span = span;
  }

  addLink(_link: SpanLink): void {
    // OTel Span links are supplied at span start; post-start links are recorded as events.
    this.span.addEvent("span.link");
  }

  addEvent(name: string, attributes?: SpanAttributes): void {
    this.span.addEvent(name, redactAttributes(attributes, this.redactOptions));
  }

  setAttributes(attributes: SpanAttributes): void {
    this.span.setAttributes(redactAttributes(attributes, this.redactOptions));
  }

  setStatus(status: SpanStatus): void {
    if (status.status === "ok") {
      this.span.setStatus({ code: SpanStatusCode.OK });
      return;
    }
    this.span.setStatus({
      code: SpanStatusCode.ERROR,
      message: status.error
        ? redactSensitiveText(`${status.error.name}: ${status.error.message}`, this.redactOptions)
        : "error",
    });
  }
}

function createW3cPropagation(
  tracer: Tracer,
  redactOptions: RedactOptions,
  onTraceId?: (traceId: string) => void,
): TelemetryPropagation {
  let propagation!: TelemetryPropagation;

  const rootBridge = new OtelTelemetryBridgeContext(
    tracer,
    ROOT_CONTEXT,
    redactOptions,
    {
      inject: (ctx) => propagation.inject(ctx),
      extract: (carrier) => propagation.extract(carrier),
    },
    onTraceId,
  );

  propagation = {
    inject(ctx: TelemetryContext): TelemetryCarrier | undefined {
      const otelCtx =
        ctx instanceof OtelTelemetryBridgeContext ? ctx.getOtelContext() : otelContext.active();
      const spanCtx = trace.getSpanContext(otelCtx);
      if (
        !spanCtx ||
        spanCtx.traceId === INVALID_TRACE_ID ||
        spanCtx.spanId === INVALID_SPAN_ID
      ) {
        return undefined;
      }
      const flags = spanCtx.traceFlags.toString(16).padStart(2, "0");
      return {
        traceparent: `00-${spanCtx.traceId}-${spanCtx.spanId}-${flags}`,
      };
    },
    extract(carrier: TelemetryCarrier | undefined): TelemetryContext {
      const raw = carrier?.traceparent;
      if (!raw) {
        return rootBridge;
      }
      const match = W3C_TRACEPARENT_PATTERN.exec(raw.trim());
      if (!match) {
        return rootBridge;
      }
      const traceId = match[1]!.toLowerCase();
      const spanId = match[2]!.toLowerCase();
      const traceFlagsHex = match[3]!.toLowerCase();
      if (traceId === INVALID_TRACE_ID || spanId === INVALID_SPAN_ID) {
        return rootBridge;
      }
      const parentContext = trace.setSpanContext(ROOT_CONTEXT, {
        traceId,
        spanId,
        traceFlags: Number.parseInt(traceFlagsHex, 16) || TraceFlags.NONE,
        isRemote: true,
      });
      return new OtelTelemetryBridgeContext(
        tracer,
        parentContext,
        redactOptions,
        propagation,
        onTraceId,
      );
    },
  };

  return propagation;
}

export interface OtelLangfuseTelemetryOptions {
  readonly serviceName?: string;
  readonly exporter?: SpanExporter;
  readonly langfuse?: LangfuseOtlpInput;
  readonly canaryTokens?: readonly string[];
  readonly maxPreviewLength?: number;
}

export interface OtelLangfuseTelemetryHandle {
  readonly tracer: Tracer;
  readonly telemetry: TelemetryContext;
  readonly provider: BasicTracerProvider;
  getLastTraceId(): string | undefined;
  flush(): Promise<void>;
  shutdown(): Promise<void>;
}

/**
 * Creates an OpenTelemetry `BasicTracerProvider` + Pi Durable `TelemetryContext` adapter
 * targeting Langfuse Cloud OTLP or an injected test `SpanExporter` (e.g., `InMemorySpanExporter`).
 */
export function createOtelLangfuseTelemetry(
  options: OtelLangfuseTelemetryOptions = {},
): OtelLangfuseTelemetryHandle {
  const serviceName = options.serviceName ?? "verivault";
  const redactOptions: RedactOptions = {
    canaryTokens: options.canaryTokens,
    maxLength: options.maxPreviewLength ?? DEFAULT_MAX_PREVIEW_LENGTH,
  };

  const processors: SpanProcessor[] = [];
  if (options.exporter) {
    processors.push(new SimpleSpanProcessor(options.exporter));
  } else if (options.langfuse) {
    const otlp = buildLangfuseOtlpConfig(options.langfuse);
    processors.push(
      new BatchSpanProcessor(
        new OTLPTraceExporter({
          url: otlp.url,
          headers: otlp.headers,
        }),
      ),
    );
  }

  let lastTraceId: string | undefined;
  const recordTraceId = (traceId: string) => {
    lastTraceId = traceId;
  };

  const provider = new BasicTracerProvider({ spanProcessors: processors });
  const tracer = provider.getTracer(serviceName);
  const propagation = createW3cPropagation(tracer, redactOptions, recordTraceId);
  const telemetry = new OtelTelemetryBridgeContext(
    tracer,
    ROOT_CONTEXT,
    redactOptions,
    propagation,
    recordTraceId,
  );

  return {
    tracer,
    telemetry,
    provider,
    getLastTraceId(): string | undefined {
      return lastTraceId;
    },
    async flush(): Promise<void> {
      await provider.forceFlush();
    },
    async shutdown(): Promise<void> {
      await provider.shutdown();
    },
  };
}

export interface TelemetryBridgeExtensionOptions {
  readonly tracer: Tracer;
  readonly canaryTokens?: readonly string[];
  readonly maxPreviewLength?: number;
}

function summarizeMessageContent(
  content: string | readonly { type: string; text?: string; name?: string }[],
): string {
  if (typeof content === "string") {
    return content.trim();
  }
  const parts: string[] = [];
  for (const block of content) {
    if (block.type === "text" && block.text) {
      parts.push(block.text);
    } else if (block.type === "toolCall" && block.name) {
      parts.push(`[toolCall:${block.name}]`);
    }
  }
  return parts.join(" ").trim();
}

function summarizeMessagesInput(
  messages: readonly { role: string; content?: unknown }[],
): string {
  const tail = messages.slice(-3);
  const lines: string[] = [];
  for (const msg of tail) {
    if (typeof msg.content === "string") {
      lines.push(`[${msg.role}] ${msg.content}`);
    } else if (Array.isArray(msg.content)) {
      lines.push(
        `[${msg.role}] ${summarizeMessageContent(msg.content as readonly { type: string; text?: string; name?: string }[])}`,
      );
    }
  }
  return lines.join("\n").trim();
}

function summarizeToolOutput(output: unknown): string {
  if (typeof output === "string") {
    return output;
  }
  if (Array.isArray(output)) {
    return output
      .map((item) => {
        if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
          return item.text;
        }
        return JSON.stringify(item);
      })
      .join(" ");
  }
  return output === undefined ? "" : JSON.stringify(output);
}

async function emitHookSpan(
  tracer: Tracer,
  hookContext: unknown,
  name: string,
  attributes: SpanAttributes,
  redactOptions: RedactOptions,
): Promise<void> {
  const maybeTelemetry =
    hookContext && typeof hookContext === "object" && "telemetry" in hookContext
      ? (hookContext as { telemetry?: TelemetryContext }).telemetry
      : undefined;

  if (maybeTelemetry && typeof maybeTelemetry.startSpan === "function") {
    await maybeTelemetry.startSpan({ name, attributes }, async () => {});
    return;
  }

  const span = tracer.startSpan(name, {
    attributes: redactAttributes(attributes, redactOptions),
  });
  span.end();
}

/**
 * Pi Durable extension bridging `GenerationTask.beforeRequest` / `afterResponse` and `ToolTask.afterTool`
 * to redacted OpenTelemetry spans carrying Langfuse semantic conventions, token usage, prompt cache hits,
 * and tool outcomes — nested under the active `pi.durable.phase` span via `context.telemetry`.
 */
export function createTelemetryBridgeExtension(
  options: TelemetryBridgeExtensionOptions,
): Extension {
  const redactOptions: RedactOptions = {
    canaryTokens: options.canaryTokens,
    maxLength: options.maxPreviewLength ?? DEFAULT_MAX_PREVIEW_LENGTH,
  };
  const pendingInputs = new Map<number, string>();

  return defineExtension({
    name: "verivault-telemetry-bridge",
    hooks: [
      hook(GenerationTask, {
        async beforeRequest({ messages }, api) {
          const taskKey = Number(api.taskId);
          const preview = redactSensitiveText(summarizeMessagesInput(messages), redactOptions);
          if (pendingInputs.size >= MAX_STORED_INPUT_PREVIEWS) {
            const oldestKey = pendingInputs.keys().next().value;
            if (oldestKey !== undefined) {
              pendingInputs.delete(oldestKey);
            }
          }
          pendingInputs.set(taskKey, preview);
          return undefined;
        },
        async afterResponse(message, api, context) {
          const taskKey = Number(api.taskId);
          const inputPreview = pendingInputs.get(taskKey) ?? "";
          pendingInputs.delete(taskKey);

          const outputPreview = redactSensitiveText(
            summarizeMessageContent(message.content),
            redactOptions,
          );
          const usageDetails = JSON.stringify({
            input: message.usage.input,
            output: message.usage.output,
            cache_read_input_tokens: message.usage.cacheRead,
            cache_creation_input_tokens: message.usage.cacheWrite,
            total: message.usage.totalTokens,
          });

          await emitHookSpan(
            options.tracer,
            context,
            "verivault.llm.response",
            {
              "task.id": taskKey,
              "conversation.id": Number(api.conversationId),
              "langfuse.observation.type": "generation",
              "gen_ai.request.model": message.model,
              "gen_ai.usage.input_tokens": message.usage.input,
              "gen_ai.usage.output_tokens": message.usage.output,
              "langfuse.observation.usage_details": usageDetails,
              "langfuse.observation.input": inputPreview,
              "langfuse.observation.output": outputPreview,
              "verivault.llm.provider": message.provider,
              "verivault.llm.model": message.model,
              "verivault.llm.stop_reason": message.stopReason,
              "verivault.llm.output_preview": outputPreview,
              "verivault.usage.input_tokens": message.usage.input,
              "verivault.usage.output_tokens": message.usage.output,
              "verivault.usage.cache_read_tokens": message.usage.cacheRead,
              "verivault.usage.cache_write_tokens": message.usage.cacheWrite,
              "verivault.usage.total_tokens": message.usage.totalTokens,
              "verivault.usage.cost_total": message.usage.cost.total,
            },
            redactOptions,
          );
        },
      }),
      hook(ToolTask, {
        async afterTool(call, result, api, context) {
          const argsPreview = redactSensitiveText(
            JSON.stringify(call.arguments ?? {}),
            redactOptions,
          );
          const outputPreview = redactSensitiveText(
            summarizeToolOutput(result.output),
            redactOptions,
          );

          await emitHookSpan(
            options.tracer,
            context,
            "verivault.tool.call",
            {
              "task.id": Number(api.taskId),
              "conversation.id": Number(api.conversationId),
              "langfuse.observation.type": "tool",
              "langfuse.observation.input": argsPreview,
              "langfuse.observation.output": outputPreview,
              "verivault.tool.name": call.name,
              "verivault.tool.call_id": call.id,
              "verivault.tool.is_error": Boolean(result.isError),
              "verivault.tool.args_preview": argsPreview,
              "verivault.tool.output_preview": outputPreview,
            },
            redactOptions,
          );
          return undefined;
        },
      }),
    ],
  });
}
