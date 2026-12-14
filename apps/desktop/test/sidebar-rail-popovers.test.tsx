import { afterAll, beforeAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

let dom: JSDOM;
let saved: Array<readonly [string, PropertyDescriptor | undefined]> = [];
beforeAll(() => {
  dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
  const globals: Record<string, unknown> = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator, localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement, HTMLInputElement: dom.window.HTMLInputElement, Element: dom.window.Element, Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent, KeyboardEvent: dom.window.KeyboardEvent,
    MouseEvent: dom.window.MouseEvent, FocusEvent: dom.window.FocusEvent, MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (cb: FrameRequestCallback) => dom.window.setTimeout(() => cb(0), 0),
    cancelAnimationFrame: (id: number) => dom.window.clearTimeout(id),
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true,
  };
  saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(dom.window.document, "fonts", { value: { ready: Promise.resolve() } });
  for (const [k, v] of Object.entries(globals)) Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
});
afterAll(() => {
  dom?.window.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

/** Dispatches the browser's pointer, focus and click sequence for one mouse click. */
const realClick = async (el: HTMLElement) => {
  const W = dom.window;
  await act(async () => {
    el.dispatchEvent(new W.MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new W.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0 }));
    el.focus();
    el.dispatchEvent(new W.MouseEvent("pointerup", { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new W.MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
    el.dispatchEvent(new W.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
  });
  for (let i = 0; i < 5; i++) await act(async () => { await new Promise((r) => setTimeout(r, 20)); });
};

test("收起侧栏的项目卡片直接切换到其他项目，不关闭重开；最近与会话是独立入口", async () => {
  const { createRoot } = await import("react-dom/client");
  const { useStore } = await import("../src/store");
  const { translateCurrent } = await import("../src/localization");
  const { SidebarChatsPopover, SidebarProjectsPopover, SidebarRecentPopover } = await import("../src/components/assistant-ui/sidebar-projects-popover");
  const previous = useStore.getState();
  const created: string[] = [];
  useStore.setState({
    workspacesLoaded: true, sessionsLoaded: true, pinnedWorkspaceIds: [],
    workspaces: [
      { id: "a", name: "Alpha", path: "/a", createdAt: 1, updatedAt: 1 },
      { id: "b", name: "Beta", path: "/b", createdAt: 1, updatedAt: 1 },
      { id: "c", name: "会话", path: "/chats", createdAt: 1, updatedAt: 1, kind: "chats" },
    ],
    sessions: [
      { id: "s1", title: "one", workspaceId: "a", createdAt: 1, updatedAt: 1 },
      { id: "s2", title: "two", workspaceId: "b", createdAt: 2, updatedAt: 2 },
      { id: "s3", title: "chat", workspaceId: "c", createdAt: 3, updatedAt: 3 },
    ],
    newSessionInWorkspace: (id: string) => { created.push(id); },
  });
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const card = () => document.querySelector(".q-project-sessions-popover");
  const rows = () => [...document.querySelectorAll<HTMLButtonElement>(".q-project-popover-row")];
  try {
    await act(async () => root.render(<><SidebarRecentPopover /><SidebarChatsPopover /><SidebarProjectsPopover /></>));
    const rail = (label: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;

    await realClick(rail(translateCurrent("sidebar.projects")));
    // 内置会话工作区不列在项目里
    expect(rows().map((row) => row.textContent)).toEqual(["Alpha", "Beta"]);
    await realClick(rows()[0]!);
    const first = card();
    expect(first?.getAttribute("aria-label")).toBe("Alpha");
    await realClick(rows().find((row) => row.textContent === "Beta")!);
    expect(card()?.getAttribute("aria-label")).toBe("Beta");
    expect(card()).toBe(first);
    expect(card()?.textContent).toContain("two");
    await realClick(rows().find((row) => row.textContent === "Beta")!);
    expect(card()).toBeNull();
    await act(async () => document.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
    expect(document.querySelector(".q-project-popover")).toBeNull();
    await realClick(rail(translateCurrent("sidebar.chats")));
    expect(card()?.textContent).toContain("chat");
    expect(card()?.textContent).not.toContain("one");
    await realClick(card()!.querySelector<HTMLButtonElement>(`button[aria-label="${translateCurrent("sidebar.newChat")}"]`)!);
    expect(created).toEqual(["c"]);

    await realClick(rail(translateCurrent("sidebar.recentSection")));
    expect(rows().map((row) => row.textContent)).toEqual(["chat", "two", "one"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStore.setState(previous, true);
  }
});
