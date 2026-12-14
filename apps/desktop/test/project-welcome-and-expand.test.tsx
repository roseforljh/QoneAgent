import { afterAll, beforeAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

let dom: JSDOM;
let saved: Array<readonly [string, PropertyDescriptor | undefined]> = [];

beforeAll(() => {
  dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    localStorage: dom.window.localStorage,
    HTMLElement: dom.window.HTMLElement,
    HTMLInputElement: dom.window.HTMLInputElement,
    Element: dom.window.Element,
    Node: dom.window.Node,
    NodeFilter: dom.window.NodeFilter,
    Event: dom.window.Event,
    CustomEvent: dom.window.CustomEvent,
    KeyboardEvent: dom.window.KeyboardEvent,
    MutationObserver: dom.window.MutationObserver,
    ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
    requestAnimationFrame: (callback: FrameRequestCallback) => dom.window.setTimeout(() => callback(0), 0),
    getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  saved = Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)] as const);
  Object.defineProperty(dom.window.document, "fonts", { value: { ready: Promise.resolve() } });
  for (const [key, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
});

afterAll(() => {
  dom?.window.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("单击侧边栏项目加号新建会话时不自动展开收起的项目", async () => {
  const { createRoot } = await import("react-dom/client");
  const { useStore } = await import("../src/store");
  const { useSidebarPreferences, parseSidebarPreferences } = await import("../src/lib/sidebar-preferences");
  const { ProjectSection } = await import("../src/components/assistant-ui/project-section");
  const { translateCurrent } = await import("../src/localization");

  const previousStore = useStore.getState();
  const previousPrefs = useSidebarPreferences.getState();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const createdFor: string[] = [];

  try {
    useSidebarPreferences.setState(parseSidebarPreferences(null));
    useStore.setState({
      workspaces: [
        { id: "ws-a", name: "SimpleNet", path: "C:/work/SimpleNet", createdAt: 1 },
        { id: "ws-b", name: "EveryTalk", path: "C:/work/EveryTalk", createdAt: 2 },
      ],
      sessions: [{ id: "s-b", title: "旧会话", workspaceId: "ws-b", createdAt: 1, updatedAt: 1 }],
      pinnedWorkspaceIds: [],
      currentWorkspaceId: "ws-a",
      currentSessionId: undefined,
      newSessionInWorkspace: (workspaceId: string) => {
        createdFor.push(workspaceId);
        useStore.setState({
          currentWorkspaceId: workspaceId,
          draftWorkspaceId: workspaceId,
          currentSessionId: undefined,
        });
      },
    });

    await act(async () => root.render(<ProjectSection />));

    const projectTriggerB = () =>
      host.querySelector<HTMLButtonElement>('[data-sidebar-drag-id="ws-b"] .q-sidebar-project-trigger')!;
    const projectTriggerA = () =>
      host.querySelector<HTMLButtonElement>('[data-sidebar-drag-id="ws-a"] .q-sidebar-project-trigger')!;
    const plusButtonB = host.querySelector<HTMLButtonElement>(
      `[data-sidebar-drag-id="ws-b"] button[aria-label="${translateCurrent("sidebar.newChatInProject", { name: "EveryTalk" })}"]`,
    )!;

    expect(projectTriggerA().getAttribute("aria-expanded")).toBe("true");
    expect(projectTriggerB().getAttribute("aria-expanded")).toBe("false");

    // 首次未初始化展开态时单击加号：新建会话，但 ws-b 保持收起，ws-a 保持展开
    await act(async () => plusButtonB.click());
    expect(createdFor).toEqual(["ws-b"]);
    expect(useStore.getState().draftWorkspaceId).toBe("ws-b");
    expect(projectTriggerB().getAttribute("aria-expanded")).toBe("false");
    expect(projectTriggerA().getAttribute("aria-expanded")).toBe("true");

    // 已初始化展开态后再次单击加号：依旧不自动展开
    await act(async () => plusButtonB.click());
    expect(createdFor).toEqual(["ws-b", "ws-b"]);
    expect(projectTriggerB().getAttribute("aria-expanded")).toBe("false");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStore.setState(previousStore, true);
    useSidebarPreferences.setState(previousPrefs, true);
  }
});

test("首页项目欢迎标题支持弹出对话框切换已导入项目或导入新项目", async () => {
  const { createRoot } = await import("react-dom/client");
  const { useStore } = await import("../src/store");
  const { useSidebarPreferences, parseSidebarPreferences } = await import("../src/lib/sidebar-preferences");
  const { WelcomeProjectHeading } = await import("../src/components/assistant-ui/project-picker-dialog");
  const { translateCurrent } = await import("../src/localization");

  const previousStore = useStore.getState();
  const previousPrefs = useSidebarPreferences.getState();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const switchedTo: string[] = [];
  let importCalls = 0;

  const wsA = { id: "ws-a", name: "QoneAgent", path: "C:/work/QoneAgent", createdAt: 1 };
  const wsB = { id: "ws-b", name: "EveryTalk", path: "C:/work/EveryTalk", createdAt: 2 };

  try {
    useSidebarPreferences.setState(parseSidebarPreferences(null));
    useStore.setState({
      workspaces: [wsA, wsB],
      pinnedWorkspaceIds: [],
      currentWorkspaceId: wsA.id,
      draftWorkspaceId: wsA.id,
      currentSessionId: undefined,
      newSessionInWorkspace: (workspaceId: string) => {
        switchedTo.push(workspaceId);
        useStore.setState({
          currentWorkspaceId: workspaceId,
          draftWorkspaceId: workspaceId,
          currentSessionId: undefined,
        });
      },
      chooseWorkspace: () => {
        importCalls += 1;
      },
    });

    await act(async () => root.render(<WelcomeProjectHeading workspace={wsA} />));

    const heading = host.querySelector(".q-welcome-heading")!;
    expect(heading.textContent).toBe(translateCurrent("chat.welcomeProject", { project: "QoneAgent" }));

    const trigger = host.querySelector<HTMLButtonElement>(".q-welcome-project-trigger")!;
    expect(trigger.textContent).toBe("QoneAgent");

    // 单击带虚线的项目名称弹出对话框
    await act(async () => trigger.click());
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog).not.toBeNull();
    expect(dialog.querySelectorAll('[role="option"]')).toHaveLength(2);

    // 搜索过滤项目
    const searchInput = dialog.querySelector<HTMLInputElement>('input[type="search"]')!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(searchInput, "EveryTalk");
      searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });
    const options = dialog.querySelectorAll<HTMLButtonElement>('[role="option"]');
    expect(options).toHaveLength(1);

    // 切换到 EveryTalk 后关闭对话框并切换项目
    await act(async () => options[0]!.click());
    expect(switchedTo).toEqual(["ws-b"]);
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    // 重新打开对话框并点击导入新项目
    await act(async () => trigger.click());
    const importButton = document.querySelector<HTMLButtonElement>(".q-project-picker-import")!;
    expect(importButton.textContent).toContain(translateCurrent("chat.importNewProject"));
    await act(async () => importButton.click());
    expect(importCalls).toBe(1);
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStore.setState(previousStore, true);
    useSidebarPreferences.setState(previousPrefs, true);
  }
});

test("侧边栏会话区位于最近与项目之间，按项目内规则显示免项目会话", async () => {
  const { createRoot } = await import("react-dom/client");
  const { useStore } = await import("../src/store");
  const { useSidebarPreferences, parseSidebarPreferences } = await import("../src/lib/sidebar-preferences");
  const { ProjectSection } = await import("../src/components/assistant-ui/project-section");
  const { translateCurrent } = await import("../src/localization");

  const previousStore = useStore.getState();
  const previousPrefs = useSidebarPreferences.getState();
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const createdFor: string[] = [];
  const chatSessions = Array.from({ length: 7 }, (_, index) => ({ id: `c-${index}`, title: `闲聊${index}`, workspaceId: "ws-chats", createdAt: index, updatedAt: 100 - index }));

  try {
    useSidebarPreferences.setState(parseSidebarPreferences(null));
    useStore.setState({
      workspaces: [
        { id: "ws-chats", name: "会话", path: "C:/Users/me/.qone/chats", createdAt: 1, updatedAt: 1, kind: "chats" },
        { id: "ws-a", name: "SimpleNet", path: "C:/work/SimpleNet", createdAt: 1, updatedAt: 1 },
      ],
      sessions: chatSessions,
      pinnedWorkspaceIds: [],
      currentWorkspaceId: "ws-a",
      currentSessionId: undefined,
      newSessionInWorkspace: (workspaceId: string) => { createdFor.push(workspaceId); },
    });

    await act(async () => root.render(<ProjectSection />));

    const labels = [...host.querySelectorAll(".q-sidebar-section-label")].map((label) => label.textContent);
    expect(labels).toEqual([translateCurrent("sidebar.recentSection"), translateCurrent("sidebar.chats"), translateCurrent("sidebar.projects")]);
    // 内置会话工作区不作为项目显示
    expect(host.querySelector('[data-sidebar-drag-id="ws-chats"]')).toBeNull();
    const chatsSection = host.querySelectorAll(".q-sidebar-section-row")[1]!.parentElement!;
    // 与项目内一致：前 5 条 + 淡出的第 6 条，其余收起
    expect(chatsSection.querySelectorAll(".q-sidebar-session-row")).toHaveLength(6);
    await act(async () => chatsSection.querySelector<HTMLButtonElement>(".q-sidebar-session-toggle")!.click());
    expect(chatsSection.querySelectorAll(".q-sidebar-session-row")).toHaveLength(7);

    await act(async () => chatsSection.querySelector<HTMLButtonElement>(`button[aria-label="${translateCurrent("sidebar.newChat")}"]`)!.click());
    expect(createdFor).toEqual(["ws-chats"]);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    useStore.setState(previousStore, true);
    useSidebarPreferences.setState(previousPrefs, true);
  }
});
