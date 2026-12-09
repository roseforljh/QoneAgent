import { getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
  isCodexSubscriptionEndpoint,
  modelBaseUrl,
  mergeModelMetadata,
  modelNameCandidates,
  normalizeParameterName,
  parseModelMetadata,
  parseModelMetadataResponse,
  type ModelMetadata,
  type ModelMetadataSources,
  type ProviderApiType,
} from "@qone/protocol";

export const DEFAULT_CONTEXT_WINDOW = 128_000;
export const DEFAULT_MAX_TOKENS = 8_192;

type PiThinkingLevel = "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
type ModelThinkingLevel = "off" | PiThinkingLevel;
type ThinkingLevelMap = Partial<Record<ModelThinkingLevel, string | null>>;
type PiApi = "openai-completions" | "openai-responses" | "openai-codex-responses" | "anthropic-messages" | "google-generative-ai" | "google-vertex";
const QUERY_UNSAFE_PI_APIS = new Set<PiApi>([
  "openai-completions",
  "openai-responses",
  "openai-codex-responses",
  "anthropic-messages",
]);

export interface ResolvedModelDefinition {
  api: PiApi;
  baseUrl: string;
  name: string;
  reasoning: boolean;
  input: ("text" | "image")[];
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
  contextWindow: number;
  maxTokens: number;
  metadata: ModelMetadata;
  thinkingLevelMap?: ThinkingLevelMap;
  compat?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
  sources: ModelMetadataSources;
}

interface ResolverOptions {
  fetchImpl?: typeof fetch;
  modelsDevUrl?: string;
  /** How long one lookup waits for models.dev before using the other sources. */
  timeoutMs?: number;
  /** How long the models.dev download itself may run; it keeps going after a lookup stops waiting. */
  downloadTimeoutMs?: number;
  disableModelsDev?: boolean;
  providerModelsFetcher?: (input: {
    provider: string;
    apiType: ProviderApiType;
    piApi: PiApi;
    /** Runtime URL passed to Pi. Private Codex URLs are query-free. */
    baseUrl: string;
    /** Normalized URL for the provider model directory, retaining query parameters. */
    catalogBaseUrl: string;
    apiKey?: string;
  }) => Promise<unknown>;
}

interface ConfigRecord {
  [key: string]: unknown;
}

const BUILTIN_MODELS: Array<{ provider: string; model: Model<Api> }> = [];
let builtinModelsLoaded = false;

function loadBuiltinModels() {
  if (builtinModelsLoaded) return BUILTIN_MODELS;
  builtinModelsLoaded = true;
  for (const provider of getBuiltinProviders()) {
    for (const model of getBuiltinModels(provider)) BUILTIN_MODELS.push({ provider, model: model as Model<Api> });
  }
  return BUILTIN_MODELS;
}

function asRecord(value: unknown): ConfigRecord | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as ConfigRecord : undefined;
}

function positiveInteger(value: unknown): number | undefined {
  const number = typeof value === "number" ? value : typeof value === "string" && value.trim() ? Number(value) : NaN;
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : undefined;
}

function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const values = value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
  return values.length ? values : undefined;
}

function cloneMap(value: Record<string, string | null> | undefined): ThinkingLevelMap | undefined {
  return value ? { ...value } : undefined;
}

function apiForProvider(apiType: ProviderApiType, config: ConfigRecord): PiApi {
  if (apiType === "claude") return "anthropic-messages";
  if (apiType === "google") return "google-generative-ai";
  if (apiType === "google-vertex") return "google-vertex";
  if (apiType === "codex") {
    if (config.codexApi === "openai-codex-responses") return "openai-codex-responses";
    if (config.codexApi === "openai-responses") return "openai-responses";
    // "Codex" in merchant API panels normally means the public Responses
    // wire format. Only ChatGPT's backend (or an explicit override above)
    // uses Pi's subscription-specific /codex/responses adapter.
    return isCodexSubscriptionEndpoint(String(config.baseUrl ?? ""))
      ? "openai-codex-responses"
      : "openai-responses";
  }
  return "openai-completions";
}

function catalogBaseUrlFor(apiType: ProviderApiType, piApi: PiApi, value: string): string {
  // modelBaseUrl("codex") intentionally returns the backend root for the
  // dedicated Codex adapter. A proxy explicitly using ordinary Responses
  // needs the normal /v1 base instead.
  return modelBaseUrl(piApi === "openai-codex-responses" ? "codex-subscription" : apiType, value);
}

function runtimeBaseUrl(catalogBaseUrl: string, piApi: PiApi): string {
  if (!catalogBaseUrl || !QUERY_UNSAFE_PI_APIS.has(piApi)) return catalogBaseUrl;
  // pi-ai delegates these APIs to SDKs that append the request path to the
  // base URL as a string. A query would therefore become `?x=1/v1/...`.
  // Keep query parameters on the directory URL, but never on the runtime URL.
  const url = new URL(catalogBaseUrl);
  url.search = "";
  url.hash = "";
  return url.toString().replace(/\/+$/, "");
}

function modelMetadataFromPi(model: Model<Api>): ModelMetadata {
  return {
    id: model.id,
    label: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    reasoning: model.reasoning,
    input: model.input,
    cost: model.cost,
  };
}

function apiMatches(target: PiApi, api: Api): boolean {
  return api === target;
}

function findBuiltinModel(modelId: string, api: PiApi): { provider: string; model: Model<Api> } | undefined {
  const requested = new Set(modelNameCandidates(modelId));
  const matches = loadBuiltinModels().filter((item) => modelNameCandidates(item.model.id).some((candidate) => requested.has(candidate)));
  return matches.sort((left, right) => {
    const rightScore = builtinModelScore(right, modelId, api);
    const leftScore = builtinModelScore(left, modelId, api);
    if (rightScore !== leftScore) return rightScore - leftScore;
    const providerDifference = left.provider.localeCompare(right.provider);
    if (providerDifference) return providerDifference;
    return left.model.api.localeCompare(right.model.api);
  })[0];
}

function builtinModelScore(item: { provider: string; model: Model<Api> }, modelId: string, api: PiApi): number {
  const requestedCandidates = modelNameCandidates(modelId);
  const itemCandidates = modelNameCandidates(item.model.id);
  const exactName = itemCandidates[0] === requestedCandidates[0];
  const basenameName = itemCandidates.some((candidate) => requestedCandidates.includes(candidate));
  const mapQuality = Object.values(item.model.thinkingLevelMap ?? {}).filter((value) => value !== null).length;
  return (exactName ? 100_000 : basenameName ? 50_000 : 0)
    + (apiMatches(api, item.model.api) ? 10_000 : 0)
    + mapQuality;
}

interface MetadataIndex {
  exact: Map<string, ModelMetadata>;
  aliases: Map<string, ModelMetadata>;
}

function mergeCatalogMetadata(existing: ModelMetadata | undefined, next: ModelMetadata): ModelMetadata {
  if (!existing) return next;
  const existingScore = metadataScore(existing);
  const nextScore = metadataScore(next);
  if (nextScore > existingScore || (nextScore === existingScore && (next.maxTokens ?? 0) > (existing.maxTokens ?? 0))) {
    return mergeModelMetadata(next, existing) ?? next;
  }
  return mergeModelMetadata(existing, next) ?? existing;
}

function addIndexedMetadata(index: MetadataIndex, id: string, metadata: ModelMetadata) {
  const candidates = modelNameCandidates(id);
  const exact = candidates[0];
  if (!exact) return;
  index.exact.set(exact, mergeCatalogMetadata(index.exact.get(exact), metadata));
  for (const alias of candidates.slice(1)) index.aliases.set(alias, mergeCatalogMetadata(index.aliases.get(alias), metadata));
}

function lookupIndexedMetadata(index: MetadataIndex, id: string): ModelMetadata | undefined {
  const candidates = modelNameCandidates(id);
  for (const candidate of candidates) {
    const exact = index.exact.get(candidate);
    if (exact) return exact;
  }
  const alias = candidates.at(-1);
  return alias ? index.aliases.get(alias) : undefined;
}

function modelDevMap(data: unknown): MetadataIndex {
  const result: MetadataIndex = { exact: new Map(), aliases: new Map() };
  const root = asRecord(data);
  if (!root) return result;
  for (const provider of Object.keys(root).sort()) {
    const providerRecord = asRecord(root[provider]);
    const models = asRecord(providerRecord?.models);
    if (!models) continue;
    for (const id of Object.keys(models).sort()) {
      const metadata = parseModelMetadata(models[id], id);
      if (!metadata) continue;
      // models.dev may list one model under several gateways. Prefer the
      // most complete entry and use the largest published limits when the
      // entries describe the same model. The provider-name sort above keeps
      // ties deterministic and the lookup still uses only the model name.
      addIndexedMetadata(result, metadata.id ?? id, metadata);
    }
  }
  return result;
}

function metadataScore(metadata: ModelMetadata): number {
  const values: unknown[] = [metadata.contextWindow, metadata.maxTokens, metadata.reasoning, metadata.reasoningOptions, metadata.input, metadata.output, metadata.supportedParameters];
  return values.reduce<number>((score, value) => score + (value === undefined ? 0 : Array.isArray(value) && value.length === 0 ? 0 : 1), 0);
}

function normalizeReasoningValue(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[\s_]+/g, "-");
  if (["none", "off", "disabled", "disable", "false", "0", "no"].includes(normalized)) return "none";
  if (normalized === "minimum" || normalized === "min") return "minimal";
  if (normalized === "maximum" || normalized === "very-high" || normalized === "veryhigh" || normalized === "extra-high") return "max";
  if (normalized === "xhigh" || normalized === "x-high") return "xhigh";
  return normalized;
}

function normalizeOptionType(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[\s-]+/g, "_");
  return normalized === "budget" || normalized === "budget_token" ? "budget_tokens" : normalized;
}

function normalizeConfiguredThinking(value: unknown): ModelThinkingLevel {
  const normalized = normalizeReasoningValue(String(value ?? "none"));
  if (normalized === "none") return "off";
  if (["minimal", "low", "medium", "high", "xhigh", "max"].includes(normalized)) return normalized as PiThinkingLevel;
  return "off";
}

function metadataThinkingValues(metadata: ModelMetadata): Set<string> | undefined {
  const values = metadata.reasoningOptions?.flatMap((option) => option.values ?? []).map(normalizeReasoningValue);
  return values?.length ? new Set(values) : undefined;
}

function thinkingMapFromMetadata(metadata: ModelMetadata, api: PiApi): ThinkingLevelMap | undefined {
  if (metadata.reasoning === false) return { off: "none", minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
  const values = metadataThinkingValues(metadata);
  const hasToggle = metadata.reasoningOptions?.some((option) => normalizeOptionType(option.type) === "toggle") ?? false;
  // A toggle-only model has no provider effort vocabulary. Keep the normal
  // Pi levels open so the provider can choose its own enabled behavior, but
  // always provide a concrete off value for adapters such as Qwen/DeepSeek.
  if (!values && hasToggle) return { off: "none" };
  if (!values) return undefined;
  const map: ThinkingLevelMap = {};
  map.off = values.has("none") || hasToggle ? "none" : null;
  for (const level of ["minimal", "low", "medium", "high", "xhigh", "max"] as const) {
    if ((api === "google-generative-ai" || api === "google-vertex") && level === "max") {
      map[level] = null;
    } else {
      map[level] = values.has(level) ? level : null;
    }
  }
  return map;
}

function hasReasoningOption(metadata: ModelMetadata, type: string): boolean {
  const normalized = normalizeOptionType(type);
  return metadata.reasoningOptions?.some((option) => normalizeOptionType(option.type) === normalized) ?? false;
}

function urlHost(value: string): string | undefined {
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return undefined;
  }
}

/**
 * Pi's catalog contains gateway-specific entries for the same model. Their
 * limits are useful as model-name metadata, but their compat flags describe
 * the catalog provider's wire protocol. Only reuse them when the user's
 * endpoint is that same service (same API and host); names prove nothing.
 */
function canInheritBuiltinCompat(baseUrl: string, api: PiApi, builtin: { model: Model<Api> }): boolean {
  const endpointHost = urlHost(baseUrl);
  return builtin.model.api === api && Boolean(endpointHost) && endpointHost === urlHost(builtin.model.baseUrl);
}

function builtinCompatForModel(
  api: PiApi,
  builtin: Model<Api> | undefined,
  transportMatches: boolean,
): Record<string, unknown> | undefined {
  const raw = builtin ? asRecord(builtin.compat) : undefined;
  if (!raw) return undefined;
  if (transportMatches) return raw;
  // Adaptive thinking is a Claude model/API capability, not a gateway URL
  // convention. Preserve that one model-level flag while keeping transport
  // headers and field names endpoint-scoped.
  if (api === "anthropic-messages" && raw.forceAdaptiveThinking === true) {
    return { forceAdaptiveThinking: true };
  }
  return undefined;
}

/**
 * Compat flags come only from evidence: explicit user config, the provider's
 * own declared parameters, or a Pi catalog entry on the same endpoint.
 * Anything else is left to Pi's own endpoint detection; never guess from
 * provider, URL, or model names.
 */
function inferredCompat(
  api: PiApi,
  baseUrl: string,
  modelId: string,
  metadata: ModelMetadata,
  builtinCompat: Record<string, unknown> | undefined,
  config: ConfigRecord,
): Record<string, unknown> | undefined {
  const configured = asRecord(config.compat);
  const compat: Record<string, unknown> = { ...(builtinCompat ?? {}) };
  const infer = (key: string, value: unknown) => {
    if (configured?.[key] === undefined && compat[key] === undefined) compat[key] = value;
  };
  const parameters = new Set((metadata.supportedParameters ?? []).map(normalizeParameterName));
  if (api === "openai-completions") {
    if (parameters.has("max_completion_tokens") && !parameters.has("max_tokens")) compat.maxTokensField = "max_completion_tokens";
    else if (parameters.has("max_tokens") && !parameters.has("max_completion_tokens")) compat.maxTokensField = "max_tokens";
    const budgetParameter = [...parameters]
      .find((parameter) => ["thinking_token_budget", "thinking_budget", "thinking_budget_tokens"].includes(parameter));
    if (budgetParameter) compat.thinkingTokenBudgetField = budgetParameter;
    if (parameters.has("enable_thinking")) infer("thinkingFormat", "qwen");
    else if (parameters.has("chat_template_kwargs")) infer("thinkingFormat", "qwen-chat-template");
    // 供应商显式声明支持 prompt_cache_key 时启用路由缓存键，减少多机副本抖动。
    if (parameters.has("prompt_cache_key")) infer("promptCacheKeyMode", "enabled");
    // OpenRouter 或显式声明 cache_control 的兼容网关在自定义 provider 名称下调用 Claude 时，补齐 Anthropic 缓存断点格式。
    if ((urlHost(baseUrl) === "openrouter.ai" || parameters.has("cache_control")) && /(?:^|\/)claude[-_]/i.test(modelId)) {
      infer("cacheControlFormat", "anthropic");
    }
    // A provider that lists its parameters without reasoning_effort has said it
    // does not accept it; otherwise Pi's endpoint default would still send it.
    const declaresEffort = parameters.has("reasoning_effort") || metadata.reasoningOptions?.some((option) => normalizeOptionType(option.type) === "effort");
    if (declaresEffort) infer("supportsReasoningEffort", true);
    else if (parameters.size || metadata.reasoningOptions?.length) infer("supportsReasoningEffort", false);
  } else if (api === "openai-responses" || api === "openai-codex-responses") {
    // ChatGPT's private `/backend-api/codex/responses` endpoint currently
    // rejects this otherwise-standard Responses field. Ordinary public
    // Responses endpoints support it; an explicit compat override can still
    // opt a custom Codex gateway back in.
    compat.supportsMaxOutputTokens ??= api === "openai-codex-responses"
      ? !isCodexSubscriptionEndpoint(baseUrl)
      : true;
  } else if (api === "anthropic-messages") {
    const hasEffort = hasReasoningOption(metadata, "effort");
    // Current Claude 4.x metadata can advertise both effort and budget
    // controls. Effort is the adaptive wire format in that case; budget-only
    // models keep Pi's legacy enabled/budget_tokens format.
    if (hasEffort) compat.forceAdaptiveThinking ??= true;
  }
  Object.assign(compat, configured ?? {});
  return Object.keys(compat).length ? compat : undefined;
}

function explicitOverride(config: ConfigRecord, key: string, defaultValue: number): number | undefined {
  const overrides = asRecord(config.metadataOverrides);
  const value = positiveInteger(config[key]);
  if (overrides?.[key] === true || overrides?.[key] === "manual") return value;
  if (config.autoMetadata !== true && value !== undefined && value !== defaultValue) return value;
  return undefined;
}

function explicitInput(config: ConfigRecord): ("text" | "image")[] | undefined {
  const values = stringArray(config.input);
  if (!values) return undefined;
  const overrides = asRecord(config.metadataOverrides);
  if (overrides?.input === true || overrides?.input === "manual" || config.autoMetadata !== true) {
    return ["text", ...(values.includes("image") ? ["image" as const] : [])];
  }
  return undefined;
}

function explicitThinking(config: ConfigRecord): boolean | undefined {
  const value = normalizeConfiguredThinking(config.thinking);
  const overrides = asRecord(config.metadataOverrides);
  const isManual = overrides?.thinking === true || overrides?.thinking === "manual" || config.autoMetadata !== true;
  if (!isManual || config.thinking === undefined) return undefined;
  const raw = String(config.thinking).trim().toLowerCase();
  if (["disabled", "disable", "false", "0", "no"].includes(raw)) return false;
  // "none" is the default run intensity, not a capability switch.
  return value === "off" ? undefined : true;
}

function providerMetadata(config: ConfigRecord): ModelMetadata | undefined {
  const metadata = parseModelMetadata(config.modelMetadata, typeof config.model === "string" ? config.model : undefined);
  const sources = asRecord(config.metadataSources);
  if (!metadata || !sources) return metadata;
  // Only merchant-origin fields are eligible for the first priority tier.
  // Older profiles may contain a merged cache, so do not promote Pi or
  // models.dev fields to merchant metadata when provenance is available.
  if (sources.maxContext !== "provider") delete metadata.contextWindow;
  if (sources.maxOutput !== "provider") delete metadata.maxTokens;
  if (sources.thinking !== "provider") { delete metadata.reasoning; delete metadata.reasoningOptions; }
  if (sources.input !== "provider") delete metadata.input;
  if (sources.output !== "provider") delete metadata.output;
  return metadata;
}

function mergeWithSource(
  provider: ModelMetadata | undefined,
  pi: ModelMetadata | undefined,
  modelsDev: ModelMetadata | undefined,
  config: ConfigRecord,
): { metadata: ModelMetadata; sources: ResolvedModelDefinition["sources"] } {
  const context = explicitOverride(config, "maxContext", DEFAULT_CONTEXT_WINDOW);
  const output = explicitOverride(config, "maxOutput", DEFAULT_MAX_TOKENS);
  const thinking = explicitThinking(config);
  const merged = mergeModelMetadata(provider, pi, modelsDev) ?? {};
  if (context !== undefined) merged.contextWindow = context;
  if (output !== undefined) merged.maxTokens = output;
  if (thinking !== undefined) merged.reasoning = thinking;
  return { metadata: merged, sources: {
    contextWindow: context !== undefined ? "config" : provider?.contextWindow !== undefined ? "provider" : pi?.contextWindow !== undefined ? "pi" : modelsDev?.contextWindow !== undefined ? "models.dev" : "default",
    maxTokens: output !== undefined ? "config" : provider?.maxTokens !== undefined ? "provider" : pi?.maxTokens !== undefined ? "pi" : modelsDev?.maxTokens !== undefined ? "models.dev" : "default",
    reasoning: thinking !== undefined ? "config" : provider?.reasoning !== undefined ? "provider" : pi?.reasoning !== undefined ? "pi" : modelsDev?.reasoning !== undefined ? "models.dev" : "default",
    input: provider?.input?.length ? "provider" : pi?.input?.length ? "pi" : modelsDev?.input?.length ? "models.dev" : "default",
    output: provider?.output?.length ? "provider" : pi?.output?.length ? "pi" : modelsDev?.output?.length ? "models.dev" : "default",
  } };
}

async function fetchJsonWithTimeout(fetchImpl: typeof fetch, url: string, timeoutMs: number): Promise<unknown> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      fetchImpl(url, { headers: { Accept: "application/json" }, signal: controller.signal }).then(async (response) => {
        if (!response.ok) throw new Error(`models.dev HTTP ${response.status}`);
        return response.json();
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => { controller.abort(); reject(new Error("models.dev lookup timed out")); }, timeoutMs);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

// models.dev is a multi-megabyte download shared by every resolver using the same fetch.
const modelsDevDownloads = new WeakMap<typeof fetch, Map<string, Promise<MetadataIndex | undefined>>>();

export class ModelMetadataResolver {
  private readonly fetchImpl: typeof fetch;
  private readonly modelsDevUrl: string;
  private readonly timeoutMs: number;
  private readonly downloadTimeoutMs: number;
  private readonly disableModelsDev: boolean;
  private readonly providerModelsFetcher?: ResolverOptions["providerModelsFetcher"];
  private providerCatalogPromises = new Map<string, Promise<MetadataIndex>>();

  constructor(options: ResolverOptions = {}) {
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch;
    this.modelsDevUrl = options.modelsDevUrl ?? "https://models.dev/api.json";
    this.timeoutMs = options.timeoutMs ?? 2_500;
    this.downloadTimeoutMs = options.downloadTimeoutMs ?? 60_000;
    this.disableModelsDev = options.disableModelsDev ?? false;
    this.providerModelsFetcher = options.providerModelsFetcher;
  }

  private async getModelsDev(): Promise<MetadataIndex> {
    const empty: MetadataIndex = { exact: new Map(), aliases: new Map() };
    if (this.disableModelsDev) return empty;
    let downloads = modelsDevDownloads.get(this.fetchImpl);
    if (!downloads) modelsDevDownloads.set(this.fetchImpl, downloads = new Map());
    let download = downloads.get(this.modelsDevUrl);
    if (!download) {
      const cache = downloads;
      const pending: Promise<MetadataIndex | undefined> = fetchJsonWithTimeout(this.fetchImpl, this.modelsDevUrl, this.downloadTimeoutMs)
        .then((data) => modelDevMap(data), () => {
          if (cache.get(this.modelsDevUrl) === pending) cache.delete(this.modelsDevUrl);
          return undefined;
        });
      cache.set(this.modelsDevUrl, download = pending);
    }
    // A slow download must not stall model configuration: stop waiting, let it finish and serve later lookups.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const result = await Promise.race([download, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), this.timeoutMs); })]);
    clearTimeout(timer);
    return result ?? empty;
  }

  private async getProviderCatalog(input: { provider: string; apiType: ProviderApiType; piApi: PiApi; baseUrl: string; catalogBaseUrl: string; apiKey?: string }): Promise<MetadataIndex> {
    if (!this.providerModelsFetcher || !input.catalogBaseUrl) return { exact: new Map(), aliases: new Map() };
    const cacheKey = `${input.provider}\u0000${input.apiType}\u0000${input.catalogBaseUrl}`;
    let promise = this.providerCatalogPromises.get(cacheKey);
    if (!promise) {
      promise = this.providerModelsFetcher(input)
        .then((data) => {
          const index: MetadataIndex = { exact: new Map(), aliases: new Map() };
          for (const model of parseModelMetadataResponse(data)) {
            addIndexedMetadata(index, model.id, model.metadata ?? { id: model.id, label: model.label });
          }
          return index;
        })
        .catch(() => {
          if (this.providerCatalogPromises.get(cacheKey) === promise) this.providerCatalogPromises.delete(cacheKey);
          return { exact: new Map(), aliases: new Map() };
        });
      this.providerCatalogPromises.set(cacheKey, promise);
    }
    return promise;
  }

  /** Drop model-directory entries after credentials or endpoint settings change. */
  invalidateProviderCatalog(provider?: string) {
    if (!provider) {
      this.providerCatalogPromises.clear();
      return;
    }
    const prefix = `${provider}\u0000`;
    for (const key of this.providerCatalogPromises.keys()) {
      if (key.startsWith(prefix)) this.providerCatalogPromises.delete(key);
    }
  }

  async resolve(input: { provider: string; model: string; config: ConfigRecord; apiKey?: string }): Promise<ResolvedModelDefinition> {
    const { provider, model: modelId, config } = input;
    const apiType = (String(config.apiType ?? "openai-compatible") as ProviderApiType);
    const api = apiForProvider(apiType, config);
    const catalogBaseUrl = catalogBaseUrlFor(apiType, api, String(config.baseUrl ?? ""));
    const baseUrl = runtimeBaseUrl(catalogBaseUrl, api);
    const builtin = findBuiltinModel(modelId, api);
    const transportMatchesBuiltin = Boolean(builtin && canInheritBuiltinCompat(baseUrl, api, builtin));
    const builtinCompat = builtinCompatForModel(api, builtin?.model, transportMatchesBuiltin);
    const providerCatalog = await this.getProviderCatalog({ provider, apiType, piApi: api, baseUrl, catalogBaseUrl, apiKey: input.apiKey });
    const liveProviderInfo = lookupIndexedMetadata(providerCatalog, modelId);
    const savedProviderInfo = providerMetadata(config);
    const providerInfo = mergeModelMetadata(liveProviderInfo, savedProviderInfo);
    const piInfo = builtin ? modelMetadataFromPi(builtin.model) : undefined;
    const partial = mergeModelMetadata(providerInfo, piInfo);
    const needsReasoningLevels = partial?.reasoning === true && !providerInfo?.reasoningOptions && !builtin?.model.thinkingLevelMap;
    const needsModelsDev = !partial?.contextWindow || !partial.maxTokens || partial.reasoning === undefined || !partial.input?.length || !partial.output?.length || needsReasoningLevels;
    const devInfo = needsModelsDev ? lookupIndexedMetadata(await this.getModelsDev(), modelId) : undefined;
    const merged = mergeWithSource(providerInfo, piInfo, devInfo, config);
    const metadata = merged.metadata;
    const explicit = explicitInput(config);
    const inputCapabilities = explicit ?? (metadata.input?.includes("image") ? ["text", "image"] : ["text"]);
    const reasoning = metadata.reasoning ?? normalizeConfiguredThinking(config.thinking) !== "off";
    let thinkingLevelMap = providerInfo?.reasoningOptions
      ? thinkingMapFromMetadata(providerInfo, api)
      : builtin?.model.thinkingLevelMap
        ? cloneMap(builtin.model.thinkingLevelMap)
        : thinkingMapFromMetadata(devInfo ?? metadata, api);
    if (!reasoning) thinkingLevelMap = { off: "none", minimal: null, low: null, medium: null, high: null, xhigh: null, max: null };
    const compat = inferredCompat(api, baseUrl, modelId, metadata, builtinCompat, config);
    const cost = metadata.cost ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    return {
      api,
      baseUrl,
      name: String(config.displayName ?? metadata.label ?? modelId),
      reasoning,
      input: inputCapabilities,
      cost: {
        input: cost.input ?? 0,
        output: cost.output ?? 0,
        cacheRead: cost.cacheRead ?? 0,
        cacheWrite: cost.cacheWrite ?? 0,
      },
      contextWindow: explicitOverride(config, "maxContext", DEFAULT_CONTEXT_WINDOW) ?? metadata.contextWindow ?? DEFAULT_CONTEXT_WINDOW,
      maxTokens: explicitOverride(config, "maxOutput", DEFAULT_MAX_TOKENS) ?? metadata.maxTokens ?? DEFAULT_MAX_TOKENS,
      metadata,
      ...(thinkingLevelMap ? { thinkingLevelMap } : {}),
      ...(compat ? { compat } : {}),
      ...(asRecord(config.samplingParams) ? { samplingParams: config.samplingParams as Record<string, unknown> } : {}),
      sources: merged.sources,
    };
  }
}

export function providerApiToPiApi(apiType: ProviderApiType, config: ConfigRecord = {}): PiApi {
  return apiForProvider(apiType, config);
}

export function providerBaseUrl(apiType: ProviderApiType, piApi: PiApi, value: string): string {
  return runtimeBaseUrl(catalogBaseUrlFor(apiType, piApi, value), piApi);
}

export function resetBuiltinModelCacheForTests() {
  BUILTIN_MODELS.length = 0;
  builtinModelsLoaded = false;
}
