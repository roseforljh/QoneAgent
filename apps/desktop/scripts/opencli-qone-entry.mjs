// Qone entrypoint: keep OpenCLI's generic browser commands on Qone's WebView2.
// The published CLI routes site adapters through CDP, but its generic browser
// command still constructs BrowserBridge directly. Patch that one public seam
// before loading the CLI so it cannot start the external Browser Bridge.
import { BrowserBridge, CDPBridge } from "./node_modules/@jackwener/opencli/dist/src/browser/index.js";
import { CDPBasePage } from "./node_modules/@jackwener/opencli/dist/src/browser/base-page.js";
import { waitForDomStableJs } from "./node_modules/@jackwener/opencli/dist/src/browser/dom-helpers.js";
import { daemonLifecycleHooks } from "./node_modules/@jackwener/opencli/dist/src/browser/daemon-lifecycle.js";

// 防止 OpenCLI 任何回退路径在移除 ELECTRON_RUN_AS_NODE 后以 process.execPath 二次拉起桌面端，
// 否则会触发 Electron second-instance 将 Qone 客户端强行推到最前台。
daemonLifecycleHooks.spawnDaemonProcess = () => {
  throw new Error("Qone built-in browser does not allow spawning an external OpenCLI daemon");
};

// OpenCLI sends key events without a key code. Chromium then only fires the DOM events and skips the
// default action: PageUp does not scroll, Enter does not submit, Tab does not move focus.
const NAMED_KEYS = {
  enter: ["Enter", 13, "\r"], tab: ["Tab", 9], escape: ["Escape", 27], backspace: ["Backspace", 8], delete: ["Delete", 46], insert: ["Insert", 45],
  pageup: ["PageUp", 33], pagedown: ["PageDown", 34], end: ["End", 35], home: ["Home", 36],
  arrowleft: ["ArrowLeft", 37], arrowup: ["ArrowUp", 38], arrowright: ["ArrowRight", 39], arrowdown: ["ArrowDown", 40],
};
const KEY_ALIASES = { return: "enter", esc: "escape", del: "delete", pgup: "pageup", pgdn: "pagedown", left: "arrowleft", up: "arrowup", right: "arrowright", down: "arrowdown" };

function keyDefinition(key) {
  const name = key.toLowerCase();
  const named = NAMED_KEYS[KEY_ALIASES[name] ?? name];
  if (named) return { key: named[0], code: named[0], keyCode: named[1], text: named[2] };
  if (name === "space" || key === " ") return { key: " ", code: "Space", keyCode: 32, text: " " };
  const fn = /^f([1-9]|1[0-2])$/.exec(name);
  if (fn) return { key: name.toUpperCase(), code: name.toUpperCase(), keyCode: 111 + Number(fn[1]) };
  if (/^[a-z]$/i.test(key)) return { key, code: `Key${key.toUpperCase()}`, keyCode: key.toUpperCase().charCodeAt(0), text: key };
  if (/^\d$/.test(key)) return { key, code: `Digit${key}`, keyCode: key.charCodeAt(0), text: key };
  return { key, text: [...key].length === 1 ? key : undefined };
}

CDPBasePage.prototype.nativeKeyPress = async function (rawKey, modifiers = []) {
  const bits = { Alt: 1, Ctrl: 2, Control: 2, Meta: 4, Shift: 8 };
  const flags = modifiers.reduce((sum, name) => sum | (bits[name] ?? 0), 0);
  const { key, code, keyCode, text } = keyDefinition(flags & 8 && /^[a-z]$/.test(rawKey) ? rawKey.toUpperCase() : rawKey);
  const event = { key, modifiers: flags, ...(code ? { code } : {}), ...(keyCode ? { windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode } : {}) };
  // Ctrl/Alt/Meta chords are shortcuts, not typed characters.
  const typed = flags & 7 ? undefined : text;
  await this.cdp("Input.dispatchKeyEvent", { ...event, type: typed ? "keyDown" : "rawKeyDown", ...(typed ? { text: typed } : {}) });
  await this.cdp("Input.dispatchKeyEvent", { ...event, type: "keyUp" });
};

// OpenCLI can only capture the viewport or the whole page. QONE_SCREENSHOT_TARGET (a state ref or CSS selector) captures one
// element, QONE_SCREENSHOT_CLIP (a JSON rectangle in document coordinates) one part of the page.
async function captureClip(page, clip) {
  const { data } = await page.cdp("Page.captureScreenshot", { format: "png", clip: { ...clip, scale: 1 } });
  return data;
}

async function captureElement(page, target) {
  const rect = await page.evaluateWithArgs(`(async () => {
    let el;
    try { el = document.querySelector(/^\\d+$/.test(target) ? '[data-opencli-ref="' + target + '"]' : target); } catch { return null; }
    if (!el) return null;
    el.scrollIntoView({ block: "center", inline: "center", behavior: "instant" });
    if (el.tagName === "IMG" && !el.complete) await Promise.race([el.decode().catch(() => {}), new Promise((done) => setTimeout(done, 3000))]);
    await new Promise((done) => setTimeout(done, 150));
    const box = el.getBoundingClientRect();
    const x = Math.max(0, box.left), y = Math.max(0, box.top);
    return { x: x + scrollX, y: y + scrollY, width: Math.min(innerWidth, box.right) - x, height: Math.min(innerHeight, box.bottom) - y };
  })()`, { target });
  if (!rect) throw new Error(`[not_found] No element matches ${target}. Call qone_browser_state for current refs.`);
  if (rect.width < 1 || rect.height < 1) throw new Error(`Element ${target} is not visible, so it cannot be captured`);
  return captureClip(page, rect);
}

// OpenCLI waits up to 30 s for a load event. That event never comes for an address that fails or only changes the #fragment, and
// comes very late on pages with slow ads or images; it then waits for a quiet page three times over.
async function openPage(bridge, page, url) {
  const fired = (event) => new Promise((resolve) => bridge.on(event, resolve));
  const ready = fired("Page.domContentEventFired").then(() => page.sleep(1.5));
  const loaded = fired("Page.loadEventFired");
  const { errorText, loaderId } = await bridge.send("Page.navigate", { url });
  // An aborted navigation is a download: the page stays where it was.
  if (errorText && errorText !== "net::ERR_ABORTED") throw new Error(`Could not open ${url}: ${errorText}`);
  if (loaderId && !errorText) await Promise.race([loaded, ready, page.sleep(30)]);
  await page.wait(2);
  page.wait = async () => {};
}

// A page that Chromium has put to sleep never answers a capture. Fail early so the runtime can wake it and try again.
function limitCaptures(bridge) {
  const send = bridge.send.bind(bridge);
  bridge.send = (method, params, timeout) => method !== "Page.captureScreenshot" ? send(method, params, timeout)
    : send(method, params, 2_500).catch((error) => { throw String(error?.message).includes("timed out") ? new Error("[screenshot_stalled] The page is not being painted, so it could not be captured") : error; });
}

const originalClose = BrowserBridge.prototype.close;
let activeBridge;

BrowserBridge.prototype.connect = async function (options = {}) {
  const endpoint = process.env.OPENCLI_CDP_ENDPOINT?.trim();
  if (!endpoint) throw new Error("Qone requires the built-in browser target for OpenCLI browser commands");

  const bridge = new CDPBridge();
  const page = await bridge.connect({ ...options, cdpEndpoint: endpoint });
  limitCaptures(bridge);
  page.session = options.session;
  page.contextId = options.contextId;
  page.preferredContextId = options.preferredContextId;
  // A located element keeps the ref of an earlier snapshot, but OpenCLI leaves that ref's old fingerprint in place and then
  // rejects its own match as stale once the text has changed. The element was matched just now, so refresh the fingerprint.
  const evaluate = page.evaluate.bind(page);
  page.evaluate = (input, ...args) => evaluate(typeof input === "string" ? input.replace("else if (!identity['' + refNum]) {", "else {") : input, ...args);
  // An open alert/confirm/prompt blocks the page and this command until it times out, and Chromium drops the dialog when the
  // command disconnects, so a later command could never answer it. Answer here and tell the caller through stderr.
  bridge.on("Page.javascriptDialogOpening", ({ type, message }) => {
    const accept = type === "alert" || type === "beforeunload" || process.env.QONE_DIALOG === "accept";
    bridge.send("Page.handleJavaScriptDialog", { accept }).catch(() => undefined);
    console.error(`[dialog] ${type} ${accept ? "accepted" : "dismissed; repeat the action with dialog=accept to confirm"}: ${String(message).replace(/\s+/g, " ")}`);
  });
  const { QONE_SCREENSHOT_TARGET: screenshotTarget, QONE_SCREENSHOT_CLIP: screenshotClip } = process.env;
  if (screenshotTarget) page.screenshot = () => captureElement(page, screenshotTarget);
  if (screenshotClip) page.screenshot = () => captureClip(page, JSON.parse(screenshotClip));
  page.goto = (url) => openPage(bridge, page, url);
  // OpenCLI sleeps the full time when a navigation interrupts its wait for a quiet page; wait for the new page instead.
  const wait = page.wait.bind(page);
  page.wait = async (options) => {
    if (typeof options !== "number" || options < 1) return wait(options);
    const deadline = Date.now() + options * 1000;
    while (Date.now() < deadline) {
      // The page being left may be frozen for the back button and would never answer.
      const left = new Promise((_, reject) => bridge.on("Page.frameNavigated", ({ frame }) => { if (!frame.parentId) reject(new Error("navigated")); }));
      left.catch(() => {});
      try { return void await Promise.race([page.evaluate(waitForDomStableJs(deadline - Date.now(), 500)), left]); } catch { await page.sleep(0.1); }
    }
  };
  activeBridge = bridge;
  this.__qoneCdpBridge = bridge;
  this._page = page;
  this._state = "connected";
  bridge._ws?._socket?.unref?.();
  return page;
};

BrowserBridge.prototype.close = async function () {
  if (this.__qoneCdpBridge) {
    await this.__qoneCdpBridge.close().catch(() => undefined);
    this.__qoneCdpBridge = undefined;
    this._page = null;
    this._state = "closed";
    return;
  }
  return originalClose.call(this);
};

// Qone runs this file with its own Electron binary in ELECTRON_RUN_AS_NODE mode.
// Commander treats an Electron process without defaultApp as a packaged app and
// would read the script path as the command; children must not inherit node mode.
if (process.versions.electron) {
  process.defaultApp = true;
  delete process.env.ELECTRON_RUN_AS_NODE;
}

// Page commands use no site adapter. Skipping main.js avoids the adapter scan, the ~/.opencli setup and the
// update check on every click, and keeps their notices out of the command's error output.
async function pageCommands() {
  const { rewriteBrowserArgv } = await import("./node_modules/@jackwener/opencli/dist/src/cli-argv-preprocess.js");
  const { createProgram } = await import("./node_modules/@jackwener/opencli/dist/src/cli.js");
  return (args) => {
    const program = createProgram("", "");
    // Commander exits the process on usage errors, which would take the other commands of a serving process with it.
    const keepRunning = (command) => { command.exitOverride(); command.commands.forEach(keepRunning); };
    keepRunning(program);
    return program.parseAsync(rewriteBrowserArgv(args), { from: "user" });
  };
}

/** Runs page commands one at a time, a JSON line each way, until stdin closes with the runtime that started it. */
async function serve() {
  const { createInterface } = await import("node:readline");
  const run = await pageCommands();
  const reply = process.stdout.write.bind(process.stdout);
  let output;
  for (const name of ["stdout", "stderr"]) process[name].write = (chunk, encoding, done) => {
    if (output) output[name] += String(chunk);
    (typeof encoding === "function" ? encoding : done)?.();
    return true;
  };
  // Closing the page connection rejects whatever OpenCLI left running in the background.
  process.on("unhandledRejection", () => {});
  let previous = {};
  for await (const line of createInterface({ input: process.stdin })) {
    const { args, env } = JSON.parse(line);
    for (const key of Object.keys(previous)) delete process.env[key];
    for (const [key, value] of Object.entries(env)) if (value !== undefined && value !== null) process.env[key] = value;
    previous = env;
    output = { stdout: "", stderr: "" };
    process.exitCode = 0;
    let code = 0;
    try { await run(args); } catch (error) {
      code = error?.exitCode || (error?.code === "commander.helpDisplayed" ? 0 : 1);
      if (!String(error?.code).startsWith("commander.")) output.stderr += String(error?.message ?? error);
    }
    await activeBridge?.close().catch(() => {});
    activeBridge = undefined;
    const result = { code: code || Number(process.exitCode) || 0, ...output };
    output = undefined;
    reply(`${JSON.stringify(result)}\n`);
  }
  process.exit(0);
}

if (process.argv[2] === "serve") {
  await serve();
} else if (process.argv[2] === "browser") {
  await (await pageCommands())(process.argv.slice(2));
} else {
  await import("./node_modules/@jackwener/opencli/dist/src/main.js");
}
