import { ANTIGRAVITY_PROVIDER_ID, LOCAL_LLM_PROVIDER_ID, detectImageModel, PROVIDER_API_TYPES, type ImageApiFormat, type ModelConfigInfo, type ModelMetadata, type ProviderApiType } from "@qone/protocol";
import { translateCurrent } from "../localization";
import { defaultModelSettings, withProviderInputDefaults, type ModelSettings, type ProviderModel, type ProviderProfile } from "./model-settings";

export const PROVIDERS_STORAGE_KEY = "qone-model-providers";
export const ACTIVE_PROVIDER_STORAGE_KEY = "qone-active-provider";
export const MODEL_CONFIG_CHANGE_EVENT = "qone-model-config-change";
const PROVIDER_LAST_MODEL_STORAGE_KEY = "qone-provider-last-model";

function readProviderLastModels(): Record<string, string> {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(PROVIDER_LAST_MODEL_STORAGE_KEY) ?? "{}");
    return saved && typeof saved === "object" && !Array.isArray(saved) ? saved as Record<string, string> : {};
  } catch { return {}; }
}

/** 记住用户在某服务商下最后选择的模型，切回该服务商时恢复。 */
export function rememberProviderModel(providerId: string, modelId: string): void {
  const saved = readProviderLastModels();
  if (saved[providerId] === modelId) return;
  window.localStorage.setItem(PROVIDER_LAST_MODEL_STORAGE_KEY, JSON.stringify({ ...saved, [providerId]: modelId }));
}

export function readProviderLastModel(providerId: string): string | undefined {
  return readProviderLastModels()[providerId];
}

export type PickerProvider = { id: string; name: string; baseUrl?: string; logoUrl?: string; models: { id: string; label: string }[] };
export type PickerModel = { id: string; modelName: string; label: string; detail: string };

const providerApiTypes = new Set<ProviderApiType>(PROVIDER_API_TYPES);

/** Rebuild a profile from the durable runtime records when origin storage is empty. */
export function providerProfilesFromModelConfigs(configs: ModelConfigInfo[]): ProviderProfile[] {
  const grouped = new Map<string, { models: ProviderModel[]; apiType: ProviderApiType; baseUrl: string; updatedAt: number }>();
  for (const config of configs) {
    if (!config.enabled) continue;
    const { baseUrl, providerApiType, apiType: savedApiType, displayName, ...saved } = config.config ?? {};
    const modelApiType = providerApiTypes.has(savedApiType as ProviderApiType) ? savedApiType as ProviderApiType : undefined;
    const current = grouped.get(config.provider) ?? {
      models: [],
      apiType: providerApiTypes.has(providerApiType as ProviderApiType) ? providerApiType as ProviderApiType : modelApiType ?? "openai-compatible",
      baseUrl: typeof baseUrl === "string" ? baseUrl : "",
      updatedAt: config.updatedAt,
    };
    const apiType = current.apiType === "google-vertex" || current.apiType === "antigravity-acp" ? current.apiType : modelApiType ?? current.apiType;
    const detectedImage = detectImageModel({
      model: config.model,
      provider: config.provider,
      apiType,
      imageApiFormat: typeof saved.imageApiFormat === "string" ? saved.imageApiFormat as ImageApiFormat : undefined,
      input: Array.isArray(saved.input) ? saved.input as string[] : undefined,
      output: Array.isArray(saved.output) ? saved.output as string[] : undefined,
      manualInput: recordBoolean(saved.metadataOverrides, "input"),
      manualOutput: recordBoolean(saved.metadataOverrides, "output"),
      metadata: saved.modelMetadata && typeof saved.modelMetadata === "object" ? saved.modelMetadata as ModelMetadata : undefined,
    });
    const manualOutput = recordBoolean(saved.metadataOverrides, "output");
    const settings = withProviderInputDefaults({
      ...defaultModelSettings(apiType),
      ...saved,
      ...(detectedImage.isImageModel ? {
        ...(manualOutput ? {} : { output: ["image"] }),
      } : {}),
      apiType,
    } as ModelSettings, apiType);
    current.models.push({
      id: config.model,
      label: typeof displayName === "string" && displayName ? displayName : config.model,
      settings,
    });
    current.updatedAt = Math.max(current.updatedAt, config.updatedAt);
    if (!current.baseUrl && typeof baseUrl === "string") current.baseUrl = baseUrl;
    grouped.set(config.provider, current);
  }
  return [...grouped.entries()].map(([id, value]) => ({
    id,
    name: id === ANTIGRAVITY_PROVIDER_ID
      ? "Google Antigravity"
      : id === LOCAL_LLM_PROVIDER_ID
        ? translateCurrent("localLlm.providerName")
        : id,
    apiType: value.apiType,
    baseUrl: value.baseUrl,
    models: value.models,
    updatedAt: value.updatedAt,
  }));
}

function recordBoolean(value: unknown, key: string): boolean {
  return Boolean(value && typeof value === "object" && !Array.isArray(value) && (value as Record<string, unknown>)[key] === true);
}

export function filterPickerModels(models: PickerModel[], query: string): PickerModel[] {
  const normalized = query.trim().toLocaleLowerCase();
  if (!normalized) return models;
  return models.filter((model) =>
    [model.label, model.modelName].some((value) => value.toLocaleLowerCase().includes(normalized)),
  );
}

/** Every saved provider profile, in settings order. */
export function readPickerProviders(): PickerProvider[] {
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(PROVIDERS_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(saved)) return [];
    return saved.filter((value): value is PickerProvider => value && typeof value.id === "string" && typeof value.name === "string").map((provider) => {
      const models = Array.isArray(provider.models) ? provider.models.filter((model) => model && typeof model.id === "string") : [];
      return { ...provider, models: models.map((model) => ({ id: model.id, label: typeof model.label === "string" ? model.label : model.id })) };
    });
  } catch { return []; }
}

/** The provider new conversations start with. */
export function readCurrentProvider(): PickerProvider | undefined {
  const profiles = readPickerProviders();
  const activeId = window.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY);
  return profiles.find((item) => item.id === activeId) ?? profiles[0];
}

/** File-backed runtime models are authoritative; origin storage keeps only picker names and selection. */
export function restoreProviderProfilesFromModelConfigs(configs: ModelConfigInfo[]): PickerProvider | undefined {
  const recovered = providerProfilesFromModelConfigs(configs);
  try {
    const saved: unknown = JSON.parse(window.localStorage.getItem(PROVIDERS_STORAGE_KEY) ?? "[]");
    const existing = Array.isArray(saved) ? saved.filter((item): item is ProviderProfile => item && typeof item.id === "string" && typeof item.name === "string") : [];
    const profiles: ProviderProfile[] = existing.flatMap((profile) => {
      const matched = recovered.find((item) => item.id === profile.id);
      // 后端已无本地模型时同步移除缓存的空服务商条目，避免下拉框残留。
      if (profile.id === LOCAL_LLM_PROVIDER_ID && !matched) return [];
      return [{
        ...profile,
        ...(matched ?? { models: [] }),
        name: profile.id === LOCAL_LLM_PROVIDER_ID ? translateCurrent("localLlm.providerName") : profile.name,
        logoUrl: profile.logoUrl,
      }];
    });
    profiles.push(...recovered.filter(profile => !existing.some(item => item.id === profile.id)));
    const active = window.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY);
    const selected = profiles.find(profile => profile.id === active) ?? profiles[0];
    const text = JSON.stringify(profiles);
    if (text !== window.localStorage.getItem(PROVIDERS_STORAGE_KEY)) {
      window.localStorage.setItem(PROVIDERS_STORAGE_KEY, text);
      if (selected) window.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, selected.id);
      else window.localStorage.removeItem(ACTIVE_PROVIDER_STORAGE_KEY);
      window.dispatchEvent(new window.Event(MODEL_CONFIG_CHANGE_EVENT));
    }
    return selected && { id: selected.id, name: selected.name, models: selected.models.map(model => ({ id: model.id, label: model.label })) };
  } catch { return readCurrentProvider(); }
}

export function getPickerModels(provider: PickerProvider | undefined, configs: ModelConfigInfo[]): PickerModel[] {
  // The saved profile is authoritative, including an intentionally empty list.
  // Never fall back to another provider when the current one has no models.
  if (!provider) return [];
  const currentConfigs = new Map(configs.filter((config) => config.provider === provider.id).map((config) => [config.model, config]));
  return provider.models.flatMap((model) => {
    const config = currentConfigs.get(model.id);
    if (config && !config.enabled) return [];
    return [{ id: config?.id ?? `${provider.id}/${model.id}`, modelName: model.id, label: model.label || model.id, detail: provider.name }];
  });
}
