import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { ThreadMessageLike } from "@assistant-ui/react";
import type { SubagentRunInfo } from "@qone/protocol";
import { useStore } from "../src/store";
import { OPEN_SUBAGENT_EVENT } from "../src/components/assistant-ui/subagent-navigation";
import { assistantPartRanges } from "../src/components/assistant-ui/assistant-part-ranges";

const dom = new JSDOM("<!doctype html><html><body></body></html>", { pretendToBeVisual: true });
const view = dom.window;
const originals = new Map<string, PropertyDescriptor | undefined>();
let createRoot: typeof import("react-dom/client").createRoot;
let aui: typeof import("@assistant-ui/react");
let SessionTimeline: typeof import("../src/components/assistant-ui/session-timeline").SessionTimeline;
let root: ReturnType<typeof createRoot> | undefined;

beforeAll(async () => {
  view.matchMedia = () => ({ matches: true, addEventListener() {}, removeEventListener() {} }) as any;
  const globals = {
    window: view, document: view.document, navigator: view.navigator,
    HTMLElement: view.HTMLElement, Element: view.Element, Node: view.Node, CustomEvent: view.CustomEvent,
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
  ({ SessionTimeline } = await import("../src/components/assistant-ui/session-timeline"));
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

test("tool group shows the active command over narration and retains disclosure choices", async () => {
  let running = true;
  let command = "bun test";
  let completed = false;
  const narration = "Run the tests with a timeout";
  function Message() {
    const parts = aui.useAuiState((state) => state.message.parts);
    return <aui.MessagePrimitive.Root><SessionTimeline startIndex={0} endIndex={parts.length} activityRanges={assistantPartRanges(parts)} /></aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const messages: ThreadMessageLike[] = [{
      id: "interactive-group", role: "assistant", status: running ? { type: "running" } : { type: "complete", reason: "stop" },
      content: [
        { type: "tool-call", toolName: "read", toolCallId: "source", args: { path: "src/source.ts" }, result: "done" },
        { type: "tool-call", toolName: "edit", toolCallId: "changed", args: { path: "edited.ts" }, result: { details: { fileChanges: [{ path: "edited.ts", oldContent: "before", newContent: "after" }] } } },
        { type: "reasoning", text: narration },
        { type: "tool-call", toolName: "powershell", toolCallId: "command", args: { command }, ...(completed ? { result: "passed" } : {}) },
      ],
    }];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: running, convertMessage: (message) => message, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}><aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} /></aui.AssistantRuntimeProvider>;
  }
  const container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  const render = () => act(async () => { root!.render(<Fixture />); });
  const group = () => container.querySelector<HTMLElement>('[data-slot="tool-timeline"]')!;
  const trigger = () => group().querySelector<HTMLButtonElement>("button")!;
  const panel = () => document.getElementById(trigger().getAttribute("aria-controls")!)!;
  const toggle = () => act(async () => { trigger().click(); });
  await render();
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(panel().textContent).toBe("");
  expect(trigger().title).toContain(command);
  expect(trigger().textContent).toContain(command);
  expect(trigger().textContent).not.toContain(narration);

  await toggle();
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(panel().textContent).toContain("source.ts");
  expect(panel().textContent).toContain(narration);
  expect(panel().textContent).toContain("bun test");
  expect(panel().textContent!.indexOf("source.ts")).toBeLessThan(panel().textContent!.indexOf("bun test"));
  expect(panel().querySelectorAll('[data-slot="file-read-activity"]')).toHaveLength(1);
  expect(panel().querySelectorAll('[data-slot="file-change-activity"]')).toHaveLength(1);
  expect(panel().querySelectorAll('[data-slot="tool-call"][data-state="closed"]')).toHaveLength(2);
  command = "bun test regression";
  await render();
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(trigger().title).toContain(command);
  await toggle();
  command = "bun test regression --coverage";
  await render();
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect(panel().hasAttribute("inert")).toBe(true);
  await toggle();
  running = false; completed = true;
  await render();
  expect(trigger().getAttribute("aria-expanded")).toBe("false");
  expect([`运行了 ${command}`, `Ran ${command}`]).toContain(trigger().title);
  await toggle();
  expect(trigger().getAttribute("aria-expanded")).toBe("true");
  expect(panel().textContent).toContain(command);
});

test("subagent creation becomes a one-click child link and follow-up calls keep that link across turns", async () => {
  const previous = useStore.getState();
  const child: SubagentRunInfo = {
    id: "child", parentSessionId: "session", parentRunId: "parent", toolCallId: "dispatch",
    title: "修复连接问题", task: "修复", status: "running", background: true, startedAt: 1, content: "", parts: [],
  };
  let toolName = "dispatch_subagent";
  let failed = false;
  const received: unknown[] = [];
  const onOpen = (event: Event) => received.push((event as CustomEvent).detail);
  window.addEventListener(OPEN_SUBAGENT_EVENT, onOpen);
  function Message() {
    return <aui.MessagePrimitive.Root><SessionTimeline startIndex={0} endIndex={1} /></aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const messages: ThreadMessageLike[] = [{ id: "streaming", role: "assistant", status: { type: "running" }, content: [{
      type: "tool-call", toolName, toolCallId: toolName === "dispatch_subagent" ? "dispatch" : "follow-up",
      args: {}, ...(failed ? { result: "private failure output", isError: true } : {}),
    }] }];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: true, convertMessage: (message) => message, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}><aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} /></aui.AssistantRuntimeProvider>;
  }
  try {
    useStore.setState({ currentSessionId: "session", activeRunId: "parent", subagents: [], toolCalls: [] });
    const container = document.createElement("div"); document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(<Fixture />); });
    const disclosure = () => container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
    const link = () => container.querySelector<HTMLButtonElement>('[data-slot="tool-target-link"]');
    expect(disclosure()).toBeNull();
    expect(container.querySelector('[data-slot="tool-result-panel"]')).toBeNull();
    expect(link()).toBeNull();

    await act(async () => { useStore.setState({ subagents: [child] }); });
    expect(link()?.textContent).toContain(child.title);
    expect(container.textContent).toMatch(/等待回报|Waiting for report/);
    await act(async () => { link()!.click(); });
    expect(received).toEqual([{ runId: "child", sessionId: "session" }]);

    toolName = "control_subagent";
    await act(async () => {
      useStore.setState({ activeRunId: "later-parent", toolCalls: [{
        toolCallId: "follow-up", toolName, runId: "later-parent", status: "running", args: { runId: "child", action: "follow_up" },
      }] });
      root!.render(<Fixture />);
    });
    expect(link()?.textContent).toContain(child.title);
    await act(async () => { link()!.click(); });
    expect(received).toHaveLength(2);
    expect(disclosure()).toBeNull();
    expect(container.querySelector('[data-slot="tool-result-panel"]')).toBeNull();

    failed = true;
    await act(async () => {
      useStore.setState({ toolCalls: [], subagents: [{ ...child, status: "failed" }] });
      root!.render(<Fixture />);
    });
    // Once the structured target arguments arrive, a failed child remains navigable.
    await act(async () => { useStore.setState({ toolCalls: [{ toolCallId: "follow-up", toolName, runId: "later-parent", status: "failed", args: { runId: "child" } }] }); });
    expect(link()?.textContent).toContain(child.title);
    expect(container.textContent).toMatch(/执行出错|Failed/);
    await act(async () => { link()!.click(); });
    expect(received).toHaveLength(3);
    expect(container.textContent).not.toContain("private failure output");
    expect(container.querySelector('[data-slot="tool-result-panel"]')).toBeNull();
  } finally {
    window.removeEventListener(OPEN_SUBAGENT_EVENT, onOpen);
    await act(async () => { useStore.setState(previous); });
  }
});

test("project session lookups distinguish failures, blank list requests and linked conversations", async () => {
  const reason = "No other conversation : in this project.";
  function Message() {
    return <aui.MessagePrimitive.Root>{[0, 1, 2].map((i) => (
      <SessionTimeline key={i} startIndex={i} endIndex={i + 1} awaitingNext={i === 0} awaitingLabel="Waiting" />
    ))}</aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const messages: ThreadMessageLike[] = [{ id: "lookups", role: "assistant", status: { type: "complete", reason: "stop" }, content: [
      { type: "tool-call", toolName: "project_sessions", toolCallId: "bad", args: { sessionId: ":" }, isError: true, result: { content: [{ type: "text", text: reason }] } },
      { type: "tool-call", toolName: "project_sessions", toolCallId: "list", args: { sessionId: " " }, result: { details: { sessions: [] } } },
      { type: "tool-call", toolName: "project_sessions", toolCallId: "read", args: { sessionId: "s2" }, result: { details: { title: "改测试" } } },
    ] }];
    const runtime = aui.useExternalStoreRuntime({ messages, convertMessage: (message) => message, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}><aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} /></aui.AssistantRuntimeProvider>;
  }
  const container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Fixture />); });
  const [failed, list, read] = container.querySelectorAll<HTMLElement>('[data-slot="tool-call"]');
  expect(failed!.textContent).toMatch(/查看其他会话失败|Check conversations failed/);
  expect(failed!.textContent).not.toMatch(/查看了会话|Checked conversation/);
  expect(failed!.textContent).not.toContain(reason);
  await act(async () => { failed!.querySelector("button")!.click(); });
  expect(failed!.textContent).toContain(reason);
  expect(list!.textContent).toMatch(/查看了项目里的其他会话|Checked other conversations in this project/);
  expect(read!.querySelector('[data-slot="tool-target-link"]')?.textContent).toBe("改测试");
});

test("built-in browser tool calls render the same underlined target link and open the right dock browser on click", async () => {
  const previous = useStore.getState();
  const { onOpenBrowserInDock } = await import("../src/lib/browser-dock");
  const { useBrowserTasks } = await import("../src/lib/browser-tasks");
  const opened: unknown[] = [];
  const off = onOpenBrowserInDock((req) => opened.push(req));
  function Message() {
    return <aui.MessagePrimitive.Root><SessionTimeline startIndex={0} endIndex={1} /></aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const messages: ThreadMessageLike[] = [{
      id: "browser-call", role: "assistant", status: { type: "running" },
      content: [{
        type: "tool-call", toolName: "qone_browser_open", toolCallId: "b-open",
        args: { url: "https://console.zenlayer.com/calculator" },
      }],
    }];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: true, convertMessage: (message) => message, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}><aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} /></aui.AssistantRuntimeProvider>;
  }
  try {
    useBrowserTasks.getState().clear();
    useStore.setState({ currentSessionId: "session-browser", activeRunId: "run-browser", toolCalls: [] });
    const container = document.createElement("div"); document.body.append(container);
    root = createRoot(container);
    await act(async () => { root!.render(<Fixture />); });
    const disclosure = container.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]')!;
    const link = container.querySelector<HTMLButtonElement>('[data-slot="tool-target-link"]')!;
    expect(disclosure).toBeNull();
    expect(link).not.toBeNull();
    expect(link.textContent).toContain("console.zenlayer.com/calculator");
    await act(async () => { link.click(); });
    expect(opened).toEqual([{ url: "https://console.zenlayer.com/calculator", sessionId: "session-browser" }]);
  } finally {
    off();
    useBrowserTasks.getState().clear();
    await act(async () => { useStore.setState(previous); });
  }
});

test("server_exec expands to show output while running tools without content and drafting or no-op edits stay single lines", async () => {
  function Message() {
    return <aui.MessagePrimitive.Root>{[0, 1, 2, 3, 4, 5].map((i) => (
      <SessionTimeline key={i} startIndex={i} endIndex={i + 1} />
    ))}</aui.MessagePrimitive.Root>;
  }
  function Fixture() {
    const messages: ThreadMessageLike[] = [{
      id: "expand-rules", role: "assistant", status: { type: "running" },
      content: [
        { type: "tool-call", toolName: "server_exec", toolCallId: "sql", args: { command: "docker compose exec -T postgres psql -c 'SELECT 1'" }, result: { stdout: "node_rank: NL-D02" } },
        { type: "tool-call", toolName: "mcp_exa_web_search", toolCallId: "exa-running", args: {} },
        { type: "tool-call", toolName: "mcp_exa_web_search", toolCallId: "exa-empty", args: {}, result: { content: [] } },
        { type: "tool-call", toolName: "mcp_exa_web_search", toolCallId: "exa-done", args: { query: "vless reality" }, result: "found 3 papers" },
        { type: "tool-call", toolName: "edit", toolCallId: "draft-edit", args: {} },
        { type: "tool-call", toolName: "edit", toolCallId: "noop-edit", args: { path: "same.ts", oldText: "x", newText: "x" }, result: { details: { fileChanges: [{ path: "same.ts", oldContent: "x", newContent: "x" }] } } },
      ],
    }];
    const runtime = aui.useExternalStoreRuntime({ messages, isRunning: true, convertMessage: (message) => message, onNew: async () => {} });
    return <aui.AssistantRuntimeProvider runtime={runtime}><aui.ThreadPrimitive.Messages components={{ AssistantMessage: Message }} /></aui.AssistantRuntimeProvider>;
  }
  const container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  await act(async () => { root!.render(<Fixture />); });
  const rows = container.querySelectorAll<HTMLElement>('[data-slot="tool-call"]');
  expect(rows).toHaveLength(6);
  const execTrigger = rows[0]!.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]');
  expect(execTrigger).not.toBeNull();
  await act(async () => { execTrigger!.click(); });
  expect(rows[0]!.textContent).toContain("node_rank: NL-D02");
  expect(rows[1]!.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
  expect(rows[2]!.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
  const exaDoneTrigger = rows[3]!.querySelector<HTMLButtonElement>('[data-slot="collapsible-trigger"]');
  expect(exaDoneTrigger).not.toBeNull();
  await act(async () => { exaDoneTrigger!.click(); });
  expect(rows[3]!.textContent).toContain("found 3 papers");
  expect(rows[4]!.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
  expect(rows[5]!.querySelector('[data-slot="collapsible-trigger"]')).toBeNull();
});
