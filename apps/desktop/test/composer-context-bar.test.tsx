import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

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
  requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(Date.now()), 0),
  cancelAnimationFrame: (id: number) => clearTimeout(id),
  IS_REACT_ACT_ENVIRONMENT: true,
})) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}

const { createRoot } = await import("react-dom/client");
const { useStore } = await import("../src/store");
const { useServerStore } = await import("../src/lib/server-state");
const { useSidebarPreferences, parseSidebarPreferences } = await import("../src/lib/sidebar-preferences");
const { ComposerContextBar } = await import("../src/components/assistant-ui/composer-context-bar");
const { translateCurrent } = await import("../src/localization");

const initialStore = useStore.getState();
const initialServers = useServerStore.getState();
const initialPrefs = useSidebarPreferences.getState();

afterAll(() => {
  useStore.setState(initialStore, true);
  useServerStore.setState(initialServers, true);
  useSidebarPreferences.setState(initialPrefs, true);
  dom.window.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("空态托盘支持切换环境（此计算机/远程服务器）与项目（选择/清除/导入）", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const switchedTo: string[] = [];
  let importCalls = 0;
  let serverPickerOpened = 0;

  const chatsWs = { id: "ws-chats", name: "Chats", path: "C:/chats", kind: "chats" as const, createdAt: 0, updatedAt: 0 };
  const wsA = { id: "ws-a", name: "QoneAgent", path: "C:/work/QoneAgent", createdAt: 1, updatedAt: 1 };
  const wsB = { id: "ws-b", name: "EveryTalk", path: "C:/work/EveryTalk", createdAt: 2, updatedAt: 2 };
  const servers = [
    { id: "srv-1", name: "hk-prod", host: "1.2.3.4", port: 22, username: "root", auth: { kind: "agent" as const }, status: "ready" as const, createdAt: 1 },
    { id: "srv-2", name: "de-edge", host: "5.6.7.8", port: 2222, username: "ubuntu", auth: { kind: "agent" as const }, status: "ready" as const, createdAt: 2 },
  ];

  try {
    useSidebarPreferences.setState(parseSidebarPreferences(null));
    useServerStore.setState({ loaded: true, servers, groups: [] });
    useStore.setState({
      workspaces: [chatsWs, wsA, wsB],
      pinnedWorkspaceIds: [],
      currentWorkspaceId: chatsWs.id,
      draftWorkspaceId: chatsWs.id,
      currentSessionId: undefined,
      draftRunOptions: { serverIds: [] },
      runOptionsBySession: {},
      newSessionInWorkspace: (workspaceId: string) => {
        switchedTo.push(workspaceId);
        useStore.setState({ currentWorkspaceId: workspaceId, draftWorkspaceId: workspaceId, currentSessionId: undefined });
      },
      chooseWorkspace: () => {
        importCalls += 1;
      },
    });

    await act(async () => root.render(<ComposerContextBar onOpenServerPicker={() => { serverPickerOpened += 1; }} />));

    const envTrigger = host.querySelector<HTMLButtonElement>("[data-composer-env-trigger]")!;
    const projectTrigger = host.querySelector<HTMLButtonElement>("[data-composer-project-trigger]")!;
    expect(envTrigger.textContent).toContain(translateCurrent("composer.envThisComputer"));
    expect(projectTrigger.textContent).toContain(translateCurrent("composer.selectProject"));
    expect(projectTrigger.className).toContain("is-placeholder");

    // 切换项目到 QoneAgent
    await act(async () => projectTrigger.click());
    const projectOptions = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    const qoneOption = projectOptions.find((option) => option.textContent?.includes("QoneAgent"))!;
    await act(async () => qoneOption.click());
    expect(switchedTo).toEqual(["ws-a"]);
    expect(projectTrigger.textContent).toContain("QoneAgent");
    expect(projectTrigger.className).not.toContain("is-placeholder");

    // 清除项目回到免项目聊天
    await act(async () => projectTrigger.click());
    const clearOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((option) =>
      option.textContent?.includes(translateCurrent("composer.clearProject")),
    )!;
    await act(async () => clearOption.click());
    expect(switchedTo).toEqual(["ws-a", "ws-chats"]);
    expect(projectTrigger.textContent).toContain(translateCurrent("composer.selectProject"));

    // 导入新项目
    await act(async () => projectTrigger.click());
    const importBtn = [...document.querySelectorAll<HTMLButtonElement>(".q-composer-context-footer button")].find((btn) =>
      btn.textContent?.includes(translateCurrent("chat.importNewProject")),
    )!;
    await act(async () => importBtn.click());
    expect(importCalls).toBe(1);

    // 打开环境菜单，勾选一台服务器与多台服务器，再切回此计算机
    await act(async () => envTrigger.click());
    const envOptions = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')];
    const srv1 = envOptions.find((option) => option.textContent?.includes("hk-prod"))!;
    const srv2 = envOptions.find((option) => option.textContent?.includes("de-edge"))!;
    await act(async () => srv1.click());
    expect(useStore.getState().draftRunOptions.serverIds).toEqual(["srv-1"]);
    expect(envTrigger.textContent).toContain("hk-prod");

    await act(async () => srv2.click());
    expect(useStore.getState().draftRunOptions.serverIds).toEqual(["srv-1", "srv-2"]);
    expect(envTrigger.textContent).toContain("hk-prod +1");

    const localOption = [...document.querySelectorAll<HTMLButtonElement>('[role="option"]')].find((option) =>
      option.textContent?.includes(translateCurrent("composer.envThisComputer")),
    )!;
    await act(async () => localOption.click());
    expect(useStore.getState().draftRunOptions.serverIds).toEqual([]);
    expect(envTrigger.textContent).toContain(translateCurrent("composer.envThisComputer"));

    // 从环境菜单打开分组服务器弹窗
    await act(async () => envTrigger.click());
    const moreServersBtn = [...document.querySelectorAll<HTMLButtonElement>(".q-composer-context-footer button")].find((btn) =>
      btn.textContent?.includes(translateCurrent("composer.envMoreServers")),
    )!;
    await act(async () => moreServersBtn.click());
    expect(serverPickerOpened).toBe(1);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

test("已有会话中不渲染顶部环境与项目托盘，避免与队列和目标栏布局冲突", async () => {
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);

  const wsA = { id: "ws-a", name: "QoneAgent", path: "C:/work/QoneAgent", createdAt: 1, updatedAt: 1 };

  try {
    useStore.setState({
      workspaces: [wsA],
      sessions: [{ id: "sess-1", workspaceId: wsA.id, title: "Existing", createdAt: 1, updatedAt: 1 }],
      currentSessionId: "sess-1",
      currentWorkspaceId: wsA.id,
      draftWorkspaceId: undefined,
      runOptionsBySession: { "sess-1": { serverIds: [] } },
    });

    await act(async () => root.render(<ComposerContextBar />));

    expect(host.querySelector("[data-composer-context-rail]")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
