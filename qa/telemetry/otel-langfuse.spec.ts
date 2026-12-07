import { InMemorySpanExporter } from "@opentelemetry/sdk-trace-base";
import type { AssistantMessage, ToolCall } from "@earendil-works/pi-ai";
import type { HookApi, ToolExecutionResult } from "@earendil-works/pi-durable";
import { describe, expect, it } from "vitest";
import {
  buildLangfuseOtlpConfig,
  createOtelLangfuseTelemetry,
  createTelemetryBridgeExtension,
  redactAttributes,
  redactSensitiveText,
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

  it("builds Langfuse OTLP HTTP endpoint and Basic auth headers", () => {
    const cfg = buildLangfuseOtlpConfig({
      publicKey: "pk-lf-abc",
      secretKey: "sk-lf-xyz",
      baseUrl: "https://cloud.langfuse.com/",
    });

    expect(cfg.url).toBe("https://cloud.langfuse.com/api/public/otel/v1/traces");
    const expectedToken = Buffer.from("pk-lf-abc:sk-lf-xyz", "utf8").toString("base64");
    expect(cfg.headers.Authorization).toBe(`Basic ${expectedToken}`);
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
    } finally {
      await handle.shutdown();
    }
  });

  it("emits redacted verivault.llm.response and verivault.tool.call spans from bridge extension hooks", async () => {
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

    expect(genHook?.afterResponse).toBeDefined();
    expect(toolHook?.afterTool).toBeDefined();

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
      {},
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
      {},
    );

    expect(hookResult).toBeUndefined();
    await handle.flush();

    const spans = exporter.getFinishedSpans();
    const llmSpan = spans.find((s) => s.name === "verivault.llm.response");
    const toolSpan = spans.find((s) => s.name === "verivault.tool.call");

    expect(llmSpan).toBeDefined();
    expect(llmSpan!.attributes["verivault.usage.input_tokens"]).toBe(100);
    expect(llmSpan!.attributes["verivault.usage.cache_read_tokens"]).toBe(60);
    expect(llmSpan!.attributes["verivault.usage.cost_total"]).toBe(0.0031);
    expect(String(llmSpan!.attributes["verivault.llm.output_preview"])).not.toContain("sk-leak-99999999");
    expect(String(llmSpan!.attributes["verivault.llm.output_preview"])).not.toContain("CANARY_HOOK_TOKEN");

    expect(toolSpan).toBeDefined();
    expect(toolSpan!.attributes["verivault.tool.name"]).toBe("fetch_web");
    expect(toolSpan!.attributes["verivault.tool.is_error"]).toBe(false);
    expect(String(toolSpan!.attributes["verivault.tool.args_preview"])).not.toContain("secret-arg-123");
    expect(String(toolSpan!.attributes["verivault.tool.output_preview"])).not.toContain("CANARY_HOOK_TOKEN");

    await handle.shutdown();
  });
});
