import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { RuntimeEvent } from "@qone/protocol";

test("发送首条消息时沿用草稿的浏览器、当前网页和展开状态，切换会话保持隔离", async () => {
  const dom = new JSDOM("<!doctype html><body><main></main></body>", { url: "https://qone.local", pretendToBeVisual: true });
  const { window } = dom;
  const globals = {
    window, document: window.document, localStorage: window.localStorage, navigator: window.navigator,
    HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, SVGElement: window.SVGElement,
    Event: window.Event, CustomEvent: window.CustomEvent, MutationObserver: window.MutationObserver,
    getComputedStyle: window.getComputedStyle.bind(window), requestAnimationFrame: window.requestAnimationFrame.bind(window),
    cancelAnimationFrame: window.cancelAnimationFrame.bind(window), IS_REACT_ACT_ENVIRONMENT: true,
    ResizeObserver: class { observe() {} disconnect() {} },
  };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
  window.HTMLElement.prototype.getBoundingClientRect = () => new window.DOMRect(100, 80, 400, 500);
  const events = new Map<string, (event: { payload: unknown }) => void>();
  const calls: string[] = [];
  Object.assign(window, { electronBridge: {
    invoke: async (cmd: string) => { calls.push(cmd); },
    listen: async (name: string, callback: (event: { payload: unknown }) => void) => {
      events.set(name, callback);
      return () => events.delete(name);
    },
  } });
  window.HTMLCanvasElement.prototype.getContext = () => null;
  const { createRoot } = await import("react-dom/client");
  const { useStore, initBridge } = await import("../src/store");
  const { CLOSE_DOCK_PANEL_EVENT, dockScopeKey, useDockState } = await import("../src/lib/dock-state");
  const { openAgentBrowserInDock, openBrowserInDock } = await import("../src/lib/browser-dock");
  const { serveAppOpenCliRequest } = await import("../src/store/app-bridge");
  await import("../src/components/assistant-ui/workspace-dock");
  const { ScopedWorkspaceDocks } = await import("../src/components/assistant-ui/scoped-workspace-docks");
  const main = document.querySelector("main")!;
  Object.defineProperty(main, "clientWidth", { value: 1200 });
  const root = createRoot(main);
  const resizer = () => main.querySelector('.q-workspace-dock[aria-hidden="false"] [role="separator"]')!;
  const resize = (key: string) => act(async () => {
    resizer().dispatchEvent(new window.KeyboardEvent("keydown", { key, bubbles: true }));
  });
  const previous = useStore.getState();
  const workspace = { id: "w", name: "project", path: "C:\\repo", createdAt: 1, updatedAt: 1 };
  const session = { id: "s", title: "New", workspaceId: workspace.id, createdAt: 1, updatedAt: 1 };
  let view: string | undefined;
  try {
    initBridge();
    useStore.setState({ workspaces: [workspace], sessionsLoaded: true, connected: true });
    useStore.getState().newSessionInWorkspace(workspace.id);
    const draftKey = dockScopeKey(undefined, workspace.id, useStore.getState().draftDockId);
    await act(async () => root.render(<ScopedWorkspaceDocks onViewChange={next => { view = next; }} />));
    await act(async () => { openBrowserInDock("https://example.com"); });
    expect(view).toBe("browser");
    await resize("Home");
    const firstWidth = resizer().getAttribute("aria-valuemin");
    expect(resizer().getAttribute("aria-valuenow")).toBe(firstWidth);
    const browserId = useDockState.getState().scopes[draftKey]!.activeTabId!;
    const url = "https://example.com/current";
    await act(async () => { events.get("browser:navigated")!({ payload: { browserId, url } }); });
    expect(calls).toContain("browser_open");
    calls.length = 0;
    await act(async () => { expect(useStore.getState().runAgent("hello")).toBe(true); });
    await act(async () => { events.get("runtime-event")!({ payload: { type: "session.created", session } satisfies RuntimeEvent }); });
    expect(useStore.getState().messages[0]?.content).toBe("hello");
    expect(view).toBe("browser");
    expect(calls.filter(cmd => cmd.startsWith("browser_"))).toEqual([]);
    expect(useDockState.getState().scopes[draftKey]).toBeUndefined();
    expect(useDockState.getState().scopes[dockScopeKey(session.id)]).toMatchObject({ activeTabId: browserId, collapsed: false });
    const tabs = async (sessionId?: string) => {
      let result;
      await serveAppOpenCliRequest({ type: "apps.opencli.request", requestId: "list", site: "browser", sessionId, listTabs: true }, async response => { result = response.tabs; return true; });
      return result;
    };
    expect(await tabs(session.id)).toEqual([{ id: browserId, url, active: true }]);
    expect(await tabs()).toEqual([]);
    await act(async () => {
      useStore.setState({ running: false });
      expect(useStore.getState().runAgent("follow up")).toBe(true);
    });
    expect(view).toBe("browser");
    expect(calls.filter(cmd => cmd.startsWith("browser_"))).toEqual([]);
    await act(async () => useStore.getState().newSessionInWorkspace(workspace.id));
    expect(view).toBeUndefined();
    await act(async () => { window.dispatchEvent(new Event("qone-toggle-dock-panel")); });
    expect(resizer().getAttribute("aria-valuenow")).not.toBe(firstWidth);
    await resize("End");
    expect(resizer().getAttribute("aria-valuenow")).toBe(resizer().getAttribute("aria-valuemax"));
    await act(async () => useStore.getState().selectSession(session.id));
    expect(view).toBe("browser");
    expect(resizer().getAttribute("aria-valuenow")).toBe(firstWidth);
    await act(async () => { window.dispatchEvent(new Event(CLOSE_DOCK_PANEL_EVENT)); });
    expect(view).toBeUndefined();
    await act(async () => {
      useStore.setState({ running: false });
      expect(useStore.getState().runAgent("stay collapsed")).toBe(true);
    });
    expect(view).toBeUndefined();
    expect(await tabs(session.id)).toEqual([{ id: browserId, url, active: true }]);
    expect(calls).not.toContain("browser_close");
    expect(calls).not.toContain("browser_open");
    // 用户收起后，AI 继续操作只更新标签；用户主动点击才重新展开，展开时 AI 操作也不会收起。
    const agentPage = (path: string, keepCollapsed?: boolean) => act(async () => {
      openAgentBrowserInDock({ browserId: "ai", url: `https://example.com/${path}`, sessionId: session.id, keepCollapsed });
    });
    const agentTarget = () => useDockState.getState().scopes[dockScopeKey(session.id)]!.openTabs.find(tab => tab.browserTarget?.agentManaged)?.browserTarget;
    await agentPage("1", true);
    expect(view).toBeUndefined();
    expect(agentTarget()).toEqual({ browserId: "ai", url: "https://example.com/1", sessionId: session.id, agentManaged: true });
    await agentPage("2");
    expect(view).toBe("browser");
    await agentPage("3", true);
    expect(view).toBe("browser");
  } finally {
    await act(async () => root.unmount());
    useStore.setState(previous, true);
    dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
