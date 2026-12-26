import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ensureEngine,
  LLAMA_SERVER_EXE_NAME,
  type EngineAssetSpec,
  type EngineVariant,
} from "../src/local-llm/engine";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string) {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function createMockEngineZip(files: Record<string, string>) {
  const workDir = await makeTempDir("qone-warm-zip-");
  const zipPath = path.join(workDir, "mock.zip");
  for (const [rel, content] of Object.entries(files)) {
    await writeFile(path.join(workDir, rel), content, "utf8");
  }
  await execFileAsync("tar", ["-a", "-cf", zipPath, "-C", workDir, ...Object.keys(files)], { windowsHide: true });
  const bytes = await readFile(zipPath);
  return { bytes, sha256: createHash("sha256").update(bytes).digest("hex") };
}

function makeAssets(bytes: Buffer, sha256: string): Record<EngineVariant, EngineAssetSpec> {
  const spec = (variant: EngineVariant): EngineAssetSpec => ({
    variant,
    tag: "test-warm",
    assetName: `mock-${variant}.zip`,
    url: `https://example.invalid/mock-${variant}.zip`,
    size: bytes.byteLength,
    sha256,
  });
  return { vulkan: spec("vulkan"), cpu: spec("cpu") };
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("ensureEngine allowDownload=false never touches network and invalidates lstat cache on tamper", async () => {
  const root = await makeTempDir("qone-warm-engine-");
  const signal = new AbortController().signal;
  let fetchCalls = 0;
  const zip = await createMockEngineZip({
    [LLAMA_SERVER_EXE_NAME]: "server-binary",
    "ggml-base.dll": "dll-binary",
  });
  const assets = makeAssets(zip.bytes, zip.sha256);
  const fetchImpl = (async () => {
    fetchCalls += 1;
    return new Response(new Uint8Array(zip.bytes), { status: 200 });
  }) as typeof fetch;

  // 未安装时禁止下载必须直接报错且零网络请求。
  await expect(ensureEngine(root, signal, () => {}, {
    platform: "win32", arch: "x64", hasVulkan: false, assets, fetchImpl, allowDownload: false,
  })).rejects.toThrow("未安装或校验失败");
  expect(fetchCalls).toBe(0);

  // 正常安装后，再次以 allowDownload=false 调用应命中缓存并复用。
  const exe = await ensureEngine(root, signal, () => {}, {
    platform: "win32", arch: "x64", hasVulkan: false, assets, fetchImpl,
  });
  expect(fetchCalls).toBe(1);
  expect(await ensureEngine(root, signal, () => {}, {
    platform: "win32", arch: "x64", hasVulkan: false, assets, fetchImpl, allowDownload: false,
  })).toBe(exe);
  expect(fetchCalls).toBe(1);

  // 删除 DLL 后缓存必须失效，且 allowDownload=false 时不能联网修复。
  await unlink(path.join(path.dirname(exe), "ggml-base.dll"));
  await expect(ensureEngine(root, signal, () => {}, {
    platform: "win32", arch: "x64", hasVulkan: false, assets, fetchImpl, allowDownload: false,
  })).rejects.toThrow("未安装或校验失败");
  expect(fetchCalls).toBe(1);
});

test("server warm residency, low-priority lifecycle, queuing, and cancellation", async () => {
  // 通过独立子进程运行 mock.module，避免污染同进程其它测试文件。
  const harness = `
    import { expect, mock, test } from "bun:test";
    import assert from "node:assert/strict";
    import { EventEmitter } from "node:events";
    import { PassThrough } from "node:stream";
    import os from "node:os";
    import path from "node:path";

    test("warm lifecycle harness", async () => {

    const installed = [
      { id: "qwen3.5-4b", name: "Qwen3.5 4B", ramGB: 16, context: 32768, file: "4b.gguf", bytes: 1, sha256: "a".repeat(64), repo: "r", revision: "v", descriptionZh: "", descriptionEn: "" },
      { id: "qwen3.5-2b", name: "Qwen3.5 2B", ramGB: 8, context: 16384, file: "2b.gguf", bytes: 1, sha256: "b".repeat(64), repo: "r", revision: "v", descriptionZh: "", descriptionEn: "" },
    ];
    let ensureCalls = [];
    let spawns = [];
    let priorityOps = [];
    let timers = [];
    const idleChecks = [];
    let quiet = true, busy = false;
    let nextPid = 1000;

    const origSetTimeout = globalThis.setTimeout;
    const origSetPriority = os.setPriority;
    const origFreemem = os.freemem;
    os.freemem = () => 4 * 1024 ** 3;
    os.setPriority = (pid, prio) => { priorityOps.push({ pid, prio }); };
    globalThis.setTimeout = ((fn, ms, ...args) => {
      const handle = origSetTimeout(fn, ms, ...args);
      if (ms === 5 * 60_000) timers.push({ ms, handle, fire: fn });
      if (ms === 60_000) idleChecks.push(() => { clearTimeout(handle); fn(); });
      return handle;
    });

    const root = process.cwd();
    const engineMod = path.resolve(root, "apps/agent-runtime/src/local-llm/engine.ts");
    const weightsMod = path.resolve(root, "apps/agent-runtime/src/local-llm/weights.ts");
    const serverMod = path.resolve(root, "apps/agent-runtime/src/local-llm/server.ts");

    // Never open a real Windows process handle for the synthetic PIDs in this harness.
    mock.module(path.resolve(root, "apps/agent-runtime/src/local-llm/load-policy.ts"), () => ({
      quietMs: 60_000, loadProbe: () => () => quiet,
      loadingPriority: pid => ({
        update: idle => os.setPriority(pid, idle ? os.constants.priority.PRIORITY_BELOW_NORMAL : os.constants.priority.PRIORITY_LOW),
        finish: active => os.setPriority(pid, active ? os.constants.priority.PRIORITY_NORMAL : os.constants.priority.PRIORITY_BELOW_NORMAL),
        close() {},
      }),
    }));
    let engineVariant = "vulkan";
    mock.module(engineMod, () => ({
      selectEngineVariant: () => engineVariant,
      ensureEngine: async (_root, signal, _progress, opts) => {
        ensureCalls.push(opts);
        signal.throwIfAborted();
        return "C:\\\\fake\\\\llama-server.exe";
      },
    }));
    mock.module(weightsMod, () => ({
      localRoot: () => "C:\\\\fake-root",
      weightPath: (m) => "C:\\\\fake-root\\\\models\\\\" + m.file,
      installedModels: () => installed,
      downloadModel: () => assert.fail("no downloads expected"),
    }));
    mock.module("node:child_process", () => ({
      spawn: (exe, args, opts) => {
        const pid = nextPid++;
        const proc = new EventEmitter();
        proc.pid = pid;
        proc.exitCode = null;
        proc.signalCode = null;
        proc.stderr = new PassThrough();
        proc.killed = false;
        const alias = args[args.indexOf("--alias") + 1];
        const port = Number(args[args.indexOf("--port") + 1]);
        proc.kill = () => {
          if (proc.killed) return true;
          proc.killed = true;
          proc.exitCode = 0;
          proc.emit("close", 0, null);
          return true;
        };
        const record = { exe, args, opts, pid, alias, port, proc, ready: false };
        spawns.push(record);
        return proc;
      },
    }));

    const origFetch = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const hit = spawns.find(s => u.startsWith(\`http://127.0.0.1:\${s.port}/v1/models\`));
      if (!hit) return origFetch(url, init);
      if (!hit.ready) return new Response("loading", { status: 503 });
      assert.equal(init.headers.Authorization, \`Bearer \${hit.opts.env.LLAMA_API_KEY}\`);
      return Response.json({ data: [{ id: hit.alias }] });
    };

    const server = await import(serverMod);
    const states = [];
    server.onLocalServerChange(() => states.push({ loading: server.loadingModel(), running: server.runningModel() }), () => busy);
    const waitTick = (ms = 20) => new Promise(r => origSetTimeout(r, ms));
    const waitUntil = async (fn, label) => {
      const end = Date.now() + 2000;
      while (!fn()) {
        if (Date.now() > end) throw new Error("timeout: " + label);
        await waitTick(10);
      }
    };

    // 1. 预热启动：低负载参数、禁止下载、隐藏窗口、低优先级、区分 loading/running。
    const warm1 = server.setWarmModel("qwen3.5-4b");
    await waitUntil(() => spawns.length === 1, "spawn warm 4b");
    const s1 = spawns[0];
    assert.equal(ensureCalls[0]?.allowDownload, false);
    assert.equal(s1.opts.windowsHide, true);
    assert.ok(s1.args.includes("--poll") && s1.args[s1.args.indexOf("--poll") + 1] === "0");
    assert.ok(s1.args.includes("--threads-http") && s1.args[s1.args.indexOf("--threads-http") + 1] === "2");
    assert.ok(s1.args.includes("--threads"));
    assert.ok(s1.args.includes("--threads-batch"));
    assert.ok(!s1.args.includes("--no-warmup"));
    assert.ok(s1.args.includes("--offline"));
    assert.equal(s1.args[s1.args.indexOf("--load-mode") + 1], "dio");
    assert.ok(!s1.args.includes("--no-cache-prompt"));
    assert.equal(s1.args[s1.args.indexOf("--cache-ram") + 1], "512");
    assert.equal(s1.args[s1.args.indexOf("--parallel") + 1], "1");
    assert.equal(s1.args[s1.args.indexOf("--ctx-size") + 1], String(installed[0].context));
    assert.equal(s1.opts.env.OPENAI_API_KEY, undefined);
    assert.equal(priorityOps.at(-1)?.pid, s1.pid);
    assert.equal(priorityOps.at(-1)?.prio, os.constants.priority.PRIORITY_BELOW_NORMAL);
    assert.equal(server.loadingModel(), "qwen3.5-4b");
    assert.equal(server.runningModel(), undefined);

    // 2. 预热中前台请求复用同一启动 promise，并在就绪后提权到 Normal、结束后降回 BelowNormal。
    const timersBeforeWarmReq = timers.length;
    const req1 = server.withLocalServer("qwen3.5-4b", undefined, async (url) => {
      assert.equal(server.loadingModel(), undefined);
      assert.equal(server.runningModel(), "qwen3.5-4b");
      assert.equal(priorityOps.at(-1)?.prio, os.constants.priority.PRIORITY_NORMAL);
      return url;
    });
    assert.equal(spawns.length, 1);
    s1.ready = true;
    await Promise.all([warm1, req1]);
    assert.equal(spawns.length, 1);
    assert.equal(server.runningModel(), "qwen3.5-4b");
    assert.equal(server.loadingModel(), undefined);
    assert.equal(priorityOps.at(-1)?.prio, os.constants.priority.PRIORITY_BELOW_NORMAL);
    // 驻留模型空闲时不挂 5 分钟自动卸载定时器。
    assert.equal(timers.length, timersBeforeWarmReq);

    // 3. kill() returns before Windows releases a model. No replacement until the old child closes.
    engineVariant = "cpu";
    s1.proc.kill = () => { s1.proc.killed = true; return true; };
    const warm2 = server.setWarmModel("qwen3.5-2b");
    await waitTick();
    assert.equal(s1.proc.killed, true);
    assert.equal(spawns.length, 1);
    os.freemem = () => 64 * 1024 ** 3;
    s1.proc.emit("close", 0, null);
    await waitUntil(() => spawns.length === 2, "spawn warm 2b");
    const s2 = spawns[1];
    assert.equal(s2.args[s2.args.indexOf("--load-mode") + 1], "auto");
    assert.equal(s2.args[s2.args.indexOf("--cache-ram") + 1], "8192");
    os.freemem = origFreemem;
    const warm2Cancel = server.setWarmModel(undefined);
    await Promise.all([warm2, warm2Cancel]);
    assert.equal(s2.proc.killed, true);
    assert.equal(server.loadingModel(), undefined);
    assert.equal(server.runningModel(), undefined);

    // 4. 临时请求在启动中取消：驻留模型保留预热；非驻留模型立即回收。
    const warm4bAgain = server.setWarmModel("qwen3.5-4b");
    await waitUntil(() => spawns.length === 3, "spawn warm 4b again");
    const s3 = spawns[2];
    const ac1 = new AbortController();
    const cancelWarmReq = server.withLocalServer("qwen3.5-4b", ac1.signal, async () => "never");
    ac1.abort(new Error("req cancel"));
    await assert.rejects(() => cancelWarmReq);
    assert.equal(s3.proc.killed, false);
    s3.ready = true;
    await warm4bAgain;
    assert.equal(server.runningModel(), "qwen3.5-4b");

    // 未安装模型清空并释放旧空闲预热，不下载不报错。
    await server.setWarmModel("qwen3-8b");
    assert.equal(s3.proc.killed, true);
    assert.equal(server.runningModel(), undefined);

    // 非驻留模型启动中取消请求应回收进程。
    const ac2 = new AbortController();
    const cancelTempReq = server.withLocalServer("qwen3.5-4b", ac2.signal, async () => "never");
    await waitUntil(() => spawns.length === 4, "spawn temp 4b");
    const s4 = spawns[3];
    ac2.abort(new Error("temp cancel"));
    await assert.rejects(() => cancelTempReq);
    assert.equal(s4.proc.killed, true);
    assert.equal(server.loadingModel(), undefined);

    // 5. 忙时不打断、不抢切；结束后才切换。
    let releaseBusy;
    const busyGate = new Promise(r => { releaseBusy = r; });
    const busyReq = server.withLocalServer("qwen3.5-2b", undefined, async () => {
      await busyGate;
      return "2b-done";
    });
    await waitUntil(() => spawns.length === 5, "spawn busy 2b");
    const s5 = spawns[4];
    s5.ready = true;
    await waitUntil(() => server.runningModel() === "qwen3.5-2b", "2b ready");
    // 忙时手动 stopLocalServer() 不带 force 应抛 busy 且不杀进程。
    assert.throws(() => server.stopLocalServer(false));
    assert.equal(s5.proc.killed, false);

    // 忙时设置预热 4b：不能打断 2b。
    const queuedWarm = server.setWarmModel("qwen3.5-4b");
    await waitTick(30);
    assert.equal(s5.proc.killed, false);
    assert.equal(spawns.length, 5);
    // 忙时取消等待中的 setWarmModel：2b 依然不受影响，结束后不会切去 4b。
    await server.setWarmModel(undefined);
    await queuedWarm;
    assert.equal(s5.proc.killed, false);
    assert.equal(spawns.length, 5);

    // 重新发起忙时预热 4b，然后放行 2b，此时才应切到 4b。
    const queuedWarm2 = server.setWarmModel("qwen3.5-4b");
    await waitTick(20);
    assert.equal(spawns.length, 5);
    releaseBusy();
    assert.equal(await busyReq, "2b-done");
    await waitUntil(() => spawns.length === 6, "spawn queued warm 4b");
    assert.equal(s5.proc.killed, true);
    const s6 = spawns[5];
    s6.ready = true;
    await queuedWarm2;
    assert.equal(server.runningModel(), "qwen3.5-4b");

    // 6. 手动 stopLocalServer() 在空闲和预热中均可取消预热且不自动重启。
    server.stopLocalServer(false);
    assert.equal(s6.proc.killed, true);
    assert.equal(server.runningModel(), undefined);
    await waitTick(30);
    assert.equal(spawns.length, 6);

    const warmCancelByStop = server.setWarmModel("qwen3.5-4b");
    await waitUntil(() => spawns.length === 7, "spawn warm 7");
    const s7 = spawns[6];
    server.stopLocalServer(false);
    await warmCancelByStop;
    assert.equal(s7.proc.killed, true);
    assert.equal(spawns.length, 7);

    // 非驻留用完挂 5 分钟定时器；异常 close 不自动重启且清空状态。
    const timersBeforeNonWarm = timers.length;
    const reqNonWarm = server.withLocalServer("qwen3.5-2b", undefined, async () => "ok");
    await waitUntil(() => spawns.length === 8, "spawn non-warm 2b");
    spawns[7].ready = true;
    assert.equal(await reqNonWarm, "ok");
    assert.equal(timers.length, timersBeforeNonWarm + 1);
    spawns[7].proc.kill();
    await waitTick(30);
    assert.equal(server.runningModel(), undefined);
    assert.equal(server.loadingModel(), undefined);
    assert.equal(spawns.length, 8);

    // 7. 强制停止唤醒跨模型排队与挂起的预热。
    let releaseBusy2;
    const busyGate2 = new Promise(r => { releaseBusy2 = r; });
    const reqForce = server.withLocalServer("qwen3.5-2b", undefined, async () => { await busyGate2; });
    await waitUntil(() => spawns.length === 9, "spawn force 2b");
    spawns[8].ready = true;
    await waitUntil(() => server.runningModel() === "qwen3.5-2b", "force 2b ready");
    const warmForce = server.setWarmModel("qwen3.5-4b");
    server.stopLocalServer(true);
    await warmForce;
    releaseBusy2();
    await reqForce.catch(() => {});
    assert.equal(spawns[8].proc.killed, true);
    assert.equal(spawns.length, 9);

    // A temporary background request keeps its cache until idle, then restores the chosen model.
    const preferred = server.setWarmModel("qwen3.5-4b");
    await waitUntil(() => spawns.length === 10, "preferred");
    spawns[9].ready = true;
    await preferred;
    const temporary = server.withLocalServer("qwen3.5-2b", undefined, async () => "temporary");
    await waitUntil(() => spawns.length === 11, "temporary");
    spawns[10].ready = true;
    await temporary;
    assert.equal(server.runningModel(), "qwen3.5-2b");
    timers.at(-1).fire();
    const checksBeforeIdle = ensureCalls.length;
    quiet = false;
    idleChecks.at(-1)();
    assert.equal(ensureCalls.length, checksBeforeIdle, "input or pressure defers restoration before hashing the engine");
    quiet = true;
    busy = true;
    idleChecks.at(-1)();
    assert.equal(ensureCalls.length, checksBeforeIdle, "active session defers restoration");
    busy = false;
    idleChecks.at(-1)();
    await waitUntil(() => spawns.length === 12, "restored");
    assert.equal(server.loadingModel(), "qwen3.5-4b");
    quiet = false;
    await waitUntil(() => priorityOps.at(-1)?.prio === os.constants.priority.PRIORITY_LOW, "input during load reduces priority again");
    quiet = true;
    const pendingBackground = server.waitForBackgroundLoad("qwen3.5-2b", new AbortController().signal);
    server.stopLocalServer();
    await assert.rejects(pendingBackground, { name: "AbortError" });
    assert.ok(states.some(s => s.loading === "qwen3.5-4b" && s.running === undefined));
    assert.ok(states.some(s => s.loading === undefined && s.running === "qwen3.5-4b"));
    // Restoring a pinned background model must not hash the engine or spawn a process at boot.
    mock.module(path.resolve(root, "apps/agent-runtime/src/local-llm/provider.ts"), () => ({ localModelConfig: () => ({}) }));
    const { LocalLlmService } = await import(path.resolve(root, "apps/agent-runtime/src/local-llm/service.ts"));
    const pinned = "qone.local/qwen3.5-4b";
    const service = new LocalLlmService(() => {}, async () => {}, () => pinned);
    const checks = ensureCalls.length;
    await service.start();
    await service.handle({ type: "localLlm.manage", action: "status", requestId: "inspect" });
    assert.equal(ensureCalls.length, checks, "startup must not load the background model");
    assert.equal(server.loadingModel(), undefined);
    assert.equal(spawns.length, 12);
    if (process.platform === "win32" && process.arch === "x64") {
      const select = (modelId, restore) => service.handle({ type: "localLlm.manage", action: "select", requestId: "select", modelId, restore });
      await select("qwen3.5-2b", true);
      const staleCheck = idleChecks.at(-1);
      await select("qwen3.5-4b", true);
      staleCheck();
      const beforeDictation = idleChecks.at(-1);
      assert.equal(ensureCalls.length, checks, "late reconnect only restores the selected model");
      const idleBefore = timers.length;
      await server.warmForDictation("qone.local/qwen3.5-2b");
      assert.equal(ensureCalls.length, checks);
      const warm = server.warmForDictation(pinned);
      const request = server.withLocalServer("qwen3.5-4b", undefined, async () => "ready");
      await waitUntil(() => spawns.length === 13, "first demand");
      beforeDictation();
      await server.waitForBackgroundLoad("qwen3.5-4b", new AbortController().signal);
      spawns[12].ready = true;
      assert.equal(await request, "ready");
      await warm;
      assert.equal(ensureCalls.length, checks + 1);
      assert.equal(timers.length, idleBefore, "the selected model stays resident");
      await service.handle({ type: "localLlm.manage", action: "unload", requestId: "release" });
      await server.warmForDictation(pinned);
      await select("qwen3.5-4b", true);
      await server.warmForDictation(pinned);
      assert.equal(ensureCalls.length, checks + 1, "manual unload prevents speculative reload");
      service.dispose();
      const fresh = new LocalLlmService(() => {}, async () => {}, () => pinned);
      fresh.start();
      await fresh.handle({ type: "localLlm.manage", action: "select", requestId: "choose", modelId: "qwen3.5-4b", restore: false });
      await waitUntil(() => spawns.length === 14, "choosing a deferred model starts it");
      fresh.dispose();
      const restored = new LocalLlmService(() => {}, async () => {}, () => pinned);
      restored.start();
      const cancelled = idleChecks.at(-1);
      await restored.handle({ type: "localLlm.manage", action: "unload", requestId: "stop" });
      cancelled();
      assert.equal(spawns.length, 14);
      assert.equal(server.loadingModel(), undefined, "an already queued callback cannot undo manual unload");
      restored.dispose();
      const memory = new LocalLlmService(() => {}, async () => {}, () => pinned);
      memory.start();
      memory.refreshWarmModel("cloud/other");
      assert.equal(server.loadingModel(), undefined, "unrelated settings must not promote a deferred model");
      quiet = false;
      const pendingTitle = server.waitForBackgroundLoad("qwen3.5-4b", new AbortController().signal);
      memory.refreshWarmModel(pinned);
      await waitUntil(() => spawns.length === 15, "explicit memory selection bypasses idle wait");
      await pendingTitle;
      assert.equal(spawns.length, 15, "a deferred title reuses the selected model");
      memory.dispose();
    }
    service.dispose();
    os.setPriority = origSetPriority;
    globalThis.setTimeout = origSetTimeout;
    globalThis.fetch = origFetch;
    console.log("WARM_TEST_OK");
    expect(server.runningModel()).toBeUndefined();
    });
  `;

  const dir = await makeTempDir("qone-warm-harness-");
  const testFile = path.join(dir, "harness.test.ts");
  await writeFile(testFile, harness, "utf8");
  const proc = Bun.spawn([process.execPath, "test", testFile], {
    cwd: path.resolve(import.meta.dir, "../../.."),
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  expect({ code, stdout, stderr }).toMatchObject({ code: 0 });
  expect(stdout).toContain("WARM_TEST_OK");
});
