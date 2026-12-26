import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { McpElicitationInfo } from "@qone/protocol";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Node: dom.window.Node,
  Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, MutationObserver: dom.window.MutationObserver,
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { createRoot } = await import("react-dom/client");
const { useStore } = await import("../src/store");
const { useElicitationStore } = await import("../src/lib/elicitation-state");
const { ConversationProvider } = await import("../src/lib/conversation-context");
const { ElicitationPanel } = await import("../src/components/mcp/ElicitationPanel");

const initialStore = useStore.getState();
afterAll(() => {
  useElicitationStore.setState({ requests: [] });
  useStore.setState(initialStore, true);
  dom.window.close();
  for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
});

const secretRequest = (id: string, sessionId: string, title = "API_KEY"): McpElicitationInfo => ({
  id, sessionId, serverId: "qone", serverName: "Qone", createdAt: 1, mode: "form", message: `Provide ${title}`,
  fields: { value: { type: "string", title, format: "password", minLength: 1 } }, required: ["value"],
  secretTarget: { env: title },
});

const setInputValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
};

test("secret prompts do not steal composer focus, isolate drafts per request, and stay scoped to their conversation", async () => {
  useStore.setState({ currentSessionId: "main" });
  useElicitationStore.setState({ requests: [] });
  const host = document.createElement("div");
  document.body.append(host);
  const composer = document.createElement("input");
  document.body.append(composer);
  composer.focus();
  const root = createRoot(host);
  try {
    await act(async () => root.render(
      <div>
        <div data-pane="main"><ElicitationPanel /></div>
        <div data-pane="side"><ConversationProvider sessionId="side"><ElicitationPanel /></ConversationProvider></div>
      </div>,
    ));

    await act(async () => useElicitationStore.setState({ requests: [secretRequest("side-secret", "side", "SIDE_KEY")] }));
    expect(document.activeElement).toBe(composer);
    expect(host.querySelector('[data-pane="main"] .elicitation-panel')).toBeNull();
    expect(host.querySelector('[data-pane="side"] .elicitation-panel')).not.toBeNull();

    await act(async () => useElicitationStore.setState({ requests: [secretRequest("first", "main", "FIRST_KEY"), secretRequest("second", "main", "SECOND_KEY")] }));
    expect(document.activeElement).toBe(composer);
    const firstInput = host.querySelector<HTMLInputElement>('[data-pane="main"] input[type="password"]')!;
    expect(firstInput.getAttribute("aria-label")).toBe("FIRST_KEY");
    expect(host.querySelector('[data-pane="main"] .servers-hint')?.textContent).toMatch(/跳过|skip this request/);

    await act(async () => setInputValue(firstInput, "half-typed-secret"));
    expect(firstInput.value).toBe("half-typed-secret");

    await act(async () => useElicitationStore.setState({ requests: [secretRequest("second", "main", "SECOND_KEY")] }));
    const secondInput = host.querySelector<HTMLInputElement>('[data-pane="main"] input[type="password"]')!;
    expect(secondInput.getAttribute("aria-label")).toBe("SECOND_KEY");
    expect(secondInput.value).toBe("");

    await act(async () => useElicitationStore.setState({
      requests: [{ id: "plain", sessionId: "main", serverId: "srv", serverName: "Srv", createdAt: 2, mode: "form", message: "Pick", fields: { name: { type: "string", title: "Name" } } }],
    }));
    expect(host.querySelector('[data-pane="main"] .servers-hint')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    composer.remove();
  }
});
