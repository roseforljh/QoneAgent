import { afterAll, afterEach, beforeEach, expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { RuntimeCommand, SessionInfo, WorkspaceInfo } from "@qone/protocol";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
class LayoutObserver { observe() {} unobserve() {} disconnect() {} }
for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, Event: dom.window.Event, CustomEvent: dom.window.CustomEvent,
  MouseEvent: dom.window.MouseEvent, KeyboardEvent: dom.window.KeyboardEvent, FocusEvent: dom.window.FocusEvent, NodeFilter: dom.window.NodeFilter, DOMRect: dom.window.DOMRect,
  MutationObserver: dom.window.MutationObserver, ResizeObserver: LayoutObserver, IntersectionObserver: LayoutObserver, localStorage: dom.window.localStorage,
  getComputedStyle: dom.window.getComputedStyle.bind(dom.window),
  requestAnimationFrame: dom.window.requestAnimationFrame.bind(dom.window), cancelAnimationFrame: dom.window.cancelAnimationFrame.bind(dom.window),
  IS_REACT_ACT_ENVIRONMENT: true })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
dom.window.PointerEvent ??= dom.window.MouseEvent as never;
dom.window.HTMLElement.prototype.hasPointerCapture = () => false;
dom.window.HTMLElement.prototype.scrollIntoView = () => undefined;
Object.defineProperty(dom.window.document, "fonts", { value: { ready: Promise.resolve() } });

const { createRoot } = await import("react-dom/client");
const { useStore } = await import("../src/store");
const { useSidebarPreferences } = await import("../src/lib/sidebar-preferences");
const { useStorageState, formatBytes } = await import("../src/lib/storage-state");
const { CHATS_GROUP, groupManagedSessions, useSessionDeletion } = await import("../src/lib/session-management");
const { getConfirmationRequest, resolveConfirmation } = await import("../src/lib/confirm-action");
const { translateCurrent } = await import("../src/localization");
const { SessionsSection } = await import("../src/components/settings/sessions-section");
const { StorageSection } = await import("../src/components/settings/storage-section");
const { ProjectSection } = await import("../src/components/assistant-ui/project-section");

const DAY = 86_400_000, now = Date.now();
const chat = (id: string, title: string, workspaceId: string | undefined, days: number): SessionInfo => ({ id, title, workspaceId, createdAt: now - days * DAY, updatedAt: now - days * DAY, lastUserMessageAt: now - days * DAY });
const workspaces = [{ id: "w1", name: "Alpha", path: "C:/alpha" }, { id: "w2", name: "Beta", path: "C:/beta" }, { id: "home", name: "Chats", path: "C:/chats", kind: "chats" }] as WorkspaceInfo[];
const sessions = [chat("a", "Fix login", "w1", 1), chat("b", "Old report", "w1", 40), chat("c", "Deploy", "w2", 10), chat("d", "Lunch", "home", 2), chat("e", "Removed project", "gone", 50)];
const sizes = { a: 100, b: 9_000, c: 500, d: 1, e: 20 };

const original = useStore.getState(), originalPreferences = useSidebarPreferences.getState();
let sent: RuntimeCommand[] = [], root: ReturnType<typeof createRoot> | undefined, host: HTMLElement;
let refuse = new Set<string>();
beforeEach(() => {
  sent = []; refuse = new Set();
  useStorageState.setState({ sessions: sizes, areas: undefined, busy: undefined });
  useStore.setState({ sessions, workspaces, connected: true, currentSessionId: "a", send: async (command: RuntimeCommand) => {
    sent.push(command);
    if (command.type === "session.delete" && !refuse.has(command.sessionId)) {
      setTimeout(() => useStore.setState((state) => ({ sessions: state.sessions.filter((item) => item.id !== command.sessionId) })), 0);
    }
    return !(command.type === "session.delete" && refuse.has(command.sessionId));
  } } as never);
});
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  root = undefined;
  document.body.innerHTML = "";
  useStore.setState(original, true);
  useSidebarPreferences.setState(originalPreferences, true);
  useSessionDeletion.setState({ pending: [], total: 0, failed: 0 });
});
afterAll(() => { for (const [key, descriptor] of saved) descriptor ? Object.defineProperty(globalThis, key, descriptor) : Reflect.deleteProperty(globalThis, key); });

const render = async (node: React.ReactNode) => {
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => root!.render(node));
};
const settle = (ms = 30) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
const button = (label: string) => [...document.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === label || item.getAttribute("aria-label") === label)!;
const openMenu = (trigger: HTMLElement) => act(async () => { trigger.dispatchEvent(new dom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
const pick = (label: string) => act(async () => { [...document.querySelectorAll<HTMLElement>('[role^="menuitem"]')].find((item) => item.textContent?.trim() === label)!.click(); });
const live = (selector: string) => [...host.querySelectorAll<HTMLElement>(selector)].filter((item) => !item.closest("[inert]"));
const projects = () => live(".sessions-group-line .sessions-name > .truncate").map((item) => item.textContent);
const titles = () => live(".sessions-row .sessions-name > .truncate").map((item) => item.textContent);
const project = (name: string) => live(".sessions-group-line .sessions-name").find((item) => item.textContent!.startsWith(name))!;
const click = (element: HTMLElement) => act(async () => element.click());
const t = translateCurrent;

test("projects and their chats follow the chosen column; chats without a known project form their own group", () => {
  const run = (input: Partial<Parameters<typeof groupManagedSessions>[0]>) => groupManagedSessions({ sessions, workspaces, sizes, query: "", idle: "all", sort: "updated", now, ...input })
    .map((group) => [group.id, group.sessions.map((item) => item.id).join("")]);
  expect(run({})).toEqual([["w1", "ab"], [CHATS_GROUP, "de"], ["w2", "c"]]);
  expect(run({ sort: "size" })).toEqual([["w1", "ba"], ["w2", "c"], [CHATS_GROUP, "ed"]]);
  expect(run({ sort: "size", reverse: true })).toEqual([[CHATS_GROUP, "de"], ["w2", "c"], ["w1", "ab"]]);
  expect(run({ idle: "idle7" })).toEqual([["w2", "c"], ["w1", "b"], [CHATS_GROUP, "e"]]);
  expect(run({ query: "  LOGIN " })).toEqual([["w1", "a"]]);
  expect(run({ query: "beta" })).toEqual([["w2", "c"]]);
  expect(groupManagedSessions({ sessions, workspaces, sizes, query: "", idle: "all", sort: "updated", now })[0]).toMatchObject({ name: "Alpha", path: "C:/alpha", bytes: 9_100, updatedAt: now - DAY });
  expect([0, 1023, 1536, 5.25 * 1024 ** 2, 4350 * 1024 ** 2].map(formatBytes)).toEqual(["0 B", "1023 B", "2 KB", "5.3 MB", "4.2 GB"]);
});

test("projects start closed, open and close on click, and a long one shows ten chats until asked for all", async () => {
  useStore.setState({ sessions: [...sessions, ...Array.from({ length: 14 }, (_, index) => chat(`x${index}`, `x${index}`, "w2", 11 + index))] });
  await render(<SessionsSection onClose={() => {}} />);
  expect([projects(), titles()]).toEqual([["Alpha", t("sessions.chats"), "Beta"], []]);
  await click(project("Alpha"));
  expect([project("Alpha").getAttribute("aria-expanded"), titles()]).toEqual(["true", ["Fix login", "Old report"]]);
  await click(project("Alpha"));
  expect([project("Alpha").getAttribute("aria-expanded"), titles()]).toEqual(["false", []]);
  await click(project("Beta"));
  expect(titles()).toHaveLength(10);
  await click(button(t("sessions.showAll", { count: 15 })));
  expect(titles()).toHaveLength(15);
  await click(button(t("sidebar.collapseChats")));
  expect(titles()).toHaveLength(10);
  await click(button(t("sessions.sort.size")));
  expect(projects()).toEqual(["Alpha", "Beta", t("sessions.chats")]);
  await click(button(t("sessions.sort.size")));
  expect(projects()).toEqual([t("sessions.chats"), "Beta", "Alpha"]);
});

test("a filter opens its results, then deletes what was found, except running and pinned chats, with the open chat last", async () => {
  useStore.setState({ currentSessionId: "c" });
  useSidebarPreferences.setState({ priorityIds: ["e"] });
  await render(<SessionsSection onClose={() => {}} />);
  expect(sent.map((command) => command.type)).toEqual(["storage.get"]);
  expect(host.querySelector(".settings-danger-action")).toBeNull();
  await openMenu(button(t("sessions.idle")));
  await pick(t("sessions.idle.idle7"));
  expect(titles()).toEqual(["Deploy", "Old report", "Removed project"]);
  await click(project("Beta"));
  expect(titles()).toEqual(["Old report", "Removed project"]);
  await click(button(t("sessions.deleteFound", { count: 3 })));
  expect(getConfirmationRequest()?.title).toBe(t("sessions.confirmTitle", { count: 2 }));
  expect(getConfirmationRequest()?.message).toContain(t("sessions.confirmSkipped", { count: 1 }));
  await act(async () => resolveConfirmation(true));
  await settle();
  expect(sent.flatMap((command) => command.type === "session.delete" ? [command.sessionId] : [])).toEqual(["b", "c"]);
  expect(titles()).toEqual(["Removed project"]);
  expect(useSessionDeletion.getState()).toEqual({ pending: [], total: 2, failed: 0 });
});

test("cancelling deletes nothing, a refused deletion is reported, and a chat opens from its row", async () => {
  let closed = 0;
  await render(<SessionsSection onClose={() => { closed++; }} />);
  await click(project("Alpha"));
  const removeB = () => click(button(t("sessions.delete", { title: "Old report" })));
  await removeB();
  await act(async () => resolveConfirmation(false));
  await settle();
  expect(sent.some((command) => command.type === "session.delete")).toBe(false);
  refuse.add("b");
  await removeB();
  await act(async () => resolveConfirmation(true));
  await settle();
  expect(host.querySelector('[role="alert"]')?.textContent).toBe(t("sessions.failed", { count: 1 }));
  expect(titles()).toContain("Old report");
  await click(project("Beta"));
  await click(button("Deploy"));
  expect([useStore.getState().currentSessionId, closed]).toEqual(["c", 1]);
});

test("the storage page shows leftovers only while they exist and asks before removing them", async () => {
  await render(<StorageSection onOpenSection={() => {}} />);
  await act(async () => useStorageState.setState({ areas: { history: 1024 ** 3, files: 5, models: 0, voice: 0, backup: 2 * 1024 ** 3, legacyBrowser: 0 }, busy: undefined }));
  expect([...host.querySelectorAll(".storage-row strong")].map((item) => item.textContent)).toEqual([t("storage.history"), t("storage.files"), t("storage.models"), t("storage.voice"), t("storage.backup")]);
  await act(async () => button(t("storage.remove")).click());
  expect(sent.some((command) => command.type === "storage.remove")).toBe(false);
  await act(async () => resolveConfirmation(true));
  expect(sent.at(-1)).toMatchObject({ type: "storage.remove", area: "backup" });
});

test("Recent keeps seven chats in view, and its toggle shows up to fifteen", async () => {
  const many = Array.from({ length: 20 }, (_, index) => chat(`r${index}`, `r${index}`, "w1", index));
  useStore.setState({ sessions: many, currentSessionId: "r0", workspacesLoaded: true, sessionsLoaded: true });
  await render(<ProjectSection />);
  const recent = host.querySelector('[data-sidebar-section="recent"]')!;
  const ids = () => [...recent.querySelectorAll("[data-sidebar-session-id]")].map((row) => row.getAttribute("data-sidebar-session-id"));
  const toggle = () => recent.querySelector<HTMLButtonElement>(".q-sidebar-session-toggle")!;
  expect(ids()).toEqual(many.slice(0, 7).map((item) => item.id));
  expect(toggle().closest("[data-sidebar-session-id]")!.getAttribute("data-sidebar-session-id")).toBe("r6");
  expect(recent.querySelector("[data-sidebar-drag-id]")).toBeNull();
  await act(async () => toggle().click());
  expect(ids()).toEqual(many.slice(0, 15).map((item) => item.id));
  expect(toggle().closest("[data-sidebar-session-id]")!.getAttribute("data-sidebar-session-id")).toBe("r14");
  await act(async () => toggle().click());
  expect(toggle().getAttribute("aria-expanded")).toBe("false");
});
