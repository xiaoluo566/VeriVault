import { BACKGROUND_CONTEXT, withTelemetry } from "@earendil-works/chord/context";
import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import type { AssistantMessage, Message, ToolCall } from "@earendil-works/pi-ai";
import type { HookApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  buildLangfuseOtlpConfig,
  createOtelLangfuseTelemetry,
  createTelemetryBridgeExtension,
  redactAttributes,
  redactSensitiveText,
  resolveLangfuseConfigFromEnv,
} from "../../src/telemetry/otel-langfuse.js";

describe("Telemetry Redaction & Langfuse OTLP Config", () => {
  it("masks Bearer tokens, API keys, Langfuse keys, GitHub tokens, and custom canary tokens, and truncates long strings", () => {
    const raw =
      "Authorization: Bearer abc.def.ghi key=sk-prod-1234567890 lf=pk-lf-11223344/sk-lf-55667788 gh=gho_abcdef123456 canary=CANARY_SECRET_42";
    const redacted = redactSensitiveText(raw, {
      canaryTokens: ["CANARY_SECRET_42"],
      maxLength: 500,
    });

    expect(redacted).not.toContain("abc.def.ghi");
    expect(redacted).not.toContain("sk-prod-1234567890");
    expect(redacted).not.toContain("pk-lf-11223344");
    expect(redacted).not.toContain("sk-lf-55667788");
    expect(redacted).not.toContain("gho_abcdef123456");
    expect(redacted).not.toContain("CANARY_SECRET_42");
    expect(redacted).toContain("[REDACTED]");

    const truncated = redactSensitiveText("x".repeat(200), { maxLength: 50 });
    expect(truncated.length).toBeLessThanOrEqual(53);
    expect(truncated.endsWith("...")).toBe(true);

    const attrs = redactAttributes(
      {
        secret: "sk-inline-99999999",
        nestedCount: 3,
        list: ["ok", "Bearer my-token-xyz"],
      },
      { canaryTokens: [] },
    );
    expect(attrs.secret).toBe("[REDACTED]");
    expect(attrs.nestedCount).toBe(3);
    expect(attrs.list).toEqual(["ok", "[REDACTED]"]);
  });

  it("builds Langfuse OTLP HTTP endpoint and Basic auth headers (stripping wrapping quotes)", () => {
    const cfg = buildLangfuseOtlpConfig({
      publicKey: '"pk-lf-abc"',
      secretKey: "'sk-lf-xyz'",
      baseUrl: '"https://cloud.langfuse.com/"',
    });

    expect(cfg.url).toBe("https://cloud.langfuse.com/api/public/otel/v1/traces");
    const expectedToken = Buffer.from("pk-lf-abc:sk-lf-xyz", "utf8").toString("base64");
    expect(cfg.headers.Authorization).toBe(`Basic ${expectedToken}`);
  });

  it("resolves Langfuse config from env and returns undefined when keys are missing", () => {
    expect(resolveLangfuseConfigFromEnv({})).toBeUndefined();
    expect(
      resolveLangfuseConfigFromEnv({
        LANGFUSE_PUBLIC_KEY: "pk-lf-only",
        LANGFUSE_SECRET_KEY: "   ",
      }),
    ).toBeUndefined();

    expect(
      resolveLangfuseConfigFromEnv({
        LANGFUSE_PUBLIC_KEY: ' "pk-lf-env-123" ',
        LANGFUSE_SECRET_KEY: "'sk-lf-env-456'",
        LANGFUSE_BASE_URL: '"https://us.cloud.langfuse.com/"',
      }),
    ).toEqual({
      publicKey: "pk-lf-env-123",
      secretKey: "sk-lf-env-456",
      baseUrl: "https://us.cloud.langfuse.com",
    });
  });
});

describe("OTel Langfuse Telemetry Adapter & Hook Bridge", () => {
  it("bridges TelemetryContext.startSpan to OTel spans with parent-child linkage, events, and error status", async () => {
    const exporter = new InMemorySpanExporter();
    const handle = createOtelLangfuseTelemetry({
      exporter,
      serviceName: "verivault-test",
    });

    try {
      await handle.telemetry.startSpan(
        {
          name: "pi.durable.phase",
          attributes: { "task.id": 1, phase: "call" },
        },
        async (parentSpan) => {
          parentSpan.addEvent("pi.durable.checkpoint", { phase: "execute" });
          await parentSpan.startSpan({ name: "child.work" }, async (childSpan) => {
            childSpan.setAttributes({ ok: true });
          });
        },
      );

      await expect(
        handle.telemetry.startSpan({ name: "failing.span" }, async () => {
          throw new Error("span boom");
        }),
      ).rejects.toThrow("span boom");

      await handle.flush();
      const spans = exporter.getFinishedSpans();
      expect(spans).toHaveLength(3);

      const parent = spans.find((s) => s.name === "pi.durable.phase");
      const child = spans.find((s) => s.name === "child.work");
      const failed = spans.find((s) => s.name === "failing.span");

      expect(parent).toBeDefined();
      expect(child).toBeDefined();
      expect(failed).toBeDefined();

      expect(child!.parentSpanContext?.spanId).toBe(parent!.spanContext().spanId);
      expect(child!.spanContext().traceId).toBe(parent!.spanContext().traceId);
      expect(failed!.status.code).toBe(2); // SpanStatusCode.ERROR
      expect(handle.getLastTraceId()).toBe(failed!.spanContext().traceId);
    } finally {
      await handle.shutdown();
    }
  });

  it("propagates W3C traceparent across async boundaries and falls back cleanly on invalid carriers", async () => {
    const exporter = new InMemorySpanExporter();
    const handle = createOtelLangfuseTelemetry({
      exporter,
      serviceName: "verivault-test",
    });

    try {
      let carrier: Record<string, string> | undefined;
      await handle.telemetry.startSpan({ name: "pi.durable.submit" }, async (submitSpan) => {
        carrier = submitSpan.propagation?.inject(submitSpan);
      });

      expect(carrier?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);

      const extracted = handle.telemetry.propagation?.extract(carrier);
      expect(extracted).toBeDefined();
      await extracted!.startSpan({ name: "pi.durable.phase" }, async () => {});

      const fallback = handle.telemetry.propagation?.extract({ traceparent: "invalid-value" });
      await fallback!.startSpan({ name: "pi.durable.fallback" }, async () => {});
      const undefFallback = handle.telemetry.propagation?.extract(undefined);
      await undefFallback!.startSpan({ name: "pi.durable.fallback_undef" }, async () => {});

      await handle.flush();
      const spans = exporter.getFinishedSpans();
      const submit = spans.find((s) => s.name === "pi.durable.submit");
      const phase = spans.find((s) => s.name === "pi.durable.phase");
      const fb = spans.find((s) => s.name === "pi.durable.fallback");

      expect(submit).toBeDefined();
      expect(phase).toBeDefined();
      expect(fb).toBeDefined();
      expect(phase!.spanContext().traceId).toBe(submit!.spanContext().traceId);
      expect(phase!.parentSpanContext?.spanId).toBe(submit!.spanContext().spanId);
      expect(fb!.spanContext().traceId).not.toBe(submit!.spanContext().traceId);
    } finally {
      await handle.shutdown();
    }
  });

  it("emits redacted Langfuse-mapped verivault.llm.response and verivault.tool.call spans nested under active phase span", async () => {
    const exporter = new InMemorySpanExporter();
    const handle = createOtelLangfuseTelemetry({
      exporter,
      serviceName: "verivault-test",
      canaryTokens: ["CANARY_HOOK_TOKEN"],
    });

    const ext = createTelemetryBridgeExtension({
      tracer: handle.tracer,
      canaryTokens: ["CANARY_HOOK_TOKEN"],
    });

    const mockApi = {
      taskId: 42 as unknown as HookApi["taskId"],
      conversationId: 1 as unknown as HookApi["conversationId"],
    } as HookApi;

    const genHook = ext.hooks?.find((h) => h.task === "pi.generation")?.handlers as {
      beforeRequest?: (
        req: { readonly messages: readonly Message[] },
        api: HookApi,
        ctx: unknown,
      ) => Promise<undefined>;
      afterResponse?: (msg: AssistantMessage, api: HookApi, ctx: unknown) => Promise<void>;
    };
    const toolHook = ext.hooks?.find((h) => h.task === "pi.tool")?.handlers as {
      afterTool?: (
        call: ToolCall,
        res: ToolExecutionResult,
        api: HookApi,
        ctx: unknown,
      ) => Promise<ToolExecutionResult | undefined>;
    };

    expect(genHook?.beforeRequest).toBeDefined();
    expect(genHook?.afterResponse).toBeDefined();
    expect(toolHook?.afterTool).toBeDefined();

    await handle.telemetry.startSpan({ name: "pi.durable.phase" }, async (phaseSpan) => {
      const hookCtx = withTelemetry(phaseSpan, BACKGROUND_CONTEXT);

      await genHook!.beforeRequest!(
        {
          messages: [
            {
              role: "user",
              content: "Summarize https://example.com with secret sk-input-99999999 and CANARY_HOOK_TOKEN",
              timestamp: 1_700_000_000_000,
            },
          ],
        },
        mockApi,
        hookCtx,
      );

      await genHook!.afterResponse!(
        {
          role: "assistant",
          api: "openai-completions",
          provider: "openai",
          model: "gpt-4o-mini",
          stopReason: "stop",
          timestamp: 1_700_000_000_000,
          content: [{ type: "text", text: "Saved note with key sk-leak-99999999 and CANARY_HOOK_TOKEN" }],
          usage: {
            input: 100,
            output: 25,
            cacheRead: 60,
            cacheWrite: 0,
            totalTokens: 125,
            cost: { input: 0.001, output: 0.002, cacheRead: 0.0001, cacheWrite: 0, total: 0.0031 },
          },
        },
        mockApi,
        hookCtx,
      );

      const hookResult = await toolHook!.afterTool!(
        {
          type: "toolCall",
          id: "call_1",
          name: "fetch_web",
          arguments: { url: "https://example.com", token: "Bearer secret-arg-123" },
        },
        {
          output: [{ type: "text", text: "Fetched body CANARY_HOOK_TOKEN" }],
          isError: false,
        },
        mockApi,
        hookCtx,
      );

      expect(hookResult).toBeUndefined();
    });

    await handle.flush();

    const spans = exporter.getFinishedSpans();
    const phaseSpan = spans.find((s) => s.name === "pi.durable.phase");
    const llmSpan = spans.find((s) => s.name === "verivault.llm.response");
    const toolSpan = spans.find((s) => s.name === "verivault.tool.call");

    expect(phaseSpan).toBeDefined();
    expect(llmSpan).toBeDefined();
    expect(toolSpan).toBeDefined();

    // Parent-child nesting under pi.durable.phase
    expect(llmSpan!.spanContext().traceId).toBe(phaseSpan!.spanContext().traceId);
    expect(llmSpan!.parentSpanContext?.spanId).toBe(phaseSpan!.spanContext().spanId);
    expect(toolSpan!.spanContext().traceId).toBe(phaseSpan!.spanContext().traceId);
    expect(toolSpan!.parentSpanContext?.spanId).toBe(phaseSpan!.spanContext().spanId);

    // Custom VeriVault + Langfuse OTel semantic attributes
    expect(llmSpan!.attributes["verivault.usage.input_tokens"]).toBe(100);
    expect(llmSpan!.attributes["verivault.usage.cache_read_tokens"]).toBe(60);
    expect(llmSpan!.attributes["verivault.usage.cost_total"]).toBe(0.0031);
    expect(llmSpan!.attributes["langfuse.observation.type"]).toBe("generation");
    expect(llmSpan!.attributes["gen_ai.request.model"]).toBe("gpt-4o-mini");
    expect(llmSpan!.attributes["gen_ai.usage.input_tokens"]).toBe(100);
    expect(llmSpan!.attributes["gen_ai.usage.output_tokens"]).toBe(25);
    expect(JSON.parse(String(llmSpan!.attributes["langfuse.observation.usage_details"]))).toEqual({
      input: 100,
      output: 25,
      cache_read_input_tokens: 60,
      cache_creation_input_tokens: 0,
      total: 125,
    });
    expect(String(llmSpan!.attributes["langfuse.observation.input"])).not.toContain("sk-input-99999999");
    expect(String(llmSpan!.attributes["langfuse.observation.input"])).not.toContain("CANARY_HOOK_TOKEN");
    expect(String(llmSpan!.attributes["langfuse.observation.output"])).not.toContain("sk-leak-99999999");
    expect(String(llmSpan!.attributes["langfuse.observation.output"])).not.toContain("CANARY_HOOK_TOKEN");
    expect(String(llmSpan!.attributes["verivault.llm.output_preview"])).not.toContain("sk-leak-99999999");
    expect(String(llmSpan!.attributes["verivault.llm.output_preview"])).not.toContain("CANARY_HOOK_TOKEN");

    expect(toolSpan!.attributes["langfuse.observation.type"]).toBe("tool");
    expect(toolSpan!.attributes["verivault.tool.name"]).toBe("fetch_web");
    expect(toolSpan!.attributes["verivault.tool.is_error"]).toBe(false);
    expect(String(toolSpan!.attributes["langfuse.observation.input"])).not.toContain("secret-arg-123");
    expect(String(toolSpan!.attributes["langfuse.observation.output"])).not.toContain("CANARY_HOOK_TOKEN");
    expect(String(toolSpan!.attributes["verivault.tool.args_preview"])).not.toContain("secret-arg-123");
    expect(String(toolSpan!.attributes["verivault.tool.output_preview"])).not.toContain("CANARY_HOOK_TOKEN");

    await handle.shutdown();
  });
});
