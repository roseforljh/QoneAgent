import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { Root } from "react-dom/client";

const { window } = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window, document: window.document, localStorage: window.localStorage,
  HTMLElement: window.HTMLElement, Element: window.Element, Node: window.Node, CustomEvent: window.CustomEvent,
  MutationObserver: window.MutationObserver, getComputedStyle: window.getComputedStyle.bind(window),
  requestAnimationFrame: window.requestAnimationFrame.bind(window), cancelAnimationFrame: window.cancelAnimationFrame.bind(window),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} }, IS_REACT_ACT_ENVIRONMENT: true })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
Object.defineProperty(document, "fonts", { value: { ready: Promise.resolve() } });
Element.prototype.getAnimations = () => [];
Object.defineProperty(window, "matchMedia", { value: () => new window.EventTarget() });
Object.defineProperty(HTMLElement.prototype, "offsetHeight", { get: () => 30 });
const { createRoot } = await import("react-dom/client");
const { useStore } = await import("../src/store");
const { useSidebarPreferences } = await import("../src/lib/sidebar-preferences");
const { ProjectSection, ProjectSessions } = await import("../src/components/assistant-ui/project-section");
const { useSidebarLocate } = await import("../src/lib/sidebar-locate");
const { translateCurrent } = await import("../src/localization");
const { ProjectSessionList } = await import("../src/components/assistant-ui/sidebar-projects-popover");
const { ThreadListItems } = await import("../src/components/assistant-ui/thread-list");
const { AssistantRuntimeProvider, useExternalStoreRuntime } = await import("@assistant-ui/react");
const store = useStore.getState();
const prefs = useSidebarPreferences.getState();
let host: HTMLDivElement, root: Root;
beforeEach(() => {
  host = document.createElement("div");
  host.className = "overflow-y-auto";
  Object.defineProperty(host, "clientHeight", { value: 320 });
  Object.defineProperty(host, "scrollHeight", { get: () => Number.parseFloat(host.querySelector<HTMLElement>("[style*='height:']")?.style.height ?? "0") });
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  useStore.setState(store, true);
  useSidebarPreferences.setState(prefs, true);
});
afterAll(() => {
  window.close();
  for (const [key, descriptor] of saved) {
    if (descriptor) Object.defineProperty(globalThis, key, descriptor);
    else Reflect.deleteProperty(globalThis, key);
  }
});
const scroll = (top: number) => act(async () => {
  host.scrollTop = top;
  host.dispatchEvent(new window.Event("scroll"));
});
const history = Array.from({ length: 50_000 }, (_, i) => ({ id: `s${i}`, workspaceId: "p", title: `Chat ${i}`, createdAt: i, updatedAt: i }));
const row = (id: string) => host.querySelector<HTMLElement>(`[data-sidebar-drag-id="${id}"]`);
const count = () => host.querySelectorAll("[data-sidebar-drag-id]").length;

test("a 50k expanded project keeps only the viewport and the dragged row, and collapses from the final chat", async () => {
  await act(async () => root.render(<ProjectSessions workspaceId="p" sessions={history} />));
  const toggle = () => host.querySelector<HTMLButtonElement>(".q-sidebar-session-toggle")!;
  // The project starts below the other sections, currently at the viewport top.
  const offset = 640;
  host.scrollTop = offset;
  Object.defineProperty(host, "scrollTo", { value: ({ top }: ScrollToOptions) => { host.scrollTop = top ?? 0; } });
  await act(async () => toggle().click());
  expect(host.scrollTop).toBe(offset);
  expect(row("s0")).not.toBeNull();
  expect(count()).toBeLessThan(20);
  const source = row("s2")!;
  await act(async () => { source.dispatchEvent(new window.MouseEvent("pointerdown", { bubbles: true })); });
  await scroll(offset + 32 * 25_000);
  expect(row("s25000")).not.toBeNull();
  expect(row("s0")).toBeNull();
  expect(row("s2")).toBe(source);
  const moved = history.slice();
  moved.splice(25_000, 0, moved.splice(2, 1)[0]!);
  await act(async () => root.render(<ProjectSessions workspaceId="p" sessions={moved} />));
  expect(row("s2")).toBe(source);
  await scroll(offset + 32 * 49_990 - 2);
  expect(row("s49999")?.contains(toggle())).toBe(true);
  expect(count()).toBeLessThan(20);
  await act(async () => useStore.setState({ currentSessionId: "s49999" }));
  await act(async () => toggle().click());
  expect(count()).toBe(6);
  expect(row("s49999")?.querySelector('[aria-current="page"]')).not.toBeNull();
});

test("many projects keep manual order and pinned groups separate while scrolling", async () => {
  const workspaces = Array.from({ length: 5_000 }, (_, i) => ({ id: `p${i}`, name: `Project ${i}`, path: `/${i}`, createdAt: i }));
  useStore.setState({ workspaces, sessions: [], pinnedWorkspaceIds: ["p1"], currentWorkspaceId: undefined });
  useSidebarPreferences.setState({ workspaceOrder: ["p2", "p0"] });
  await act(async () => root.render(<ProjectSection />));
  expect(row("p1")!.dataset.sidebarDragGroup).toBe("workspace:pinned");
  expect(row("p2")!.closest("[data-index]")!.getAttribute("data-index")).toBe("0");
  expect(count()).toBeLessThan(20);
  await scroll(32 * 4989 - 2);
  expect(row("p4999")!.dataset.sidebarDragGroup).toBe("workspace:regular");
  expect(row("p2")).toBeNull();
});

test("the collapsed sidebar's growing history exposes active and running chats on the last page", async () => {
  host.className = "q-project-popover-list";
  let selected: string | undefined;
  const card = (n: number) => <ProjectSessionList sessions={history.slice(0, n)} runningIds={["s49999"]} currentSessionId="s49999" onSelect={(id) => { selected = id; }} />;
  await act(async () => root.render(card(100)));
  await scroll(36 * 70);
  await act(async () => root.render(card(history.length)));
  expect(host.textContent).toContain("Chat 70");
  await scroll(36 * history.length - 320);
  const active = host.querySelector<HTMLButtonElement>('[aria-current="page"]')!;
  expect(active.querySelector(".q-morphing-spinner")).not.toBeNull();
  expect(host.querySelectorAll("button").length).toBeLessThan(20);
  await act(async () => active.click());
  expect(selected).toBe("s49999");
});

test("a recent chat locates its collapsed project row and old history rows centre without pinning", async () => {
  Object.defineProperty(globalThis, "CSS", { configurable: true, value: { escape: (value: string) => value } });
  const centred: (string | null)[] = [];
  Element.prototype.scrollIntoView = function (this: Element, options?: boolean | ScrollIntoViewOptions) {
    if (typeof options === "object" && options.block === "center") centred.push(this.getAttribute("data-sidebar-session-id"));
  };
  const sessions = history.slice(0, 12).map((s) => ({ ...s, workspaceId: "p1" }));
  useStore.setState({ workspaces: [{ id: "p1", name: "Project", path: "/p", createdAt: 1, updatedAt: 1 }], sessions, pinnedWorkspaceIds: [], currentWorkspaceId: undefined });
  useSidebarPreferences.setState({ expandedWorkspaceIds: [], workspaceExpandedStateInitialized: true, priorityIds: [] });
  await act(async () => root.render(<ProjectSection />));
  const recent = host.querySelector('[data-sidebar-section="recent"] [data-sidebar-session-id="s11"]')!;
  expect(recent.querySelector(`[aria-label="${translateCurrent("sidebar.locateSession")}"]`)).not.toBeNull();
  expect(recent.querySelector(`[aria-label="${translateCurrent("sidebar.pin")}"]`)).toBeNull();
  expect(host.querySelector('[data-sidebar-section="projects"] [data-sidebar-session-id="s11"]')).toBeNull();
  await act(async () => recent.querySelector<HTMLButtonElement>(`[aria-label="${translateCurrent("sidebar.locateSession")}"]`)!.click());
  await act(async () => { await Bun.sleep(120); });
  const home = host.querySelector('[data-sidebar-section="projects"] [data-sidebar-session-id="s11"]');
  expect(useSidebarPreferences.getState().expandedWorkspaceIds).toContain("p1");
  expect(useSidebarPreferences.getState().priorityIds).toEqual([]);
  expect(home?.hasAttribute("data-located")).toBe(true);
  expect(centred).toEqual(["s11"]);
  // Chats beyond the five-row preview open the project's history before centring.
  useSidebarLocate.setState({ target: undefined });
  await act(async () => root.render(<ProjectSessions workspaceId="p" sessions={history.slice(0, 40)} />));
  expect(row("s30")).toBeNull();
  await act(async () => useSidebarLocate.setState({ target: { sessionId: "s30", at: Date.now() } }));
  expect(row("s30")).not.toBeNull();
});

test("flat assistant-ui rows retain original thread indices through pinned, date and manual groups", async () => {
  const threads = history.slice(0, 1000).map((s) => ({ ...s, lastMessageAt: new Date(s.updatedAt), status: "regular" as const }));
  function FlatList() {
    const runtime = useExternalStoreRuntime({ messages: [], onNew: async () => {},
      adapters: { threadList: { threadId: "s500", threads } } });
    return <AssistantRuntimeProvider runtime={runtime}><ThreadListItems /></AssistantRuntimeProvider>;
  }
  useSidebarPreferences.setState({ sort: "recent", priorityIds: ["s17"] });
  await act(async () => root.render(<FlatList />));
  expect(row("s17")!.dataset.sidebarDragGroup).toBe("session:pinned");
  expect(row("s999")!.dataset.sidebarDragGroup).toBe("session:list");
  expect(host.querySelector('[data-slot="aui_thread-list-group-label"]')).not.toBeNull();
  expect(count()).toBeLessThan(20);
  await act(async () => useSidebarPreferences.setState({ sort: "manual" }));
  expect(host.querySelector('[data-slot="aui_thread-list-group-label"]')).toBeNull();
  expect(row("s0")).not.toBeNull();
  await scroll(32 * 991 - 2);
  expect(row("s999")).not.toBeNull();
  expect(count()).toBeLessThan(20);
});
