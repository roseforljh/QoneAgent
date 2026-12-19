import { afterAll, afterEach, expect, test } from "bun:test";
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
const { AdaptiveAudioMeter, encodeWav16kMono, uint8ArrayToBase64 } = await import("../src/lib/voice-audio");
const { _resetVoiceStateForTest } = await import("../src/lib/voice-state");
const {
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
  const configBtn = volcCard!.querySelector<HTMLButtonElement>(".voice-provider-btns button")!;
  await act(async () => { configBtn.click(); });

  const dialog = document.querySelector('[role="dialog"]');
  expect(dialog).not.toBeNull();
  expect(dialog!.querySelector('input[placeholder="volc.bigasr.auc_turbo"]')).not.toBeNull();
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
