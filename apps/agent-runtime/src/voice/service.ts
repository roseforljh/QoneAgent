import type { PreferencesRepo } from "@qone/database";
import { createLogger } from "@qone/shared";
import {
  LOCAL_WHISPER_BACKEND_SPECS,
  createDefaultVoiceConfig,
  createDefaultVoiceProfiles,
  localModelSpecById,
  voiceApiKeySecret,
  voiceAppKeySecret,
  voicePresetById,
  type LocalWhisperBackend,
  type RuntimeEvent,
  type VoiceCommand,
  type VoiceConfigInfo,
  type VoiceLocalInstalledEngineItem,
  type VoiceLocalInstalledModelItem,
  type VoiceProviderProfile,
  type VoiceStatusInfo,
} from "@qone/protocol";
import {
  deleteLocalSherpaEngine,
  deleteLocalSherpaModel,
  disposeSherpaWarmServer,
  installLocalSherpa,
  listInstalledSherpaEngineItems,
  listInstalledSherpaModelItems,
  normalizeSherpaBackend,
  prewarmLocalSherpa,
  resolveSherpaBinary,
  resolveSherpaModelFiles,
  sherpaAssetPattern,
  supportedSherpaBackends,
  transcribeWithLocalSherpa,
  voiceSherpaModelsDir,
  type SherpaComputeBackend,
} from "./local-sherpa.js";
import {
  deleteLocalWhisperEngine,
  deleteLocalWhisperModel,
  disposeWhisperWarmServer,
  prewarmLocalWhisper,
  getLocalWhisperStatus,
  installLocalWhisper,
  listInstalledWhisperEngineItems,
  listInstalledWhisperModelItems,
  transcribeWithLocalWhisper,
} from "./local-whisper.js";
import { transcribeWithCloudProvider } from "./providers.js";
import { saveRecording } from "./recordings.js";
import { warmForDictation } from "../local-llm/server.js";
import { dictationModelReady, dictationRefineTimeoutMs, formatModelSizes, refineDictation } from "./refine.js";

export { voiceRecordingsDir } from "./recordings.js";

const VOICE_CONFIG_PREF_KEY = "voice.config";
const log = createLogger("voice");

/** Model IDs providers have retired or never offered, mapped to their current replacement. */
const RETIRED_PRESET_MODELS: Record<string, Record<string, string>> = {
  openai: { "whisper-1": "gpt-transcribe", "gpt-4o-mini-transcribe": "gpt-transcribe", "gpt-4o-transcribe-diarize": "gpt-transcribe" },
  zhipu: { "glm-asr": "glm-asr-2512" },
  dashscope: { "qwen-audio-asr": "qwen3-asr-flash" },
  elevenlabs: { scribe_v1: "scribe_v3" },
  gemini: { "gemini-2.5-flash": "gemini-transcribe-1", "gemini-2.5-flash-lite": "gemini-transcribe-1" },
  "azure-speech": { dictation: "conversation" },
  mistral: { "voxtral-mini-transcribe-26-02": "voxtral-mini-transcribe-3-0" },
};

export interface VoiceServiceDeps {
  prefs: PreferencesRepo;
  runtimeSecrets: Map<string, string>;
  requestStoredSecrets: (keys: string[]) => Promise<Record<string, string>>;
  send: (event: RuntimeEvent) => void;
  fetchImpl?: typeof fetch;
  /** Where recent dictations are kept; omitted means they are not saved. */
  recordingsDir?: string;
  prepareRefinement?: () => void;
  context?: (sessionId?: string) => string;
  complete?: (modelId: string, system: string, prompt: string, signal: AbortSignal) => Promise<{ text: string }>;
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
    const model = existing?.model && !existing.custom ? RETIRED_PRESET_MODELS[preset.id]?.[existing.model] ?? existing.model : existing?.model;
    merged.push(existing ? { ...preset, ...existing, ...(model ? { model } : {}), params: { ...preset.params, ...existing.params } } : preset);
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
    refine: typeof raw.refine === "boolean" ? raw.refine : defaults.refine,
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
  private warming?: AbortController;
  private warmKey?: string;
  private refreshPending = false;
  private closed = false;
  private secretsHydrated = false;
  private hydratingPromise: Promise<void> | null = null;
  private hydrateRetryAfter = 0;

  constructor(deps: VoiceServiceDeps) {
    this.deps = deps;
  }

  getConfig(): VoiceConfigInfo {
    return normalizeVoiceConfig(this.deps.prefs.get<VoiceConfigInfo>(VOICE_CONFIG_PREF_KEY));
  }

  private releaseModel() {
    this.warming?.abort();
    this.warming = undefined;
    this.warmKey = undefined;
    disposeSherpaWarmServer();
    disposeWhisperWarmServer();
  }

  dispose() {
    this.closed = true;
    this.installController?.abort();
    for (const request of this.activeTranscriptions.values()) request.abort();
    this.releaseModel();
  }

  private localWarmKey() {
    const { local, language, prompt } = this.getConfig();
    if (!local.enabled) return undefined;
    const spec = localModelSpecById(local.modelId);
    return JSON.stringify([local.modelId, local.computeBackend, local.binaryPath, local.modelPath,
      spec.engine === "sherpa" && [local.threads, language, prompt]]);
  }

  /** 配置或开关变化时释放已失效的本地语音热进程，不在未录音时主动常驻加载。 */
  syncWarmModel() {
    if (this.closed) return;
    if (this.activeTranscriptions.size) { this.refreshPending = true; return; }
    this.refreshPending = false;
    const key = this.localWarmKey();
    if (!key || (this.warmKey && key !== this.warmKey)) this.releaseModel();
  }

  private warmRefinement() {
    void warmForDictation(this.deps.prefs.get<string | null>("memory.model"))
      .catch(error => log.warn("local proofreading warmup unavailable", { err: String(error) }));
  }

  /** 按需预热当前启用的本地语音模型（开始录音时触发），空闲后由底层进程自动释放。 */
  async prewarm() {
    if (this.closed) return;
    if (this.activeTranscriptions.size) { this.refreshPending = true; return; }
    this.refreshPending = false;
    const { local, language, prompt, refine } = this.getConfig();
    if (refine) this.warmRefinement();
    const key = this.localWarmKey();
    if (!key) {
      this.releaseModel();
      return;
    }
    if (this.warming && key === this.warmKey) return;
    if (this.warmKey && key !== this.warmKey) this.releaseModel();
    this.warmKey = key;
    const controller = this.warming = new AbortController();
    try {
      const spec = localModelSpecById(local.modelId);
      const warm = spec.engine === "sherpa" ? prewarmLocalSherpa : prewarmLocalWhisper;
      await warm({ config: local, language, prompt, signal: controller.signal });
    } catch (error) {
      if (!controller.signal.aborted) {
        this.warmKey = undefined;
        log.warn("local voice warmup unavailable", { model: local.modelId, err: String(error) });
      }
    } finally {
      if (this.warming === controller) this.warming = undefined;
    }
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
      if (preset?.supportsAppKey) {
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
    const activeSpec = localModelSpecById(config.local.modelId);
    const sherpaBackend = normalizeSherpaBackend(config.local.computeBackend);
    const [whisperLocal, whisperModels, whisperEngines, sherpaModels, sherpaEngines, sherpaBin, sherpaActiveModel] = await Promise.all([
      getLocalWhisperStatus(config.local, this.installController !== null),
      listInstalledWhisperModelItems(),
      listInstalledWhisperEngineItems(),
      listInstalledSherpaModelItems(),
      listInstalledSherpaEngineItems(),
      resolveSherpaBinary(config.local.binaryPath, sherpaBackend),
      activeSpec.engine === "sherpa" ? resolveSherpaModelFiles(config.local.modelId) : Promise.resolve(undefined),
    ]);

    const installedModelItems: VoiceLocalInstalledModelItem[] = [
      ...sherpaModels.map((item) => {
        const spec = localModelSpecById(item.id);
        return { id: item.id, engine: "sherpa" as const, labelZh: spec.labelZh, labelEn: spec.labelEn, sizeBytes: item.sizeBytes, legacy: spec.legacy };
      }),
      ...whisperModels.map((item) => {
        const spec = localModelSpecById(item.id);
        return { id: item.id, engine: "whisper" as const, labelZh: spec.labelZh, labelEn: spec.labelEn, sizeBytes: item.sizeBytes, legacy: spec.legacy };
      }),
    ];
    const installedEngineItems: VoiceLocalInstalledEngineItem[] = [
      ...sherpaEngines.map((item) => ({
        id: `sherpa:${item.backend}`,
        engine: "sherpa" as const,
        backend: item.backend,
        labelZh: item.backend === "cuda-12" ? "sherpa-onnx NVIDIA GPU (CUDA 12)" : "sherpa-onnx 轻量引擎 (CPU)",
        labelEn: item.backend === "cuda-12" ? "sherpa-onnx NVIDIA GPU (CUDA 12)" : "sherpa-onnx Lightweight Engine (CPU)",
        sizeBytes: item.sizeBytes,
      })),
      ...whisperEngines.map((item) => {
        const spec = LOCAL_WHISPER_BACKEND_SPECS.find((entry) => entry.id === item.backend);
        return {
          id: `whisper:${item.backend}`,
          engine: "whisper" as const,
          backend: item.backend,
          labelZh: `whisper.cpp ${spec?.labelZh ?? item.backend}`,
          labelEn: `whisper.cpp ${spec?.labelEn ?? item.backend}`,
          sizeBytes: item.sizeBytes,
        };
      }),
    ];
    const totalStorageBytes = installedModelItems.reduce((sum, item) => sum + item.sizeBytes, 0)
      + installedEngineItems.reduce((sum, item) => sum + item.sizeBytes, 0);

    const isSherpaActive = activeSpec.engine === "sherpa";
    const local = {
      ...whisperLocal,
      activeEngine: activeSpec.engine,
      activeBackend: isSherpaActive ? sherpaBackend : whisperLocal.activeBackend,
      installedBackends: isSherpaActive ? sherpaEngines.map((e) => e.backend) : whisperLocal.installedBackends,
      supportedBackends: isSherpaActive ? supportedSherpaBackends() : whisperLocal.supportedBackends,
      supported: isSherpaActive ? Boolean(sherpaAssetPattern(process.platform, process.arch, sherpaBackend) || sherpaBin) : whisperLocal.supported,
      binaryInstalled: isSherpaActive ? Boolean(sherpaBin) : whisperLocal.binaryInstalled,
      binaryPath: isSherpaActive ? sherpaBin : whisperLocal.binaryPath,
      activeModelInstalled: isSherpaActive ? Boolean(sherpaActiveModel) : whisperLocal.activeModelInstalled,
      activeModelPath: isSherpaActive ? sherpaActiveModel?.rootDir : whisperLocal.activeModelPath,
      installedModels: installedModelItems.map((item) => item.id),
      installedModelItems,
      installedEngineItems,
      totalStorageBytes,
      modelsDir: isSherpaActive ? voiceSherpaModelsDir() : whisperLocal.modelsDir,
    };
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

      case "voice.prewarm": {
        if (cmd.release) {
          if (this.activeTranscriptions.size === 0) this.releaseModel();
          else this.refreshPending = true;
        } else {
          void this.prewarm();
        }
        this.deps.send({ type: "pong", requestId: cmd.requestId });
        return;
      }

      case "voice.config.set": {
        this.saveConfig(cmd.config);
        this.syncWarmModel();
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
        if (this.getConfig().local.modelId === cmd.modelId) this.releaseModel();
        const spec = localModelSpecById(cmd.modelId);
        if (spec.engine === "sherpa") await deleteLocalSherpaModel(cmd.modelId);
        else await deleteLocalWhisperModel(cmd.modelId);
        const status = await this.getStatus();
        this.deps.send({ type: "voice.status", requestId: cmd.requestId, status });
        return;
      }

      case "voice.local.delete-engine": {
        const { local } = this.getConfig();
        const { engine } = localModelSpecById(local.modelId);
        const backend = engine === "sherpa" ? normalizeSherpaBackend(local.computeBackend) : local.computeBackend;
        if (cmd.engineId === `${engine}:${backend}`) this.releaseModel();
        if (cmd.engineId.startsWith("sherpa:")) {
          const backend = cmd.engineId.slice("sherpa:".length) as SherpaComputeBackend;
          await deleteLocalSherpaEngine(backend === "cuda-12" ? "cuda-12" : "cpu");
        } else if (cmd.engineId.startsWith("whisper:")) {
          const backend = cmd.engineId.slice("whisper:".length) as LocalWhisperBackend;
          await deleteLocalWhisperEngine(backend);
        }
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
        const spec = localModelSpecById(modelId);
        const controller = new AbortController();
        this.installController = controller;
        this.releaseModel();
        try {
          if (spec.engine === "sherpa") {
            await installLocalSherpa({
              requestId: cmd.requestId,
              modelId,
              computeBackend,
              mirror,
              customBinaryPath: config.local.binaryPath,
              signal: controller.signal,
              fetchImpl: this.deps.fetchImpl,
              onProgress: (progress) => this.deps.send({ type: "voice.progress", progress }),
            });
          } else {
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
          }
          this.syncWarmModel();
          // 先释放下载锁再计算最终状态，否则发回前端的 voice.status 会误带 downloading: true 导致转圈卡死。
          if (this.installController === controller) this.installController = null;
          const status = await this.getStatus();
          this.deps.send({ type: "voice.status", requestId: cmd.requestId, status });
        } catch (error) {
          if (this.installController === controller) this.installController = null;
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
        if (active) active.abort(cmd.reason ?? "user");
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
        const { recordingsDir } = this.deps;
        const recording = recordingsDir ? await saveRecording(recordingsDir, audioBuffer).catch((error) => {
          log.warn("voice recording not saved", { err: String(error) });
          return undefined;
        }) : undefined;
        try {
          controller.signal.throwIfAborted();
          // Release the shared inference slot while ASR runs, before the proofreading deadline starts.
          if (config.refine) {
            this.deps.prepareRefinement?.();
            this.warmRefinement();
          }
          let text: string;
          let providerLabel: string;
          let modelLabel: string;
          if (useLocal) {
            this.warmKey = this.localWarmKey();
            const spec = localModelSpecById(config.local.modelId);
            if (spec.engine === "sherpa") {
              text = await transcribeWithLocalSherpa({
                audioBuffer,
                config: config.local,
                language,
                prompt,
                signal: controller.signal,
              });
              const sb = normalizeSherpaBackend(config.local.computeBackend);
              providerLabel = sb === "cuda-12" ? "local-sherpa-onnx (cuda-12)" : "local-sherpa-onnx";
              modelLabel = config.local.modelId;
            } else {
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
            }
            // 本地识别完成后立即释放语音模型进程，不在校对或空闲期间继续占内存。
            if (this.activeTranscriptions.size === 1) this.releaseModel();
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
          controller.signal.throwIfAborted();
          const recognizedMs = Date.now() - startedAt;
          const original = text;
          const refineModel = config.refine ? this.deps.prefs.get<string | null>("memory.model") : undefined;
          let refinement = config.refine ? "skipped" : "off";
          if (config.refine && text.trim()) {
            const { complete } = this.deps;
            const timeout = AbortSignal.timeout(dictationRefineTimeoutMs(text));
            try {
              const context = this.deps.context?.(cmd.sessionId) ?? "";
              text = formatModelSizes(text, `${prompt}\n${context}`);
              if (complete && refineModel && dictationModelReady(refineModel)) {
                this.deps.send({ type: "voice.transcribe.stage", requestId: cmd.requestId, stage: "refining" });
                const signal = AbortSignal.any([controller.signal, timeout]);
                const better = await refineDictation(text, prompt, (system, user) => complete(refineModel, system, user, signal), context);
                refinement = better ? "applied" : "kept";
                if (better && !timeout.aborted) text = better;
              }
            } catch { refinement = "failed"; }
            controller.signal.throwIfAborted();
            if (timeout.aborted) refinement = "timeout";
          }
          const durationMs = Date.now() - startedAt;
          const audioSec = Math.round((Math.max(0, audioBuffer.byteLength - 44) / 32_000) * 10) / 10;
          log.info("voice transcribed", {
            provider: providerLabel,
            model: modelLabel,
            durationMs,
            recognizedMs,
            refined: original !== text,
            refineModel,
            refinement,
            audioSec,
            recording,
            textLength: text.length,
          });
          this.deps.send({
            type: "voice.transcribed",
            requestId: cmd.requestId,
            text,
            durationMs,
            provider: providerLabel,
            model: modelLabel,
          });
        } catch (error) {
          // The caller has already settled this request. A second error would surface as a global alert.
          if (controller.signal.aborted) {
            log.info("voice transcription cancelled", { reason: this.closed ? "shutdown" : controller.signal.reason, durationMs: Date.now() - startedAt });
            return;
          }
          log.warn("voice transcribe failed", {
            useLocal,
            model: useLocal ? config.local.modelId : (cmd.profileId ?? config.activeProfileId),
            backend: useLocal ? (config.local.computeBackend ?? "cpu") : "cloud",
            durationMs: Date.now() - startedAt,
            recording,
            err: error instanceof Error ? error.message : String(error),
          });
          throw error;
        } finally {
          this.activeTranscriptions.delete(cmd.requestId);
          if (useLocal && this.activeTranscriptions.size === 0) this.releaseModel();
          else if (this.refreshPending) this.syncWarmModel();
        }
        return;
      }
    }
  }
}
