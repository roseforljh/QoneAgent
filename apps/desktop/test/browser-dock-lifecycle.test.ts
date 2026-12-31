import { expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { installElectronMock, messageBox, permissionHandlers } from "./helpers/electron-mock";

installElectronMock();

const { BrowserDockManager } = await import("../electron/browser-dock-manager");
const parkingWindows = ((await import("electron")).BaseWindow as unknown as { instances: Array<{ destroyed: boolean; contentView: { children: unknown[] } }> }).instances;

type View = { closed: boolean; webContents: { isDestroyed(): boolean } };

function windowStub() {
  const children = new Set<unknown>();
  const listeners = new Map<string, () => void>();
  return {
    children,
    minimized: false,
    isMinimized() { return this.minimized; },
    on: (event: string, listener: () => void) => { listeners.set(event, listener); },
    emit: (event: string) => listeners.get(event)?.(),
    isDestroyed: () => false,
    contentView: {
      addChildView: (view: unknown) => { children.add(view); },
      removeChildView: (view: unknown) => { children.delete(view); },
    },
    webContents: { send: () => {} },
  };
}

test("closing a dock browser destroys its WebContentsView instead of only detaching it", () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  dock.open("b1", "https://example.com", 0, 0, 100, 100);
  const view = [...win.children][0] as View;
  expect(view.webContents.isDestroyed()).toBe(false);

  dock.close("b1");
  expect(win.children.size).toBe(0);
  // Detaching alone left a renderer process alive per open/close cycle.
  expect(view.webContents.isDestroyed()).toBe(true);
});

test("reopening the same dock id destroys the previous view and keeps one child", () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  dock.open("b1", "https://first.example", 0, 0, 100, 100);
  const first = [...win.children][0] as View;
  dock.open("b1", "https://second.example", 0, 0, 100, 100);
  expect(first.webContents.isDestroyed()).toBe(true);
  expect(win.children.size).toBe(1);
  dock.closeAll();
  expect(win.children.size).toBe(0);
});

test("administrator mode still opens views but never exposes their debugging endpoint", async () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, null);
  dock.open("admin", "https://example.com", 0, 0, 10, 10);
  expect(win.children.size).toBe(1);
  await expect(dock.getCdpEndpoint("admin")).rejects.toThrow("remote debugging is disabled");
  dock.closeAll();
});

test("closeAll destroys every view", () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  for (const id of ["a", "b", "c"]) dock.open(id, "https://example.com", 0, 0, 10, 10);
  const views = [...win.children] as View[];
  expect(views).toHaveLength(3);
  dock.closeAll();
  expect(views.every((view) => view.webContents.isDestroyed())).toBe(true);
  expect(win.children.size).toBe(0);
});

test("external previews are written under Qone's runtime dir and removed on closeAll", () => {
  const dataDir = mkdtempSync(path.join(os.tmpdir(), "qone-preview-"));
  const previous = process.env.QONE_DATA_DIR;
  process.env.QONE_DATA_DIR = dataDir;
  try {
    const dock = new BrowserDockManager(() => windowStub() as never, async () => 9222);
    dock.openPreviewExternal("<h1>preview</h1>");
    const directory = path.join(dataDir, "runtime", "previews");
    const files = existsSync(directory) ? require("node:fs").readdirSync(directory) as string[] : [];
    expect(files).toHaveLength(1);
    expect(readFileSync(path.join(directory, files[0]!), "utf8")).toBe("<h1>preview</h1>");
    dock.closeAll();
    expect(require("node:fs").readdirSync(directory)).toEqual([]);
  } finally {
    if (previous === undefined) delete process.env.QONE_DATA_DIR;
    else process.env.QONE_DATA_DIR = previous;
    rmSync(dataDir, { recursive: true, force: true });
  }
});

type FitView = View & {
  zoom: number;
  pageOverflow: unknown;
  listeners: Map<string, (...args: unknown[]) => void>;
  webContents: { isDestroyed(): boolean };
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

test("a page wider than the dock is scaled to fit and returns to 100% once the dock is wide enough", async () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  dock.open("fit", "https://www.douyin.com", 0, 0, 600, 800);
  const view = [...win.children][0] as FitView;
  view.pageOverflow = 1200;
  view.listeners.get("did-finish-load")?.();
  await settle();
  expect(view.zoom).toBe(0.5);

  dock.bounds("fit", 0, 0, 900, 800);
  await settle();
  expect(view.zoom).toBe(0.75);

  dock.bounds("fit", 0, 0, 1400, 800);
  await settle();
  expect(view.zoom).toBe(1);

  // A new document is measured from scratch; a responsive page stays at 100%.
  view.pageOverflow = 0;
  dock.bounds("fit", 0, 0, 600, 800);
  view.listeners.get("did-navigate")?.({}, "https://www.baidu.com");
  await settle();
  expect(view.zoom).toBe(1);
  dock.closeAll();
});

test("dock pages cannot launch external protocol handlers, other pages keep the default grant", () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  const before = permissionHandlers.length;
  dock.open("guard", "https://www.douyin.com", 0, 0, 100, 100);
  const view = [...win.children][0] as View & { webContents: unknown };
  const handler = permissionHandlers[before] as (contents: unknown, permission: string, callback: (granted: boolean) => void, details: { requestingUrl: string }) => void;
  const decide = (contents: unknown, permission: string) => { let granted: boolean | undefined; handler(contents, permission, (value) => { granted = value; }, { requestingUrl: "https://a.example/" }); return granted; };
  expect(decide(view.webContents, "openExternal")).toBe(false);
  expect(decide(view.webContents, "notifications")).toBe(true);
  expect(decide(win.webContents, "openExternal")).toBe(true);
  // Login pop-ups are web pages too.
  expect(decide({}, "openExternal")).toBe(false);
  expect(decide({}, "media")).toBe(false);
  dock.closeAll();
});

test("page bridges get their init script before the page loads and a JSON-encoded eval result", async () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  await dock.open("bridge", "https://www.douyin.com/video/1", 0, 0, 10, 10, "window.__probe = 1");
  const view = [...win.children][0] as FitView & { calls: unknown[][] };
  // dom-ready injection ran after page scripts had already sent their API requests.
  expect(view.calls.map((call) => call[0])).toEqual(["Page.enable", "Page.addScriptToEvaluateOnNewDocument", "loadURL"]);
  expect(view.calls[1]![1]).toEqual({ source: "window.__probe = 1" });
  // Bridge probes return JSON strings; callers parse twice, as with WebView2 ExecuteScript.
  view.pageOverflow = '{"videoUrl":"https://v.example/a.mp4"}';
  const raw = await dock.evalResult("bridge", "probe");
  expect(JSON.parse(JSON.parse(raw))).toEqual({ videoUrl: "https://v.example/a.mp4" });
  view.pageOverflow = undefined;
  expect(await dock.evalResult("bridge", "probe")).toBe("null");
  dock.closeAll();
});

test("a page that never finishes loading reads as not-ready instead of hanging the caller", async () => {
  const { jest } = await import("bun:test");
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  await dock.open("slow", "https://www.douyin.com/video/1", 0, 0, 10, 10);
  const view = [...win.children][0] as FitView;
  view.pageOverflow = new Promise(() => {});
  jest.useFakeTimers();
  try {
    const pending = dock.evalResult("slow", "probe");
    jest.advanceTimersByTime(10_000);
    expect(await pending).toBe("null");
  } finally {
    jest.useRealTimers();
    dock.closeAll();
  }
});

test("a browser the user cannot see stays silent and gets its sound back when shown", async () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  // Background bridge pages open offscreen and must never be audible.
  void dock.open("bg", "https://www.douyin.com/video/1", -32000, -32000, 1280, 720);
  const background = parkingWindows.at(-1)!.contentView.children[0] as FitView & { muted: boolean };
  expect(background.muted).toBe(true);
  void dock.open("tab", "https://www.douyin.com", 0, 0, 600, 800);
  const tab = [...win.children][0] as FitView & { muted: boolean };
  expect(tab.muted).toBe(false);
  // Switching conversations parks the AI's browser offscreen; it keeps playing but must not be heard.
  await dock.bounds("tab", -32000, -32000, 1280, 720);
  expect(tab.muted).toBe(true);
  await dock.bounds("tab", 0, 0, 600, 800);
  expect(tab.muted).toBe(false);
  await dock.setVisible("tab", false);
  expect(tab.muted).toBe(true);
  await dock.setVisible("tab", true);
  expect(tab.muted).toBe(false);
  dock.closeAll();
});

test("pages out of sight live in the parking window at full size, where Chromium still lays them out", async () => {
  type Placed = { bounds: { x: number; y: number; width: number; height: number } };
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  void dock.open("agent", "https://example.com", -32000, -32000, 1280, 720);
  const parking = parkingWindows.at(-1)!;
  const agent = parking.contentView.children[0] as Placed;
  // A view entirely outside its window gets a 0x0 viewport: clicks miss and screenshots hang.
  expect(agent.bounds).toEqual({ x: 0, y: 0, width: 1280, height: 720 });
  expect(win.children.size).toBe(0);

  await dock.bounds("agent", 100, 50, 600, 800);
  expect(win.children.has(agent)).toBe(true);
  expect(agent.bounds).toEqual({ x: 100, y: 50, width: 600, height: 800 });
  await dock.bounds("agent", -32000, -32000, 1280, 720);
  expect(parking.contentView.children).toContain(agent);

  // A shown page cannot be captured while the main window is minimized either.
  void dock.open("shown", "https://example.com", 0, 0, 600, 800);
  const shown = [...win.children].at(-1) as Placed;
  win.minimized = true;
  win.emit("minimize");
  expect(parking.contentView.children).toContain(shown);
  expect(shown.bounds).toEqual({ x: 0, y: 0, width: 600, height: 800 });
  win.children.clear();
  win.minimized = false;
  win.emit("restore");
  expect([...win.children]).toEqual([shown]);

  // A leftover parking window would keep the app running after the main window closes.
  win.emit("closed");
  expect(parking.destroyed).toBe(true);
  dock.closeAll();
});

test("a page keeps rendering out of sight while the agent uses it and sleeps once idle", async () => {
  const { jest } = await import("bun:test");
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, null, { endpoint: async () => "ws://dock", close() {}, stop() {} } as never);
  jest.useFakeTimers();
  try {
    void dock.open("agent", "https://example.com", 0, 0, 600, 800);
    const view = [...win.children][0] as FitView & { throttling: boolean[] };
    expect(view.throttling).toEqual([]);
    await dock.getCdpEndpoint("agent");
    expect(view.throttling.splice(0)).toEqual([true, false]);
    // Chromium only resumes frames on a true -> false switch, and loses it on a window move or cross-site navigation.
    win.minimized = true;
    win.emit("minimize");
    expect(view.throttling.splice(0)).toEqual([true, false]);
    view.listeners.get("did-navigate")?.({}, "https://other.example");
    expect(view.throttling.splice(0)).toEqual([true, false]);

    // Another command extends the window without making the page flicker hidden.
    jest.advanceTimersByTime(100_000);
    await dock.getCdpEndpoint("agent");
    jest.advanceTimersByTime(100_000);
    expect(view.throttling).toEqual([]);
    jest.advanceTimersByTime(20_000);
    expect(view.throttling.splice(0)).toEqual([true]);
    view.listeners.get("did-navigate")?.({}, "https://example.com");
    expect(view.throttling).toEqual([]);
  } finally {
    jest.useRealTimers();
    dock.closeAll();
  }
});

test("dialogs sink dock views below a transparent UI and lift them back on close", () => {
  const children: unknown[] = [];
  const hub = { id: "hub" };
  children.push(hub);
  const transparency: boolean[] = [];
  const win = {
    isDestroyed: () => false,
    isMinimized: () => false,
    on: () => {},
    setHubTransparent: (on: boolean) => transparency.push(on),
    contentView: {
      children,
      addChildView: (view: unknown, index?: number) => {
        const at = children.indexOf(view);
        if (at >= 0) children.splice(at, 1);
        children.splice(index ?? children.length, 0, view);
      },
      removeChildView: (view: unknown) => { const at = children.indexOf(view); if (at >= 0) children.splice(at, 1); },
    },
    webContents: { send: () => {} },
  };
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  void dock.open("tab", "https://example.com", 0, 0, 600, 800);
  const tab = children[1];
  expect(children).toEqual([hub, tab]);
  dock.setUnderlay(true);
  expect(children).toEqual([tab, hub]);
  // A view opened while a dialog is up starts below the UI too.
  void dock.open("late", "https://example.com", 0, 0, 600, 800);
  expect(children.indexOf(hub)).toBe(2);
  dock.setUnderlay(false);
  expect(children[0]).toBe(hub);
  expect(transparency).toEqual([true, false]);
  dock.closeAll();
});

test("getCdpEndpoint addresses each page itself, even when two tabs show one address", async () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  for (const id of ["t1", "t2"]) await dock.open(id, "https://same.example/", 0, 0, 400, 300);
  const [first, second] = [...win.children] as { targetId: string }[];
  expect(await dock.getCdpEndpoint("t1")).toBe(`ws://127.0.0.1:9222/devtools/page/${first!.targetId}`);
  expect(await dock.getCdpEndpoint("t2")).toBe(`ws://127.0.0.1:9222/devtools/page/${second!.targetId}`);
  await expect(dock.getCdpEndpoint("gone")).rejects.toThrow("not found");
  dock.closeAll();
});

test("a page asks before using the camera, once per site, and never while out of sight", async () => {
  const win = windowStub();
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  const before = permissionHandlers.length;
  void dock.open("ask", "https://meet.example", 0, 0, 100, 100);
  const { webContents } = [...win.children][0] as { webContents: unknown };
  const handler = permissionHandlers[before] as (contents: unknown, permission: string, callback: (granted: boolean) => void, details: { requestingUrl: string }) => void;
  const ask = (host: string) => new Promise<boolean>((resolve) => handler(webContents, "media", resolve, { requestingUrl: `https://${host}/room` }));
  messageBox.asked.length = 0;
  messageBox.response = 1;
  expect(await ask("meet.example")).toBe(false);
  expect(await ask("meet.example")).toBe(false);
  messageBox.response = 0;
  expect(await ask("other.example")).toBe(true);
  expect(messageBox.asked).toHaveLength(2);
  expect(messageBox.asked[0]).toContain("meet.example");
  // A srcdoc or blob frame has no site to name, and must not share one answer between sites.
  expect(await new Promise((resolve) => handler(webContents, "media", resolve, { requestingUrl: "about:srcdoc" }))).toBe(false);
  await dock.bounds("ask", -32000, -32000, 1280, 720);
  expect(await ask("third.example")).toBe(false);
  expect(messageBox.asked).toHaveLength(2);
  dock.closeAll();
});

test("page state reaches the toolbar, and retrying a failed page reopens the address that failed", async () => {
  const sent: [string, Record<string, unknown>][] = [];
  const win = { ...windowStub(), webContents: { send: (channel: string, payload: Record<string, unknown>) => sent.push([channel, payload]) } };
  const dock = new BrowserDockManager(() => win as never, async () => 9222);
  void dock.open("state", "https://start.example", 0, 0, 100, 100);
  const view = [...win.children][0] as FitView & { calls: unknown[][]; openWindow: (details: object) => unknown };
  view.listeners.get("did-fail-load")!({}, -3, "ERR_ABORTED", "https://x.example", true);
  expect(sent).toEqual([]);
  view.listeners.get("did-fail-load")!({}, -105, "ERR_NAME_NOT_RESOLVED", "https://typo.example", true);
  expect(sent.at(-1)).toEqual(["browser:state", expect.objectContaining({ browserId: "state", loading: false, error: "ERR_NAME_NOT_RESOLVED" })]);
  dock.action("state", "reload");
  expect(view.calls.at(-1)).toEqual(["loadURL", "https://typo.example"]);
  view.listeners.get("did-start-navigation")!({ isMainFrame: true, isSameDocument: false });
  expect(sent.at(-1)![1]).toMatchObject({ loading: true, error: undefined });
  dock.action("state", "reload");
  expect(view.calls.at(-1)).toEqual(["reload"]);

  // The user's new-tab links open a tab; a page the agent is driving follows the link itself.
  expect(view.openWindow({ url: "https://next.example/", disposition: "background-tab" })).toEqual({ action: "deny" });
  expect(sent.at(-1)).toEqual(["browser:new-tab", { browserId: "state", url: "https://next.example/", background: true }]);
  await dock.bounds("state", -32000, -32000, 1280, 720);
  view.openWindow({ url: "https://agent.example/", disposition: "foreground-tab" });
  expect(view.calls.at(-1)).toEqual(["loadURL", "https://agent.example/"]);
  dock.closeAll();
  expect(sent.at(-1)).toEqual(["browser:state", { browserId: "state", closed: true }]);
});

test("page dialogs wait for the agent's answer and reach the user only when nobody gave one", async () => {
  const { EventEmitter } = await import("node:events");
  const { quietAgentDialogs } = await import("../electron/browser-page");
  const open = async (state: { agent: boolean; hidden: boolean; blocked: boolean }) => {
    const contents = new EventEmitter();
    let shown = 0;
    contents.on("-run-dialog", () => { shown++; });
    quietAgentDialogs(contents as never, () => state.agent, () => state.hidden);
    const answers: boolean[] = [];
    contents.emit("-run-dialog", { frame: { executeJavaScript: () => state.blocked ? new Promise(() => {}) : Promise.resolve(true) } }, (accept: boolean) => answers.push(accept));
    await new Promise((resolve) => setTimeout(resolve, state.agent ? 900 : 0));
    return { shown, answers };
  };
  expect(await open({ agent: false, hidden: false, blocked: true })).toEqual({ shown: 1, answers: [] });
  expect(await open({ agent: true, hidden: false, blocked: false })).toEqual({ shown: 0, answers: [] });
  expect(await open({ agent: true, hidden: false, blocked: true })).toEqual({ shown: 1, answers: [] });
  expect(await open({ agent: true, hidden: true, blocked: true })).toEqual({ shown: 0, answers: [false] });
});
