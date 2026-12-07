import {
  context as otelContext,
  SpanStatusCode,
  trace,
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
  TelemetryContext,
  TelemetrySpan,
} from "@earendil-works/pi-telemetry";

const DEFAULT_MAX_PREVIEW_LENGTH = 512;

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
  const base = (input.baseUrl ?? "https://cloud.langfuse.com").replace(/\/+$/, "");
  const basic = Buffer.from(`${input.publicKey}:${input.secretKey}`, "utf8").toString("base64");
  return {
    url: `${base}/api/public/otel/v1/traces`,
    headers: {
      Authorization: `Basic ${basic}`,
    },
  };
}

class OtelTelemetryBridgeContext implements TelemetryContext {
  protected readonly tracer: Tracer;
  protected readonly activeContext: OtelContext;
  protected readonly redactOptions: RedactOptions;

  constructor(tracer: Tracer, activeContext: OtelContext, redactOptions: RedactOptions) {
    this.tracer = tracer;
    this.activeContext = activeContext;
    this.redactOptions = redactOptions;
  }

  startSpan<T>(options: SpanOptions, callback: (span: TelemetrySpan) => T | Promise<T>): Promise<T> {
    const span = this.tracer.startSpan(
      options.name,
      { attributes: redactAttributes(options.attributes, this.redactOptions) },
      this.activeContext,
    );
    const childContext = trace.setSpan(this.activeContext, span);
    const wrapper = new OtelTelemetrySpanWrapper(
      this.tracer,
      childContext,
      span,
      this.redactOptions,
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
  ) {
    super(tracer, activeContext, redactOptions);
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

  const provider = new BasicTracerProvider({ spanProcessors: processors });
  const tracer = provider.getTracer(serviceName);
  const telemetry = new OtelTelemetryBridgeContext(tracer, otelContext.active(), redactOptions);

  return {
    tracer,
    telemetry,
    provider,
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

function summarizeMessageContent(content: readonly { type: string; text?: string; name?: string }[]): string {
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

/**
 * Pi Durable extension bridging `GenerationTask.afterResponse` and `ToolTask.afterTool`
 * to redacted OpenTelemetry spans carrying token usage, prompt cache hits, and tool outcomes.
 */
export function createTelemetryBridgeExtension(
  options: TelemetryBridgeExtensionOptions,
): Extension {
  const redactOptions: RedactOptions = {
    canaryTokens: options.canaryTokens,
    maxLength: options.maxPreviewLength ?? DEFAULT_MAX_PREVIEW_LENGTH,
  };

  return defineExtension({
    name: "verivault-telemetry-bridge",
    hooks: [
      hook(GenerationTask, {
        async afterResponse(message, api) {
          const span = options.tracer.startSpan("verivault.llm.response", {
            attributes: {
              "task.id": Number(api.taskId),
              "conversation.id": Number(api.conversationId),
              "verivault.llm.provider": message.provider,
              "verivault.llm.model": message.model,
              "verivault.llm.stop_reason": message.stopReason,
              "verivault.llm.output_preview": redactSensitiveText(
                summarizeMessageContent(message.content),
                redactOptions,
              ),
              "verivault.usage.input_tokens": message.usage.input,
              "verivault.usage.output_tokens": message.usage.output,
              "verivault.usage.cache_read_tokens": message.usage.cacheRead,
              "verivault.usage.cache_write_tokens": message.usage.cacheWrite,
              "verivault.usage.total_tokens": message.usage.totalTokens,
              "verivault.usage.cost_total": message.usage.cost.total,
            },
          });
          span.end();
        },
      }),
      hook(ToolTask, {
        async afterTool(call, result, api) {
          const span = options.tracer.startSpan("verivault.tool.call", {
            attributes: {
              "task.id": Number(api.taskId),
              "conversation.id": Number(api.conversationId),
              "verivault.tool.name": call.name,
              "verivault.tool.call_id": call.id,
              "verivault.tool.is_error": Boolean(result.isError),
              "verivault.tool.args_preview": redactSensitiveText(
                JSON.stringify(call.arguments ?? {}),
                redactOptions,
              ),
              "verivault.tool.output_preview": redactSensitiveText(
                summarizeToolOutput(result.output),
                redactOptions,
              ),
            },
          });
          span.end();
          return undefined;
        },
      }),
    ],
  });
}
