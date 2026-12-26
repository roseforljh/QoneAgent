import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { LOCAL_LLM_PROVIDER_ID, type LocalLlmSpec } from "@qone/protocol";
import { runtimeError } from "../runtime-localization.js";
import { ensureEngine, selectEngineVariant } from "./engine.js";
import { installedModels, localRoot, weightPath } from "./weights.js";
import { loadingPriority, loadProbe, quietMs } from "./load-policy.js";

const host = "127.0.0.1";
const idleMs = 5 * 60_000;
const readyTimeoutMs = 120_000;
const readyPollMs = 300;
const lowPriority = os.constants.priority.PRIORITY_BELOW_NORMAL;
const normalPriority = os.constants.priority.PRIORITY_NORMAL;

/** 限制线程数留出桌面 UI 与本地语音余量，与 local-sherpa 默认策略一致。 */
function computeServerThreads(cpuCount = os.cpus().length) {
  return Math.min(6, Math.max(2, Math.floor(cpuCount / 2) || 2));
}

function buildServerArgs(model: LocalLlmSpec, port: number) {
  const threads = String(computeServerThreads());
  // b13368 allows 8 GiB of old slot snapshots, in addition to the live KV and Vulkan staging.
  // Budget 1/8 of pre-load headroom for historical prompts: a full 32K snapshot alone can
  // exceed 1 GiB, with another copy staged by Vulkan. Zero would turn off snapshot reuse.
  const snapshotMiB = Math.max(1, Math.min(8192, Math.floor(os.freemem() / 8 / 1024 ** 2)));
  // --poll 0 关闭忙等轮询；保留默认 warmup 让预热在低优先级下完成首次初始化。
  return [
    "--model", weightPath(model), "--alias", model.id, "--host", host, "--port", String(port),
    "--ctx-size", String(model.context), "--parallel", "1", "--fit", "on", "--jinja", "--reasoning", "off",
    // Windows keeps mapped GGUF pages after Vulkan uploads. Stream weights instead; keep CPU mmap and KV caching.
    "--load-mode", selectEngineVariant() === "vulkan" ? "dio" : "auto", "--cache-ram", String(snapshotMiB),
    "--threads", threads, "--threads-batch", threads, "--threads-http", "2", "--poll", "0",
    "--offline", "--no-ui", "--no-slots", "--no-mmproj",
  ];
}

function setProcessPriority(pid: number | undefined, priority: number) {
  if (!pid) return;
  try { os.setPriority(pid, priority); } catch { /* 进程可能已退出 */ }
}

async function availablePort() {
  const probe = createServer();
  await new Promise<void>((resolve, reject) => probe.once("error", reject).listen(0, host, resolve));
  const address = probe.address();
  await new Promise<void>(resolve => probe.close(() => resolve()));
  if (!address || typeof address === "string") throw new Error("No loopback port available");
  return address.port;
}

// Windows kill() requests termination; only close confirms the previous process has released its resources.
let previousExit = Promise.resolve();

class ModelProcess extends EventTarget {
  readonly key = randomUUID();
  readonly controller = new AbortController();
  readonly ready: Promise<string>;
  users = 0;
  isReady = false;
  failed = false;
  child?: ChildProcess;
  idle?: ReturnType<typeof setTimeout>;
  constructor(readonly model: LocalLlmSpec) {
    super();
    this.ready = this.start();
    // 防止调用方提前取消后未挂载的启动 rejection 触发全局 unhandledRejection。
    this.ready.catch(() => {});
  }

  private async start() {
    try {
      const signal = this.controller.signal;
      const quiet = loadProbe(this.model);
      const exe = await ensureEngine(localRoot(), signal, () => {}, { allowDownload: false });
      await previousExit;
      signal.throwIfAborted();
      const port = await availablePort();
      signal.throwIfAborted();
      const baseUrl = `http://${host}:${port}/v1`;
      // Do not inherit API credentials or llama.cpp environment overrides (host, tools, remote models).
      const env: NodeJS.ProcessEnv = { LLAMA_API_KEY: this.key };
      for (const name of ["SystemRoot", "WINDIR", "PATH", "TEMP", "TMP", "USERPROFILE", "LOCALAPPDATA", "APPDATA", "ProgramData"]) {
        if (process.env[name]) env[name] = process.env[name];
      }
      const child = this.child = spawn(exe, buildServerArgs(this.model, port), {
        cwd: path.dirname(exe), env, windowsHide: true, stdio: ["ignore", "ignore", "pipe"],
      });
      previousExit = new Promise<void>(resolve => child.once("close", () => resolve()));
      const priority = loadingPriority(child.pid);
      child.once("close", () => priority.close());
      let detail = "";
      // Only retain startup diagnostics. Do not keep prompt or generation logs in memory.
      const capture = (chunk: Buffer) => { detail = (detail + chunk.toString()).slice(-600); };
      child.stderr.on("data", capture);
      child.once("error", error => { detail = error.message; });
      child.once("close", () => {
        if (current === this) {
          current = undefined;
          clearTimeout(this.idle);
          this.idle = undefined;
          onChange();
        }
        this.dispatchEvent(new Event("idle"));
      });
      const deadline = Date.now() + readyTimeoutMs;
      while (Date.now() < deadline && child.exitCode === null && !child.signalCode && child.pid) {
        signal.throwIfAborted();
        priority.update(quiet() && !desktopBusy());
        const response = await fetch(`${baseUrl}/models`, {
          headers: { Authorization: `Bearer ${this.key}` }, redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(1500)]),
        }).catch(() => undefined);
        if (response?.ok) {
          const list = await response.json() as { data?: { id: string }[] };
          if (list.data?.some(item => item.id === this.model.id)) {
            child.stderr.off("data", capture).resume();
            detail = "";
            signal.throwIfAborted();
            this.isReady = true;
            if (current === this) {
              priority.finish(this.users > 0);
              onChange();
            }
            return baseUrl;
          }
        } else await response?.body?.cancel();
        await delay(readyPollMs, undefined, { signal });
      }
      throw runtimeError("localLlm.start", { detail: detail.trim() || String(child.exitCode ?? "timeout") });
    } catch (error) {
      this.failed = true;
      if (current === this && this.users === 0) terminateServer(this, true);
      throw error;
    }
  }
}

let current: ModelProcess | undefined;
let warmId: string | undefined;
let warmEpoch = 0;
let warmWait: AbortController | undefined;
let onChange = () => {};
let desktopBusy = () => false;
let pendingWarm: ReturnType<typeof setTimeout> | undefined;
let unload = new AbortController();

// One deferred selection. Never replace a resident cache or interrupt real work for speculation.
function warmWhenIdle(target: LocalLlmSpec, epoch: number) {
  const quiet = loadProbe(target);
  const check = () => {
    if (epoch !== warmEpoch || current) return;
    if (!quiet() || desktopBusy()) {
      pendingWarm = setTimeout(check, quietMs).unref();
      return;
    }
    void setWarmModel(target.id).catch(() => {});
  };
  pendingWarm = setTimeout(check, quietMs).unref();
}

/** Actual title/memory jobs may run on battery or a busy machine, but give the UI
 * a chance to settle first. Never delay a chat, dictation or an already loaded model. */
export async function waitForBackgroundLoad(id: string, signal: AbortSignal) {
  if (current?.model.id === id) return;
  const model = installedModels().find(item => item.id === id);
  if (!model) return;
  const quiet = loadProbe(model);
  const pending = AbortSignal.any([signal, unload.signal]);
  const deadline = performance.now() + quietMs;
  let interval = readyPollMs;
  do {
    await delay(interval, undefined, { signal: pending, ref: false });
    pending.throwIfAborted();
    if (current?.model.id === id || (quiet() && !desktopBusy())) return;
    interval = Math.min(interval * 2, deadline - performance.now());
  } while (interval > 0);
}

function scheduleIdle(server: ModelProcess) {
  clearTimeout(server.idle);
  server.idle = undefined;
  if (current === server && server.users === 0 && warmId !== server.model.id) {
    server.idle = setTimeout(() => {
      if (current !== server || server.users) return;
      terminateServer(server, false);
      // A temporary task used different weights. Restore the selected model only after the
      // temporary model's normal idle interval, not between consecutive background requests.
      if (warmId) void setWarmModel(warmId, "on-demand").catch(() => {});
    }, idleMs).unref();
  }
}

function terminateServer(server: ModelProcess, force: boolean) {
  if (server.users && !force) throw runtimeError("localLlm.busy");
  if (current === server) {
    current = undefined;
    onChange();
  }
  clearTimeout(server.idle);
  server.idle = undefined;
  server.controller.abort();
  server.child?.kill();
  server.dispatchEvent(new Event("idle"));
}

export function onLocalServerChange(callback: () => void, busy = () => false) {
  onChange = callback;
  desktopBusy = busy;
}
/** 当前进程启动中尚未就绪的模型短 id。 */
export function loadingModel() { return current && !current.isReady ? current.model.id : undefined; }
/** 当前进程已就绪可用的模型短 id。 */
export function runningModel() { return current?.isReady ? current.model.id : undefined; }

/** 手动停止或退出时取消预热且不自动重启。 */
export function stopLocalServer(force = false) {
  if (current?.users && !force) throw runtimeError("localLlm.busy");
  warmId = undefined;
  unload.abort();
  unload = new AbortController();
  clearTimeout(pendingWarm);
  warmEpoch++;
  warmWait?.abort();
  warmWait = undefined;
  if (current) terminateServer(current, force);
}

/**
 * 设置希望保持驻留的单个已安装本地模型短 id，传入空值释放先前预热模型。
 * 忙时不打断正在使用的请求也不抢切，等待空闲后再切换；取消或被新预热覆盖时静默返回。
 */
export async function setWarmModel(id?: string, mode: "eager" | "on-demand" = "eager"): Promise<void> {
  const epoch = ++warmEpoch;
  clearTimeout(pendingWarm);
  warmWait?.abort();
  warmWait = undefined;
  const target = id ? installedModels().find(m => m.id === id) : undefined;
  warmId = target?.id;

  if (!target) {
    if (current && current.users === 0) terminateServer(current, false);
    else if (current) scheduleIdle(current);
    return;
  }

  if (mode === "on-demand") {
    if (current) scheduleIdle(current);
    else warmWhenIdle(target, epoch);
    return;
  }

  if (current && current.users > 0 && current.model.id !== target.id) {
    const waiter = warmWait = new AbortController();
    try {
      while (current && current.users > 0 && current.model.id !== target.id) {
        if (epoch !== warmEpoch) return;
        await once(current, "idle", { signal: waiter.signal });
      }
    } catch {
      return;
    } finally {
      if (warmWait === waiter) warmWait = undefined;
    }
    if (epoch !== warmEpoch) return;
  }

  if (!installedModels().some(m => m.id === target.id)) {
    if (warmId === target.id) warmId = undefined;
    return;
  }

  if (current?.model.id !== target.id) {
    if (current) terminateServer(current, false);
    if (epoch !== warmEpoch) return;
    current = new ModelProcess(target);
    onChange();
  } else {
    clearTimeout(current.idle);
    current.idle = undefined;
  }

  const server = current;
  try {
    await server.ready;
  } catch (error) {
    if (epoch !== warmEpoch) return;
    throw error;
  }
}

/** Give proofreading a head start during recording, never overriding chat or a manual unload. */
export async function warmForDictation(modelId: string | null | undefined) {
  if (!current && warmId && modelId === `${LOCAL_LLM_PROVIDER_ID}/${warmId}`) await setWarmModel(warmId);
}

/** A single resident model; simultaneous requests share its startup and queue in llama.cpp. */
export async function withLocalServer<T>(id: string, signal: AbortSignal | undefined, run: (baseUrl: string, apiKey: string) => Promise<T>) {
  // Chat and background tasks can select different weights. Do not unload a model mid-request.
  while (current?.users && current.model.id !== id) await once(current, "idle", { signal });
  signal?.throwIfAborted();
  const model = installedModels().find(m => m.id === id);
  if (!model) throw runtimeError("localLlm.missing");
  if (current?.model.id !== id) {
    if (current) terminateServer(current, false);
    current = new ModelProcess(model);
    onChange();
  }
  const server = current;
  clearTimeout(server.idle);
  server.idle = undefined;
  server.users++;
  if (server.isReady) setProcessPriority(server.child?.pid, normalPriority);
  let loaded = false;
  let cancel: (() => void) | undefined;
  try {
    const baseUrl = await Promise.race([server.ready, new Promise<never>((_, reject) => {
      cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
    })]);
    signal?.throwIfAborted();
    if (current !== server) throw runtimeError("localLlm.start", { detail: "process exited" });
    loaded = true;
    return await run(baseUrl, server.key);
  } finally {
    if (cancel) signal?.removeEventListener("abort", cancel);
    if (--server.users === 0) {
      if (server.isReady && current === server) setProcessPriority(server.child?.pid, lowPriority);
      server.dispatchEvent(new Event("idle"));
      if (current === server) {
        // 驻留模型不因临时请求取消而中断预热；仅在启动失败或非驻留未就绪时回收。
        if (server.failed || (!loaded && warmId !== server.model.id && !server.isReady)) {
          terminateServer(server, false);
        } else {
          scheduleIdle(server);
        }
      }
    }
  }
}
