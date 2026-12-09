import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, CustomEvent: dom.window.CustomEvent,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  IntersectionObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: (callback: (time: number) => void) => setTimeout(() => callback(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id), IS_REACT_ACT_ENVIRONMENT: true })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key)); Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import("react-dom/client");
const { useStore } = await import("../src/store");
const { Thread } = await import("../src/components/assistant-ui/Thread");
const { useConversationMessages } = await import("../src/lib/use-conversation-messages");
const { convertedMessage } = await import("../src/lib/runtime-message-converter");
const { AssistantRuntimeProvider, useExternalStoreRuntime } = await import("@assistant-ui/react");
const initial = useStore.getState();
afterAll(() => {
  useStore.setState(initial); dom.window.close();
  for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
});

const imageModel = {
  id: "merchant/gpt-image", provider: "merchant", model: "gpt-image", enabled: true, updatedAt: 1,
  config: { apiType: "codex", baseUrl: "https://example.com", input: ["text", "image"], output: ["image"] },
};
const noChildImages = new Map();

function Conversation() {
  const state = useStore();
  const messages = useConversationMessages({
    messages: state.messages, streaming: state.streaming, streamingParts: state.streamingParts, running: state.running,
    activeRunId: state.activeRunId, currentSessionId: state.currentSessionId, selectedModel: imageModel,
    chatRunError: state.chatRunError, toolCalls: state.toolCalls, childImagesByRun: noChildImages,
  }, []);
  const runtime = useExternalStoreRuntime({ messages, isRunning: state.running, convertMessage: convertedMessage, adapters: { threadList: { threadId: "s" } }, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}><Thread /></AssistantRuntimeProvider>;
}

test("a pending image generation renders without an update loop", async () => {
  useStore.setState({
    currentSessionId: "s", sessionsLoaded: true, workspacesLoaded: true, messagesLoadingSessionId: undefined,
    modelConfigs: [imageModel], selectedModelId: imageModel.id, running: true, activeRunId: "r1",
    messages: [{ id: "u1", role: "user", content: "Draw an icon", runId: "r1", createdAt: 1 }],
  });
  const errors: unknown[] = [];
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container, { onUncaughtError: (error) => errors.push(error), onCaughtError: (error) => errors.push(error) });
  await act(async () => { root.render(<Conversation />); });
  expect(errors).toEqual([]);
  expect(container.querySelector('[data-slot="image-generation"]')).not.toBeNull();
  await act(async () => root.unmount());
});
