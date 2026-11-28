// Qone entrypoint: keep OpenCLI's generic browser commands on Qone's WebView2.
// The published CLI routes site adapters through CDP, but its generic browser
// command still constructs BrowserBridge directly. Patch that one public seam
// before loading the CLI so it cannot start the external Browser Bridge.
import { BrowserBridge, CDPBridge } from "./node_modules/@jackwener/opencli/dist/src/browser/index.js";
import { daemonLifecycleHooks } from "./node_modules/@jackwener/opencli/dist/src/browser/daemon-lifecycle.js";

// 防止 OpenCLI 任何回退路径在移除 ELECTRON_RUN_AS_NODE 后以 process.execPath 二次拉起桌面端，
// 否则会触发 Electron second-instance 将 Qone 客户端强行推到最前台。
daemonLifecycleHooks.spawnDaemonProcess = () => {
  throw new Error("Qone built-in browser does not allow spawning an external OpenCLI daemon");
};

const originalClose = BrowserBridge.prototype.close;

BrowserBridge.prototype.connect = async function (options = {}) {
  const endpoint = process.env.OPENCLI_CDP_ENDPOINT?.trim();
  if (!endpoint) throw new Error("Qone requires the built-in browser target for OpenCLI browser commands");

  const bridge = new CDPBridge();
  const page = await bridge.connect({ ...options, cdpEndpoint: endpoint });
  page.session = options.session;
  page.contextId = options.contextId;
  page.preferredContextId = options.preferredContextId;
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

await import("./node_modules/@jackwener/opencli/dist/src/main.js");
