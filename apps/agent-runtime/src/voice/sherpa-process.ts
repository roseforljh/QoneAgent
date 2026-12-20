import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { copyFile, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { voiceTranscriptionTimeoutMs } from "@qone/protocol";

const worker = fileURLToPath(new URL("./sherpa-worker.cjs", import.meta.url));
export const SHERPA_IDLE_MS = 3 * 60_000;
let resident: ReturnType<typeof launch> | undefined;
let idleTimer: ReturnType<typeof setTimeout> | undefined;
let inFlight = 0;
let generation = 0;
let queue = Promise.resolve();

function clearIdle() {
  if (!idleTimer) return;
  clearTimeout(idleTimer);
  idleTimer = undefined;
}

function scheduleIdle(idleMs: number) {
  clearIdle();
  if (inFlight > 0 || !resident || resident.child.killed || idleMs <= 0) return;
  idleTimer = setTimeout(() => {
    idleTimer = undefined;
    if (inFlight === 0) stopSherpaProcess();
  }, idleMs);
  idleTimer.unref?.();
}

export function stopSherpaProcess() {
  clearIdle();
  generation++;
  resident?.child.kill();
  resident = undefined;
}

function launch(signature: string, addon: string, exeDir: string, env: NodeJS.ProcessEnv) {
  const child = spawn(process.execPath, [worker, addon], {
    // The runtime strips this flag globally. Its own executable is Electron, not node.exe.
    cwd: exeDir, env: { ...env, ELECTRON_RUN_AS_NODE: "1" }, windowsHide: true, stdio: ["pipe", "ignore", "pipe"],
  });
  const lines = createInterface({ input: child.stderr });
  const replies = lines[Symbol.asyncIterator]();
  const stop = () => child.kill();
  process.once("exit", stop);
  child.once("error", stop);
  child.stdin.on("error", stop);
  child.once("close", () => {
    if (resident?.child === child) {
      clearIdle();
      resident = undefined;
    }
    process.off("exit", stop);
    void rm(addon, { force: true, maxRetries: 3 }).catch(() => {});
  });
  async function request(line: string, timeout: number, signal?: AbortSignal) {
    signal?.throwIfAborted();
    signal?.addEventListener("abort", stop, { once: true });
    const timer = setTimeout(stop, timeout);
    try {
      child.stdin.write(line + "\n");
      let diagnostics = "";
      for (;;) {
        const { value, done } = await replies.next();
        if (done) throw new Error("本地语音识别进程已退出");
        if (value.startsWith("qone-asr:")) return { json: value.slice("qone-asr:".length), diagnostics };
        if (/qwen3-asr|Result is truncated/.test(value)) diagnostics += value + "\n";
      }
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }
  return { child, signature, request };
}

/** Serialize whole recordings, not just chunks. A dictation arriving during warmup joins that load. */
export function runSherpaProcess(exeDir: string, env: NodeJS.ProcessEnv, version: string, modelConfig: object,
  chunks: Buffer[], signal?: AbortSignal, idleMs = SHERPA_IDLE_MS) {
  const epoch = generation;
  const config = JSON.stringify({ version, modelConfig });
  const signature = exeDir + config;
  inFlight++;
  clearIdle();
  const task = queue.then(async () => {
    try {
      signal?.throwIfAborted();
      if (epoch !== generation) throw new Error("语音配置已更改");
      if (resident?.signature !== signature || resident.child.killed) {
        resident?.child.kill();
        // Windows searches System32 before PATH. Place the small N-API bridge beside the selected
        // engine's DLLs, or Windows can bind it to the OS's older ONNX Runtime (also breaks CUDA).
        const source = createRequire(import.meta.url).resolve("sherpa-onnx-win-x64/sherpa-onnx.node");
        const addon = path.resolve(exeDir, "../lib", `qone-${randomUUID()}.node`);
        await copyFile(source, addon);
        try {
          signal?.throwIfAborted();
          if (epoch !== generation) throw new Error("语音配置已更改");
          resident = launch(signature, addon, exeDir, env);
        } catch (error) {
          await rm(addon, { force: true });
          throw error;
        }
        const { json } = await resident.request(config, 30_000, signal);
        if (!JSON.parse(json).ready) throw new Error("本地语音识别进程未就绪");
      }
      const results = [];
      for (const chunk of chunks) {
        results.push(await resident.request(chunk.toString("base64"), voiceTranscriptionTimeoutMs(chunk.length), signal));
      }
      return { stdout: results.map(r => r.json).join("\n"), stderr: results.map(r => r.diagnostics).join("\n") };
    } finally {
      inFlight--;
      if (inFlight === 0 && resident && !resident.child.killed) scheduleIdle(idleMs);
    }
  });
  queue = task.then(() => {}, () => { if (epoch === generation && !signal?.aborted) resident?.child.kill(); });
  return task;
}
