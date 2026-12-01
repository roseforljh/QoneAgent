import { detectImageModel, normalizeThinkingLevelForApi, parseModelMetadataResponse, thinkingLevelsForApi as protocolThinkingLevelsForApi, type ImageApiFormat, type ModelMetadata, type ModelMetadataSource, type ModelMetadataSources, type ModelConfigInfo, type ProviderApiType, type RunThinkingLevel } from "@qone/protocol";

export type Capability = "text" | "image" | "video" | "audio";
export type ThinkingLevel = RunThinkingLevel;
export const thinkingLevelOptions = [
  { value: "none", labelKey: "model.noThinking" },
  { value: "minimal", labelKey: "model.minimal" },
  { value: "low", labelKey: "model.low" },
  { value: "medium", labelKey: "model.medium" },
  { value: "high", labelKey: "model.high" },
  { value: "xhigh", labelKey: "model.xhigh" },
  { value: "max", labelKey: "model.max" },
] as const;
export type ModelSettingField = "maxOutput" | "maxContext" | "thinking" | "input" | "output";
export type ImageGenerationSettings = {
  size?: "auto" | string;
  quality?: "auto" | "low" | "medium" | "high" | "xhigh" | "max";
  background?: "auto" | "transparent" | "opaque";
  outputFormat?: "png" | "jpeg" | "webp";
  outputCompression?: number;
  moderation?: "auto" | "low";
  n?: number | "auto";
  aspectRatio?: "auto" | string;
  imageSize?: "auto" | "1K" | "2K" | "4K" | string;
  responseFormat?: "url" | "b64_json";
  negativePrompt?: string;
  promptExtend?: boolean;
  promptExtendMode?: "direct" | "agent";
  enableThinking?: boolean;
  watermark?: boolean;
  seed?: number;
  sequentialImageGeneration?: "disabled" | "auto";
  transport?: "openai-compatible" | "dashscope";
  async?: boolean;
};

export type ModelSettings = {
  apiType?: ProviderApiType;
  maxOutput: number;
  maxContext: number;
  thinking: ThinkingLevel;
  supportedThinkingLevels?: ThinkingLevel[];
  input: Capability[];
  output: Capability[];
  autoMetadata?: boolean;
  modelMetadata?: ModelMetadata;
  metadataSources?: Partial<Record<ModelSettingField, ModelMetadataSource>>;
  metadataOverrides?: Partial<Record<"maxOutput" | "maxContext" | "thinking" | "input" | "output", boolean>>;
  imageApiFormat?: ImageApiFormat;
  imageGeneration?: ImageGenerationSettings;
  speechGeneration?: { voice?: string };
  videoGeneration?: { format?: "openai-videos" | "google-veo"; baseUrl?: string };
};

export type ProviderModel = { id: string; label: string; settings?: ModelSettings };
export type ProviderProfile = { id: string; name: string; apiType: ProviderApiType; baseUrl: string; logoUrl?: string; models: ProviderModel[]; updatedAt: number };

export function modelApiTypeForProvider(provider: ProviderProfile, settings?: ModelSettings): ProviderApiType {
  // Vertex 与 Antigravity ACP 固定按服务商级协议运行，禁止单模型改写。
  return provider.apiType === "google-vertex" || provider.apiType === "antigravity-acp" ? provider.apiType : settings?.apiType ?? provider.apiType;
}

export function modelConfigForProvider(provider: ProviderProfile, model: ProviderModel): ModelConfigInfo {
  const apiType = modelApiTypeForProvider(provider, model.settings);
  return {
    id: `${provider.id}/${model.id}`, provider: provider.id, model: model.id, enabled: true, updatedAt: provider.updatedAt,
    config: {
      ...withProviderInputDefaults(model.settings ?? defaultModelSettings(apiType), apiType),
      providerApiType: provider.apiType, apiType, baseUrl: provider.baseUrl, displayName: model.label,
    },
  };
}

export function saveVertexModel(models: ProviderModel[], previousId: string, id: string): ProviderModel[] | undefined {
  if (previousId === id && models.some((model) => model.id === id)) return models;
  if (models.some((model) => model.id === id)) return undefined;
  const previous = models.find((model) => model.id === previousId);
  const model: ProviderModel = { id, label: id, settings: { ...(previous?.settings ?? defaultModelSettings("google-vertex")), modelMetadata: undefined, metadataSources: undefined } };
  return previous ? models.map((item) => item === previous ? model : item) : [...models, model];
}

export const capabilities: Capability[] = ["text", "image", "video", "audio"];
export function thinkingLevelsForApi(apiType: ProviderApiType = "openai-compatible"): ThinkingLevel[] {
  return [...protocolThinkingLevelsForApi(apiType)];
}

export function thinkingLevelOptionsForApi(apiType?: ProviderApiType, supported?: unknown) {
  const allowed = new Set(thinkingLevelsForApi(apiType));
  const declared = Array.isArray(supported) && supported.length ? new Set(supported) : undefined;
  const google = apiType === "google" || apiType === "google-vertex";
  return thinkingLevelOptions.filter(({ value }) => allowed.has(value) && (declared ? declared.has(value) : !google || value !== "xhigh"));
}

export function normalizeThinkingLevel(value: unknown, apiType?: ProviderApiType, supported?: unknown): ThinkingLevel {
  return normalizeThinkingLevelForApi(value, apiType, thinkingLevelOptionsForApi(apiType, supported).map((option) => option.value));
}

/** The composer fallback when a model has no explicit thinking preference. */
export const DEFAULT_THINKING_LEVEL: ThinkingLevel = "medium";

export function defaultThinkingForModel(settings: { thinking?: unknown; metadataOverrides?: unknown; supportedThinkingLevels?: unknown } | undefined, apiType?: ProviderApiType): ThinkingLevel {
  const configured = settings?.thinking;
  const overrides = settings?.metadataOverrides;
  const explicit = Boolean(overrides && typeof overrides === "object" && !Array.isArray(overrides) && (overrides as Record<string, unknown>).thinking === true);
  return normalizeThinkingLevel(explicit || (configured && configured !== "none") ? configured : DEFAULT_THINKING_LEVEL, apiType, settings?.supportedThinkingLevels);
}

function isGeminiProvider(apiType?: ProviderApiType): boolean {
  return apiType === "google" || apiType === "google-vertex";
}

export function defaultModelSettings(apiType?: ProviderApiType): ModelSettings {
  return { maxOutput: 8192, maxContext: 128000, thinking: apiType === "antigravity-acp" ? "high" : "none", input: apiType === "antigravity-acp" ? ["text", "image"] : isGeminiProvider(apiType) ? [...capabilities] : ["text"], output: ["text"], autoMetadata: true, metadataSources: { maxOutput: "default", maxContext: "default", thinking: "default", input: "default", output: "default" } };
}

export function withProviderInputDefaults(settings: ModelSettings, apiType: ProviderApiType): ModelSettings {
  return isGeminiProvider(apiType) && settings.autoMetadata !== false && settings.metadataOverrides?.input !== true
    ? { ...settings, input: [...capabilities] }
    : settings;
}

export function modelSettingsFromMetadata(metadata?: ModelMetadata, sources?: ModelMetadataSources): ModelSettings {
  const defaults = defaultModelSettings();
  if (!metadata) return defaults;
  const input = metadata.input?.filter((value): value is Capability => capabilities.includes(value as Capability));
  const output = metadata.output?.filter((value): value is Capability => capabilities.includes(value as Capability));
  const imageModel = detectImageModel({ model: metadata.id ?? "", imageApiFormat: metadata.imageApiFormat, input: metadata.input, output: metadata.output, metadata }).isImageModel;
  return {
    ...defaults,
    ...(metadata.maxTokens ? { maxOutput: metadata.maxTokens } : {}),
    ...(metadata.contextWindow ? { maxContext: metadata.contextWindow } : {}),
    ...(imageModel ? { ...(input?.length ? { input } : {}), output: output?.length ? output : ["image"] } : {}),
    ...(!imageModel && input?.length ? { input } : {}),
    ...(!imageModel && output?.length ? { output } : {}),
    modelMetadata: metadata,
    metadataSources: {
      maxOutput: sources?.maxTokens ?? (metadata.maxTokens ? "provider" : "default"),
      maxContext: sources?.contextWindow ?? (metadata.contextWindow ? "provider" : "default"),
      thinking: "default",
      input: sources?.input ?? (metadata.input?.length ? "provider" : "default"),
      output: sources?.output ?? (metadata.output?.length ? "provider" : "default"),
    },
  };
}

export function parseModelsResponse(data: unknown): ProviderModel[] {
  return parseModelMetadataResponse(data).map((item) => ({
    id: item.id,
    label: item.label,
    settings: modelSettingsFromMetadata(item.metadata),
  }));
}

export function withResolvedModelSettings(model: ProviderModel, metadata: ModelMetadata, sources: ModelMetadataSources, thinkingLevels?: string[]): ProviderModel {
  const supportedThinkingLevels = thinkingLevels
    ? thinkingLevelOptions.filter(({ value }) => thinkingLevels.includes(value)).map(({ value }) => value)
    : model.settings?.supportedThinkingLevels;
  return { ...model, settings: { ...modelSettingsFromMetadata(metadata, sources), supportedThinkingLevels, ...(model.settings?.apiType ? { apiType: model.settings.apiType } : {}), ...(model.settings?.imageApiFormat ? { imageApiFormat: model.settings.imageApiFormat } : {}), ...(model.settings?.imageGeneration ? { imageGeneration: model.settings.imageGeneration } : {}), ...(model.settings?.speechGeneration ? { speechGeneration: model.settings.speechGeneration } : {}), ...(model.settings?.videoGeneration ? { videoGeneration: model.settings.videoGeneration } : {}), modelMetadata: model.settings?.modelMetadata } };
}

function sameValue<T>(left: T, right: T): boolean {
  if (Array.isArray(left) && Array.isArray(right)) return left.length === right.length && left.every((value, index) => value === right[index]);
  return left === right;
}

function refreshedValue<T>(current: T, incoming: T | undefined, cached: T | undefined, fallback: T, manual?: boolean): T {
  if (manual) return current;
  if (incoming !== undefined) return incoming;
  return cached !== undefined && sameValue(current, cached) ? fallback : current;
}

export function mergeFetchedModel(existing: ProviderModel, fetched: ProviderModel): ProviderModel {
  const current = existing.settings ?? defaultModelSettings();
  const incoming = fetched.settings ?? defaultModelSettings();
  const defaults = defaultModelSettings();
  const overrides = current.metadataOverrides ?? {};
  const metadata = incoming.modelMetadata;
  const cached = current.modelMetadata;
  const cachedSettings = cached ? modelSettingsFromMetadata(cached) : undefined;
  const hasFetched = (field: ModelSettingField) => incoming.metadataSources?.[field] !== undefined && incoming.metadataSources[field] !== "default";
  return {
    ...existing,
    label: fetched.label || existing.label,
    settings: {
      ...current,
      maxOutput: refreshedValue(current.maxOutput, hasFetched("maxOutput") ? incoming.maxOutput : undefined, cached?.maxTokens, defaults.maxOutput, overrides.maxOutput),
      maxContext: refreshedValue(current.maxContext, hasFetched("maxContext") ? incoming.maxContext : undefined, cached?.contextWindow, defaults.maxContext, overrides.maxContext),
      thinking: current.thinking,
      supportedThinkingLevels: incoming.supportedThinkingLevels ?? current.supportedThinkingLevels,
      input: refreshedValue(current.input, hasFetched("input") ? incoming.input : undefined, cached?.input?.length ? cachedSettings?.input : undefined, defaults.input, overrides.input),
      output: refreshedValue(current.output, hasFetched("output") ? incoming.output : undefined, cached?.output?.length ? cachedSettings?.output : undefined, defaults.output, overrides.output),
      ...(current.imageApiFormat ? { imageApiFormat: current.imageApiFormat } : {}),
      ...(current.imageGeneration ? { imageGeneration: current.imageGeneration } : {}),
      ...(current.speechGeneration ? { speechGeneration: current.speechGeneration } : {}),
      ...(current.videoGeneration ? { videoGeneration: current.videoGeneration } : {}),
      modelMetadata: metadata,
      metadataSources: incoming.metadataSources,
      autoMetadata: true,
    },
  };
}
