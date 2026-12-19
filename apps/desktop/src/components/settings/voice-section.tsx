import { useEffect, useRef, useState } from "react";
import { Check, Cpu, Download, ExternalLink, FolderOpen, LoaderCircle, Mic, Plus, Settings2, Square, Trash2 } from "lucide-react";
import { invoke, isDesktop, openUrl } from "../../lib/desktop-bridge";
import {
  LOCAL_WHISPER_BACKEND_SPECS,
  LOCAL_WHISPER_MODELS,
  VOICE_LANGUAGE_OPTIONS,
  localModelSpecById,
  voicePresetById,
  type LocalWhisperBackend,
  type LocalWhisperMirror,
  type LocalWhisperModelId,
  type VoiceConfigInfo,
  type VoiceLocalInstalledEngineItem,
  type VoiceLocalInstalledModelItem,
  type VoiceProviderProfile,
} from "@qone/protocol";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { encodeRecordedChunks, ScrollingWaveformRenderer, VoiceRecorder } from "../../lib/voice-audio";
import { normalizeMicError } from "../assistant-ui/composer-dictation";
import {
  cancelLocalWhisperInstall,
  deleteLocalWhisperEngine,
  deleteLocalWhisperModel,
  installLocalWhisper,
  requestVoiceStatus,
  saveVoiceConfig,
  transcribeVoiceAudio,
  useVoiceState,
} from "../../lib/voice-state";
import { cn } from "../../lib/utils";
import { useLocale } from "../../localization";
import { QoneSelect } from "../ui/Select";
import { ProviderLogo } from "./ProviderLogo";
import { SectionHeader, SettingsPageHeader } from "./settings-chrome";
import { VoiceProviderDialog } from "./voice-provider-dialog";
import "./voice-section.css";

function formatBytesMB(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function VoiceSection() {
  const { t, locale } = useLocale();
  const isZh = locale === "zh-CN";
  const { status, progress } = useVoiceState();
  const { config, local } = status;

  const [editingProfile, setEditingProfile] = useState<VoiceProviderProfile | null>(null);
  const [creatingCustom, setCreatingCustom] = useState(false);
  const [editingModelProfileId, setEditingModelProfileId] = useState<string | null>(null);
  const [customModelDraft, setCustomModelDraft] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [promptDraft, setPromptDraft] = useState(config.prompt);
  const [threadsDraft, setThreadsDraft] = useState(config.local.threads ? String(config.local.threads) : "");
  const [binaryPathDraft, setBinaryPathDraft] = useState(config.local.binaryPath ?? "");
  const [modelPathDraft, setModelPathDraft] = useState(config.local.modelPath ?? "");

  // 即时试录测试状态
  const [testPhase, setTestPhase] = useState<"idle" | "recording" | "transcribing">("idle");
  const [testOutput, setTestOutput] = useState<{ text: string; meta: string } | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const testCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const testRecorderRef = useRef<VoiceRecorder | null>(null);
  const testRendererRef = useRef<ScrollingWaveformRenderer | null>(null);
  const testRafRef = useRef<number | null>(null);
  const testCancelRef = useRef<(() => void) | null>(null);

  useEffect(() => {
    void requestVoiceStatus().catch(() => undefined);
  }, []);

  useEffect(() => {
    setPromptDraft(config.prompt);
    setThreadsDraft(config.local.threads ? String(config.local.threads) : "");
    setBinaryPathDraft(config.local.binaryPath ?? "");
    setModelPathDraft(config.local.modelPath ?? "");
  }, [config.prompt, config.local.threads, config.local.binaryPath, config.local.modelPath]);

  useEffect(() => () => {
    if (testRafRef.current !== null) window.cancelAnimationFrame(testRafRef.current);
    testRecorderRef.current?.abort();
    testCancelRef.current?.();
  }, []);

  const persistConfig = async (next: VoiceConfigInfo) => {
    setLocalError(null);
    try {
      await saveVoiceConfig(next);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t("voice.saveFailed"));
    }
  };

  const toggleLocalEnabled = async () => {
    const nextEnabled = !config.local.enabled;
    const nextConfig: VoiceConfigInfo = { ...config, local: { ...config.local, enabled: nextEnabled } };
    await persistConfig(nextConfig);
    // 打开内置本地模型开关且当前模型尚未下载时，自动开始一键拉取引擎与模型
    if (nextEnabled && (!local.binaryInstalled || !local.activeModelInstalled) && !local.downloading) {
      void handleInstallLocal(config.local.modelId, config.local.mirror, config.local.computeBackend ?? "cpu");
    }
  };

  const handleInstallLocal = async (
    modelId: LocalWhisperModelId = config.local.modelId,
    mirror: LocalWhisperMirror = config.local.mirror,
    computeBackend: LocalWhisperBackend = config.local.computeBackend ?? "cpu",
  ) => {
    setLocalError(null);
    try {
      await installLocalWhisper(modelId, mirror, computeBackend);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : t("voice.localDownloadFailed"));
    }
  };

  const handleDeleteLocalModel = async (modelId: LocalWhisperModelId) => {
    const spec = localModelSpecById(modelId);
    if (!await confirmDestructiveAction(t("voice.deleteLocalModelConfirm", { name: isZh ? spec.labelZh : spec.labelEn }))) return;
    setLocalError(null);
    await deleteLocalWhisperModel(modelId).catch((err) => {
      setLocalError(err instanceof Error ? err.message : t("voice.saveFailed"));
    });
  };

  const handleDeleteLocalEngine = async (engine: VoiceLocalInstalledEngineItem) => {
    const label = isZh ? engine.labelZh : engine.labelEn;
    if (!await confirmDestructiveAction(t("voice.deleteLocalEngineConfirm", { name: label }))) return;
    setLocalError(null);
    await deleteLocalWhisperEngine(engine.id).catch((err) => {
      setLocalError(err instanceof Error ? err.message : t("voice.saveFailed"));
    });
  };

  const handleOpenStorageDir = () => {
    if (!isDesktop() || !local.modelsDir) return;
    void invoke("shell_open_path", { path: local.modelsDir }).catch(() => undefined);
  };

  const resolveOptimalBackendForModel = (modelId: LocalWhisperModelId): LocalWhisperBackend => {
    const targetSpec = localModelSpecById(modelId);
    // ONNX INT8 模型在 CPU 轻量版下速度显著快于 CUDA；Whisper 大模型在有 NVIDIA 独显时优先启用推荐的 CUDA 后端。
    if (targetSpec.engine === "sherpa") return "cpu";
    const current = config.local.computeBackend ?? local.activeBackend ?? "cpu";
    if (current === "cuda-12" || current === "cuda-11") return current;
    if (local.gpu && (local.supportedBackends ?? []).includes(local.gpu.recommendedBackend)) {
      return local.gpu.recommendedBackend;
    }
    return current;
  };

  const handleSelectLocalModel = (modelId: LocalWhisperModelId, enableLocal?: boolean) => {
    const computeBackend = resolveOptimalBackendForModel(modelId);
    void persistConfig({
      ...config,
      local: {
        ...config.local,
        ...(enableLocal ? { enabled: true } : {}),
        modelId,
        computeBackend,
      },
    });
  };

  const handleSwitchStoredModel = (modelId: LocalWhisperModelId) => {
    handleSelectLocalModel(modelId, true);
  };

  const handleSwitchStoredEngine = (engine: VoiceLocalInstalledEngineItem) => {
    if (!engine.backend) return;
    void persistConfig({
      ...config,
      local: { ...config.local, computeBackend: engine.backend },
    });
  };

  const selectCloudProvider = async (profileId: string) => {
    await persistConfig({
      ...config,
      activeProfileId: profileId,
      local: { ...config.local, enabled: false },
    });
  };

  const changeProviderModel = async (profileId: string, model: string) => {
    const trimmed = model.trim();
    if (!trimmed) return;
    await persistConfig({
      ...config,
      profiles: config.profiles.map((p) => (p.id === profileId ? { ...p, model: trimmed } : p)),
    });
  };

  const commitInlineCustomModel = (profile: VoiceProviderProfile) => {
    const trimmed = customModelDraft.trim();
    setEditingModelProfileId(null);
    if (trimmed && trimmed !== profile.model) {
      void changeProviderModel(profile.id, trimmed);
    }
  };

  const handleSaveProfile = async (updated: VoiceProviderProfile) => {
    const exists = config.profiles.some((p) => p.id === updated.id);
    const profiles = exists
      ? config.profiles.map((p) => (p.id === updated.id ? updated : p))
      : [...config.profiles, updated];
    await persistConfig({
      ...config,
      profiles,
      ...(creatingCustom ? { activeProfileId: updated.id, local: { ...config.local, enabled: false } } : {}),
    });
  };

  const handleDeleteProfile = async (target: VoiceProviderProfile) => {
    const remaining = config.profiles.filter((p) => p.id !== target.id);
    if (!remaining.length) return;
    await persistConfig({
      ...config,
      profiles: remaining,
      activeProfileId: config.activeProfileId === target.id ? remaining[0]!.id : config.activeProfileId,
    });
  };

  const openNewCustomProvider = () => {
    setCreatingCustom(true);
    setEditingProfile({
      id: `custom-${crypto.randomUUID().slice(0, 8)}`,
      presetId: "custom-openai",
      name: t("voice.customProviderDefaultName"),
      protocol: "openai-whisper",
      baseUrl: "http://127.0.0.1:8000/v1",
      model: "whisper-1",
      custom: true,
    });
  };

  const saveLocalAdvanced = () => {
    const parsedThreads = threadsDraft.trim() ? Number.parseInt(threadsDraft.trim(), 10) : undefined;
    const validThreads = parsedThreads && Number.isInteger(parsedThreads) && parsedThreads >= 1 && parsedThreads <= 64
      ? parsedThreads
      : undefined;
    void persistConfig({
      ...config,
      local: {
        ...config.local,
        threads: validThreads,
        binaryPath: binaryPathDraft.trim() || undefined,
        modelPath: modelPathDraft.trim() || undefined,
      },
    });
  };

  const stopTestWaveform = () => {
    if (testRafRef.current !== null) {
      window.cancelAnimationFrame(testRafRef.current);
      testRafRef.current = null;
    }
    testRendererRef.current = null;
  };

  const handleToggleTest = async () => {
    if (testPhase === "transcribing") {
      testCancelRef.current?.();
      testCancelRef.current = null;
      setTestPhase("idle");
      return;
    }
    if (testPhase === "recording") {
      stopTestWaveform();
      const recorder = testRecorderRef.current;
      testRecorderRef.current = null;
      if (!recorder) {
        setTestPhase("idle");
        return;
      }
      const raw = recorder.stopRaw();
      if (raw.durationMs < 250) {
        setTestError(t("voice.tooShort"));
        setTestPhase("idle");
        return;
      }
      setTestPhase("transcribing");
      setTestError(null);
      await new Promise<void>((resolve) => { window.requestAnimationFrame(() => window.setTimeout(resolve, 0)); });
      const recorded = encodeRecordedChunks(raw.chunks, raw.sampleRate, raw.durationMs);
      const req = transcribeVoiceAudio({ audioBase64: recorded.audioBase64, mimeType: recorded.mimeType });
      testCancelRef.current = req.cancel;
      try {
        const res = await req.promise;
        testCancelRef.current = null;
        setTestOutput({
          text: res.text || t("voice.emptyResult"),
          meta: `${res.provider} · ${res.model} · ${res.durationMs} ms`,
        });
      } catch (err) {
        testCancelRef.current = null;
        setTestError(err instanceof Error ? err.message : t("voice.transcribeFailed"));
      } finally {
        setTestPhase("idle");
      }
      return;
    }

    setTestError(null);
    setTestOutput(null);
    const recorder = new VoiceRecorder();
    testRecorderRef.current = recorder;
    try {
      const renderer = new ScrollingWaveformRenderer();
      testRendererRef.current = renderer;
      await recorder.start((level) => renderer.receive(level));
      setTestPhase("recording");
      let lastTs = performance.now();
      const step = (now: number) => {
        renderer.advance(now - lastTs, false);
        if (testCanvasRef.current) renderer.draw(testCanvasRef.current, false);
        lastTs = now;
        testRafRef.current = window.requestAnimationFrame(step);
      };
      testRafRef.current = window.requestAnimationFrame(step);
    } catch (err) {
      recorder.abort();
      testRecorderRef.current = null;
      setTestError(normalizeMicError(err, t));
      setTestPhase("idle");
    }
  };

  const activeBackend: LocalWhisperBackend = config.local.computeBackend ?? local.activeBackend ?? "cpu";
  const selectedModelSpec = localModelSpecById(config.local.modelId);
  const isSherpaModel = selectedModelSpec.engine === "sherpa";
  const effectiveSherpaBackend: LocalWhisperBackend = activeBackend === "cuda-12" || activeBackend === "cuda-11" ? "cuda-12" : "cpu";
  const effectiveBackend: LocalWhisperBackend = isSherpaModel ? effectiveSherpaBackend : activeBackend;
  const isGpuBackend = effectiveBackend === "cuda-12" || effectiveBackend === "cuda-11";
  const localReady = local.binaryInstalled && local.activeModelInstalled;
  const visibleLocalModels = LOCAL_WHISPER_MODELS.filter((spec) => !spec.legacy || spec.id === config.local.modelId);
  const installedModelItems: VoiceLocalInstalledModelItem[] = local.installedModelItems ?? [];
  const installedEngineItems: VoiceLocalInstalledEngineItem[] = local.installedEngineItems ?? [];
  const hasStoredFiles = installedModelItems.length > 0 || installedEngineItems.length > 0;
  const installedBackends = local.installedBackends ?? [];
  const supportedBackends = local.supportedBackends ?? ["cpu"];
  const backendSpecsForActive = isSherpaModel
    ? [
        {
          id: "cpu" as const,
          labelZh: "CPU 轻量版（约 26 MB）",
          labelEn: "CPU Lightweight (~26 MB)",
          descZh: "INT8 量化模型实测首选（启用常驻热加载，Qwen3-ASR 约 1 秒出字、SenseVoice 0.2 秒出字）",
          descEn: "Fastest for INT8 ONNX models with warm caching (~1s Qwen3-ASR, ~0.2s SenseVoice)",
        },
        {
          id: "cuda-12" as const,
          labelZh: "NVIDIA GPU (CUDA 12 · 实验性)",
          labelEn: "NVIDIA GPU (CUDA 12 · Experimental)",
          descZh: "ONNX Runtime CUDA 12（INT8 动态量化算子在 CUDA 上跨内存搬运开销大，实测慢于 CPU 轻量版）",
          descEn: "ONNX Runtime CUDA 12 (Note: INT8 quantized ONNX ops are typically slower on CUDA than CPU)",
        },
      ]
    : LOCAL_WHISPER_BACKEND_SPECS;
  const recommendedGpuBackend: LocalWhisperBackend | undefined = local.gpu
    ? (isSherpaModel ? "cpu" : local.gpu.recommendedBackend)
    : undefined;
  const recommendedGpuSpec = recommendedGpuBackend
    ? backendSpecsForActive.find((item) => item.id === recommendedGpuBackend)
    : undefined;
  const canQuickSwitchGpu = Boolean(
    local.gpu
    && !isSherpaModel
    && recommendedGpuBackend
    && !isGpuBackend
    && supportedBackends.includes(recommendedGpuBackend),
  );

  const selectComputeBackend = (computeBackend: LocalWhisperBackend) => {
    const switchingToGpu = computeBackend === "cuda-12" || computeBackend === "cuda-11";
    // 切换至独显加速时，若当前模型属于入门旧版则同步升级至 Large V3 Turbo (Q5)。
    const nextModelId: LocalWhisperModelId = switchingToGpu && (config.local.modelId === "tiny" || config.local.modelId === "base")
      ? "large-v3-turbo-q5_0"
      : config.local.modelId;
    void persistConfig({
      ...config,
      local: { ...config.local, computeBackend, modelId: nextModelId },
    });
  };

  return (
    <>
      <SettingsPageHeader>
        <SectionHeader eyebrow={t("voice.eyebrow")} title={t("voice.title")}>
          {t("voice.subtitle")}
        </SectionHeader>
      </SettingsPageHeader>

      <div className="voice-settings-stack">
        {/* 1. 内置本地语音模型（whisper.cpp 一键开关） */}
        <section className={cn("voice-card", config.local.enabled && "is-active")}>
          <div className="voice-card-head">
            <div>
              <div className="voice-card-title-row">
                <h3>{t("voice.localTitle")}</h3>
                {local.downloading ? (
                  <span className="voice-badge is-warn">
                    <LoaderCircle size={12} className="animate-spin" />
                    {t("voice.localDownloading")}
                  </span>
                ) : localReady ? (
                  <span className="voice-badge is-ready">
                    <Check size={12} />
                    {t("voice.localReady")}
                  </span>
                ) : (
                  <span className="voice-badge">{t("voice.localNotDownloaded")}</span>
                )}
                {config.local.enabled && (
                  <span className="voice-badge is-active">{t("voice.currentActive")}</span>
                )}
              </div>
              <p className="voice-card-desc">{t("voice.localDescription")}</p>
            </div>
            <button
              type="button"
              role="switch"
              aria-label={t("voice.localToggleAria")}
              aria-checked={config.local.enabled}
              className={cn("settings-switch", config.local.enabled && "is-on")}
              onClick={() => void toggleLocalEnabled()}
            >
              <span />
            </button>
          </div>

          {local.gpu && (
            <div className="voice-gpu-banner">
              <div className="voice-gpu-info">
                <Cpu size={14} className="shrink-0" />
                <span>
                  {t("voice.gpuDetected", {
                    name: local.gpu.name,
                    vram: local.gpu.vramMB ? ` · ${(local.gpu.vramMB / 1024).toFixed(1)} GB` : "",
                  })}
                </span>
              </div>
              {canQuickSwitchGpu && recommendedGpuSpec && (
                <button
                  type="button"
                  className="voice-mini-btn"
                  onClick={() => selectComputeBackend(recommendedGpuSpec.id)}
                >
                  {t("voice.gpuSwitchBtn", { backend: isZh ? recommendedGpuSpec.labelZh : recommendedGpuSpec.labelEn })}
                </button>
              )}
            </div>
          )}

          <div className="voice-local-setup">
            <div className="voice-local-grid">
              <div className="voice-field">
                <span className="voice-field-label">{t("voice.localModelLabel")}</span>
                <QoneSelect
                  value={config.local.modelId}
                  onChange={(value) => handleSelectLocalModel(value as LocalWhisperModelId)}
                  options={visibleLocalModels.map((spec) => {
                    const installed = local.installedModels.includes(spec.id);
                    const sizeLabel = spec.sizeMB >= 1024 ? `${(spec.sizeMB / 1024).toFixed(1)} GB` : `${spec.sizeMB} MB`;
                    const tags = [
                      spec.recommended ? t("voice.recommendedTag") : "",
                      spec.gpuRecommended ? t("voice.gpuTag") : "",
                      installed ? t("voice.installedTag") : "",
                    ].filter(Boolean);
                    return {
                      value: spec.id,
                      label: `${isZh ? spec.labelZh : spec.labelEn} (${sizeLabel})${tags.length ? ` · ${tags.join(" / ")}` : ""}`,
                      description: isZh ? spec.descZh : spec.descEn,
                    };
                  })}
                  ariaLabel={t("voice.localModelLabel")}
                />
              </div>

              <div className="voice-field">
                <span className="voice-field-label">{t("voice.localBackendLabel")}</span>
                <QoneSelect
                  value={effectiveBackend}
                  onChange={(value) => selectComputeBackend(value as LocalWhisperBackend)}
                  options={backendSpecsForActive.map((spec) => {
                    const installed = installedBackends.includes(spec.id);
                    const supported = supportedBackends.includes(spec.id);
                    const isRecommended = recommendedGpuBackend === spec.id && supported;
                    const tags = [
                      installed ? t("voice.installedTag") : "",
                      isRecommended ? t("voice.recommendedTag") : "",
                      !supported ? t("voice.unsupportedBackendTag") : "",
                    ].filter(Boolean);
                    return {
                      value: spec.id,
                      label: `${isZh ? spec.labelZh : spec.labelEn}${tags.length ? ` · ${tags.join(" / ")}` : ""}`,
                      description: isZh ? spec.descZh : spec.descEn,
                    };
                  })}
                  ariaLabel={t("voice.localBackendLabel")}
                />
              </div>

              {!isSherpaModel && (
                <div className="voice-field">
                  <span className="voice-field-label">{t("voice.localMirrorLabel")}</span>
                  <QoneSelect
                    value={config.local.mirror}
                    onChange={(value) => {
                      void persistConfig({ ...config, local: { ...config.local, mirror: value as LocalWhisperMirror } });
                    }}
                    options={[
                      { value: "auto", label: t("voice.mirrorAuto") },
                      { value: "hf-mirror", label: t("voice.mirrorHfMirror") },
                      { value: "huggingface", label: t("voice.mirrorHuggingFace") },
                    ]}
                    ariaLabel={t("voice.localMirrorLabel")}
                  />
                </div>
              )}
            </div>

            {isSherpaModel && isGpuBackend && (
              <p className="voice-local-hint">{t("voice.sherpaGpuHint")}</p>
            )}
            {!isSherpaModel && selectedModelSpec.gpuRecommended && !isGpuBackend && (
              <p className="voice-local-hint">{t("voice.gpuModelCpuHint")}</p>
            )}

            <div className="voice-local-actions">
              {local.downloading ? (
                <button type="button" className="voice-mini-btn is-danger" onClick={() => void cancelLocalWhisperInstall()}>
                  {t("voice.cancelDownload")}
                </button>
              ) : (
                <button
                  type="button"
                  className={cn("voice-mini-btn", !localReady && "is-primary")}
                  onClick={() => void handleInstallLocal()}
                >
                  <Download size={13} />
                  {localReady ? t("voice.localReverify") : t("voice.localDownloadBtn")}
                </button>
              )}
            </div>

            {progress && (
              <div className="voice-progress-wrap" role="status">
                <div className="voice-progress-head">
                  <span>{progress.message || t("voice.localDownloading")}</span>
                  <span>
                    {progress.downloadedBytes && progress.totalBytes
                      ? `${formatBytesMB(progress.downloadedBytes)} / ${formatBytesMB(progress.totalBytes)} (${progress.percent ?? 0}%)`
                      : typeof progress.percent === "number" ? `${progress.percent}%` : ""}
                  </span>
                </div>
                <div className="voice-progress-track">
                  <div className="voice-progress-fill" style={{ width: `${Math.min(100, Math.max(4, progress.percent ?? 10))}%` }} />
                </div>
              </div>
            )}

            {localError && <p className="settings-inline-status is-error" role="alert">{localError}</p>}
          </div>

          {hasStoredFiles && (
            <div className="voice-storage-section" data-voice-storage-manager>
              <div className="voice-storage-head">
                <div className="voice-storage-head-left">
                  <span className="voice-storage-title">{t("voice.storageTitle")}</span>
                  <span className="voice-badge">{installedModelItems.length + installedEngineItems.length}</span>
                  {typeof local.totalStorageBytes === "number" && local.totalStorageBytes > 0 && (
                    <span className="voice-storage-total">
                      {t("voice.storageTotal", { size: formatBytesMB(local.totalStorageBytes) })}
                    </span>
                  )}
                </div>
                {local.modelsDir && (
                  <button
                    type="button"
                    className="voice-storage-tool-btn"
                    onClick={handleOpenStorageDir}
                    title={local.modelsDir}
                  >
                    <FolderOpen size={12} />
                    {t("voice.storageOpenFolder")}
                  </button>
                )}
              </div>
              <div className="voice-storage-list">
                {installedModelItems.map((item) => {
                  const isCurrentModel = config.local.enabled && config.local.modelId === item.id;
                  return (
                    <div key={`model-${item.id}`} className={cn("voice-storage-row", isCurrentModel && "is-active")}>
                      <div className="voice-storage-meta">
                        <span className="voice-storage-tag">{t("voice.storageModelTag")}</span>
                        <span className="voice-storage-name">{isZh ? item.labelZh : item.labelEn}</span>
                        <span className="voice-storage-size">{formatBytesMB(item.sizeBytes)}</span>
                      </div>
                      <div className="voice-storage-actions">
                        <button
                          type="button"
                          className={cn("voice-storage-use-btn", isCurrentModel && "is-active")}
                          disabled={local.downloading || isCurrentModel}
                          onClick={() => handleSwitchStoredModel(item.id)}
                        >
                          {isCurrentModel ? <><Check size={12} />{t("voice.inUse")}</> : t("voice.storageSwitch")}
                        </button>
                        <button
                          type="button"
                          className="voice-storage-del-btn"
                          disabled={local.downloading}
                          onClick={() => void handleDeleteLocalModel(item.id)}
                        >
                          <Trash2 size={12} />
                          {t("common.delete")}
                        </button>
                      </div>
                    </div>
                  );
                })}
                {installedEngineItems.map((engine) => {
                  const matchesActiveEngine = engine.engine === selectedModelSpec.engine;
                  const isCurrentEngine = matchesActiveEngine && engine.backend === effectiveBackend;
                  return (
                    <div key={`engine-${engine.id}`} className={cn("voice-storage-row", isCurrentEngine && "is-active")}>
                      <div className="voice-storage-meta">
                        <span className="voice-storage-tag is-engine">{t("voice.storageEngineTag")}</span>
                        <span className="voice-storage-name">{isZh ? engine.labelZh : engine.labelEn}</span>
                        <span className="voice-storage-size">{formatBytesMB(engine.sizeBytes)}</span>
                      </div>
                      <div className="voice-storage-actions">
                        {engine.backend && (
                          <button
                            type="button"
                            className={cn("voice-storage-use-btn", isCurrentEngine && "is-active")}
                            disabled={local.downloading || isCurrentEngine}
                            onClick={() => handleSwitchStoredEngine(engine)}
                          >
                            {isCurrentEngine ? <><Check size={12} />{t("voice.inUse")}</> : t("voice.storageSwitch")}
                          </button>
                        )}
                        <button
                          type="button"
                          className="voice-storage-del-btn"
                          disabled={local.downloading}
                          onClick={() => void handleDeleteLocalEngine(engine)}
                        >
                          <Trash2 size={12} />
                          {t("common.delete")}
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          <details className="voice-advanced-details">
            <summary>{t("voice.localAdvancedSummary")}</summary>
            <div className="voice-advanced-body">
              <label className="voice-field">
                <span className="voice-field-label">{t("voice.localThreads")}</span>
                <input
                  className="voice-input"
                  type="number"
                  min={1}
                  max={64}
                  value={threadsDraft}
                  onChange={(e) => setThreadsDraft(e.target.value)}
                  onBlur={saveLocalAdvanced}
                  placeholder={t("voice.autoPlaceholder")}
                />
              </label>
              <label className="voice-field">
                <span className="voice-field-label">{t("voice.localCustomBinary")}</span>
                <input
                  className="voice-input"
                  value={binaryPathDraft}
                  onChange={(e) => setBinaryPathDraft(e.target.value)}
                  onBlur={saveLocalAdvanced}
                  placeholder={local.binaryPath || "whisper-cli.exe"}
                />
              </label>
              <label className="voice-field">
                <span className="voice-field-label">{t("voice.localCustomModel")}</span>
                <input
                  className="voice-input"
                  value={modelPathDraft}
                  onChange={(e) => setModelPathDraft(e.target.value)}
                  onBlur={saveLocalAdvanced}
                  placeholder={local.activeModelPath || "ggml-base.bin"}
                />
              </label>
              {local.modelsDir && (
                <div className="voice-advanced-path">
                  {t("voice.localStoragePath")}: <code>{local.modelsDir}</code>
                </div>
              )}
            </div>
          </details>
        </section>

        {/* 2. 主流云端语音服务商与模型 */}
        <section className="voice-card">
          <div className="voice-section-bar">
            <div>
              <h3>
                {t("voice.cloudTitle")}
                <span className="voice-badge">{config.profiles.length}</span>
              </h3>
              <p className="voice-section-hint">
                {config.local.enabled ? t("voice.cloudHintLocalOn") : t("voice.cloudHintActive")}
              </p>
            </div>
            <button type="button" className="voice-mini-btn" onClick={openNewCustomProvider}>
              <Plus size={13} />
              {t("voice.addCustomProvider")}
            </button>
          </div>

          <div className={cn("voice-provider-grid", config.local.enabled && "is-dimmed")}>
            {config.profiles.map((profile) => {
              const preset = voicePresetById(profile.presetId);
              const isSelected = !config.local.enabled && config.activeProfileId === profile.id;
              const hasKey = status.configuredKeyProfileIds.includes(profile.id);
              const hasAppKey = status.configuredAppKeyProfileIds.includes(profile.id);
              const credentialsReady = (!preset?.requiresApiKey || hasKey) && (!preset?.requiresAppKey || hasAppKey);
              const displayName = profile.custom ? profile.name : (preset ? (isZh ? preset.nameZh : preset.nameEn) : profile.name);
              const summary = preset ? (isZh ? preset.summaryZh : preset.summaryEn) : profile.baseUrl;

              return (
                <div key={profile.id} className={cn("voice-provider-card", isSelected && "is-active")}>
                  <div className="voice-provider-top">
                    <ProviderLogo name={displayName} baseUrl={preset?.brandHost || profile.baseUrl} />
                    <div className="voice-provider-meta">
                      <div className="voice-provider-name-row">
                        <span className="voice-provider-name">{displayName}</span>
                        {isSelected ? (
                          <span className="voice-badge is-active">{t("voice.currentActive")}</span>
                        ) : credentialsReady ? (
                          <span className="voice-badge is-ready">{t("voice.configuredBadge")}</span>
                        ) : (
                          <span className="voice-badge">{t("voice.unconfiguredBadge")}</span>
                        )}
                      </div>
                      <div className="voice-provider-sub">{summary}</div>
                      {editingModelProfileId === profile.id ? (
                        <div className="voice-provider-model-custom">
                          <input
                            className="voice-input voice-provider-model-input"
                            value={customModelDraft}
                            autoFocus
                            onFocus={(e) => e.currentTarget.select()}
                            onChange={(e) => setCustomModelDraft(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") {
                                e.preventDefault();
                                commitInlineCustomModel(profile);
                              } else if (e.key === "Escape") {
                                e.preventDefault();
                                setEditingModelProfileId(null);
                              }
                            }}
                            onBlur={() => commitInlineCustomModel(profile)}
                            placeholder={preset?.defaultModel || "whisper-1"}
                            aria-label={`${displayName} ${t("voice.modelId")}`}
                          />
                        </div>
                      ) : (
                        <div className="voice-provider-model-select">
                          <QoneSelect
                            value={profile.model}
                            onChange={(value) => {
                              if (value === "__custom_model__") {
                                setCustomModelDraft(profile.model);
                                setEditingModelProfileId(profile.id);
                                return;
                              }
                              void changeProviderModel(profile.id, value);
                            }}
                            options={[
                              ...(preset?.models ?? []).map((item) => ({
                                value: item.id,
                                label: item.label,
                                description: isZh ? item.noteZh : item.noteEn,
                              })),
                              ...(!(preset?.models ?? []).some((item) => item.id === profile.model) && profile.model
                                ? [{ value: profile.model, label: `${profile.model} · ${t("voice.customBadge")}` }]
                                : []),
                              {
                                value: "__custom_model__",
                                label: t("voice.customModelOption"),
                                description: t("voice.customModelHint"),
                              },
                            ]}
                            ariaLabel={`${displayName} ${t("voice.modelId")}`}
                          />
                        </div>
                      )}
                    </div>
                  </div>
                  <div className="voice-provider-footer">
                    <button
                      type="button"
                      className={cn("voice-mini-btn", isSelected && "is-primary")}
                      disabled={isSelected}
                      onClick={() => void selectCloudProvider(profile.id)}
                    >
                      {isSelected ? <><Check size={12} />{t("voice.inUse")}</> : t("voice.useProvider")}
                    </button>
                    <div className="voice-provider-btns">
                      {!credentialsReady && preset?.apiKeyUrl && (
                        <button type="button" className="voice-key-link" onClick={() => void openUrl(preset.apiKeyUrl!)}>
                          {t("voice.getApiKey")}
                          <ExternalLink size={11} aria-hidden="true" />
                        </button>
                      )}
                      <button
                        type="button"
                        className="voice-mini-btn"
                        onClick={() => {
                          setCreatingCustom(false);
                          setEditingProfile(profile);
                        }}
                      >
                        <Settings2 size={12} />
                        {t("voice.configureBtn")}
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        </section>

        {/* 3. 通用听写参数 & 即时麦克风试录 */}
        <section className="voice-card">
          <div className="voice-card-title-row">
            <h3>{t("voice.preferencesTitle")}</h3>
          </div>

          <div className="voice-prefs-grid">
            <div className="voice-field">
              <span className="voice-field-label">{t("voice.languageLabel")}</span>
              <QoneSelect
                value={VOICE_LANGUAGE_OPTIONS.some((item) => item.code === config.language) ? config.language : "auto"}
                onChange={(value) => void persistConfig({ ...config, language: value })}
                options={VOICE_LANGUAGE_OPTIONS.map((item) => ({
                  value: item.code,
                  label: isZh ? item.labelZh : item.labelEn,
                }))}
                ariaLabel={t("voice.languageLabel")}
              />
            </div>

            <div className="voice-field">
              <span className="voice-field-label">{t("voice.soundEffectsLabel")}</span>
              <div className="voice-switch-row" style={{ height: 34 }}>
                <span className="voice-card-desc" style={{ margin: 0 }}>{t("voice.soundEffectsDesc")}</span>
                <button
                  type="button"
                  role="switch"
                  aria-label={t("voice.soundEffectsLabel")}
                  aria-checked={config.soundEffects}
                  className={cn("settings-switch", config.soundEffects && "is-on")}
                  onClick={() => void persistConfig({ ...config, soundEffects: !config.soundEffects })}
                >
                  <span />
                </button>
              </div>
            </div>
          </div>

          <label className="voice-field">
            <span className="voice-field-label">{t("voice.promptLabel")}</span>
            <textarea
              className="voice-textarea"
              value={promptDraft}
              onChange={(e) => setPromptDraft(e.target.value)}
              onBlur={() => {
                if (promptDraft !== config.prompt) void persistConfig({ ...config, prompt: promptDraft });
              }}
              placeholder={t("voice.promptPlaceholder")}
            />
          </label>

          <div className="voice-test-box">
            <div className="voice-test-row">
              <button
                type="button"
                className={cn("voice-mini-btn", testPhase === "idle" && "is-primary")}
                disabled={!status.ready && testPhase === "idle"}
                onClick={() => void handleToggleTest()}
              >
                {testPhase === "recording" ? (
                  <><Square size={12} />{t("voice.testStopBtn")}</>
                ) : testPhase === "transcribing" ? (
                  <><LoaderCircle size={12} className="animate-spin" />{t("voice.cancelTranscription")}</>
                ) : (
                  <><Mic size={13} />{t("voice.testStartBtn")}</>
                )}
              </button>
              {testPhase === "recording" ? (
                <canvas ref={testCanvasRef} className="voice-test-canvas" aria-hidden="true" />
              ) : (
                <span className="voice-card-desc" style={{ margin: 0 }}>
                  {status.ready ? t("voice.testReadyHint") : t("voice.testNotReadyHint")}
                </span>
              )}
            </div>
            {testError && <p className="settings-inline-status is-error" role="alert" style={{ margin: 0 }}>{testError}</p>}
            {testOutput && (
              <div className="voice-test-output">
                <div>{testOutput.text}</div>
                <div className="voice-test-meta">{testOutput.meta}</div>
              </div>
            )}
          </div>
        </section>
      </div>

      <VoiceProviderDialog
        open={Boolean(editingProfile)}
        profile={editingProfile}
        isNewCustom={creatingCustom}
        hasApiKey={Boolean(editingProfile && status.configuredKeyProfileIds.includes(editingProfile.id))}
        hasAppKey={Boolean(editingProfile && status.configuredAppKeyProfileIds.includes(editingProfile.id))}
        onClose={() => {
          setEditingProfile(null);
          setCreatingCustom(false);
        }}
        onSave={handleSaveProfile}
        onDelete={handleDeleteProfile}
      />
    </>
  );
}
