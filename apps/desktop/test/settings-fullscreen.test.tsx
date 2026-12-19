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
const { translateCurrent } = await import("../src/localization");

afterAll(() => {
  dom.window.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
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
