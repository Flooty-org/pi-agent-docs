const DEFAULT_BASE_URL = "http://127.0.0.1:8081/v1";
const DEFAULT_CONTEXT_WINDOW = 4096;
const DEFAULT_MAX_TOKENS = 8192;
const WAITING_MODEL_ID = "__flootyd_waiting__";

type ContextHint = { contextWindow?: number; maxTokens?: number; reasoning?: boolean };

// Model specs come from the server (/v1/models meta.n_ctx and meta.max_tokens).
// FLOOTYD_CONTEXT_HINTS remains as a local override for offline/startup cases.
const CONTEXT_HINTS: Record<string, ContextHint> = {};

function contextHint(id: string, serverHint: ContextHint = {}): ContextHint {
  const bare = id.includes(":") ? id.slice(id.lastIndexOf(":") + 1) : id;
  const extra = (() => {
    try {
      const parsed = JSON.parse(process.env.FLOOTYD_CONTEXT_HINTS || "{}");
      return parsed && typeof parsed === "object" ? parsed as Record<string, ContextHint> : {};
    } catch {
      return {} as Record<string, ContextHint>;
    }
  })();
  return {
    ...(CONTEXT_HINTS[bare] ?? {}),
    ...(CONTEXT_HINTS[id] ?? {}),
    ...serverHint,
    ...(extra[bare] ?? {}),
    ...(extra[id] ?? {}),
  };
}

function baseUrl(): string {
    const raw = process.env.FLOOTYD_BASE_URL?.trim() || DEFAULT_BASE_URL;
    return raw.replace(/\/+$/, "");
}

function apiKey(): string {
    return process.env.FLOOTYD_API_KEY?.trim() || "flootyd";
}

function positiveInt(raw: string | undefined, fallback: number): number {
    const value = Number.parseInt(raw ?? "", 10);
    return Number.isFinite(value) && value > 0 ? value : fallback;
}

type FlootydModel = {
    id: string;
    meta?: { n_ctx?: number; max_tokens?: number; reasoning?: boolean; n_params?: number };
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    reasoning?: boolean;
};

async function fetchModels(signal: AbortSignal): Promise<FlootydModel[]> {
    const response = await fetch(`${baseUrl()}/models`, {
        headers: { Authorization: `Bearer ${apiKey()}` },
        signal,
    });
    if (!response.ok) {
        throw new Error(`FlootyDaemon /v1/models returned HTTP ${response.status}`);
    }
    const body = (await response.json()) as { data?: unknown };
    if (!Array.isArray(body.data)) return [];
    return body.data.flatMap((entry) => {
        if (typeof entry !== "object" || entry === null) return [];
        const id = (entry as { id?: unknown }).id;
        const meta = (entry as { meta?: { n_ctx?: unknown; max_tokens?: unknown; reasoning?: unknown } }).meta ?? {};
        const nCtx = meta.n_ctx;
        const maxTokens = meta.max_tokens;
        const known = contextHint(id);
        // Model specs from the server win over built-in fallbacks; env overrides
        // are applied last by contextHint().
        const isReasoning = typeof meta.reasoning === "boolean" ? meta.reasoning : undefined;
        const serverHint: ContextHint = {
            ...(typeof nCtx === "number" && nCtx > 0 ? { contextWindow: nCtx } : {}),
            ...(typeof maxTokens === "number" && maxTokens > 0 ? { maxTokens } : {}),
            ...(isReasoning === undefined ? {} : { reasoning: isReasoning }),
        };
        return typeof id === "string" && id.length > 0
            ? [{ id, ...contextHint(id, serverHint) }]
            : [];
    });
}

function toModel(model: FlootydModel, contextWindow: number, maxTokens: number) {
    return {
        id: model.id,
        name: model.name ?? model.id,
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: model.reasoning ?? false,
        // Map Pi thinking levels onto Hub efforts, including "off" -> "off" so
        // Pi's default thinking-off actually reaches the model template.
        ...(model.reasoning
            ? {
                thinkingLevelMap: {
                    off: "off",
                    minimal: "low",
                    low: "low",
                    medium: "high",
                    high: "high",
                    xhigh: "xhigh",
                },
              }
            : {}),
        contextWindow: model.contextWindow ?? contextWindow,
        maxTokens: model.maxTokens ?? maxTokens,
    };
}

function catalog(models: FlootydModel[], contextWindow: number, maxTokens: number) {
    if (models.length > 0) return models.map((model) => toModel(model, contextWindow, maxTokens));
    return [{
        id: WAITING_MODEL_ID,
        name: "Flooty (waiting for model)",
        input: ["text"],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        reasoning: false,
        contextWindow,
        maxTokens,
    }];
}

export default async function flootyd(pi: any): Promise<void> {
    const contextWindow = positiveInt(process.env.FLOOTYD_CONTEXT_WINDOW, DEFAULT_CONTEXT_WINDOW);
    const maxTokens = positiveInt(process.env.FLOOTYD_MAX_TOKENS, DEFAULT_MAX_TOKENS);

    const initial = await fetchModels(AbortSignal.timeout(1500)).catch(() => [] as FlootydModel[]);
    let currentModels = catalog(initial, contextWindow, maxTokens);

    pi.registerProvider("flootyd", {
        name: "FlootyDaemon",
        api: "openai-completions",
        apiKey: apiKey(),
        baseUrl: baseUrl(),
        authHeader: true,
        compat: {
            // Local OpenAI-compatible stack: plain system role, max_tokens,
            // no reasoning_effort or stream usage, but the proxy does send a
            // terminal finish_reason chunk.
            supportsDeveloperRole: false,
            supportsReasoningEffort: true,
            supportsFinishReason: true,
            supportsUsageInStreaming: false,
            maxTokensField: "max_tokens",
        },
        models: currentModels,
        refreshModels: async (context: { allowNetwork: boolean; signal: AbortSignal }) => {
            if (context.allowNetwork === false) return currentModels;
            try {
                const models = await fetchModels(context.signal);
                currentModels = catalog(models, contextWindow, maxTokens);
            } catch {
                // Keep the last known catalog when the daemon is temporarily unreachable.
            }
            return currentModels;
        },
    });
}