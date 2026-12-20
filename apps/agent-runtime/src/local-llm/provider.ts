import { createAssistantMessageEventStream, type Api, type Model, type Provider, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import { LOCAL_LLM_PROVIDER_ID, localLlmCatalog, thinkingLevelsForApi, type LocalLlmSpec, type ModelConfigInfo } from "@qone/protocol";
import type { createConfiguredModelStream } from "../pi-provider-stream.js";
import { withLocalServer } from "./server.js";

export function localModelConfig(model: LocalLlmSpec): ModelConfigInfo {
  return {
    id: `${LOCAL_LLM_PROVIDER_ID}/${model.id}`, provider: LOCAL_LLM_PROVIDER_ID, model: model.id,
    enabled: true, updatedAt: 0,
    config: {
      apiType: "openai-compatible", displayName: model.name, maxContext: model.context, maxOutput: model.context / 4,
      input: ["text"], output: ["text"], thinking: "none", metadataOverrides: { thinking: true },
      supportedThinkingLevels: "thinking" in model ? thinkingLevelsForApi() : ["none"],
      modelMetadata: { id: model.id, reasoning: "thinking" in model, contextWindow: model.context, maxTokens: model.context / 4, input: ["text"], output: ["text"] },
    },
  };
}

/** Only background calls expect JSON. Titles and transcripts each have one required field. */
export function localBackgroundOptions(model: Model<Api>, requested: number, reasoning: SimpleStreamOptions["reasoning"], task: "memory" | "title" | "dictation"): SimpleStreamOptions {
  // Keep at least half the output window available for the answer even on 16K models.
  const room = Math.min(requested, Math.floor(model.maxTokens / 2));
  const thinkingBudgets = { low: Math.floor(room / 4), medium: Math.floor(room / 2), high: room };
  const budget = reasoning ? thinkingBudgets[reasoning === "low" || reasoning === "medium" ? reasoning : "high"] : 0;
  const field = task === "dictation" ? "text" : task === "title" ? "title" : undefined;
  const schema = field ? { type: "object", properties: { [field]: { type: "string" } }, required: [field], additionalProperties: false } : undefined;
  return {
    maxTokens: Math.min(requested + budget, model.maxTokens), thinkingBudgets, temperature: 0,
    onPayload: payload => ({ ...payload as object, response_format: { type: "json_object", schema } }),
  };
}

/** Count using the loaded GGUF and its actual template. Short prompts need no extra round trip. */
export async function fitLocalMemory(model: Model<Api>, system: string, prompt: string, options: SimpleStreamOptions,
  signal: AbortSignal, shrink: (fraction: number) => string) {
  const available = model.contextWindow - (options.maxTokens ?? model.maxTokens);
  if (Buffer.byteLength(system) + Buffer.byteLength(prompt) < available / 2) return prompt;
  return withLocalServer(model.id, signal, async (url, key) => {
    let fraction = 1;
    for (;;) {
      const response = await fetch(`${url}/chat/completions/input_tokens`, {
        method: "POST", signal, redirect: "error", headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body: JSON.stringify({ messages: [{ role: "system", content: system }, { role: "user", content: prompt }],
          chat_template_kwargs: { enable_thinking: Boolean(options.reasoning) } }),
      });
      if (!response.ok) throw new Error(`Local token count failed: ${response.status}`);
      const { input_tokens: tokens } = await response.json() as { input_tokens: number };
      if (!Number.isSafeInteger(tokens) || tokens <= 0) throw new Error("Invalid local token count");
      if (tokens < available) return prompt;
      // Reduce whole records, not raw JSON. Allow for fixed headers and rounding to whole entries.
      fraction *= Math.min(0.9, available / tokens);
      let next = shrink(fraction);
      if (next === prompt) next = shrink(fraction /= 2);
      if (next === prompt) throw new Error("Memory input exceeds the local context window");
      prompt = next;
    }
  });
}

/** Never resolve local metadata via a remote catalog. Bind the port and credential only at request time. */
export function localProvider(configs: ModelConfigInfo[], streamConfigured: ReturnType<typeof createConfiguredModelStream>): Provider {
  const models: Model<Api>[] = localLlmCatalog.filter(spec => configs.some(c => c.model === spec.id)).map(spec => ({
    provider: LOCAL_LLM_PROVIDER_ID, id: spec.id, name: spec.name, api: "openai-completions", baseUrl: "",
    input: ["text"], reasoning: "thinking" in spec, contextWindow: spec.context, maxTokens: spec.context / 4,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: {
      maxTokensField: "max_tokens", supportsStore: false, supportsReasoningEffort: false,
      thinkingFormat: "chat-template", chatTemplateKwargs: { enable_thinking: { $var: "thinking.enabled" } },
      thinkingTokenBudgetField: "thinking_budget_tokens",
    },
  }));
  const stream: Provider["streamSimple"] = (model, context, options) => {
    const output = createAssistantMessageEventStream();
    void withLocalServer(model.id, options?.signal, async (baseUrl, apiKey) => {
      const result = streamConfigured({ ...model, baseUrl }, context, { ...options, apiKey }, ["text"]);
      for await (const event of result) output.push(event);
    }).catch(error => {
      const reason = options?.signal?.aborted ? "aborted" : "error";
      output.push({ type: "error", reason, error: {
        role: "assistant", api: model.api, model: model.id, provider: model.provider, content: [], timestamp: Date.now(),
        stopReason: reason, errorMessage: error instanceof Error ? error.message : String(error),
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      } });
    });
    return output;
  };
  return {
    id: LOCAL_LLM_PROVIDER_ID, name: "llama.cpp", getModels: () => models,
    auth: { apiKey: {
      name: "Local", login: async () => { throw new Error("Local models do not require login"); },
      resolve: async () => ({ auth: { apiKey: LOCAL_LLM_PROVIDER_ID }, source: "local" }),
    } },
    stream: stream as Provider["stream"], streamSimple: stream,
  };
}
