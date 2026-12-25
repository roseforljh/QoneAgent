import { afterAll, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({
  window: dom.window,
  document: dom.window.document,
  localStorage: dom.window.localStorage,
  navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement,
  HTMLInputElement: dom.window.HTMLInputElement,
  Element: dom.window.Element,
  Node: dom.window.Node,
  NodeFilter: dom.window.NodeFilter,
  Event: dom.window.Event,
  MouseEvent: dom.window.MouseEvent,
  PointerEvent: dom.window.PointerEvent,
  FocusEvent: dom.window.FocusEvent,
  CustomEvent: dom.window.CustomEvent,
  KeyboardEvent: dom.window.KeyboardEvent,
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
const { SettingsDialog } = await import("../src/components/settings/SettingsDialog");
const { createDockBrowserSession, acquireNativeOverlayLock } = await import("../src/lib/dock-browser-session");
const { translateCurrent } = await import("../src/localization");
const { useStore } = await import("../src/store");
const { useServerStore, dispatchServerEvent, dispatchServerError } = await import("../src/lib/server-state");

afterAll(() => {
  dom.window.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});

test("全屏设置在根节点内不被浏览器遮罩裁掉，外层弹窗仍能显示实时网页", async () => {
  const host = document.createElement("div");
  host.id = "root";
  document.body.append(host);
  const root = createRoot(host);
  const underlay: unknown[] = [];
  const session = createDockBrowserSession(async (command, args) => {
    if (command === "browser_underlay") underlay.push(args?.on);
  }, "settings-tab", "https://example.com", () => {});
  let release: (() => void) | undefined;
  try {
    session.update({ x: 300, y: 60, w: 600, h: 400 }, true);
    await act(async () => root.render(<div className="q-app-content" />));
    expect(underlay).toEqual([]);
    await act(async () => root.render(<div className="q-app-content"><SettingsDialog open onClose={() => {}} initialSection="servers" /></div>));
    expect(host.querySelector("[data-settings-fullscreen]")).not.toBeNull();
    expect(underlay).toEqual([true]);
    expect(host.style.maskImage).toBe("");
    release = acquireNativeOverlayLock();
    session.update({ x: 320, y: 60, w: 580, h: 400 }, true);
    await act(async () => {});
    expect(host.style.maskImage).toBe("");
    await act(async () => root.render(<div className="q-app-content" />));
    expect(host.style.maskPosition).toContain("320px 60px");
    expect(underlay).toEqual([true]);
    release();
    await Promise.resolve();
    expect(underlay).toEqual([true, false]);
    expect(host.style.maskImage).toBe("");
  } finally {
    release?.();
    session.dispose();
    await act(async () => root.unmount());
    host.remove();
  }
});

test("服务器菜单在设置层上方，不锁页面，检测、编辑、删除确认互不串联", async () => {
  const host = document.createElement("div");
  host.className = "q-app-content";
  document.body.append(host);
  const root = createRoot(host);
  const style = document.createElement("style");
  // 共享菜单样式最后加载也不能覆盖设置专用层级。
  for (const file of ["settings/servers/servers.css", "settings/settings-fullscreen.css", "assistant-ui/sidebar-menu.css"]) {
    style.textContent += await Bun.file(new URL(`../src/components/${file}`, import.meta.url)).text();
  }
  // JSDOM 不运行 CSS 动画，避免 Radix 等待不会触发的 animationend。
  style.textContent += ".q-sidebar-menu { animation: none; animation-name: none; }";
  document.head.append(style);
  const server = { id: "srv", name: "Test", host: "203.0.113.10", port: 22, username: "root", auth: { kind: "key", keyPath: "k", dedicated: true }, status: "offline", createdAt: 0 } as const;
  const previous = useServerStore.getState();
  const { send, connected } = useStore.getState();
  let requestId = "", closed = false;
  const deletes: { requestId: string; force?: boolean }[] = [];
  useStore.setState({ connected: false, send: async (cmd) => {
    if (cmd.type === "servers.test" && cmd.id === server.id) requestId = cmd.requestId;
    if (cmd.type === "servers.delete" && cmd.id === server.id) deletes.push(cmd);
    return true;
  } });
  useServerStore.setState({ loaded: true, servers: [server], groups: [] });
  const menu = () => document.querySelector<HTMLElement>('[role="menu"][data-state="open"]')!;
  const item = (label: string) => [...menu().querySelectorAll<HTMLElement>('[role="menuitem"]')].find((node) => node.textContent === label)!;
  const openMenu = async () => {
    // Radix 在菜单卸载的下一个任务恢复按钮焦点，再模拟下一次单击。
    await act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });
    const trigger = host.querySelector<HTMLButtonElement>(`button[aria-label="${translateCurrent("servers.more")}"]`)!;
    await act(async () => {
      trigger.dispatchEvent(new dom.window.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }));
      trigger.click();
    });
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    expect(document.body.style.pointerEvents).not.toBe("none");
  };
  try {
    await act(async () => root.render(<SettingsDialog open initialSection="servers" onClose={() => { closed = true; }} />));
    await openMenu();
    const layer = host.querySelector("[data-settings-fullscreen]")!;
    expect(Number(getComputedStyle(menu()).zIndex)).toBeGreaterThan(Number(getComputedStyle(layer).zIndex));
    for (const key of ["servers.openTerminal", "servers.copyAddress", "servers.moveTo"] as const) expect(item(translateCurrent(key))).toBeDefined();
    await act(async () => item(translateCurrent("servers.test")).click());
    expect(requestId).not.toBe("");
    expect(document.querySelector('[role="menu"]')?.getAttribute("data-state")).not.toBe("open");
    expect(host.querySelector(".server-card-system")?.textContent).toBe(translateCurrent("general.checking"));
    await openMenu();
    expect(item(translateCurrent("general.checking")).hasAttribute("data-disabled")).toBe(true);
    await act(async () => { menu().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
    expect(Boolean(menu())).toBe(false);
    expect(closed).toBe(false);
    await act(async () => dispatchServerEvent({ type: "servers.state", requestId, servers: [{ ...server, status: "ready" }], groups: [], tunnels: [] }));
    expect(host.querySelector(".server-card-system")?.textContent).toContain(translateCurrent("servers.status.ready"));
    await openMenu();
    await act(async () => item(translateCurrent("servers.delete")).click());
    const dialog = () => document.querySelector<HTMLElement>(".nested-dialog");
    const button = (label: string) => [...dialog()!.querySelectorAll<HTMLButtonElement>("footer button")].find((node) => node.textContent === label)!;
    const cancel = translateCurrent("common.cancel"), normal = translateCurrent("servers.deleteNormal"), direct = translateCurrent("servers.deleteDirect");
    expect(dialog()?.textContent).toContain(server.name);
    expect(document.querySelector(".servers-form")).toBeNull();
    // 正常删除：等待时有加载动画，失败后留在弹窗里由用户再选。
    await act(async () => button(normal).click());
    expect(deletes.map((cmd) => cmd.force)).toEqual([false]);
    expect(dialog()!.querySelector('[role="status"] .animate-spin')).not.toBeNull();
    expect([cancel, normal, direct].map((label) => button(label).disabled)).toEqual([true, true, false]);
    await act(async () => { dispatchServerError(deletes[0]!.requestId, "SSH down"); });
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe("SSH down");
    expect(dialog()!.querySelector(".animate-spin")).toBeNull();
    expect(deletes).toHaveLength(1);
    // 正常删除等待期间可以直接删除，成功后弹窗关闭。
    await act(async () => button(normal).click());
    await act(async () => button(direct).click());
    expect(deletes.map((cmd) => cmd.force)).toEqual([false, false, true]);
    await act(async () => dispatchServerEvent({ type: "servers.state", requestId: deletes[2]!.requestId, servers: [server], groups: [], tunnels: [] }));
    expect(dialog()).toBeNull();
    await openMenu();
    await act(async () => item(translateCurrent("common.edit")).click());
    expect(document.querySelector<HTMLInputElement>(".servers-form input")?.value).toBe(server.host);
  } finally {
    await act(async () => root.unmount());
    useServerStore.setState(previous, true);
    useStore.setState({ send, connected });
    host.remove();
    style.remove();
  }
});

test("全屏设置页挂载于应用内容区，支持返回应用、搜索过滤与 Esc 智能退出", async () => {
  const appContent = document.createElement("div");
  appContent.className = "q-app-content";
  const host = document.createElement("div");
  document.body.append(appContent, host);
  const root = createRoot(host);
  let closeCount = 0;

  try {
    await act(async () =>
      root.render(<SettingsDialog open onClose={() => { closeCount += 1; }} initialSection="servers" />),
    );

    const layer = appContent.querySelector<HTMLElement>("[data-settings-fullscreen]");
    expect(layer).not.toBeNull();
    expect(layer?.querySelector(".settings-dialog-backdrop")).toBeNull();

    const activeNav = layer?.querySelector<HTMLButtonElement>('[data-settings-nav-id="servers"]');
    expect(activeNav?.getAttribute("aria-current")).toBe("page");

    // 侧边栏分组展示与搜索过滤
    expect(layer?.querySelectorAll(".settings-nav-group").length).toBeGreaterThanOrEqual(3);
    const searchInput = layer!.querySelector<HTMLInputElement>('.settings-sidebar-search input')!;
    await act(async () => {
      searchInput.focus();
      const setter = Object.getOwnPropertyDescriptor(dom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(searchInput, "SSH");
      searchInput.dispatchEvent(new dom.window.Event("input", { bubbles: true }));
    });

    const filteredItems = [...layer!.querySelectorAll<HTMLButtonElement>("[data-settings-nav-id]")];
    expect(filteredItems.map((el) => el.getAttribute("data-settings-nav-id"))).toEqual(["servers"]);

    // 搜索框有内容时按 Esc 先清空搜索词，不直接关闭设置页
    await act(async () => {
      window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(searchInput.value).toBe("");
    expect(closeCount).toBe(0);

    // 存在子弹窗时按 Esc 不误关全屏设置页
    const subdialog = document.createElement("div");
    subdialog.className = "nested-dialog";
    document.body.append(subdialog);
    await act(async () => {
      window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(closeCount).toBe(0);
    subdialog.remove();

    // 搜索词为空且无子弹窗时按 Esc 返回应用
    await act(async () => {
      window.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(closeCount).toBe(1);

    // 点击“返回应用”按钮同样触发关闭
    const backButton = layer!.querySelector<HTMLButtonElement>(".settings-back-button")!;
    expect(backButton.textContent).toContain(translateCurrent("settings.backToApp"));
    await act(async () => backButton.click());
    expect(closeCount).toBe(2);
  } finally {
    await act(async () => root.unmount());
    appContent.remove();
    host.remove();
  }
});
