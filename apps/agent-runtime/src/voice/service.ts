import type { PreferencesRepo } from "@qone/database";
import {
  createDefaultVoiceConfig,
  createDefaultVoiceProfiles,
  voiceApiKeySecret,
  voiceAppKeySecret,
  voicePresetById,
  type RuntimeEvent,
  type VoiceCommand,
  type VoiceConfigInfo,
  type VoiceProviderProfile,
  type VoiceStatusInfo,
} from "@qone/protocol";
import {
  deleteLocalWhisperModel,
  getLocalWhisperStatus,
  installLocalWhisper,
  transcribeWithLocalWhisper,
} from "./local-whisper.js";
import { transcribeWithCloudProvider } from "./providers.js";

const VOICE_CONFIG_PREF_KEY = "voice.config";

export interface VoiceServiceDeps {
  prefs: PreferencesRepo;
  runtimeSecrets: Map<string, string>;
  requestStoredSecrets: (keys: string[]) => Promise<Record<string, string>>;
  send: (event: RuntimeEvent) => void;
  fetchImpl?: typeof fetch;
}

/** 合并已保存的语音配置与内置默认服务商，确保新增内置商家平滑出现且不覆盖用户自定义。 */
export function normalizeVoiceConfig(stored: unknown): VoiceConfigInfo {
  const defaults = createDefaultVoiceConfig();
  if (!stored || typeof stored !== "object") return defaults;
  const raw = stored as Partial<VoiceConfigInfo>;
  const defaultProfiles = createDefaultVoiceProfiles();
  const savedProfiles = Array.isArray(raw.profiles) ? raw.profiles : [];
  const savedById = new Map<string, VoiceProviderProfile>();
  for (const profile of savedProfiles) {
    if (profile && typeof profile.id === "string") savedById.set(profile.id, profile);
  }
  const merged: VoiceProviderProfile[] = [];
  const seen = new Set<string>();
  for (const preset of defaultProfiles) {
    const existing = savedById.get(preset.id);
    merged.push(existing ? { ...preset, ...existing, params: { ...preset.params, ...existing.params } } : preset);
    seen.add(preset.id);
  }
  for (const profile of savedProfiles) {
    if (profile && typeof profile.id === "string" && !seen.has(profile.id)) {
      merged.push(profile);
      seen.add(profile.id);
    }
  }
  const activeProfileId = typeof raw.activeProfileId === "string" && seen.has(raw.activeProfileId)
    ? raw.activeProfileId
    : defaults.activeProfileId;

  return {
    activeProfileId,
    language: typeof raw.language === "string" && raw.language.trim() ? raw.language.trim() : defaults.language,
    prompt: typeof raw.prompt === "string" ? raw.prompt : "",
    soundEffects: typeof raw.soundEffects === "boolean" ? raw.soundEffects : true,
    local: {
      enabled: Boolean(raw.local?.enabled),
      modelId: raw.local?.modelId ?? defaults.local.modelId,
      computeBackend: raw.local?.computeBackend ?? defaults.local.computeBackend ?? "cpu",
      mirror: raw.local?.mirror ?? defaults.local.mirror,
      ...(typeof raw.local?.threads === "number" ? { threads: raw.local.threads } : {}),
      ...(typeof raw.local?.binaryPath === "string" && raw.local.binaryPath.trim() ? { binaryPath: raw.local.binaryPath.trim() } : {}),
      ...(typeof raw.local?.modelPath === "string" && raw.local.modelPath.trim() ? { modelPath: raw.local.modelPath.trim() } : {}),
    },
    profiles: merged,
  };
}

export class VoiceService {
  private readonly deps: VoiceServiceDeps;
  private installController: AbortController | null = null;
  private readonly activeTranscriptions = new Map<string, AbortController>();
  private secretsHydrated = false;
  private hydratingPromise: Promise<void> | null = null;
  private hydrateRetryAfter = 0;

  constructor(deps: VoiceServiceDeps) {
    this.deps = deps;
  }

  getConfig(): VoiceConfigInfo {
    return normalizeVoiceConfig(this.deps.prefs.get<VoiceConfigInfo>(VOICE_CONFIG_PREF_KEY));
  }

  private saveConfig(config: VoiceConfigInfo): VoiceConfigInfo {
    const normalized = normalizeVoiceConfig(config);
    this.deps.prefs.set(VOICE_CONFIG_PREF_KEY, normalized);
    return normalized;
  }

  /** 按需从桌面安全存储恢复已保存的语音服务商密钥（带单飞去重与无桥环境短冷却）。 */
  private async ensureSecretsLoaded(profiles: readonly VoiceProviderProfile[]): Promise<void> {
    if (this.hydratingPromise) {
      await this.hydratingPromise;
      return;
    }
    if (Date.now() < this.hydrateRetryAfter) return;
    const keys: string[] = [];
    for (const profile of profiles) {
      const apiKey = voiceApiKeySecret(profile.id);
      if (!this.deps.runtimeSecrets.has(apiKey)) keys.push(apiKey);
      const preset = voicePresetById(profile.presetId);
      if (preset?.requiresAppKey) {
        const appKey = voiceAppKeySecret(profile.id);
        if (!this.deps.runtimeSecrets.has(appKey)) keys.push(appKey);
      }
    }
    if (!keys.length) {
      this.secretsHydrated = true;
      return;
    }
    const run = (async () => {
      try {
        const values = await this.deps.requestStoredSecrets(keys);
        for (const [k, v] of Object.entries(values)) {
          if (typeof v === "string" && v.trim()) this.deps.runtimeSecrets.set(k, v);
        }
        this.secretsHydrated = true;
      } catch {
        // 非桌面桥环境（如单测或无宿主页）冷却 60 秒，避免连续配置请求反复阻塞
        this.hydrateRetryAfter = Date.now() + 60_000;
      } finally {
        this.hydratingPromise = null;
      }
    })();
    this.hydratingPromise = run;
    await run;
  }

  async getStatus(): Promise<VoiceStatusInfo> {
    const config = this.getConfig();
    if (!this.secretsHydrated) await this.ensureSecretsLoaded(config.profiles);
    const local = await getLocalWhisperStatus(config.local, this.installController !== null);
    const configuredKeyProfileIds: string[] = [];
    const configuredAppKeyProfileIds: string[] = [];
    for (const profile of config.profiles) {
      if (this.deps.runtimeSecrets.get(voiceApiKeySecret(profile.id))?.trim()) {
        configuredKeyProfileIds.push(profile.id);
      }
      if (this.deps.runtimeSecrets.get(voiceAppKeySecret(profile.id))?.trim()) {
        configuredAppKeyProfileIds.push(profile.id);
      }
    }
    const activeProfile = config.profiles.find((p) => p.id === config.activeProfileId) ?? config.profiles[0];
    const preset = activeProfile ? voicePresetById(activeProfile.presetId) : undefined;
    const cloudReady = Boolean(
      activeProfile
      && (!preset?.requiresApiKey || configuredKeyProfileIds.includes(activeProfile.id))
      && (!preset?.requiresAppKey || configuredAppKeyProfileIds.includes(activeProfile.id))
      && (activeProfile.protocol === "azure-speech"
        ? Boolean(activeProfile.params?.region?.trim() || activeProfile.baseUrl.trim())
        : Boolean(activeProfile.baseUrl.trim())),
    );
    const ready = config.local.enabled ? (local.binaryInstalled && local.activeModelInstalled) : cloudReady;
    return {
      config,
      local,
      configuredKeyProfileIds,
      configuredAppKeyProfileIds,
      ready,
    };
  }

  async handle(cmd: VoiceCommand): Promise<void> {
    switch (cmd.type) {
      case "voice.status": {
        const status = await this.getStatus();
        this.deps.send({ type: "voice.status", requestId: cmd.requestId, status });
        return;
      }

      case "voice.config.set": {
        this.saveConfig(cmd.config);
        const status = await this.getStatus();
        this.deps.send({ type: "voice.status", requestId: cmd.requestId, status });
        return;
      }

      case "voice.local.cancel": {
        this.installController?.abort();
        this.installController = null;
        const status = await this.getStatus();
        this.deps.send({ type: "voice.status", requestId: cmd.requestId, status });
        return;
      }

      case "voice.local.delete-model": {
        await deleteLocalWhisperModel(cmd.modelId);
        const status = await this.getStatus();
        this.deps.send({ type: "voice.status", requestId: cmd.requestId, status });
        return;
      }

      case "voice.local.install": {
        if (this.installController) {
          throw new Error("本地语音模型正在下载中，请等待完成或先取消");
        }
        const config = this.getConfig();
        const modelId = cmd.modelId ?? config.local.modelId;
        const mirror = cmd.mirror ?? config.local.mirror;
        const computeBackend = cmd.computeBackend ?? config.local.computeBackend ?? "cpu";
        if (modelId !== config.local.modelId || mirror !== config.local.mirror || computeBackend !== config.local.computeBackend) {
          this.saveConfig({ ...config, local: { ...config.local, modelId, mirror, computeBackend } });
        }
        const controller = new AbortController();
        this.installController = controller;
        try {
          await installLocalWhisper({
            requestId: cmd.requestId,
            modelId,
            computeBackend,
            mirror,
            customBinaryPath: config.local.binaryPath,
            signal: controller.signal,
            fetchImpl: this.deps.fetchImpl,
            onProgress: (progress) => this.deps.send({ type: "voice.progress", progress }),
          });
          const status = await this.getStatus();
          this.deps.send({ type: "voice.status", requestId: cmd.requestId, status });
        } catch (error) {
          this.deps.send({
            type: "voice.progress",
            progress: {
              requestId: cmd.requestId,
              stage: "error",
              modelId,
              message: error instanceof Error ? error.message : String(error),
            },
          });
          throw error;
        } finally {
          if (this.installController === controller) this.installController = null;
        }
        return;
      }

      case "voice.transcribe.cancel": {
        const active = this.activeTranscriptions.get(cmd.targetRequestId);
        if (active) active.abort();
        this.deps.send({ type: "pong", requestId: cmd.requestId });
        return;
      }

      case "voice.transcribe": {
        const config = this.getConfig();
        const useLocal = cmd.useLocal ?? config.local.enabled;
        const audioBuffer = Buffer.from(cmd.audioBase64, "base64");
        if (audioBuffer.byteLength < 64) {
          throw new Error("录音时长过短，未能捕获有效音频");
        }
        const language = cmd.language ?? config.language;
        const prompt = cmd.prompt ?? config.prompt;
        const controller = new AbortController();
        this.activeTranscriptions.set(cmd.requestId, controller);
        const startedAt = Date.now();
        try {
          let text: string;
          let providerLabel: string;
          let modelLabel: string;
          if (useLocal) {
            text = await transcribeWithLocalWhisper({
              audioBuffer,
              config: config.local,
              language,
              prompt,
              signal: controller.signal,
            });
            const backend = config.local.computeBackend ?? "cpu";
            providerLabel = backend === "cpu" ? "local-whisper" : `local-whisper (${backend})`;
            modelLabel = config.local.modelId;
          } else {
            const targetId = cmd.profileId ?? config.activeProfileId;
            const profile = config.profiles.find((p) => p.id === targetId);
            if (!profile) throw new Error(`未找到语音服务商配置：${targetId}`);
            await this.ensureSecretsLoaded([profile]);
            const apiKey = this.deps.runtimeSecrets.get(voiceApiKeySecret(profile.id));
            const appKey = this.deps.runtimeSecrets.get(voiceAppKeySecret(profile.id));
            text = await transcribeWithCloudProvider({
              profile,
              audioBuffer,
              mimeType: cmd.mimeType,
              apiKey,
              appKey,
              language,
              prompt,
              signal: controller.signal,
              fetchImpl: this.deps.fetchImpl,
            });
            providerLabel = profile.name;
            modelLabel = profile.model;
          }
          this.deps.send({
            type: "voice.transcribed",
            requestId: cmd.requestId,
            text,
            durationMs: Date.now() - startedAt,
            provider: providerLabel,
            model: modelLabel,
          });
        } finally {
          this.activeTranscriptions.delete(cmd.requestId);
        }
        return;
      }
    }
  }
}
