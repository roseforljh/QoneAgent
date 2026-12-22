import { expect, test } from "bun:test";
import { BACKGROUND_BROWSER_BOUNDS } from "../src/lib/background-browser";
import { acquireNativeOverlayLock, clipBrowserBounds, createDockBrowserSession } from "../src/lib/dock-browser-session";

const bounds = { x: 700, y: 80, w: 400, h: 600 };
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

test("unmount during native creation closes the old child before a new mount opens", async () => {
  const opening = deferred();
  const calls: string[] = [];
  let firstOpen = true;
  const invoke = async (command: string) => {
    calls.push(command);
    if (command === "browser_open" && firstOpen) {
      firstOpen = false;
      await opening.promise;
    }
  };
  const first = createDockBrowserSession(invoke, "browser-1", "https://example.com", () => {});
  first.update(bounds, true);
  await tick();
  first.dispose();
  const second = createDockBrowserSession(invoke, "browser-2", "https://example.com", () => {});
  second.update(bounds, true);
  try {
    expect(calls).toEqual(["browser_open"]);
    opening.resolve();
    await tick();
    expect(calls).toEqual(["browser_open", "browser_close", "browser_open", "browser_bounds", "browser_visible"]);
  } finally {
    opening.resolve();
    second.dispose();
    await tick();
  }
});

test("menus hide the native layer and restore its bounds before revealing it", async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const session = createDockBrowserSession(async (command, args) => { calls.push({ command, args }); }, "browser-1", "https://example.com", () => {});
  try {
    session.update(bounds, true);
    await tick();
    calls.length = 0;
    session.update(bounds, false);
    await tick();
    session.update({ ...bounds, x: 600 }, false);
    await tick();
    expect(calls).toEqual([{ command: "browser_visible", args: { browserId: "browser-1", visible: false } }]);
    session.update(bounds, true);
    await tick();
    expect(calls.slice(1)).toEqual([
      { command: "browser_bounds", args: { browserId: "browser-1", ...bounds } },
      { command: "browser_visible", args: { browserId: "browser-1", visible: true } },
    ]);
  } finally {
    session.dispose();
    await tick();
  }
});

test("a menu opened while native creation is pending prevents the child from showing", async () => {
  const opening = deferred();
  const calls: string[] = [];
  const session = createDockBrowserSession(async (command) => {
    calls.push(command);
    if (command === "browser_open") await opening.promise;
  }, "browser-1", "https://example.com", () => {});
  try {
    session.update(bounds, true);
    await tick();
    session.update(bounds, false);
    opening.resolve();
    await tick();
    expect(calls).toEqual(["browser_open"]);
  } finally {
    opening.resolve();
    session.dispose();
    await tick();
  }
});

test("failed creation releases the child and does not poison the next session", async () => {
  const errors: unknown[] = [];
  const calls: string[] = [];
  const first = createDockBrowserSession(async (command) => {
    calls.push(command);
    if (command === "browser_open") throw new Error("WebView2 failed");
  }, "browser-1", "https://example.com", (error) => errors.push(error));
  first.update(bounds, true);
  await tick();
  expect(errors).toHaveLength(1);
  expect(calls).toEqual(["browser_open", "browser_close"]);
  first.dispose();
  await tick();
  const second = createDockBrowserSession(async (command) => { calls.push(command); }, "browser-2", "https://example.com", () => {});
  try {
    second.update(bounds, true);
    await tick();
    expect(calls.slice(-3)).toEqual(["browser_open", "browser_bounds", "browser_visible"]);
  } finally {
    second.dispose();
    await tick();
  }
});

test("animation bounds are coalesced while native creation is pending", async () => {
  const opening = deferred();
  const placed: Record<string, unknown>[] = [];
  const session = createDockBrowserSession(async (command, args) => {
    if (command === "browser_open") await opening.promise;
    if (command === "browser_bounds") placed.push(args!);
  }, "browser-1", "https://example.com", () => {});
  try {
    session.update(bounds, true);
    await tick();
    for (let x = 0; x < 100; x++) session.update({ ...bounds, x }, true);
    opening.resolve();
    await tick();
    expect(placed).toEqual([{ browserId: "browser-1", ...bounds, x: 99 }]);
  } finally {
    opening.resolve();
    session.dispose();
    await tick();
  }
});

test("dragging the dock keeps the selected webpage live as the pane narrows and widens", async () => {
  const dock = await Bun.file(new URL("../src/components/assistant-ui/workspace-dock.tsx", import.meta.url)).text();
  expect(dock.match(/<DockBrowserView\b[^>]*\bactive\s*=\s*\{([^}]+)\}/)?.[1]).toBe("active");

  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const browserId = "browser-resize";
  const session = createDockBrowserSession(async (command, args) => { calls.push({ command, args }); }, browserId, "https://example.com", () => {}, undefined, undefined, {
    parkBounds: BACKGROUND_BROWSER_BOUNDS,
  });
  try {
    session.update(bounds, true);
    await tick();
    calls.length = 0;
    const narrower = { ...bounds, x: 760, w: 340 };
    const wider = { ...bounds, x: 640, w: 460 };
    session.update(narrower, true);
    await tick();
    expect(calls).toEqual([{ command: "browser_bounds", args: { browserId, ...narrower } }]);
    session.update(wider, true);
    await tick();
    expect(calls.slice(1)).toEqual([{ command: "browser_bounds", args: { browserId, ...wider } }]);
  } finally {
    session.dispose();
    await tick();
  }
});

test("native bounds stay inside the viewport during panel transitions", () => {
  expect(clipBrowserBounds({ left: -200, top: 80, right: 216, bottom: 900 }, 1200, 800))
    .toEqual({ x: 0, y: 80, w: 216, h: 720 });
  expect(clipBrowserBounds({ left: 1198, top: 80, right: 1614, bottom: 800 }, 1200, 800)).toBeUndefined();
});

test("an offscreen host hides its old native hit area", async () => {
  const visibility: unknown[] = [];
  const session = createDockBrowserSession(async (command, args) => {
    if (command === "browser_visible") visibility.push(args?.visible);
  }, "browser-1", "https://example.com", () => {});
  try {
    session.update(bounds, true);
    await tick();
    session.update(undefined, true);
    await tick();
    session.update(bounds, true);
    await tick();
    expect(visibility).toEqual([true, false, true]);
  } finally {
    session.dispose();
    await tick();
  }
});

test("browser commands reach Electron only through the async IPC handler", async () => {
  // The native boundary is Electron's main process now, not the removed Rust shell.
  const handlers = await Bun.file(new URL("../electron/ipc-handlers.ts", import.meta.url)).text();
  expect(handlers).toContain('ipcMain.handle("desktop_invoke"');
  // A synchronous `ipcMain.on` would block the main process on WebView2 work.
  expect(handlers).not.toMatch(/ipcMain\.on\(\s*"desktop_invoke"/);
  for (const command of ["browser_open", "browser_navigate", "browser_preview", "browser_bounds", "browser_visible", "browser_eval", "browser_close"]) {
    expect(handlers, command).toContain(`case "${command}"`);
  }
  // The blocking-capable work (eval) stays async; the rest only schedules it.
  const manager = await Bun.file(new URL("../electron/browser-dock-manager.ts", import.meta.url)).text();
  expect(manager).toMatch(/public async eval\(/);
  expect(manager).toMatch(/public async evalResult\(/);
});

test("code preview loads after native creation and before the child becomes visible", async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const session = createDockBrowserSession(async (command, args) => { calls.push({ command, args }); }, "browser-preview-1", "about:blank", () => {}, "<h1>Preview</h1>");
  try {
    session.update(bounds, true);
    await tick();
    expect(calls.map((call) => call.command)).toEqual(["browser_open", "browser_preview", "browser_bounds", "browser_visible"]);
    expect(calls[1]?.args).toEqual({ browserId: "browser-preview-1", html: "<h1>Preview</h1>" });
  } finally {
    session.dispose();
    await tick();
  }
});

test("failed preview closes the native child before showing an error", async () => {
  const calls: string[] = [];
  const errors: unknown[] = [];
  const session = createDockBrowserSession(async (command) => {
    calls.push(command);
    if (command === "browser_preview") throw new Error("preview failed");
  }, "browser-preview-1", "about:blank", (error) => errors.push(error), "<h1>Preview</h1>");
  session.update(bounds, true);
  await tick();
  expect(calls).toEqual(["browser_open", "browser_preview", "browser_close"]);
  expect(errors).toHaveLength(1);
  session.dispose();
  await tick();
});

test("inactive unopened tab does not create native children", async () => {
  const calls: string[] = [];
  const session = createDockBrowserSession(async (command) => {
    calls.push(command);
  }, "browser-inactive", "https://example.com", () => {});

  // Mount with active=false
  session.update(bounds, false);
  await tick();
  expect(calls).toEqual([]);

  // Another update with active=false
  session.update({ ...bounds, x: 800 }, false);
  await tick();
  expect(calls).toEqual([]);

  // Later user activates the tab
  session.update(bounds, true);
  await tick();
  expect(calls).toEqual(["browser_open", "browser_bounds", "browser_visible"]);

  session.dispose();
  await tick();
  expect(calls).toEqual(["browser_open", "browser_bounds", "browser_visible", "browser_close"]);
});

test("hide during await browser_bounds flushes desired state without leaving visible native layer", async () => {
  const boundsPending = deferred();
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const session = createDockBrowserSession(async (command, args) => {
    calls.push({ command, args });
    if (command === "browser_bounds") {
      await boundsPending.promise;
    }
  }, "browser-race", "https://example.com", () => {});

  try {
    session.update(bounds, true);
    await tick();
    // browser_open finished, browser_bounds is now awaiting boundsPending
    expect(calls.map((c) => c.command)).toEqual(["browser_open", "browser_bounds"]);

    // User hides the dock or switches tab while bounds is in-flight
    session.update(bounds, false);

    // Release bounds
    boundsPending.resolve();
    await tick();

    // Verify browser_visible(true) was NOT called, or if called, was immediately flushed to false
    const visibleCalls = calls.filter((c) => c.command === "browser_visible");
    const lastVisibleCall = visibleCalls.at(-1);
    if (lastVisibleCall) {
      expect(lastVisibleCall.args?.visible).toBe(false);
    } else {
      expect(visibleCalls).toHaveLength(0);
    }
  } finally {
    boundsPending.resolve();
    session.dispose();
    await tick();
  }
});

test("hide during await browser_visible flushes to false and leaves no visible native layer", async () => {
  const visiblePending = deferred();
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  let intercepted = false;

  const session = createDockBrowserSession(async (command, args) => {
    calls.push({ command, args });
    if (command === "browser_visible" && args?.visible === true && !intercepted) {
      intercepted = true;
      await visiblePending.promise;
    }
  }, "browser-race-vis", "https://example.com", () => {});

  try {
    session.update(bounds, true);
    await tick();
    expect(calls.map((c) => c.command)).toEqual(["browser_open", "browser_bounds", "browser_visible"]);

    // User hides during in-flight browser_visible(true)
    session.update(bounds, false);

    visiblePending.resolve();
    await tick();

    // Must have flushed to visible: false
    expect(calls.slice(-1)[0]).toEqual({
      command: "browser_visible",
      args: { browserId: "browser-race-vis", visible: false },
    });
  } finally {
    visiblePending.resolve();
    session.dispose();
    await tick();
  }
});

test("dispose pending open properly closes the child without unhandled rejection or orphan", async () => {
  const opening = deferred();
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const errors: unknown[] = [];

  const session = createDockBrowserSession(async (command, args) => {
    calls.push({ command, args });
    if (command === "browser_open") {
      await opening.promise;
    }
  }, "browser-pending-dispose", "https://example.com", (err) => errors.push(err));

  session.update(bounds, true);
  await tick();
  expect(calls.map((c) => c.command)).toEqual(["browser_open"]);

  // Dispose while browser_open is awaiting
  session.dispose();
  opening.resolve();
  await tick();

  // Child must be closed once open finishes, and no errors reported
  expect(calls.map((c) => c.command)).toEqual(["browser_open", "browser_close"]);
  expect(errors).toHaveLength(0);
});

test("switching between two browser owners serializes correctly on global native queue", async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const invoke = async (command: string, args?: Record<string, unknown>) => {
    calls.push({ command, args });
  };

  const owner1 = createDockBrowserSession(invoke, "tab-session-1", "https://tab1.com", () => {});
  const owner2 = createDockBrowserSession(invoke, "tab-session-2", "https://tab2.com", () => {});

  try {
    // Session 1 is initially active; Session 2 mounted inactive
    owner1.update(bounds, true);
    owner2.update(bounds, false);
    await tick();

    expect(calls.map((c) => `${c.args?.browserId}:${c.command}`)).toEqual([
      "tab-session-1:browser_open",
      "tab-session-1:browser_bounds",
      "tab-session-1:browser_visible",
    ]);

    // Switch: Session 1 becomes inactive, Session 2 becomes active
    calls.length = 0;
    owner1.update(bounds, false);
    owner2.update(bounds, true);
    await tick();

    // owner1 hides, then owner2 opens, sets bounds and reveals
    expect(calls.map((c) => `${c.args?.browserId}:${c.command}`)).toEqual([
      "tab-session-1:browser_visible",
      "tab-session-2:browser_open",
      "tab-session-2:browser_bounds",
      "tab-session-2:browser_visible",
    ]);
    expect(calls[0]?.args?.visible).toBe(false);
    expect(calls[3]?.args?.visible).toBe(true);
  } finally {
    owner1.dispose();
    owner2.dispose();
    await tick();
  }
});

test("alreadyOpen managed session attaches without reopening, parks offscreen on hide, and preserves active agent view on dispose", async () => {
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const parkBounds = { x: -32000, y: -32000, w: 1280, h: 720 };
  let busy = true;
  const session = createDockBrowserSession(
    async (command, args) => { calls.push({ command, args }); },
    "opencli-browser-1",
    "https://example.com",
    () => {},
    undefined,
    undefined,
    { alreadyOpen: true, parkBounds, shouldCloseOnDispose: () => !busy },
  );

  session.update(bounds, true);
  await tick();
  expect(calls).toEqual([
    { command: "browser_bounds", args: { browserId: "opencli-browser-1", ...bounds } },
    { command: "browser_visible", args: { browserId: "opencli-browser-1", visible: true } },
  ]);

  calls.length = 0;
  session.update(bounds, false);
  await tick();
  expect(calls).toEqual([
    { command: "browser_bounds", args: { browserId: "opencli-browser-1", ...parkBounds } },
  ]);

  calls.length = 0;
  session.dispose();
  await tick();
  expect(calls).toEqual([
    { command: "browser_bounds", args: { browserId: "opencli-browser-1", ...parkBounds } },
  ]);

  busy = false;
  calls.length = 0;
  const idleSession = createDockBrowserSession(
    async (command, args) => { calls.push({ command, args }); },
    "opencli-browser-2",
    "https://example.com",
    () => {},
    undefined,
    undefined,
    { alreadyOpen: true, parkBounds, shouldCloseOnDispose: () => !busy },
  );
  idleSession.dispose();
  await tick();
  expect(calls).toEqual([
    { command: "browser_close", args: { browserId: "opencli-browser-2" } },
  ]);
});

function fakeDocument(modal: () => boolean) {
  const style = new Map<string, string>();
  const attributes = new Set<string>();
  const root = { style: { setProperty: (name: string, value: string) => style.set(name, value), removeProperty: (name: string) => style.delete(name) } };
  const documentElement = { toggleAttribute: (name: string, on: boolean) => (on ? attributes.add(name) : attributes.delete(name)) };
  return { style, attributes, document: { body: {}, documentElement, getElementById: () => root, querySelector: (selector: string) => (selector === '[aria-modal="true"]' && modal() ? {} : null) } };
}

test("an open modal sinks the live page below the UI and closing it brings the page back on top", async () => {
  // 原生视图压在 DOM 之上；弹窗打开时它沉到主界面之下继续显示，而不是被隐藏成空白。
  let modal = false;
  let notify: (() => void) | undefined;
  const globals = globalThis as Record<string, unknown>;
  const previous = { document: globals.document, MutationObserver: globals.MutationObserver };
  const fake = fakeDocument(() => modal);
  globals.document = fake.document;
  globals.MutationObserver = class { constructor(callback: () => void) { notify = callback; } observe() {} disconnect() {} };
  const visibility: unknown[] = [];
  const underlay: unknown[] = [];
  const session = createDockBrowserSession(async (command, args) => {
    if (command === "browser_visible") visibility.push(args?.visible);
    if (command === "browser_underlay") underlay.push(args?.on);
  }, "browser-modal", "https://example.com", () => {});
  try {
    session.update(bounds, true);
    await tick();
    modal = true;
    notify?.();
    await tick();
    expect(underlay).toEqual([true]);
    // 页面区域在 #root 的遮罩上挖成透明洞，透出下层的实时网页。
    expect(fake.attributes.has("data-native-underlay")).toBe(true);
    expect(fake.style.get("mask-position")).toBe(`0 0,${bounds.x}px ${bounds.y}px`);
    expect(fake.style.get("mask-size")).toBe(`100% 100%,${bounds.w}px ${bounds.h}px`);
    session.update({ ...bounds, x: 600 }, true);
    await tick();
    expect(fake.style.get("mask-position")).toBe(`0 0,600px ${bounds.y}px`);
    modal = false;
    notify?.();
    await tick();
    expect(underlay).toEqual([true, false]);
    expect(visibility).toEqual([true]);
    expect(fake.attributes.has("data-native-underlay")).toBe(false);
    expect(fake.style.size).toBe(0);
  } finally {
    session.dispose();
    await tick();
    globals.document = previous.document;
    globals.MutationObserver = previous.MutationObserver;
  }
});

test("nested overlay locks keep the page under the UI until the outer dialog closes", async () => {
  const visibility: unknown[] = [];
  const underlay: unknown[] = [];
  const session = createDockBrowserSession(async (command, args) => {
    if (command === "browser_visible") visibility.push(args?.visible);
    if (command === "browser_underlay") underlay.push(args?.on);
  }, "browser-explicit-lock", "https://example.com", () => {});
  try {
    session.update(bounds, true);
    await tick();
    const releaseOuter = acquireNativeOverlayLock();
    const releaseInner = acquireNativeOverlayLock();
    releaseInner();
    await tick();
    expect(underlay).toEqual([true]);
    releaseOuter();
    await tick();
    expect(underlay).toEqual([true, false]);
    expect(visibility).toEqual([true]);
  } finally {
    session.dispose();
    await tick();
  }
});

test("a hidden view leaves its page snapshot in place until the native view returns", async () => {
  const snapshots: Array<string | undefined> = [];
  const session = createDockBrowserSession(async (command, args) => {
    if (command === "browser_visible" && args?.visible === false) return "data:image/jpeg;base64,AAAA";
    return undefined;
  }, "browser-snapshot", "https://example.com", () => {}, undefined, undefined, { onSnapshot: (url) => snapshots.push(url) });
  try {
    session.update(bounds, true);
    await tick();
    session.update(bounds, false);
    await tick();
    expect(snapshots.at(-1)).toBe("data:image/jpeg;base64,AAAA");
    session.update(bounds, true);
    await tick();
    expect(snapshots.at(-1)).toBeUndefined();
  } finally {
    session.dispose();
    await tick();
  }
});

test("ensureOpen opens an inactive restored tab offscreen without covering the active tab", async () => {
  const parkBounds = { x: -32000, y: -32000, w: 1280, h: 720 };
  const calls: Array<{ command: string; args?: Record<string, unknown> }> = [];
  const session = createDockBrowserSession(
    async (command, args) => { calls.push({ command, args }); },
    "browser-lazy-tab",
    "https://example.com/tab2",
    () => {},
    undefined,
    undefined,
    { parkBounds },
  );
  try {
    session.update(bounds, false);
    await tick();
    expect(calls).toEqual([]);
    await session.ensureOpen();
    expect(calls).toEqual([{ command: "browser_open", args: { browserId: "browser-lazy-tab", url: "https://example.com/tab2", ...parkBounds } }]);
    // 用户稍后切换到该标签时直接复用已打开视图，不再重复 browser_open
    session.update(bounds, true);
    await tick();
    expect(calls.map((c) => c.command)).toEqual(["browser_open", "browser_bounds", "browser_visible"]);
  } finally {
    session.dispose();
    await tick();
  }
});
