import { useCallback, useEffect, useRef, useState } from "react";
import { AudioLines, Check, LoaderCircle, Sparkles } from "lucide-react";
import arrowUpIcon from "../../assets/codex-icons/arrow-up-lg-light-16.svg";
import checkIcon from "../../assets/codex-icons/checkmark-md-light-16.svg";
import micIcon from "../../assets/codex-icons/microphone-light-20.svg";
import retryIcon from "../../assets/codex-icons/arrow-rotate-counterclockwise-light-16.svg";
import xmarkIcon from "../../assets/codex-icons/xmark-md-light-16.svg";
import { TooltipIconButton } from "./tooltip-icon-button";
import { CodexIcon } from "../ui/CodexIcon";
import { useLocale } from "../../localization";
import { localModelSpecById } from "@qone/protocol";
import {
  encodeRecordedChunks,
  playDictationCue,
  ScrollingWaveformRenderer,
  VoiceRecorder,
  type RecordedAudioResult,
} from "../../lib/voice-audio";
import {
  prewarmVoiceModel,
  releaseVoiceModel,
  requestVoiceStatus,
  transcribeVoiceAudio,
  useVoiceState,
} from "../../lib/voice-state";
import { useStore } from "../../store";
import "./composer-dictation.css";

export type DictationPhase = "idle" | "starting" | "recording" | "transcribing" | "retry";
export type DictationSubmitAction = "insert" | "send";
/** While transcribing: speech recognition first, then optional proofreading by the background model. */
export type DictationStage = "recognizing" | "refining";

export interface ComposerDictationController {
  phase: DictationPhase;
  stage: DictationStage;
  refineEnabled: boolean;
  submitAction: DictationSubmitAction | null;
  elapsedSec: number;
  error: string | null;
  ready: boolean;
  activeEngineLabel: string;
  waveformCanvasRef: React.RefObject<HTMLCanvasElement | null>;
  startDictation: () => Promise<void>;
  stopDictation: (action: DictationSubmitAction | "abort") => Promise<void>;
  retryDictation: () => Promise<void>;
  clearError: () => void;
  openVoiceSettings: () => void;
}

function formatDuration(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return `${m}:${String(s).padStart(2, "0")}`;
}

function activeEngineName(voice: ReturnType<typeof useVoiceState>["status"]): string {
  if (voice.config.local.enabled) return localModelSpecById(voice.config.local.modelId).labelZh;
  const profile = voice.config.profiles.find((p) => p.id === voice.config.activeProfileId);
  return profile ? `${profile.name} · ${profile.model}` : "";
}

// 全局互斥锁：避免主会话与侧边聊天同时响应快捷键或抢占同一个麦克风设备
let activeDictationOwnerId: symbol | null = null;

export function normalizeMicError(error: unknown, t: ReturnType<typeof useLocale>["t"]): string {
  if (error instanceof DOMException) {
    if (error.name === "NotAllowedError" || error.name === "PermissionDeniedError") {
      return t("voice.micPermissionDenied");
    }
    if (error.name === "NotFoundError" || error.name === "DevicesNotFoundError") {
      return t("voice.micNotFound");
    }
    if (error.name === "NotReadableError") {
      return t("voice.micBusy");
    }
  }
  return error instanceof Error && error.message.trim() ? error.message.trim() : t("voice.micStartFailed");
}

export function useComposerDictation(options: {
  onInsertText: (text: string) => void;
  onSend: () => void;
  disabled?: boolean;
  isSideChat?: boolean;
  /** Conversation the text goes into, sent as proofreading context. */
  sessionId?: string;
  containerRef?: React.RefObject<HTMLElement | null>;
}): ComposerDictationController {
  const { onInsertText, onSend, disabled, isSideChat = false, sessionId, containerRef } = options;
  const { t } = useLocale();
  const connected = useStore((state) => state.connected);
  const voiceState = useVoiceState();
  const [phase, setPhase] = useState<DictationPhase>("idle");
  const [stage, setStage] = useState<DictationStage>("recognizing");
  const [submitAction, setSubmitAction] = useState<DictationSubmitAction | null>(null);
  const [elapsedSec, setElapsedSec] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const ownerIdRef = useRef<symbol>(Symbol("dictation"));
  const waveformCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const recorderRef = useRef<VoiceRecorder | null>(null);
  const rendererRef = useRef<ScrollingWaveformRenderer | null>(null);
  const rafRef = useRef<number | null>(null);
  const timerRef = useRef<number | null>(null);
  const lastAudioRef = useRef<RecordedAudioResult | null>(null);
  const lastActionRef = useRef<DictationSubmitAction>("insert");
  const activeRequestRef = useRef<ReturnType<typeof transcribeVoiceAudio> | null>(null);
  const phaseRef = useRef<DictationPhase>("idle");
  phaseRef.current = phase;

  useEffect(() => {
    if (connected && !voiceState.loaded) {
      void requestVoiceStatus().catch(() => undefined);
    }
  }, [connected, voiceState.loaded]);

  const stopWaveformLoop = useCallback(() => {
    if (rafRef.current !== null) {
      window.cancelAnimationFrame(rafRef.current);
      rafRef.current = null;
    }
    if (timerRef.current !== null) {
      window.clearInterval(timerRef.current);
      timerRef.current = null;
    }
  }, []);

  const startWaveformLoop = useCallback(() => {
    stopWaveformLoop();
    const renderer = new ScrollingWaveformRenderer();
    rendererRef.current = renderer;
    const reducedMotion = typeof window.matchMedia === "function"
      && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    let lastTs = performance.now();
    const step = (now: number) => {
      renderer.advance(now - lastTs, reducedMotion);
      const canvas = waveformCanvasRef.current;
      if (canvas) renderer.draw(canvas, reducedMotion);
      lastTs = now;
      rafRef.current = window.requestAnimationFrame(step);
    };
    rafRef.current = window.requestAnimationFrame(step);
    const startedAt = Date.now();
    setElapsedSec(0);
    timerRef.current = window.setInterval(() => {
      setElapsedSec(Math.floor((Date.now() - startedAt) / 1000));
    }, 500);
  }, [stopWaveformLoop]);

  const openVoiceSettings = useCallback(() => {
    window.dispatchEvent(new CustomEvent("qone-open-settings", { detail: { section: "voice" } }));
  }, []);

  const clearError = useCallback(() => {
    setError(null);
    if (phaseRef.current === "retry") {
      lastAudioRef.current = null;
      setPhase("idle");
    }
  }, []);

  const runTranscription = useCallback(async (audio: RecordedAudioResult, action: DictationSubmitAction) => {
    lastAudioRef.current = audio;
    lastActionRef.current = action;
    setPhase("transcribing");
    setStage("recognizing");
    setSubmitAction(action);
    setError(null);

    const current = transcribeVoiceAudio({
      audioBase64: audio.audioBase64,
      mimeType: audio.mimeType,
      sessionId,
      onStage: (next) => { if (activeRequestRef.current === current) setStage(next); },
    });
    activeRequestRef.current = current;
    try {
      const outcome = await current.promise;
      if (activeRequestRef.current !== current) return;
      const text = outcome.text.trim();
      if (!text) throw new Error(t("voice.emptyResult"));
      activeRequestRef.current = null;
      lastAudioRef.current = null;
      setSubmitAction(null);
      setPhase("idle");
      onInsertText(text);
      if (action === "send") {
        // 等待 Lexical 将插入文本同步回 assistant-ui composer 状态后再触发发送
        window.requestAnimationFrame(() => {
          window.setTimeout(() => onSend(), 20);
        });
      }
    } catch (err) {
      if (activeRequestRef.current !== current) return;
      activeRequestRef.current = null;
      setSubmitAction(null);
      const message = err instanceof Error ? err.message : t("voice.transcribeFailed");
      if (message === t("voice.errorCancelled")) {
        setPhase("idle");
        return;
      }
      if (voiceState.status.config.soundEffects) playDictationCue("error");
      setError(message);
      setPhase("retry");
    }
  }, [onInsertText, onSend, sessionId, t, voiceState.status.config.soundEffects]);

  const startDictation = useCallback(async () => {
    if (disabled || phaseRef.current === "starting" || phaseRef.current === "recording" || phaseRef.current === "transcribing") {
      return;
    }
    if (activeDictationOwnerId && activeDictationOwnerId !== ownerIdRef.current) {
      return;
    }
    let currentStatus = voiceState.status;
    if (!voiceState.loaded && connected) {
      try {
        currentStatus = await requestVoiceStatus();
      } catch { /* 继续使用缓存状态 */ }
    }
    if (!currentStatus.ready) {
      openVoiceSettings();
      return;
    }
    activeDictationOwnerId = ownerIdRef.current;
    setError(null);
    lastAudioRef.current = null;
    setPhase("starting");
    if (currentStatus.config.local.enabled) prewarmVoiceModel();
    const recorder = new VoiceRecorder();
    recorderRef.current = recorder;
    try {
      await recorder.start((level) => {
        rendererRef.current?.receive(level);
      });
      // 若启动期间用户已点击取消，立即释放麦克风与预热进程
      if (recorderRef.current !== recorder) {
        recorder.abort();
        releaseVoiceModel();
        if (activeDictationOwnerId === ownerIdRef.current) activeDictationOwnerId = null;
        return;
      }
      if (currentStatus.config.soundEffects) playDictationCue("start");
      setPhase("recording");
      startWaveformLoop();
    } catch (err) {
      recorder.abort();
      releaseVoiceModel();
      if (recorderRef.current === recorder) recorderRef.current = null;
      if (activeDictationOwnerId === ownerIdRef.current) activeDictationOwnerId = null;
      if (currentStatus.config.soundEffects) playDictationCue("error");
      setError(normalizeMicError(err, t));
      setPhase("idle");
    }
  }, [connected, disabled, openVoiceSettings, startWaveformLoop, t, voiceState.loaded, voiceState.status]);

  const stopDictation = useCallback(async (action: DictationSubmitAction | "abort") => {
    stopWaveformLoop();
    rendererRef.current = null;
    if (activeDictationOwnerId === ownerIdRef.current) activeDictationOwnerId = null;

    if (action === "abort") {
      lastAudioRef.current = null;
      if (recorderRef.current) {
        recorderRef.current.abort();
        recorderRef.current = null;
        releaseVoiceModel();
      }
      if (activeRequestRef.current) {
        const req = activeRequestRef.current;
        activeRequestRef.current = null;
        req.cancel();
      }
      setSubmitAction(null);
      setPhase("idle");
      return;
    }

    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (!recorder) {
      setPhase("idle");
      return;
    }
    // 先释放麦克风并立刻切换 UI 至转写中，把 WAV 重采样编码延后一帧，消除点击勾子时的主线程卡顿。
    const raw = recorder.stopRaw();
    if (voiceState.status.config.soundEffects) playDictationCue("stop");
    if (raw.durationMs < 250) {
      releaseVoiceModel();
      setError(t("voice.tooShort"));
      setPhase("idle");
      return;
    }
    setPhase("transcribing");
    setSubmitAction(action);
    setError(null);
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => window.setTimeout(resolve, 0));
    });
    // 等待期间若用户已取消则直接退出
    if (phaseRef.current !== "transcribing") return;
    const recorded = encodeRecordedChunks(raw.chunks, raw.sampleRate, raw.durationMs);
    await runTranscription(recorded, action);
  }, [runTranscription, stopWaveformLoop, t, voiceState.status.config.soundEffects]);

  const retryDictation = useCallback(async () => {
    const audio = lastAudioRef.current;
    if (!audio) {
      setPhase("idle");
      return;
    }
    await runTranscription(audio, lastActionRef.current);
  }, [runTranscription]);

  // 快捷键支持：Alt+Shift+V 开关听写；录音中 Esc 取消、Enter 转写并发送
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing) return;
      if (event.altKey && event.shiftKey && !event.ctrlKey && !event.metaKey && event.code === "KeyV") {
        if (document.querySelector('[role="dialog"], [data-settings-fullscreen]')) return;
        if (phaseRef.current === "recording") {
          event.preventDefault();
          void stopDictation("insert");
          return;
        }
        if (phaseRef.current === "idle" && !activeDictationOwnerId) {
          const activeEl = document.activeElement;
          const isFocusedHere = Boolean(containerRef?.current && activeEl && containerRef.current.contains(activeEl));
          const isFocusedInAnyComposer = Boolean(activeEl instanceof Element && activeEl.closest(".aui-composer-root"));
          // 优先响应当前聚焦输入框；均未聚焦时仅由主会话输入框响应，避免主会话与侧边聊天冲突
          if (isFocusedHere || (!isFocusedInAnyComposer && !isSideChat)) {
            event.preventDefault();
            void startDictation();
          }
        }
        return;
      }
      if (phaseRef.current === "recording") {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          void stopDictation("abort");
        } else if (event.key === "Enter" && !event.shiftKey && !event.altKey && !event.ctrlKey && !event.metaKey) {
          event.preventDefault();
          event.stopPropagation();
          void stopDictation("send");
        }
      } else if (phaseRef.current === "transcribing" && event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        void stopDictation("abort");
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [containerRef, isSideChat, startDictation, stopDictation]);

  useEffect(() => () => {
    stopWaveformLoop();
    if (activeDictationOwnerId === ownerIdRef.current) activeDictationOwnerId = null;
    if (recorderRef.current) {
      recorderRef.current.abort();
      recorderRef.current = null;
      releaseVoiceModel();
    }
    activeRequestRef.current?.cancel("unmount");
    activeRequestRef.current = null;
  }, [stopWaveformLoop]);

  return {
    phase,
    stage,
    refineEnabled: voiceState.status.config.refine,
    submitAction,
    elapsedSec,
    error,
    ready: voiceState.status.ready,
    activeEngineLabel: activeEngineName(voiceState.status),
    waveformCanvasRef,
    startDictation,
    stopDictation,
    retryDictation,
    clearError,
    openVoiceSettings,
  };
}

/** 发送按钮左侧的麦克风按钮（对齐 Codex 26.1215 DictationButton：idle / starting / retry）。 */
export function ComposerDictationButton({
  controller,
  disabled,
}: {
  controller: ComposerDictationController;
  disabled?: boolean;
}) {
  const { t } = useLocale();
  const { phase, ready, startDictation, stopDictation, retryDictation } = controller;
  const isStarting = phase === "starting";
  const isRetry = phase === "retry";

  const tooltip = isStarting
    ? t("voice.startingTooltip")
    : isRetry
      ? t("voice.retryTooltip")
      : ready
        ? t("voice.dictateTooltip")
        : t("voice.configureTooltip");

  const ariaLabel = isStarting
    ? t("voice.startingAria")
    : isRetry
      ? t("voice.retryTooltip")
      : t("voice.dictateAria");

  const onClick = () => {
    if (isStarting) {
      void stopDictation("abort");
    } else if (isRetry) {
      void retryDictation();
    } else {
      void startDictation();
    }
  };

  return (
    <TooltipIconButton
      tooltip={tooltip}
      side="top"
      type="button"
      variant="ghost"
      size="icon"
      disabled={disabled}
      data-dictation-button={phase}
      aria-label={ariaLabel}
      aria-busy={isStarting || undefined}
      className="q-dictation-trigger"
      onClick={onClick}
    >
      {isStarting ? (
        <LoaderCircle className="size-4 animate-spin" />
      ) : isRetry ? (
        <CodexIcon src={retryIcon} className="size-4" />
      ) : (
        <CodexIcon src={micIcon} className="size-[18px]" />
      )}
    </TooltipIconButton>
  );
}

/** Two-step progress for recognition → proofreading; a single shimmering step when proofreading is off. */
function DictationProgress({ stage, refineEnabled, engine }: { stage: DictationStage; refineEnabled: boolean; engine: string }) {
  const { t } = useLocale();
  const refining = stage === "refining";
  const label = refining ? t("voice.stageRefining") : t("voice.stageRecognizing");
  return (
    <span className="q-dictation-progress" data-stage={stage} role="status" aria-live="polite" aria-label={label}
      title={engine ? `${t("voice.stageEngine")}：${engine}` : undefined}>
      <span className="q-dictation-step" data-state={refining ? "done" : "active"}>
        <span className="q-dictation-step-dot" aria-hidden="true">
          {refining ? <Check className="size-3" strokeWidth={2.5} /> : <AudioLines className="size-3" />}
        </span>
        <span className="q-dictation-step-label">{refining ? t("voice.stageRecognized") : t("voice.stageRecognizing")}</span>
      </span>
      {refineEnabled && <>
        <span className="q-dictation-step-track" aria-hidden="true"><span /></span>
        <span className="q-dictation-step" data-state={refining ? "active" : "pending"}>
          <span className="q-dictation-step-dot" aria-hidden="true"><Sparkles className="size-3" /></span>
          <span className="q-dictation-step-label">{refining ? t("voice.stageRefining") : t("voice.stageRefine")}</span>
        </span>
      </>}
    </span>
  );
}

/** 录音与转写态控制栏（对齐 Codex 26.1215 whisperModeControls：取消 × | 实时波形/转写中 | 停止填入 ✓ | 转写发送 ↑）。 */
export function ComposerDictationBar({
  controller,
  sendDisabled,
}: {
  controller: ComposerDictationController;
  sendDisabled?: boolean;
}) {
  const { t } = useLocale();
  const { phase, submitAction, elapsedSec, activeEngineLabel, waveformCanvasRef, stopDictation } = controller;
  const isTranscribing = phase === "transcribing";
  const cancelLabel = isTranscribing ? t("voice.cancelTranscription") : t("voice.cancelDictation");

  return (
    <div className="q-dictation-bar" data-dictation-recording-controls="" tabIndex={-1}>
      <TooltipIconButton
        tooltip={cancelLabel}
        side="top"
        type="button"
        variant="ghost"
        size="icon"
        aria-label={cancelLabel}
        className="q-dictation-circle-btn"
        onClick={() => void stopDictation("abort")}
      >
        <CodexIcon src={xmarkIcon} className="size-3.5" />
      </TooltipIconButton>

      <div className="q-dictation-waveform-slot">
        {isTranscribing ? (
          <DictationProgress stage={controller.stage} refineEnabled={controller.refineEnabled} engine={activeEngineLabel} />
        ) : (
          <>
            <canvas ref={waveformCanvasRef} className="q-dictation-waveform-canvas" aria-hidden="true" />
            <span className="q-dictation-timer">{formatDuration(elapsedSec)}</span>
          </>
        )}
      </div>

      <TooltipIconButton
        tooltip={isTranscribing && submitAction === "insert" ? cancelLabel : t("voice.stopAndInsertTooltip")}
        side="top"
        type="button"
        variant="ghost"
        size="icon"
        disabled={isTranscribing && submitAction !== "insert"}
        aria-label={isTranscribing && submitAction === "insert" ? cancelLabel : t("voice.stopAndInsertTooltip")}
        aria-busy={submitAction === "insert" || undefined}
        className={`q-dictation-circle-btn${isTranscribing && submitAction === "insert" ? " is-cancellable" : ""}`}
        onClick={() => void stopDictation(isTranscribing && submitAction === "insert" ? "abort" : "insert")}
      >
        {submitAction === "insert" ? (
          <>
            <LoaderCircle className="size-3.5 animate-spin q-dictation-busy-spinner" />
            <CodexIcon src={xmarkIcon} className="size-3.5 q-dictation-busy-cancel" />
          </>
        ) : (
          <CodexIcon src={checkIcon} className="size-3.5" />
        )}
      </TooltipIconButton>

      <TooltipIconButton
        tooltip={isTranscribing && submitAction === "send" ? cancelLabel : t("voice.transcribeAndSendTooltip")}
        side="top"
        type="button"
        variant="default"
        size="icon"
        disabled={isTranscribing ? submitAction !== "send" : Boolean(sendDisabled)}
        aria-label={isTranscribing && submitAction === "send" ? cancelLabel : t("voice.transcribeAndSendTooltip")}
        aria-busy={submitAction === "send" || undefined}
        className={`q-dictation-circle-btn is-primary${isTranscribing && submitAction === "send" ? " is-cancellable" : ""}`}
        onClick={() => void stopDictation(isTranscribing && submitAction === "send" ? "abort" : "send")}
      >
        {submitAction === "send" ? (
          <>
            <LoaderCircle className="size-3.5 animate-spin q-dictation-busy-spinner" />
            <CodexIcon src={xmarkIcon} className="size-3.5 q-dictation-busy-cancel" />
          </>
        ) : (
          <CodexIcon src={arrowUpIcon} className="size-3.5" />
        )}
      </TooltipIconButton>
    </div>
  );
}

/** 录音或转写失败时的紧凑提示条，支持一键重试或直达语音设置。 */
export function ComposerDictationErrorBanner({ controller }: { controller: ComposerDictationController }) {
  const { t } = useLocale();
  if (!controller.error) return null;
  return (
    <div className="q-dictation-error-banner" role="alert">
      <span className="q-dictation-error-text" title={controller.error}>{controller.error}</span>
      <div className="q-dictation-error-actions">
        {controller.phase === "retry" && (
          <button type="button" className="q-dictation-error-link" onClick={() => void controller.retryDictation()}>
            {t("voice.retryAction")}
          </button>
        )}
        <button type="button" className="q-dictation-error-link" onClick={controller.openVoiceSettings}>
          {t("voice.openSettings")}
        </button>
        <button type="button" className="q-dictation-error-link" aria-label={t("common.close")} onClick={controller.clearError}>
          ×
        </button>
      </div>
    </div>
  );
}
