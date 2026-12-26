import { afterAll, afterEach, expect, spyOn, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createDefaultVoiceConfig } from "@qone/protocol";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  HTMLButtonElement: dom.window.HTMLButtonElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  NodeFilter: dom.window.NodeFilter,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
  MutationObserver: dom.window.MutationObserver,
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { createRoot } = await import("react-dom/client");
const { AdaptiveAudioMeter, VoiceRecorder, encodeWav16kMono, resampleTo16k, uint8ArrayToBase64 } = await import("../src/lib/voice-audio");
const { _resetVoiceStateForTest, dispatchVoiceError, dispatchVoiceStage, dispatchVoiceTranscribed, transcribeVoiceAudio } = await import("../src/lib/voice-state");
const { handleFeatureEvent } = await import("../src/store/feature-events");
const { translateCurrent } = await import("../src/localization");
const { useStore } = await import("../src/store");
const {
  useComposerDictation,
  ComposerDictationBar,
  ComposerDictationButton,
  ComposerDictationErrorBanner,
} = await import("../src/components/assistant-ui/composer-dictation");
const { VoiceSection } = await import("../src/components/settings/voice-section");

let activeRoot: ReturnType<typeof createRoot> | null = null;
let activeHost: HTMLElement | null = null;

afterEach(async () => {
  if (activeRoot) {
    await act(async () => { activeRoot!.unmount(); });
    activeRoot = null;
  }
  activeHost?.remove();
  activeHost = null;
  document.body.innerHTML = "";
  _resetVoiceStateForTest();
});

afterAll(() => {
  dom.window.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

function makeController(overrides: Record<string, unknown> = {}) {
  return {
    phase: "idle" as const,
    stage: "recognizing" as const,
    refineEnabled: false,
    submitAction: null,
    elapsedSec: 0,
    error: null,
    ready: true,
    activeEngineLabel: "OpenAI · gpt-4o-mini-transcribe",
    waveformCanvasRef: { current: null },
    startDictation: async () => {},
    stopDictation: async () => {},
    retryDictation: async () => {},
    clearError: () => {},
    openVoiceSettings: () => {},
    ...overrides,
  };
}

async function mount(node: React.ReactNode) {
  if (!activeHost) {
    activeHost = document.createElement("div");
    document.body.appendChild(activeHost);
    activeRoot = createRoot(activeHost);
  }
  await act(async () => { activeRoot!.render(node); });
}

test("encodeWav16kMono 生成合法 16kHz 单声道 16-bit PCM WAV 并正确重采样", () => {
  const samples = new Float32Array(4800);
  for (let i = 0; i < samples.length; i++) samples[i] = Math.sin((2 * Math.PI * 440 * i) / 48000) * 0.5;
  const wav = encodeWav16kMono(samples, 48_000);
  expect(wav.byteLength).toBe(44 + 1600 * 2);
  const view = new DataView(wav.buffer);
  expect(String.fromCharCode(wav[0]!, wav[1]!, wav[2]!, wav[3]!)).toBe("RIFF");
  expect(String.fromCharCode(wav[8]!, wav[9]!, wav[10]!, wav[11]!)).toBe("WAVE");
  expect(view.getUint16(22, true)).toBe(1);
  expect(view.getUint32(24, true)).toBe(16_000);
  expect(view.getUint16(34, true)).toBe(16);
  expect(uint8ArrayToBase64(wav).startsWith("UklGR")).toBe(true);

  const meter = new AdaptiveAudioMeter();
  expect(meter.sample(0, 0.02)).toBe(0);
  expect(meter.sample(0.25, 0.02)).toBeGreaterThan(0.1);
});

test("resampleTo16k 具备低通抗混叠能力，抑制 14kHz 高频干扰并保留 1kHz 人声", () => {
  const sr = 48_000;
  const len = 4800; // 100ms
  const highFreq = new Float32Array(len);
  const voiceFreq = new Float32Array(len);
  for (let i = 0; i < len; i++) {
    highFreq[i] = Math.sin((2 * Math.PI * 14_000 * i) / sr);
    voiceFreq[i] = Math.sin((2 * Math.PI * 1_000 * i) / sr);
  }
  const rms = (arr: Float32Array) => {
    let sum = 0;
    // 跳过首尾短暂滤波器瞬态
    for (let i = 64; i < arr.length - 64; i++) sum += arr[i]! * arr[i]!;
    return Math.sqrt(sum / Math.max(1, arr.length - 128));
  };
  expect(rms(resampleTo16k(voiceFreq, sr))).toBeGreaterThan(0.65);
  expect(rms(resampleTo16k(highFreq, sr))).toBeLessThan(0.05);
});

test("空转写不插入或发送，重试复用原录音而不重新开麦", async () => {
  const config = createDefaultVoiceConfig();
  config.soundEffects = false;
  _resetVoiceStateForTest({ config, ready: true });
  const start = spyOn(VoiceRecorder.prototype, "start").mockResolvedValue(undefined);
  const stop = spyOn(VoiceRecorder.prototype, "stopRaw").mockReturnValue({
    chunks: [new Float32Array(16000)], sampleRate: 16000, durationMs: 1000,
  });
  const original = useStore.getState().send;
  const audio: string[] = [];
  const inserted: string[] = [];
  let controller!: ReturnType<typeof useComposerDictation>;
  function TestComposer() {
    controller = useComposerDictation({ onInsertText: text => inserted.push(text), onSend: () => inserted.push("sent") });
    return <ComposerDictationButton controller={controller} />;
  }
  try {
    useStore.setState({ send: async cmd => {
      if (cmd.type === "voice.transcribe") {
        audio.push(cmd.audioBase64);
        dispatchVoiceTranscribed({ type: "voice.transcribed", requestId: cmd.requestId, text: audio.length === 1 ? "" : "完整内容", durationMs: 10, provider: "local", model: "qwen3-asr-0.6b" });
      }
      return true;
    } });
    await mount(<TestComposer />);
    await act(() => controller.startDictation());
    let pending!: Promise<void>;
    await act(() => { pending = controller.stopDictation("insert"); });
    await act(() => pending);
    expect(controller.phase).toBe("retry");
    expect(inserted).toEqual([]);
    await act(() => controller.retryDictation());
    expect(audio).toHaveLength(2);
    expect(audio[1]).toBe(audio[0]);
    expect(start).toHaveBeenCalledTimes(1);
    expect(inserted).toEqual(["完整内容"]);
    expect(controller.phase).toBe("idle");
  } finally {
    start.mockRestore();
    stop.mockRestore();
    useStore.setState({ send: original });
  }
});

test("转写过程先显示识别中，收到后端校对阶段后切换到智能校对，完成后填入校对结果", async () => {
  const config = createDefaultVoiceConfig();
  config.soundEffects = false;
  config.refine = true;
  _resetVoiceStateForTest({ config, ready: true });
  const start = spyOn(VoiceRecorder.prototype, "start").mockResolvedValue(undefined);
  const stop = spyOn(VoiceRecorder.prototype, "stopRaw").mockReturnValue({ chunks: [new Float32Array(16000)], sampleRate: 16000, durationMs: 1000 });
  const original = useStore.getState().send;
  const inserted: string[] = [];
  let requestId = "";
  let controller!: ReturnType<typeof useComposerDictation>;
  function TestComposer() {
    controller = useComposerDictation({ onInsertText: text => inserted.push(text), onSend: () => {}, sessionId: "session-1" });
    return <ComposerDictationBar controller={controller} />;
  }
  try {
    let sentSession: string | undefined;
    useStore.setState({ send: async cmd => { if (cmd.type === "voice.transcribe") { requestId = cmd.requestId; sentSession = cmd.sessionId; } return true; } });
    await mount(<TestComposer />);
    await act(() => controller.startDictation());
    let pending!: Promise<void>;
    await act(() => { pending = controller.stopDictation("insert"); });
    for (let i = 0; i < 100 && !requestId; i++) await act(async () => { await Bun.sleep(5); });
    expect(requestId).not.toBe("");
    expect(sentSession).toBe("session-1");
    expect(controller.phase).toBe("transcribing");
    expect(controller.stage).toBe("recognizing");
    expect(document.querySelector(".q-dictation-progress")?.getAttribute("data-stage")).toBe("recognizing");
    await act(async () => dispatchVoiceStage({ type: "voice.transcribe.stage", requestId, stage: "refining" }));
    expect(controller.stage).toBe("refining");
    expect(document.querySelector(".q-dictation-progress")?.getAttribute("data-stage")).toBe("refining");
    await act(async () => dispatchVoiceTranscribed({ type: "voice.transcribed", requestId, text: "“会话”已定位。", durationMs: 10, provider: "local", model: "qwen3-asr-0.6b" }));
    await act(() => pending);
    expect(inserted).toEqual(["“会话”已定位。"]);
    expect(controller.phase).toBe("idle");
  } finally {
    start.mockRestore();
    stop.mockRestore();
    useStore.setState({ send: original });
  }
});

test("ComposerDictationButton 与 ComposerDictationBar 正确覆盖 Codex 各交互态", async () => {
  let started = 0;
  let stoppedAction = "";
  let retried = 0;

  await mount(
    <ComposerDictationButton controller={makeController({ startDictation: async () => { started++; } })} />,
  );
  const micBtn = document.querySelector<HTMLButtonElement>('[data-dictation-button="idle"]');
  expect(micBtn).not.toBeNull();
  await act(async () => { micBtn!.click(); });
  expect(started).toBe(1);

  await mount(
    <ComposerDictationBar controller={makeController({
      phase: "recording",
      elapsedSec: 12,
      stopDictation: async (action: string) => { stoppedAction = action; },
    })} />,
  );
  expect(document.querySelector("[data-dictation-recording-controls]")).not.toBeNull();
  expect(document.querySelector(".q-dictation-waveform-canvas")).not.toBeNull();
  expect(document.body.textContent).toContain("0:12");

  const buttons = document.querySelectorAll<HTMLButtonElement>(".q-dictation-circle-btn");
  expect(buttons.length).toBe(3);
  await act(async () => { buttons[0]!.click(); });
  expect(stoppedAction).toBe("abort");
  await act(async () => { buttons[1]!.click(); });
  expect(stoppedAction).toBe("insert");
  await act(async () => { buttons[2]!.click(); });
  expect(stoppedAction).toBe("send");

  // 转写中状态：正在转圈的按钮支持鼠标悬停切红叉并直接单击取消转写
  stoppedAction = "";
  await mount(
    <ComposerDictationBar controller={makeController({
      phase: "transcribing",
      submitAction: "insert",
      stopDictation: async (action: string) => { stoppedAction = action; },
    })} />,
  );
  const busyBtn = document.querySelector<HTMLButtonElement>(".q-dictation-circle-btn.is-cancellable");
  expect(busyBtn).not.toBeNull();
  expect(busyBtn!.disabled).toBe(false);
  expect(busyBtn!.querySelector(".q-dictation-busy-spinner")).not.toBeNull();
  expect(busyBtn!.querySelector(".q-dictation-busy-cancel")).not.toBeNull();
  await act(async () => { busyBtn!.click(); });
  expect(stoppedAction).toBe("abort");

  // 转写阶段：未开启校对时只有「识别中」，开启后展示识别 → 校对两步，并随后端阶段切换
  const progress = () => document.querySelector<HTMLElement>(".q-dictation-progress")!;
  const steps = () => [...progress().querySelectorAll<HTMLElement>(".q-dictation-step")].map((step) => step.dataset.state);
  expect(progress().getAttribute("role")).toBe("status");
  expect(steps()).toEqual(["active"]);
  await mount(<ComposerDictationBar controller={makeController({ phase: "transcribing", submitAction: "insert", refineEnabled: true })} />);
  expect(steps()).toEqual(["active", "pending"]);
  expect(progress().dataset.stage).toBe("recognizing");
  await mount(<ComposerDictationBar controller={makeController({ phase: "transcribing", submitAction: "insert", refineEnabled: true, stage: "refining" })} />);
  expect(steps()).toEqual(["done", "active"]);
  expect(progress().getAttribute("aria-label")).toBe(translateCurrent("voice.stageRefining"));

  await mount(
    <>
      <ComposerDictationButton controller={makeController({
        phase: "retry",
        retryDictation: async () => { retried++; },
      })} />
      <ComposerDictationErrorBanner controller={makeController({
        phase: "retry",
        error: "HTTP 401: Invalid key",
        retryDictation: async () => { retried++; },
      })} />
    </>,
  );
  const retryBtn = document.querySelector<HTMLButtonElement>('[data-dictation-button="retry"]');
  expect(retryBtn).not.toBeNull();
  await act(async () => { retryBtn!.click(); });
  expect(retried).toBe(1);
  expect(document.querySelector('[role="alert"]')?.textContent).toContain("HTTP 401: Invalid key");
});

test("VoiceSection 展示内置本地模型开关、主流云端商家及商家专属参数弹窗", async () => {
  const config = createDefaultVoiceConfig();
  _resetVoiceStateForTest({
    config,
    configuredKeyProfileIds: ["openai"],
    configuredAppKeyProfileIds: [],
    ready: true,
  });

  await mount(<VoiceSection />);

  const switches = document.querySelectorAll<HTMLButtonElement>('button[role="switch"]');
  expect(switches.length).toBeGreaterThanOrEqual(2);
  expect(switches[0]!.getAttribute("aria-checked")).toBe("false");
  expect(document.body.textContent).toContain("OpenAI");
  expect(document.body.textContent).toContain("Groq");
  expect(document.body.textContent).toContain("Deepgram");
  expect(document.body.textContent).toContain("ElevenLabs");
  expect(document.body.textContent).toMatch(/火山引擎|Volcengine/);

  // 多模型商家卡片直接展示快捷模型切换下拉框
  const openaiCard = [...document.querySelectorAll(".voice-provider-card")]
    .find((card) => card.textContent?.includes("OpenAI") && !card.textContent?.includes("Azure"));
  expect(openaiCard?.querySelector(".voice-provider-model-select")).not.toBeNull();

  const volcCard = [...document.querySelectorAll(".voice-provider-card")]
    .find((card) => /火山引擎|Volcengine/.test(card.textContent ?? ""));
  expect(volcCard).not.toBeUndefined();
  // 未配置的商家显示官方密钥页入口，已配置的不再打扰
  expect(openaiCard?.querySelector(".voice-key-link")).toBeNull();
  const opened: unknown[] = [];
  Object.assign(window, { electronBridge: { invoke: async (cmd: string, args?: unknown) => { opened.push([cmd, args]); } } });
  try {
    await act(async () => { volcCard!.querySelector<HTMLButtonElement>(".voice-key-link")!.click(); });
  } finally { delete (window as { electronBridge?: unknown }).electronBridge; }
  expect(opened).toEqual([["shell_open_external", { url: "https://console.volcengine.com/speech/new/setting/apikeys?projectName=default" }]]);
  const configBtn = [...volcCard!.querySelectorAll<HTMLButtonElement>(".voice-provider-btns button")].at(-1)!;
  await act(async () => { configBtn.click(); });

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog!.querySelector('input[placeholder="volc.bigasr.auc_turbo"]')).not.toBeNull();
  expect(dialog!.querySelectorAll(".voice-key-link")).toHaveLength(1);
});

test("已配置的服务商卡片保持高亮，并能用内置语音样本检测密钥是否可用", async () => {
  const config = createDefaultVoiceConfig();
  config.local.enabled = true;
  _resetVoiceStateForTest({ config, configuredKeyProfileIds: ["groq"], configuredAppKeyProfileIds: [], ready: true });
  const original = useStore.getState().send;
  const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(async () => new Response(new Uint8Array([82, 73, 70, 70])));
  const sent: { profileId?: string; useLocal?: boolean; prompt?: string; audioBase64: string }[] = [];
  let reply = (requestId: string) => dispatchVoiceTranscribed({ type: "voice.transcribed", requestId, text: "你好，语音测试。", durationMs: 820, provider: "Groq", model: "whisper" });
  try {
    useStore.setState({ send: async (cmd) => {
      if (cmd.type === "voice.transcribe") { sent.push(cmd); reply(cmd.requestId); }
      return true;
    } });
    await mount(<VoiceSection />);
    const card = (name: string) => [...document.querySelectorAll(".voice-provider-card")].find((item) => item.querySelector(".voice-provider-name")?.textContent === name)!;
    expect(document.querySelector(".voice-provider-grid.is-dimmed")).toBeNull();
    expect(card("Groq").classList.contains("is-unconfigured")).toBe(false);
    expect(card("OpenAI").classList.contains("is-unconfigured")).toBe(true);
    expect(card("OpenAI").querySelector(".voice-key-link")).not.toBeNull();
    const checkButton = () => [...card("Groq").querySelectorAll("button")].find((button) => button.textContent?.includes(translateCurrent("voice.checkBtn")))!;
    expect([...card("OpenAI").querySelectorAll("button")].some((button) => button.textContent?.includes(translateCurrent("voice.checkBtn")))).toBe(false);
    await act(async () => { checkButton().click(); });
    await act(async () => { await Bun.sleep(0); });
    expect(sent).toEqual([{ ...sent[0]!, profileId: "groq", useLocal: false, prompt: "", audioBase64: "UklGRg==" }]);
    expect(card("Groq").querySelector(".voice-provider-check.is-ok")?.textContent).toContain("你好，语音测试");
    reply = (requestId) => dispatchVoiceError(requestId, "HTTP 401: invalid api key");
    await act(async () => { checkButton().click(); });
    await act(async () => { await Bun.sleep(0); });
    expect(card("Groq").querySelector(".voice-provider-check.is-error")?.textContent).toContain("invalid api key");
  } finally {
    fetchSpy.mockRestore();
    useStore.setState({ send: original });
  }
});

test("VoiceSection 检测到 NVIDIA 显卡时展示硬件加速条与满血大模型 CPU 提示", async () => {
  const config = createDefaultVoiceConfig();
  config.local.computeBackend = "cpu";
  config.local.modelId = "large-v3";
  _resetVoiceStateForTest({
    config,
    local: {
      supported: true,
      activeBackend: "cpu",
      installedBackends: ["cpu"],
      supportedBackends: ["cpu", "blas", "cuda-12", "cuda-11"],
      gpu: {
        vendor: "nvidia",
        name: "NVIDIA GeForce RTX 4060 Laptop GPU",
        vramMB: 8188,
        driverVersion: "621.47",
        recommendedBackend: "cuda-12",
      },
      binaryInstalled: true,
      activeModelInstalled: false,
      installedModels: [],
      modelsDir: "C:/voice/models",
      downloading: false,
    },
    configuredKeyProfileIds: [],
    configuredAppKeyProfileIds: [],
    ready: false,
  });

  await mount(<VoiceSection />);

  expect(document.querySelector(".voice-gpu-banner")?.textContent).toContain("RTX 4060 Laptop GPU");
  expect(document.querySelector(".voice-gpu-banner")?.textContent).toContain("8.0 GB");
  expect(document.querySelector(".voice-gpu-banner button")?.textContent).toContain("CUDA 12.4");
  expect(document.querySelector(".voice-local-hint")).not.toBeNull();
});

test("VoiceSection 展示已下载模型与引擎的存储管理列表并支持一键删除入口", async () => {
  const config = createDefaultVoiceConfig();
  _resetVoiceStateForTest({
    config,
    local: {
      supported: true,
      activeEngine: "sherpa",
      activeBackend: "cpu",
      installedBackends: ["cuda-12"],
      supportedBackends: ["cpu", "blas", "cuda-12", "cuda-11"],
      binaryInstalled: true,
      activeModelInstalled: true,
      installedModels: ["sense-voice-small", "base"],
      installedModelItems: [
        { id: "sense-voice-small", engine: "sherpa", labelZh: "SenseVoice-Small (INT8)", labelEn: "SenseVoice-Small (INT8)", sizeBytes: 165_000_000 },
        { id: "base", engine: "whisper", labelZh: "Whisper Base（旧版）", labelEn: "Whisper Base (Legacy)", sizeBytes: 147_000_000, legacy: true },
      ],
      installedEngineItems: [
        { id: "sherpa:cpu", engine: "sherpa", backend: "cpu", labelZh: "sherpa-onnx 轻量引擎 (CPU)", labelEn: "sherpa-onnx Lightweight Engine (CPU)", sizeBytes: 27_000_000 },
        { id: "sherpa:cuda-12", engine: "sherpa", backend: "cuda-12", labelZh: "sherpa-onnx NVIDIA GPU (CUDA 12)", labelEn: "sherpa-onnx NVIDIA GPU (CUDA 12)", sizeBytes: 605_000_000 },
        { id: "whisper:cuda-12", engine: "whisper", backend: "cuda-12", labelZh: "whisper.cpp NVIDIA GPU (CUDA 12.4)", labelEn: "whisper.cpp NVIDIA GPU (CUDA 12.4)", sizeBytes: 735_000_000 },
      ],
      totalStorageBytes: 1_679_000_000,
      modelsDir: "C:/voice/sherpa/models",
      downloading: false,
    },
    configuredKeyProfileIds: [],
    configuredAppKeyProfileIds: [],
    ready: true,
  });

  await mount(<VoiceSection />);

  const storageBox = document.querySelector("[data-voice-storage-manager]");
  expect(storageBox).not.toBeNull();
  expect(storageBox?.textContent).toContain("SenseVoice-Small");
  expect(storageBox?.textContent).toContain("Whisper Base");
  expect(storageBox?.textContent).toContain("CUDA 12.4");
  expect(storageBox?.querySelector(".voice-storage-tool-btn")).not.toBeNull();
  expect(storageBox?.querySelectorAll(".voice-storage-use-btn").length).toBe(5);
  expect(storageBox?.querySelectorAll(".voice-storage-del-btn").length).toBe(5);
});

test("VoiceSection 全部云端服务商卡片均支持模型选择与自定义模型 ID", async () => {
  const config = createDefaultVoiceConfig();
  const eleven = config.profiles.find((p) => p.id === "elevenlabs");
  const gemini = config.profiles.find((p) => p.id === "gemini");
  expect(eleven?.model).toBe("scribe_v3");
  expect(gemini?.model).toBe("gemini-transcribe-1");

  const volc = config.profiles.find((p) => p.id === "volcengine");
  if (volc) volc.model = "bigmodel-v2-custom";

  _resetVoiceStateForTest({ config });
  await mount(<VoiceSection />);

  const cards = [...document.querySelectorAll(".voice-provider-card")];
  expect(cards.length).toBe(config.profiles.length);
  for (const card of cards) {
    expect(card.querySelector(".voice-provider-model-select")).not.toBeNull();
  }
  expect(document.body.textContent).toContain("bigmodel-v2-custom");
});

test("主动取消转写后，后端延迟返回的取消错误被吞掉，不漏到全局错误横幅", async () => {
  const original = useStore.getState().send;
  const sent: Array<{ type: string; targetRequestId?: string }> = [];
  try {
    useStore.setState({ send: async (cmd) => {
      if (cmd.type === "voice.transcribe" || cmd.type === "voice.transcribe.cancel") {
        sent.push({ type: cmd.type, targetRequestId: cmd.type === "voice.transcribe.cancel" ? cmd.targetRequestId : undefined });
      }
      return true;
    } });
    const req = transcribeVoiceAudio({ audioBase64: "UklGRg==", mimeType: "audio/wav" });
    req.cancel();
    await expect(req.promise).rejects.toThrow(translateCurrent("voice.errorCancelled"));
    expect(sent).toEqual([
      { type: "voice.transcribe", targetRequestId: undefined },
      { type: "voice.transcribe.cancel", targetRequestId: req.requestId },
    ]);
    // 后端稍后返回同一个 requestId 的取消错误时，应被 handleFeatureEvent/dispatchVoiceError 消费掉
    expect(handleFeatureEvent({ type: "error", requestId: req.requestId, message: "语音转写已取消" })).toBe(true);
    // 非听写请求的错误仍交给原有路由
    expect(handleFeatureEvent({ type: "error", requestId: "other-req", message: "语音转写已取消" })).toBe(false);
  } finally {
    useStore.setState({ send: original });
  }
});

test("卸载听写组件触发取消时，后端随后返回的取消错误同样不会漏到全局错误横幅", async () => {
  const config = createDefaultVoiceConfig();
  config.soundEffects = false;
  _resetVoiceStateForTest({ config, ready: true });
  const start = spyOn(VoiceRecorder.prototype, "start").mockResolvedValue(undefined);
  const stop = spyOn(VoiceRecorder.prototype, "stopRaw").mockReturnValue({ chunks: [new Float32Array(16000)], sampleRate: 16000, durationMs: 1000 });
  const original = useStore.getState().send;
  let requestId = "";
  let cancelledTarget = "";
  let reason: string | undefined;
  let controller!: ReturnType<typeof useComposerDictation>;
  function TestComposer() {
    controller = useComposerDictation({ onInsertText: () => {}, onSend: () => {} });
    return <ComposerDictationBar controller={controller} />;
  }
  try {
    useStore.setState({ send: async (cmd) => {
      if (cmd.type === "voice.transcribe") requestId = cmd.requestId;
      if (cmd.type === "voice.transcribe.cancel") {
        cancelledTarget = cmd.targetRequestId;
        reason = cmd.reason;
      }
      return true;
    } });
    await mount(<TestComposer />);
    await act(() => controller.startDictation());
    await act(() => { void controller.stopDictation("insert"); });
    for (let i = 0; i < 100 && !requestId; i++) await act(async () => { await Bun.sleep(5); });
    expect(requestId).not.toBe("");
    await act(async () => { activeRoot!.unmount(); activeRoot = null; });
    expect(cancelledTarget).toBe(requestId);
    expect(handleFeatureEvent({ type: "error", requestId, message: "语音转写已取消" })).toBe(true);
    expect(reason).toBe("unmount");
  } finally {
    start.mockRestore();
    stop.mockRestore();
    useStore.setState({ send: original });
  }
});

test("本地语音开启时点击录音立即发送 voice.prewarm，取消录音立即发送 release，云端仅开启校对时预热", async () => {
  const start = spyOn(VoiceRecorder.prototype, "start").mockResolvedValue(undefined);
  const original = useStore.getState().send;
  const sent: Array<{ type: string; release?: boolean }> = [];
  let controller!: ReturnType<typeof useComposerDictation>;
  function TestComposer() {
    controller = useComposerDictation({ onInsertText: () => {}, onSend: () => {} });
    return <ComposerDictationButton controller={controller} />;
  }
  try {
    useStore.setState({ send: async (cmd) => {
      sent.push({ type: cmd.type, ...(cmd.type === "voice.prewarm" && cmd.release ? { release: true } : {}) });
      return true;
    } });
    const localCfg = createDefaultVoiceConfig();
    localCfg.soundEffects = false;
    localCfg.local.enabled = true;
    _resetVoiceStateForTest({ config: localCfg, ready: true });
    await mount(<TestComposer />);
    await act(() => controller.startDictation());
    expect(sent).toEqual([{ type: "voice.prewarm" }]);
    await act(() => controller.stopDictation("abort"));
    expect(sent).toEqual([{ type: "voice.prewarm" }, { type: "voice.prewarm", release: true }]);

    sent.length = 0;
    const cloudCfg = createDefaultVoiceConfig();
    cloudCfg.soundEffects = false;
    cloudCfg.local.enabled = false;
    cloudCfg.refine = false;
    _resetVoiceStateForTest({ config: cloudCfg, ready: true });
    await mount(<TestComposer />);
    await act(() => controller.startDictation());
    expect(sent).toEqual([]);
    await act(() => controller.stopDictation("abort"));
    expect(sent).toEqual([]);

    _resetVoiceStateForTest({ config: { ...cloudCfg, refine: true }, ready: true });
    await mount(<TestComposer />);
    await act(() => controller.startDictation());
    expect(sent).toEqual([{ type: "voice.prewarm" }]);
    await act(() => controller.stopDictation("abort"));
  } finally {
    start.mockRestore();
    useStore.setState({ send: original });
  }
});
