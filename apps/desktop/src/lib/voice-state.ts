import { useSyncExternalStore } from "react";
import {
  createDefaultVoiceConfig,
  localModelSpecById,
  voiceTranscriptionTimeoutMs,
  type LocalWhisperBackend,
  type LocalWhisperMirror,
  type LocalWhisperModelId,
  type RuntimeCommand,
  type RuntimeEvent,
  type VoiceConfigInfo,
  type VoiceProgressInfo,
  type VoiceStatusInfo,
} from "@qone/protocol";
import { invoke } from "./desktop-bridge";
import { hasDesktopBridge, useStore } from "../store";
import { translateCurrent as t } from "../localization";

export type VoiceTranscriptionStage = Extract<RuntimeEvent, { type: "voice.transcribe.stage" }>["stage"];

export interface VoiceTranscriptionOutcome {
  text: string;
  durationMs: number;
  provider: string;
  model: string;
}

export interface VoiceClientSnapshot {
  status: VoiceStatusInfo;
  loaded: boolean;
  progress: VoiceProgressInfo | null;
}

const STATUS_CACHE_KEY = "qone-voice-status";

function defaultStatus(): VoiceStatusInfo {
  return {
    config: createDefaultVoiceConfig(),
    local: {
      supported: true,
      activeBackend: "cpu",
      installedBackends: [],
      supportedBackends: ["cpu"],
      binaryInstalled: false,
      activeModelInstalled: false,
      installedModels: [],
      modelsDir: "",
      downloading: false,
    },
    configuredKeyProfileIds: [],
    configuredAppKeyProfileIds: [],
    ready: false,
  };
}

function readCachedStatus(): VoiceStatusInfo | null {
  try {
    const raw = window.localStorage.getItem(STATUS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as VoiceStatusInfo;
    if (parsed?.config && Array.isArray(parsed.config.profiles) && parsed.local) {
      const computeBackend = parsed.config.local?.computeBackend ?? "cpu";
      return {
        ...parsed,
        config: {
          ...parsed.config,
          local: { ...parsed.config.local, computeBackend },
        },
        local: {
          ...parsed.local,
          activeBackend: parsed.local.activeBackend ?? computeBackend,
          installedBackends: Array.isArray(parsed.local.installedBackends) ? parsed.local.installedBackends : [],
          supportedBackends: Array.isArray(parsed.local.supportedBackends) ? parsed.local.supportedBackends : ["cpu"],
          downloading: false,
        },
      };
    }
  } catch { /* ignore */ }
  return null;
}

let snapshot: VoiceClientSnapshot = {
  status: readCachedStatus() ?? defaultStatus(),
  loaded: false,
  progress: null,
};

const listeners = new Set<() => void>();
const pendingStatus = new Map<string, { resolve: (status: VoiceStatusInfo) => void; reject: (error: Error) => void }>();
const pendingTranscribe = new Map<string, { resolve: (result: VoiceTranscriptionOutcome) => void; reject: (error: Error) => void; onStage?: (stage: VoiceTranscriptionStage) => void }>();
// A failure already in flight when the composer closes still belongs to this feature, not the global banner.
const transcriptionPrefix = "voice.transcribe:";

function notify() {
  for (const listener of listeners) listener();
}

function setSnapshot(next: VoiceClientSnapshot) {
  snapshot = next;
  try {
    window.localStorage.setItem(STATUS_CACHE_KEY, JSON.stringify(next.status));
  } catch { /* ignore */ }
  notify();
}

export function getVoiceSnapshot(): VoiceClientSnapshot {
  return snapshot;
}

export function subscribeVoiceState(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useVoiceState(): VoiceClientSnapshot {
  return useSyncExternalStore(subscribeVoiceState, getVoiceSnapshot, getVoiceSnapshot);
}

function sendRuntime(command: RuntimeCommand): Promise<boolean> {
  return useStore.getState().send(command);
}

function sendStatusCommand(
  build: (requestId: string) => RuntimeCommand,
  timeoutMs: number,
  requestId: string = crypto.randomUUID(),
): Promise<VoiceStatusInfo> {
  const command = build(requestId);
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      pendingStatus.delete(requestId);
      reject(new Error(t("voice.errorTimeout")));
    }, timeoutMs);
    pendingStatus.set(requestId, {
      resolve: (status) => {
        window.clearTimeout(timer);
        pendingStatus.delete(requestId);
        resolve(status);
      },
      reject: (error) => {
        window.clearTimeout(timer);
        pendingStatus.delete(requestId);
        reject(error);
      },
    });
    void sendRuntime(command).then(
      (ok) => {
        if (!ok) dispatchVoiceError(requestId, t("error.runtimeUnavailable"));
      },
      () => dispatchVoiceError(requestId, t("error.runtimeUnavailable")),
    );
  });
}

export function requestVoiceStatus(): Promise<VoiceStatusInfo> {
  return sendStatusCommand((requestId) => ({ type: "voice.status", requestId }), 15_000);
}

/** 开始录音时按需触发本地语音模型预热，避免程序空闲常驻内存。 */
export function prewarmVoiceModel(): void {
  const { local, refine } = snapshot.status.config;
  if (!local.enabled && !refine) return;
  void sendRuntime({ type: "voice.prewarm", requestId: crypto.randomUUID() });
}

/** 取消或放弃录音时立即释放已预热的本地语音进程。 */
export function releaseVoiceModel(): void {
  if (!snapshot.status.config.local.enabled) return;
  void sendRuntime({ type: "voice.prewarm", requestId: crypto.randomUUID(), release: true });
}

export function saveVoiceConfig(config: VoiceConfigInfo): Promise<VoiceStatusInfo> {
  // 乐观更新本地快照，保证开关和选项切换零延迟反馈
  setSnapshot({ ...snapshot, status: { ...snapshot.status, config } });
  return sendStatusCommand((requestId) => ({ type: "voice.config.set", requestId, config }), 15_000);
}

export function installLocalWhisper(
  modelId?: LocalWhisperModelId,
  mirror?: LocalWhisperMirror,
  computeBackend?: LocalWhisperBackend,
): Promise<VoiceStatusInfo> {
  const requestId = crypto.randomUUID();
  setSnapshot({
    ...snapshot,
    status: { ...snapshot.status, local: { ...snapshot.status.local, downloading: true } },
    progress: { requestId, stage: "manifest", percent: 1, modelId: modelId ?? snapshot.status.config.local.modelId },
  });
  return sendStatusCommand(
    (id) => ({
      type: "voice.local.install",
      requestId: id,
      ...(modelId ? { modelId } : {}),
      ...(mirror ? { mirror } : {}),
      ...(computeBackend ? { computeBackend } : {}),
    }),
    30 * 60_000,
    requestId,
  );
}

export function cancelLocalWhisperInstall(): Promise<VoiceStatusInfo> {
  return sendStatusCommand((requestId) => ({ type: "voice.local.cancel", requestId }), 15_000);
}

export function deleteLocalWhisperModel(modelId: LocalWhisperModelId): Promise<VoiceStatusInfo> {
  return sendStatusCommand((requestId) => ({ type: "voice.local.delete-model", requestId, modelId }), 15_000);
}

export function deleteLocalWhisperEngine(engineId: string): Promise<VoiceStatusInfo> {
  return sendStatusCommand((requestId) => ({ type: "voice.local.delete-engine", requestId, engineId }), 15_000);
}

export async function saveVoiceSecret(secretKey: string, value: string): Promise<VoiceStatusInfo> {
  const trimmed = value.trim();
  if (hasDesktopBridge()) {
    await invoke("secret_set", { key: secretKey, value: trimmed });
  }
  await sendRuntime({ type: "secret.set", requestId: crypto.randomUUID(), key: secretKey, value: trimmed });
  return requestVoiceStatus();
}

export async function deleteVoiceSecret(secretKey: string): Promise<VoiceStatusInfo> {
  if (hasDesktopBridge()) {
    await invoke("secret_delete", { key: secretKey }).catch(() => undefined);
  }
  await sendRuntime({ type: "secret.delete", requestId: crypto.randomUUID(), key: secretKey });
  return requestVoiceStatus();
}

export function transcribeVoiceAudio(options: {
  audioBase64: string;
  mimeType: string;
  language?: string;
  prompt?: string;
  useLocal?: boolean;
  profileId?: string;
  /** Conversation being dictated into; the runtime reads its recent messages as proofreading context. */
  sessionId?: string;
  /** Recognition is done and the background model is proofreading. */
  onStage?: (stage: VoiceTranscriptionStage) => void;
}): { requestId: string; promise: Promise<VoiceTranscriptionOutcome>; cancel: (reason?: "user" | "unmount") => void } {
  const requestId = transcriptionPrefix + crypto.randomUUID();
  const local = snapshot.status.config.local;
  const isQwen = (options.useLocal ?? local.enabled) && ["qwen3-asr", "funasr-nano"].includes(localModelSpecById(local.modelId).sherpaKind ?? "");
  let settled = false;
  const promise = new Promise<VoiceTranscriptionOutcome>((resolve, reject) => {
    const timer = window.setTimeout(() => {
      if (settled) return;
      settled = true;
      pendingTranscribe.delete(requestId);
      void sendRuntime({ type: "voice.transcribe.cancel", requestId: crypto.randomUUID(), targetRequestId: requestId, reason: "timeout" });
      reject(new Error(t("voice.errorTimeout")));
    }, voiceTranscriptionTimeoutMs(isQwen ? options.audioBase64.length * 3 / 4 : 0));
    pendingTranscribe.set(requestId, {
      onStage: options.onStage,
      resolve: (result) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        pendingTranscribe.delete(requestId);
        resolve(result);
      },
      reject: (error) => {
        if (settled) return;
        settled = true;
        window.clearTimeout(timer);
        pendingTranscribe.delete(requestId);
        reject(error);
      },
    });
    void sendRuntime({
      type: "voice.transcribe",
      requestId,
      audioBase64: options.audioBase64,
      mimeType: options.mimeType,
      ...(options.language ? { language: options.language } : {}),
      ...(options.prompt !== undefined ? { prompt: options.prompt } : {}),
      ...(options.useLocal !== undefined ? { useLocal: options.useLocal } : {}),
      ...(options.profileId ? { profileId: options.profileId } : {}),
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    }).then(
      (ok) => {
        if (!ok) dispatchVoiceError(requestId, t("error.runtimeUnavailable"));
      },
      () => dispatchVoiceError(requestId, t("error.runtimeUnavailable")),
    );
  });

  const cancel = (reason: "user" | "unmount" = "user") => {
    const entry = pendingTranscribe.get(requestId);
    if (!entry) return;
    void sendRuntime({ type: "voice.transcribe.cancel", requestId: crypto.randomUUID(), targetRequestId: requestId, reason });
    entry.reject(new Error(t("voice.errorCancelled")));
  };

  return { requestId, promise, cancel };
}

export function dispatchVoiceStatus(message: Extract<RuntimeEvent, { type: "voice.status" }>): void {
  const nextProgress = message.status.local.downloading ? snapshot.progress : null;
  setSnapshot({ status: message.status, loaded: true, progress: nextProgress });
  if (message.requestId) {
    pendingStatus.get(message.requestId)?.resolve(message.status);
  }
}

export function dispatchVoiceProgress(progress: VoiceProgressInfo): void {
  const doneOrError = progress.stage === "done" || progress.stage === "error";
  setSnapshot({
    ...snapshot,
    progress: doneOrError ? null : progress,
    status: {
      ...snapshot.status,
      local: { ...snapshot.status.local, downloading: !doneOrError },
    },
  });
}

export function dispatchVoiceStage(message: Extract<RuntimeEvent, { type: "voice.transcribe.stage" }>): void {
  pendingTranscribe.get(message.requestId)?.onStage?.(message.stage);
}

export function dispatchVoiceTranscribed(message: Extract<RuntimeEvent, { type: "voice.transcribed" }>): void {
  pendingTranscribe.get(message.requestId)?.resolve({
    text: message.text,
    durationMs: message.durationMs,
    provider: message.provider,
    model: message.model,
  });
}

export function dispatchVoiceError(requestId: string | undefined, message: string): boolean {
  if (!requestId) return false;
  const statusReq = pendingStatus.get(requestId);
  if (statusReq) {
    if (snapshot.status.local.downloading) {
      setSnapshot({
        ...snapshot,
        status: { ...snapshot.status, local: { ...snapshot.status.local, downloading: false } },
      });
    }
    statusReq.reject(new Error(message));
    return true;
  }
  const transcribeReq = pendingTranscribe.get(requestId);
  if (transcribeReq) {
    transcribeReq.reject(new Error(message));
    return true;
  }
  return requestId.startsWith(transcriptionPrefix);
}

export function resetVoiceRequests(): void {
  const err = new Error(t("error.runtimeExited"));
  for (const entry of pendingStatus.values()) entry.reject(err);
  pendingStatus.clear();
  for (const entry of pendingTranscribe.values()) entry.reject(err);
  pendingTranscribe.clear();
  if (snapshot.status.local.downloading || snapshot.progress) {
    setSnapshot({
      ...snapshot,
      progress: null,
      status: { ...snapshot.status, local: { ...snapshot.status.local, downloading: false } },
    });
  }
}

/** 仅用于单元测试重置状态。 */
export function _resetVoiceStateForTest(custom?: Partial<VoiceStatusInfo>): void {
  pendingStatus.clear();
  pendingTranscribe.clear();
  snapshot = {
    status: { ...defaultStatus(), ...custom },
    loaded: Boolean(custom),
    progress: null,
  };
  notify();
}
