import { afterAll, afterEach, beforeAll, expect, jest, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ACTIVITY_TITLE_TOOL } from "@qone/protocol";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { ThreadMessageLike } from "@assistant-ui/react";
import { useStore } from "../src/store";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const view = dom.window;
const originals = new Map<string, PropertyDescriptor | undefined>();
let createRoot: typeof import("react-dom/client").createRoot;
let aui: typeof import("@assistant-ui/react");
let AssistantParts: typeof import("../src/components/assistant-ui/assistant-parts").AssistantParts;
let assistantMessageContent: typeof import("../src/lib/assistant-message-parts").assistantMessageContent;
let root: ReturnType<typeof createRoot> | undefined;

beforeAll(async () => {
  view.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as any;
  const globals = {
    window: view, document: view.document, navigator: view.navigator,
    HTMLElement: view.HTMLElement, Element: view.Element, Node: view.Node,
    MutationObserver: view.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    getComputedStyle: view.getComputedStyle.bind(view), IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: view.requestAnimationFrame.bind(view),
    cancelAnimationFrame: view.cancelAnimationFrame.bind(view),
  };
  for (const [name, value] of Object.entries(globals)) {
    originals.set(name, Object.getOwnPropertyDescriptor(globalThis, name));
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  }
  ({ createRoot } = await import("react-dom/client"));
  aui = await import("@assistant-ui/react");
  ({ AssistantParts } = await import("../src/components/assistant-ui/assistant-parts"));
  ({ assistantMessageContent } = await import("../src/lib/assistant-message-parts"));
});

afterEach(async () => {
  if (root) await act(async () => { root!.unmount(); });
  root = undefined;
  document.body.innerHTML = "";
});

afterAll(() => {
  for (const [name, descriptor] of originals) {
    if (descriptor) Object.defineProperty(globalThis, name, descriptor);
    else Reflect.deleteProperty(globalThis, name);
  }
  dom.window.close();
});

test.each([false, true])("progress between tools preserves execution until completion (manual toggle: %s)", async (manual) => {
  const previous = useStore.getState();
  const { useExecutionDisclosureState } = await import("../src/components/assistant-ui/execution-disclosure-state");
  const previousDisclosure = useExecutionDisclosureState.getState();
  const originalRect = view.HTMLElement.prototype.getBoundingClientRect;
  // 让执行过程主体在 JSDOM 中具有非零测量高度，便于验证卸载续播。
  view.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains("q-execution-sticky-status")) return new view.DOMRect(0, 0, 400, 180);
    return originalRect.call(this);
  };

  let running = true;
  let messageId = "streaming";
  let parts: Parameters<typeof assistantMessageContent>[0]["parts"] = [
    { type: "text", text: "正在读取代码", phase: "commentary", messageSequence: 1 },
    { type: "tool-call", toolCallId: "t1", toolName: "read", args: { path: "src/app.ts" }, messageSequence: 1 },
  ];
  let streamingText = "";

  function Message() {
    return <aui.MessagePrimitive.Root><AssistantParts /></aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const content = assistantMessageContent({ content: streamingText, parts }, [], running);
    const messages: ThreadMessageLike[] = [{
      id: messageId, role: "assistant",
      status: running ? { type: "running" } : { type: "complete", reason: "stop" },
      content,
    }];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: running, convertMessage: (m) => m, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}>
      <aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} />
    </aui.AssistantRuntimeProvider>;
  }

  try {
    useStore.setState({
      currentSessionId: "s-collapse",
      activeRunId: "run-collapse",
      runs: [{ id: "run-collapse", sessionId: "s-collapse", status: "running", startedAt: 1 }],
      toolCalls: [{ toolCallId: "t1", toolName: "read", runId: "run-collapse", status: "running", args: { path: "src/app.ts" } }],
      messages: [],
    });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const render = () => act(async () => { root!.render(<Fixture />); });

    await render();
    const execution = container.querySelector('[data-slot="assistant-execution"] [data-slot="collapsible"]')!;
    const originalText = execution.querySelector(".q-assistant-text");
    const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Expand or collapse execution details"]')!;
    const expectOpen = () => {
      expect(execution.getAttribute("data-state")).toBe("open");
      if (!manual) expect(container.querySelector(".q-assistant-text")).toBe(originalText);
      expect(container.textContent).toContain("正在读取代码");
    };
    expectOpen();
    // A completed tool followed by progress is indistinguishable from an answer so far.
    parts = [
      { type: "text", text: "正在读取代码", phase: "commentary", messageSequence: 1 },
      { type: "tool-call", toolCallId: "t1", toolName: "read", args: { path: "src/app.ts" }, result: "ok", messageSequence: 1 },
    ];
    streamingText = "已检查入口，继续核对调用方。".repeat(100);
    await act(async () => {
      useStore.setState({ toolCalls: [{ toolCallId: "t1", toolName: "read", runId: "run-collapse", status: "success", args: { path: "src/app.ts" }, result: "ok" }] });
      root!.render(<Fixture />);
    });

    expectOpen();
    expect(container.textContent).toContain(streamingText);
    if (manual) await act(async () => { toggle().click(); });
    parts = [
      ...parts,
      { type: "text", text: streamingText, phase: "commentary", messageSequence: 2 },
      { type: "tool-call", toolCallId: "t2", toolName: "read", args: { path: "src/b.ts" }, messageSequence: 2 },
    ];
    streamingText = "";
    await render();
    if (manual) {
      expect(toggle().getAttribute("aria-expanded")).toBe("false");
      await act(async () => { toggle().click(); });
    }
    expectOpen();
    expect(execution.textContent).toContain("已检查入口，继续核对调用方。");

    parts = [
      ...parts.slice(0, -1),
      { type: "tool-call", toolCallId: "t2", toolName: "read", args: { path: "src/b.ts" }, result: "ok", messageSequence: 2 },
      { type: "text", text: "最终结论已经就绪。", phase: "final_answer", messageSequence: 3 },
    ];
    await render();
    expectOpen();
    expect(container.textContent).toContain("最终结论已经就绪。");
    expect(execution.textContent).not.toContain("最终结论已经就绪。");

    // 若运行紧接着完成并把 "streaming" 替换为持久化 ID，仍应接力保留收起动画容器而非直接硬切消失。
    running = false;
    messageId = "persisted-msg-1";
    await act(async () => {
      useStore.setState({
        activeRunId: undefined,
        runs: [{ id: "run-collapse", sessionId: "s-collapse", status: "completed", startedAt: 1, completedAt: 100 }],
        messages: [{ id: "persisted-msg-1", role: "assistant", content: "最终结论已经就绪。", parts, runId: "run-collapse", createdAt: 100 }],
      });
      root!.render(<Fixture />);
    });

    expect(container.querySelector('[data-message-id="persisted-msg-1"]')).not.toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe(String(manual));
    expect(container.querySelector(".q-execution-sticky-status")).not.toBeNull();
  } finally {
    view.HTMLElement.prototype.getBoundingClientRect = originalRect;
    await act(async () => {
      useStore.setState(previous);
      useExecutionDisclosureState.setState(previousDisclosure);
    });
  }
});

test("a delivered steer starts open even if the previous segment of the same run was manually closed", async () => {
  const previous = useStore.getState();
  const { useExecutionDisclosureState } = await import("../src/components/assistant-ui/execution-disclosure-state");
  const previousDisclosure = useExecutionDisclosureState.getState();
  function Message() {
    return <aui.MessagePrimitive.Root><AssistantParts /></aui.MessagePrimitive.Root>;
  }
  function Fixture({ prompt }: { prompt: string }) {
    const messages: ThreadMessageLike[] = [
      { id: prompt, role: "user", content: prompt },
      { id: "streaming", role: "assistant", status: { type: "running" }, content: [
        { type: "tool-call", toolCallId: prompt, toolName: "read", args: {}, result: "ok" },
        { type: "text", text: "核对进度" },
      ] },
    ];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: true, convertMessage: (m) => m, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}>
      <aui.ThreadPrimitive.Messages components={{ UserMessage: () => null, AssistantMessage: Message }} />
    </aui.AssistantRuntimeProvider>;
  }
  try {
    useStore.setState({ currentSessionId: "s-steer", activeRunId: "run-steer" });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    const toggle = () => container.querySelector<HTMLButtonElement>('[aria-label="Expand or collapse execution details"]')!;
    await act(async () => { root!.render(<Fixture prompt="initial" />); });
    await act(async () => { toggle().click(); });
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    await act(async () => { root!.render(<Fixture prompt="steer" />); });
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
  } finally {
    await act(async () => {
      useStore.setState(previous);
      useExecutionDisclosureState.setState(previousDisclosure);
    });
  }
});

test("instant completion from open streaming directly to persisted message still plays collapse animation", async () => {
  const previous = useStore.getState();
  const originalRect = view.HTMLElement.prototype.getBoundingClientRect;
  view.HTMLElement.prototype.getBoundingClientRect = function () {
    if (this.classList.contains("q-execution-sticky-status")) return new view.DOMRect(0, 0, 400, 200);
    return originalRect.call(this);
  };

  let running = true;
  let messageId = "streaming";
  let parts: Parameters<typeof assistantMessageContent>[0]["parts"] = [
    { type: "tool-call", toolCallId: "t2", toolName: "read", args: { path: "src/b.ts" }, result: "ok", messageSequence: 1 },
  ];

  function Message() {
    return <aui.MessagePrimitive.Root><AssistantParts /></aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const content = assistantMessageContent({ content: "", parts }, [], running);
    const messages: ThreadMessageLike[] = [{
      id: messageId, role: "assistant",
      status: running ? { type: "running" } : { type: "complete", reason: "stop" },
      content,
    }];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: running, convertMessage: (m) => m, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}>
      <aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} />
    </aui.AssistantRuntimeProvider>;
  }

  try {
    useStore.setState({
      currentSessionId: "s-instant",
      activeRunId: "run-instant",
      runs: [{ id: "run-instant", sessionId: "s-instant", status: "running", startedAt: 1 }],
      toolCalls: [{ toolCallId: "t2", toolName: "read", runId: "run-instant", status: "success", args: { path: "src/b.ts" }, result: "ok" }],
      messages: [],
    });
    const container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);

    await act(async () => { root!.render(<Fixture />); });
    expect(container.querySelector('[data-slot="assistant-execution"] [data-slot="collapsible"]')?.getAttribute("data-state")).toBe("open");

    running = false;
    messageId = "persisted-msg-2";
    parts = [
      ...parts,
      { type: "text", text: "好。", phase: "final_answer", messageSequence: 2 },
    ];
    await act(async () => {
      useStore.setState({
        activeRunId: undefined,
        runs: [{ id: "run-instant", sessionId: "s-instant", status: "completed", startedAt: 1, completedAt: 50 }],
        messages: [{ id: "persisted-msg-2", role: "assistant", content: "好。", parts, runId: "run-instant", createdAt: 50 }],
      });
      root!.render(<Fixture />);
    });

    expect(container.querySelector('[data-message-id="persisted-msg-2"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="Expand or collapse execution details"]')?.getAttribute("aria-expanded")).toBe("false");
    expect(container.querySelector(".q-execution-sticky-status")).not.toBeNull();
  } finally {
    view.HTMLElement.prototype.getBoundingClientRect = originalRect;
    await act(async () => { useStore.setState(previous); });
  }
});

test.each([false, true])("live reasoning samples only the latest text (stage: %s)", async (stage) => {
  let reasoning = "";
  let complete = false;
  const stageTitle = "检查启动流程";
  function Message() {
    return <aui.MessagePrimitive.Root><AssistantParts /></aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const content: ThreadMessageLike["content"] = [
      ...(stage ? [{ type: "tool-call" as const, toolCallId: "stage-heading", toolName: ACTIVITY_TITLE_TOOL, args: { title: stageTitle }, result: "ok" }] : []),
      { type: "reasoning", text: reasoning, status: { type: complete ? "complete" : "running" } },
    ];
    const messages: ThreadMessageLike[] = [{ id: "reasoning-preview", role: "assistant", content, status: { type: "running" } }];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: true, convertMessage: (message) => message, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}>
      <aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} />
    </aui.AssistantRuntimeProvider>;
  }

  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  const render = () => act(async () => { root!.render(<Fixture />); });
  const tick = (ms: number) => act(async () => { jest.advanceTimersByTime(ms); });
  const trigger = () => container.querySelector<HTMLButtonElement>(stage ? '[data-slot="tool-timeline"] [title]' : '.q-reasoning-trigger');
  const layer = (value: string) => Array.from(trigger()!.querySelectorAll(".q-reasoning-preview > span"))
    .find((node) => node.textContent === value);

  jest.useFakeTimers();
  try {
    await render();
    expect(trigger()?.title).toBe(stage ? stageTitle : undefined);
    reasoning = "我";
    await render();
    expect(trigger()?.title).toMatch(stage ? /^检查启动流程$/u : /^(思考中…|Thinking…)$/u);
    reasoning += "先检查";
    await render();
    await tick(1000);
    expect(trigger()?.title).toBe("我先检查");
    const firstLayer = layer("我先检查");
    expect(firstLayer).toBeDefined();
    expect(trigger()?.querySelector(".q-shine-text")).not.toBeNull();
    if (!stage) await act(async () => { trigger()!.click(); });

    reasoning += "日志配置";
    await render();
    reasoning += "和启动参数";
    await render();
    await tick(999);
    expect(trigger()?.title).toBe("我先检查");
    if (!stage) expect(container.querySelector('[role="region"]')?.textContent).toBe(reasoning);
    await tick(1);
    expect(trigger()?.title).toBe(reasoning);
    expect(layer(reasoning)).toBe(firstLayer);

    reasoning += "。然后验证。好。是啊。\n我";
    await render();
    await tick(1000);
    expect(trigger()?.title).toBe("然后验证。");
    const secondLayer = layer("然后验证。");
    expect(secondLayer).toBeDefined();
    expect(secondLayer).not.toBe(firstLayer);

    reasoning += "先";
    await render();
    await tick(1000);
    expect(trigger()?.title).toBe("然后验证。");
    expect(layer("然后验证。")).toBe(secondLayer);

    const longSentence = "我先准备" + "运行结果和启动参数".repeat(100);
    reasoning += longSentence.slice("我先".length);
    await render();
    await tick(1000);
    expect(trigger()?.title).toBe(longSentence);
    const overflow = layer(longSentence)?.querySelector('[data-slot="overflow-fade"]');
    expect(overflow?.classList.contains("whitespace-nowrap")).toBe(true);
    expect(overflow?.textContent).toBe(longSentence);

    reasoning += "并记录\n好。";
    complete = true;
    await render();
    const finalTitle = stage ? stageTitle : longSentence + "并记录";
    expect(trigger()?.title).toBe(finalTitle);
    await tick(1000);
    expect(trigger()?.title).toBe(finalTitle);
  } finally {
    jest.useRealTimers();
  }
});

test("sticky execution status pins flush to viewport top above nested headers and top edge fade", () => {
  const assistantUiDir = resolve(import.meta.dir, "../src/components/assistant-ui");
  const viewportCss = readFileSync(resolve(assistantUiDir, "thread-viewport.css"), "utf8");
  const headerCss = readFileSync(resolve(assistantUiDir, "thread-header.css"), "utf8");
  const executionCss = readFileSync(resolve(assistantUiDir, "assistant-execution.css"), "utf8");

  // 吸顶标题默认贴紧顶部 0px，避免上方留出渐隐缝隙透出滚动过去的内容。
  expect(viewportCss).toContain("top: var(--q-sticky-top, 0px);");
  expect(viewportCss).toContain("z-index: var(--q-sticky-z, 10);");
  // 状态行层级高于默认嵌套标题，且嵌套标题紧贴状态行底边吸顶。
  expect(executionCss).toContain(".q-execution-status-row");
  expect(executionCss).toContain("--q-sticky-z: 12;");
  expect(executionCss).toContain("--q-sticky-top: var(--q-execution-status-height);");
  // 顶部渐隐层低于吸顶标题（z-index < 10），不淡出吸顶文字。
  const fadeZ = headerCss.match(/\.q-chat-content::before\s*\{[^}]*z-index:\s*(\d+)/)?.[1];
  expect(Number(fadeZ)).toBeLessThan(10);
});
