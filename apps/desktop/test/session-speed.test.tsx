import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { RuntimeCommand } from "@qone/protocol";

test("the settled last answer reads and shows this conversation's average output speed", async () => {
  const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, CustomEvent: dom.window.CustomEvent,
    MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const { AssistantRuntimeProvider, ThreadPrimitive, useExternalStoreRuntime } = await import("@assistant-ui/react");
  const { useStore } = await import("../src/store");
  const { GENERAL_SETTINGS_KEY, initLocale } = await import("../src/localization");
  dom.window.localStorage.setItem(GENERAL_SETTINGS_KEY, JSON.stringify({ language: "zh-CN" }));
  initLocale();
  const { AssistantMessageActions } = await import("../src/components/assistant-ui/message-actions");
  const { dispatchExecutionStatsSession, markExecutionStatsChanged } = await import("../src/lib/execution-stats-state");
  const initial = useStore.getState();
  const sent: RuntimeCommand[] = [];
  useStore.setState({ connected: true, currentSessionId: "s1", send: (async (command: RuntimeCommand) => { sent.push(command); return true; }) as never });

  function Fixture({ running }: { running: boolean }) {
    const runtime = useExternalStoreRuntime({
      messages: [
        { id: "a1", role: "assistant", content: [{ type: "text", text: "earlier" }] },
        { id: "u2", role: "user", content: [{ type: "text", text: "again" }] },
        { id: "a2", role: "assistant", content: [{ type: "text", text: "latest" }] },
      ],
      isRunning: running, convertMessage: (message) => message, onNew: async () => {},
    });
    return <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Messages components={{ UserMessage: () => null, AssistantMessage: AssistantMessageActions }} />
    </AssistantRuntimeProvider>;
  }

  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const speeds = () => [...host.querySelectorAll(".q-message-speed")].map((node) => node.textContent);
  const reads = () => sent.filter((command) => command.type === "stats.session.get");
  try {
    await act(async () => root.render(<Fixture running={false} />));
    await act(async () => { await Bun.sleep(350); });
    // Only the latest answer asks, and nothing shows before the runtime answers.
    expect(reads()).toEqual([{ type: "stats.session.get", sessionId: "s1", requestId: expect.any(String) }]);
    expect(speeds()).toEqual([]);
    await act(async () => dispatchExecutionStatsSession({ type: "stats.session", requestId: reads()[0]!.requestId, sessionId: "s1", outputTokens: 900, durationMs: 20_000 }));
    expect(speeds()).toEqual(["45 t/s"]);

    // Newly recorded usage re-reads once after the burst settles.
    await act(async () => { markExecutionStatsChanged(); markExecutionStatsChanged(); await Bun.sleep(350); });
    expect(reads()).toHaveLength(2);

    await act(async () => root.render(<Fixture running />));
    expect(speeds()).toEqual([]);
  } finally {
    await act(async () => root.unmount());
    useStore.setState(initial, true);
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else delete (globalThis as Record<string, unknown>)[key];
    }
  }
});
