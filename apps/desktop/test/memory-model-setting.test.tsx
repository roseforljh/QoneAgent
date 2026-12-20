import { afterEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act, useState } from "react";
import type { MemoryStateInfo, ModelConfigInfo, RunThinkingLevel, RuntimeCommand } from "@qone/protocol";

const PROVIDER_LAST_MODEL_KEY = "qone-provider-last-model";
let cleanup: (() => Promise<void>) | undefined;

afterEach(async () => {
  if (cleanup) {
    const fn = cleanup;
    cleanup = undefined;
    await fn();
  }
});

async function setupDom() {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window),
    cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { GENERAL_SETTINGS_KEY, initLocale } = await import("../src/localization");
  dom.window.localStorage.setItem(GENERAL_SETTINGS_KEY, JSON.stringify({ language: "zh-CN" }));
  initLocale();
  const { useStore } = await import("../src/store");
  const initial = useStore.getState();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  cleanup = async () => {
    await act(async () => root.unmount());
    useStore.setState(initial);
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  };
  return { dom, host, root, useStore, initial };
}

test("memory picker reuses ModelPicker, filters eligible models, adjusts thinking, and isolates chat preferences", async () => {
  const { dom, host, root, useStore } = await setupDom();
  const { ACTIVE_PROVIDER_STORAGE_KEY, PROVIDERS_STORAGE_KEY } = await import("../src/lib/model-picker-data");
  const { MemoryModelSetting } = await import("../src/components/settings/memory/memory-model-setting");

  const initialLastModels = JSON.stringify({ alpha: "alpha/shared", beta: "beta/other" });
  dom.window.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, "alpha");
  dom.window.localStorage.setItem(PROVIDER_LAST_MODEL_KEY, initialLastModels);
  dom.window.localStorage.setItem(PROVIDERS_STORAGE_KEY, JSON.stringify([
    {
      id: "alpha",
      name: "Alpha",
      models: [
        { id: "shared", label: "Shared" },
        { id: "img", label: "Alpha Image" },
        { id: "disabled", label: "Disabled" },
      ],
    },
    {
      id: "beta",
      name: "Beta",
      models: [
        { id: "other", label: "Beta Other" },
        { id: "shared", label: "Shared" },
        { id: "fixed", label: "No Thinking" },
      ],
    },
    { id: "images", name: "Images", models: [{ id: "gen", label: "Gen" }] },
    { id: "antigravity", name: "Antigravity", models: [{ id: "agy", label: "AGY" }] },
  ]));

  const modelConfigs: ModelConfigInfo[] = [
    { id: "alpha/shared", provider: "alpha", model: "shared", enabled: true, updatedAt: 1, config: { output: ["text"], supportedThinkingLevels: ["none", "low", "high"] } },
    { id: "alpha/img", provider: "alpha", model: "img", enabled: true, updatedAt: 1, config: { output: ["image"] } },
    { id: "alpha/disabled", provider: "alpha", model: "disabled", enabled: false, updatedAt: 1, config: { output: ["text"] } },
    { id: "beta/other", provider: "beta", model: "other", enabled: true, updatedAt: 1, config: { output: ["text"], supportedThinkingLevels: ["none", "medium", "high"] } },
    { id: "beta/shared", provider: "beta", model: "shared", enabled: true, updatedAt: 1, config: { output: ["text"], supportedThinkingLevels: ["none", "low", "medium", "high"] } },
    { id: "beta/fixed", provider: "beta", model: "fixed", enabled: true, updatedAt: 1, config: { output: ["text"], supportedThinkingLevels: ["none"] } },
    { id: "images/gen", provider: "images", model: "gen", enabled: true, updatedAt: 1, config: { output: ["image"] } },
    { id: "antigravity/agy", provider: "antigravity", model: "agy", enabled: true, updatedAt: 1, config: { output: ["text"], apiType: "antigravity-acp" } },
  ];

  const events: { modelId: string | null; thinking?: RunThinkingLevel }[] = [];
  function Fixture() {
    const [modelId, setModelId] = useState<string>();
    const [thinking, setThinking] = useState<RunThinkingLevel>();
    return <MemoryModelSetting modelId={modelId} thinking={thinking} disabled={false} onChange={(nextId, nextThinking) => {
      events.push({ modelId: nextId, thinking: nextThinking });
      setModelId(nextId ?? undefined);
      setThinking(nextId ? nextThinking : undefined);
    }} />;
  }

  useStore.setState({
    modelConfigsLoaded: true,
    modelConfigs,
    currentSessionId: "s1",
    selectedModelId: "alpha/shared",
    runOptionsBySession: { s1: { modelId: "alpha/shared", thinkingByModel: { "alpha/shared": "high" } } },
  });

  await act(async () => root.render(<Fixture />));
  const trigger = host.querySelector<HTMLButtonElement>(".q-model-picker-trigger")!;
  expect(trigger).not.toBeNull();
  expect(trigger.textContent).toContain("自动选择");
  expect(trigger.querySelector(".q-model-logo")).toBeNull();

  // 从自动模式直接调整思考强度，只发一次带 modelId 和 thinking 的回调
  await act(async () => trigger.click());
  const slider = document.querySelector<HTMLElement>('[role="slider"]')!;
  expect(slider.getAttribute("aria-valuemax")).toBe("2");
  await act(async () => { slider.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
  expect(events).toEqual([{ modelId: "alpha/shared", thinking: "none" }]);
  expect(document.querySelector(".q-model-picker-model-name")?.textContent).toBe("Shared");
  expect(document.querySelector(".q-model-picker-thinking-label")?.textContent).toBe("不思考");

  // Drag through multiple levels: preview immediately, persist once on release, never on cancel.
  slider.setPointerCapture = () => {};
  slider.getBoundingClientRect = () => new dom.window.DOMRect(0, 0, 120, 30);
  const point = (type: string, clientX: number) => act(async () => {
    slider.dispatchEvent(new dom.window.MouseEvent(type, { bubbles: true, clientX }));
  });
  await point("pointerdown", 60);
  await point("pointermove", 110);
  expect(slider.getAttribute("aria-valuenow")).toBe("2");
  expect(events).toHaveLength(1);
  await point("pointerup", 110);
  expect(events).toHaveLength(2);
  expect(events.at(-1)).toEqual({ modelId: "alpha/shared", thinking: "high" });
  await point("pointerdown", 10);
  await point("pointercancel", 10);
  expect(events).toHaveLength(2);
  expect(slider.getAttribute("aria-valuenow")).toBe("2");

  // 商家列表排除图片和 Antigravity 服务商
  await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-provider-button")!.click());
  const providerNames = [...document.querySelectorAll<HTMLElement>(".q-model-picker-advanced [role=option] .q-model-picker-option-name")].map((node) => node.textContent?.trim());
  expect(providerNames).toEqual(["Alpha", "Beta"]);

  // 切换到 Beta 不读写 qone-provider-last-model，并按同名模型选 beta/shared（不传 thinking）
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".q-model-picker-advanced [role=option]")][1]!.click());
  expect(events.at(-1)).toEqual({ modelId: "beta/shared", thinking: undefined });
  expect(host.querySelector(".memory-model-provider")?.textContent).toBe("Beta");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(trigger.textContent).toContain("Shared");

  // 模型列表仅含 supportsMemorySummary 模型，切换单档思考模型隐藏滑块
  await act(async () => trigger.click());
  await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-model-button")!.click());
  const betaModels = [...document.querySelectorAll<HTMLElement>(".q-model-picker-advanced [role=option] .q-model-picker-option-name")].map((node) => node.textContent?.trim());
  expect(betaModels).toEqual(["Beta Other", "Shared", "No Thinking"]);
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".q-model-picker-advanced [role=option]")][2]!.click());
  expect(events.at(-1)).toEqual({ modelId: "beta/fixed", thinking: undefined });

  await act(async () => trigger.click());
  expect(document.querySelector('[role="slider"]')).toBeNull();
  // 重置恢复自动选择
  await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-reset")!.click());
  expect(events.at(-1)).toEqual({ modelId: null, thinking: undefined });
  expect(trigger.textContent).toContain("自动选择");

  // 确认 Alpha 模型列表已排除图片与禁用模型
  await act(async () => trigger.click());
  await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-provider-button")!.click());
  await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".q-model-picker-advanced [role=option]")][0]!.click());
  await act(async () => trigger.click());
  await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-model-button")!.click());
  const alphaModels = [...document.querySelectorAll<HTMLElement>(".q-model-picker-advanced [role=option] .q-model-picker-option-name")].map((node) => node.textContent?.trim());
  expect(alphaModels).toEqual(["Shared"]);

  // 主对话模型、思考程度与服务商偏好均未被修改
  expect(useStore.getState().selectedModelId).toBe("alpha/shared");
  expect(useStore.getState().runOptionsBySession.s1?.thinkingByModel?.["alpha/shared"]).toBe("high");
  expect(dom.window.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY)).toBe("alpha");
  expect(dom.window.localStorage.getItem(PROVIDER_LAST_MODEL_KEY)).toBe(initialLastModels);
});

test("memory picker preserves unavailable selections without rewriting them to cloud or automatic", async () => {
  const { dom, host, root, useStore } = await setupDom();
  const { MemoryModelSetting } = await import("../src/components/settings/memory/memory-model-setting");
  const events: { modelId: string | null; thinking?: RunThinkingLevel }[] = [];

  useStore.setState({
    modelConfigsLoaded: true,
    selectedModelId: "cloud/gpt",
    modelConfigs: [
      { id: "cloud/gpt", provider: "cloud", model: "gpt", enabled: true, updatedAt: 1, config: { output: ["text"] } },
      { id: "antigravity/claude", provider: "antigravity", model: "claude", enabled: true, updatedAt: 1, config: { output: ["text"], apiType: "antigravity-acp" } },
    ],
  });

  await act(async () => root.render(
    <MemoryModelSetting modelId="local-llm/removed" thinking="low" disabled={false} onChange={(id, thinking) => { events.push({ modelId: id, thinking }); }} />,
  ));
  expect(events).toEqual([]);
  const trigger = host.querySelector<HTMLButtonElement>(".q-model-picker-trigger")!;
  expect(trigger.getAttribute("data-unavailable")).toBe("true");
  expect(trigger.textContent).toContain("选择其他模型");
  expect(host.querySelector(".memory-model-hint")?.textContent).toContain("local-llm/removed 已不可用");

  // 不可用状态下没有误导性的思考滑块，可手动重置为自动
  await act(async () => trigger.click());
  expect(document.querySelector('[role="slider"]')).toBeNull();
  await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-reset")!.click());
  expect(events).toEqual([{ modelId: null, thinking: undefined }]);

  // 没有可用文本模型时，提示区仍提供恢复自动选择按钮
  events.length = 0;
  await act(async () => useStore.setState({
    modelConfigs: [{ id: "images/gen", provider: "images", model: "gen", enabled: true, updatedAt: 1, config: { output: ["image"] } }],
  }));
  expect(events).toEqual([]);
  const resetInline = host.querySelector<HTMLButtonElement>(".memory-model-hint button")!;
  expect(resetInline.textContent).toBe("自动选择");
  await act(async () => resetInline.click());
  expect(events).toEqual([{ modelId: null, thinking: undefined }]);
  expect(dom.window.localStorage.getItem(PROVIDER_LAST_MODEL_KEY)).toBeNull();
});

test("memory section sends thinking only when adjusting thinking and omits it when switching model or resetting", async () => {
  const { dom, host, root, useStore } = await setupDom();
  const { dispatchMemoryState, resetMemoryRequests, useMemoryStore } = await import("../src/lib/memory-state");
  const { MemorySection } = await import("../src/components/settings/memory/memory-section");
  const initialMemory = useMemoryStore.getState();
  const sent: RuntimeCommand[] = [];
  const at = Date.now();
  const state = {
    enabled: true,
    modelId: "alpha/m1",
    thinking: "medium" as RunThinkingLevel,
    notes: [],
    summaries: [],
    stats: { calls: 0, tokens: 0, lastUpdatedAt: at },
  } as MemoryStateInfo & { thinking?: RunThinkingLevel };

  useStore.setState({
    connected: true,
    modelConfigsLoaded: true,
    selectedModelId: "alpha/m1",
    modelConfigs: [
      { id: "alpha/m1", provider: "alpha", model: "m1", enabled: true, updatedAt: 1, config: { output: ["text"], supportedThinkingLevels: ["none", "medium", "high"] } },
      { id: "alpha/m2", provider: "alpha", model: "m2", enabled: true, updatedAt: 1, config: { output: ["text"], supportedThinkingLevels: ["none", "low", "high"] } },
    ],
    send: (async (command: RuntimeCommand) => { sent.push(command); return true; }) as ReturnType<typeof useStore.getState>["send"],
  });

  try {
    await act(async () => root.render(<MemorySection onOpenExecution={() => {}} onResumed={() => {}} />));
    await act(async () => dispatchMemoryState({ type: "memory.state", requestId: sent.at(-1)!.requestId, state }));

    const trigger = host.querySelector<HTMLButtonElement>(".q-model-picker-trigger")!;
    expect(trigger.textContent).toContain("m1");
    expect(trigger.textContent).toContain("中");

    // 调整思考强度 -> 带 modelId 和 thinking
    await act(async () => trigger.click());
    const slider = document.querySelector<HTMLElement>('[role="slider"]')!;
    await act(async () => { slider.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    const thinkingCmd = sent.at(-1) as Record<string, unknown>;
    expect(thinkingCmd).toMatchObject({ type: "memory.model.set", modelId: "alpha/m1", thinking: "high" });
    await act(async () => dispatchMemoryState({ type: "memory.state", requestId: sent.at(-1)!.requestId, state: { ...state, thinking: "high" } as MemoryStateInfo }));

    // 切换模型 -> 不传 thinking 字段
    await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-model-button")!.click());
    await act(async () => [...document.querySelectorAll<HTMLButtonElement>(".q-model-picker-advanced [role=option]")][1]!.click());
    const modelCmd = sent.at(-1) as Record<string, unknown>;
    expect(modelCmd).toMatchObject({ type: "memory.model.set", modelId: "alpha/m2" });
    expect("thinking" in modelCmd).toBe(false);
    await act(async () => dispatchMemoryState({ type: "memory.state", requestId: sent.at(-1)!.requestId, state: { ...state, modelId: "alpha/m2" } as MemoryStateInfo }));

    // 重置为自动 -> modelId 为 null 且不传 thinking 字段
    await act(async () => trigger.click());
    await act(async () => document.querySelector<HTMLButtonElement>(".q-model-picker-reset")!.click());
    const resetCmd = sent.at(-1) as Record<string, unknown>;
    expect(resetCmd).toMatchObject({ type: "memory.model.set", modelId: null });
    expect("thinking" in resetCmd).toBe(false);
    await act(async () => dispatchMemoryState({ type: "memory.state", requestId: sent.at(-1)!.requestId, state: { ...state, modelId: undefined, thinking: undefined } as MemoryStateInfo }));
  } finally {
    await act(async () => {
      resetMemoryRequests();
      useMemoryStore.setState(initialMemory);
    });
  }
});
