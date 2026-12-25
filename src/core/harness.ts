import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels, createProvider, type Model } from "@earendil-works/pi-ai";
import {
  stream as completionsStream,
  streamSimple as completionsStreamSimple,
} from "@earendil-works/pi-ai/api/openai-completions";
import {
  stream as responsesStream,
  streamSimple as responsesStreamSimple,
} from "@earendil-works/pi-ai/api/openai-responses";
import {
  createRegistry,
  defineExtension,
  Harness,
  section,
  type ConversationId,
  type EntryRecord,
  type Report,
  type SetTimer,
  type SubmissionId,
} from "@earendil-works/pi-durable";
import type { SpanExporter } from "@opentelemetry/sdk-trace-base";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { openSharedDb } from "../storage/db.js";
import { resolveVaultLayout, type VaultLayoutConfig } from "../storage/vault-config.js";
import {
  createOtelLangfuseTelemetry,
  createTelemetryBridgeExtension,
  resolveLangfuseConfigFromEnv,
  type LangfuseOtlpInput,
  type OtelLangfuseTelemetryHandle,
} from "../telemetry/otel-langfuse.js";
import { createSaveSourceTool, createTrustedWriteNoteTool } from "../tools/trusted/write-note.js";
import { createFetchWebTool } from "../tools/untrusted/fetch-web.js";

export type OpenAIApiFormat = "openai-completions" | "openai-responses";

export function parseOpenAIApiFormat(raw?: string): OpenAIApiFormat {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === "openai-responses" || normalized === "responses") {
    return "openai-responses";
  }
  return "openai-completions";
}

export interface VeriVaultRuntimeOptions {
  readonly dbPath: string;
  readonly vaultDir: string;
  readonly vaultLayout?: Partial<VaultLayoutConfig>;
  readonly apiKey?: string;
  readonly baseUrl?: string;
  readonly modelId?: string;
  readonly apiFormat?: OpenAIApiFormat;
  readonly telemetryExporter?: SpanExporter;
  readonly langfuse?: LangfuseOtlpInput;
  readonly enableEnvLangfuse?: boolean;
  readonly canaryTokens?: readonly string[];
  readonly now?: () => number;
  readonly setTimer?: SetTimer;
  readonly onReport?: (report: Report) => void;
}

export interface ResearchUrlInput {
  readonly url: string;
  readonly topic?: string;
  readonly requestId?: string;
}

export interface ResearchUrlResult {
  readonly conversationId: ConversationId;
  readonly submissionId: SubmissionId;
  readonly status: "done" | "unanswered";
  readonly answerText: string;
  readonly traceId?: string;
}

export interface VeriVaultRuntime {
  readonly db: NodeSqliteDatabase;
  readonly vaultLayout: VaultLayoutConfig;
  readonly harness: Harness;
  readonly telemetry: OtelLangfuseTelemetryHandle;
  readonly apiFormat: OpenAIApiFormat;
  runResearchUrl(input: ResearchUrlInput): Promise<ResearchUrlResult>;
  getConversationEntries(conversationId: ConversationId): Promise<readonly EntryRecord[]>;
  close(): Promise<void>;
}

function createOpenAICompatibleModels(options: {
  readonly apiKey: string;
  readonly baseUrl: string;
  readonly modelId: string;
  readonly apiFormat: OpenAIApiFormat;
}) {
  const baseModelFields = {
    id: options.modelId,
    name: options.modelId,
    provider: "openai",
    baseUrl: options.baseUrl,
    input: ["text"] as ("text" | "image")[],
    reasoning: false,
    contextWindow: 128_000,
    maxTokens: 4_096,
    cost: {
      input: 0.15,
      output: 0.6,
      cacheRead: 0.075,
      cacheWrite: 0,
    },
  };

  const models = createModels();

  if (options.apiFormat === "openai-responses") {
    const modelDef: Model<"openai-responses"> = {
      ...baseModelFields,
      api: "openai-responses",
    };
    const provider = createProvider<"openai-responses">({
      id: "openai",
      name: "OpenAI Compatible (Responses)",
      baseUrl: options.baseUrl,
      auth: {
        apiKey: {
          name: "Config API Key",
          resolve: async () => ({ auth: { apiKey: options.apiKey }, source: "config" }),
        },
      },
      models: [modelDef],
      api: {
        stream: responsesStream,
        streamSimple: responsesStreamSimple,
      },
    });
    models.setProvider(provider);
    return models;
  }

  const modelDef: Model<"openai-completions"> = {
    ...baseModelFields,
    api: "openai-completions",
  };
  const provider = createProvider<"openai-completions">({
    id: "openai",
    name: "OpenAI Compatible (Completions)",
    baseUrl: options.baseUrl,
    auth: {
      apiKey: {
        name: "Config API Key",
        resolve: async () => ({ auth: { apiKey: options.apiKey }, source: "config" }),
      },
    },
    models: [modelDef],
    api: {
      stream: completionsStream,
      streamSimple: completionsStreamSimple,
    },
  });
  models.setProvider(provider);
  return models;
}

function extractAnswerText(entries: readonly EntryRecord[]): string {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i];
    if (!entry?.model) {
      continue;
    }
    for (const msg of entry.model) {
      if (msg.role === "assistant") {
        const texts = msg.content
          .filter((block): block is { type: "text"; text: string } => block.type === "text")
          .map((block) => block.text);
        if (texts.length > 0) {
          return texts.join("\n").trim();
        }
      }
    }
  }
  return "";
}

/**
 * Opens the Week 1 VeriVault durable runtime: shared SQLite (`prefix: "pi_"`),
 * Pi Durable Harness, dual-layer research tools, and OTel telemetry bridge.
 */
export async function createVeriVaultRuntime(
  options: VeriVaultRuntimeOptions,
): Promise<VeriVaultRuntime> {
  const apiKey = options.apiKey ?? process.env.OPENAI_API_KEY ?? "sk-offline-replay";
  const baseUrl = (options.baseUrl ?? process.env.OPENAI_BASE_URL ?? "https://api.openai.com/v1").replace(
    /\/+$/,
    "",
  );
  const modelId = options.modelId ?? process.env.VERIVAULT_MODEL_ID ?? "gpt-4o-mini";
  const apiFormat = options.apiFormat ?? parseOpenAIApiFormat(process.env.OPENAI_API_FORMAT);

  const langfuseConfig =
    options.langfuse ??
    (options.enableEnvLangfuse !== false && !options.telemetryExporter
      ? resolveLangfuseConfigFromEnv()
      : undefined);

  const vaultLayout = resolveVaultLayout(options.vaultLayout);
  const shared = await openSharedDb(options.dbPath);
  const telemetry = createOtelLangfuseTelemetry({
    serviceName: "verivault",
    exporter: options.telemetryExporter,
    langfuse: langfuseConfig,
    canaryTokens: options.canaryTokens,
  });

  const vault = { vaultDir: options.vaultDir, db: shared.db, layout: vaultLayout };

  const researchExtension = defineExtension({
    name: "verivault-research",
    sections: [
      section("role", () =>
        [
          "You are VeriVault, a reliable local-first research agent.",
          "Fetch the URL with fetch_web.",
          `Use save_source to persist the fetched text as immutable evidence in ${vaultLayout.sourcesDir}/.`,
          `Synthesize a theme note with write_note under ${vaultLayout.notesDir}/. Include the saved path in sources and cite it inline as [[${vaultLayout.sourcesDir}/<slug>]].`,
          "Reply with both saved relative paths.",
        ].join(" "),
      ),
    ],
    tools: [createFetchWebTool(), createSaveSourceTool(vault), createTrustedWriteNoteTool(vault)],
  });

  const bridgeExtension = createTelemetryBridgeExtension({
    tracer: telemetry.tracer,
    canaryTokens: options.canaryTokens,
  });

  const registry = createRegistry();
  registry.install(researchExtension);
  registry.install(bridgeExtension);

  const models = createOpenAICompatibleModels({ apiKey, baseUrl, modelId, apiFormat });

  const harness = await Harness.open(
    shared.piStorage,
    {
      models,
      registry,
      telemetry: telemetry.telemetry,
      now: options.now,
      setTimer: options.setTimer,
      onReport: options.onReport,
      settings: {
        retry: { enabled: true, maxRetries: 2, baseDelayMs: 50 },
      },
    },
    BACKGROUND_CONTEXT,
  );

  let closed = false;

  return {
    db: shared.db,
    vaultLayout,
    harness,
    telemetry,
    apiFormat,
    async runResearchUrl(input: ResearchUrlInput): Promise<ResearchUrlResult> {
      const root = await harness.root(BACKGROUND_CONTEXT, {
        agent: {
          model: { provider: "openai", modelId },
        },
      });

      const prompt = input.topic
        ? `Research topic "${input.topic}" from ${input.url} and save a Markdown note to the Vault.`
        : `Research ${input.url} and save a concise Markdown note to the Vault.`;

      const submission = await root.submit(
        {
          type: "input",
          content: prompt,
          requestId: input.requestId,
        },
        BACKGROUND_CONTEXT,
      );

      const settled = await submission.wait(BACKGROUND_CONTEXT);
      let answerText = "";
      if (settled.status === "done") {
        const page = await root.entries(
          { minEntryId: settled.answer, maxEntryId: settled.answer },
          1,
          undefined,
          BACKGROUND_CONTEXT,
        );
        answerText = extractAnswerText(page.items);
      }

      return {
        conversationId: root.id,
        submissionId: submission.id,
        status: settled.status,
        answerText,
        traceId: telemetry.getLastTraceId(),
      };
    },
    async getConversationEntries(conversationId: ConversationId): Promise<readonly EntryRecord[]> {
      const conv = await harness.conversation(conversationId, BACKGROUND_CONTEXT);
      if (!conv) {
        return [];
      }
      const page = await conv.entries({ order: "ascending" }, 100, undefined, BACKGROUND_CONTEXT);
      return page.items;
    },
    async close(): Promise<void> {
      if (closed) {
        return;
      }
      closed = true;
      await harness.close(BACKGROUND_CONTEXT);
      await telemetry.shutdown();
      await shared.close();
    },
  };
}
