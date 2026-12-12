import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import path from "node:path";
import { TreeKillingStdioTransport } from "../src/stdio-transport";

const transportModuleUrl = Bun.pathToFileURL(path.join(import.meta.dir, "../src/stdio-transport.ts")).href;

function isAlive(pid: number): boolean {
  if (process.platform === "win32") {
    const probe = spawnSync("tasklist", ["/FI", `PID eq ${pid}`, "/NH"], { encoding: "utf8", windowsHide: true });
    const out = probe.stdout ?? "";
    return out.includes(String(pid)) && !out.toLowerCase().includes("no tasks");
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function forceKill(pid: number | undefined): void {
  if (!pid || !isAlive(pid)) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
  } else {
    try { process.kill(pid, "SIGKILL"); } catch {}
  }
}

async function waitGone(pid: number, timeoutMs = 10_000): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
}

test.if(process.platform === "win32")(
  "kills the stdio server tree on Windows when the host exits without calling close()",
  async () => {
    // 模拟 MCP server 派生脱离 libuv Job 的孙进程，输出双方 PID 后保持存活。
    const serverScript = `
      import { spawn } from "node:child_process";
      const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
        stdio: "ignore",
        detached: true,
        windowsHide: true,
      });
      helper.unref();
      console.error("PIDS " + process.pid + " " + helper.pid);
      setInterval(() => {}, 1000);
    `;
    // 模拟宿主收到孙进程就绪后不调用 close() 直接 process.exit(0)。
    const hostScript = `
      import { TreeKillingStdioTransport } from ${JSON.stringify(transportModuleUrl)};
      const transport = new TreeKillingStdioTransport({
        command: process.execPath,
        args: ["-e", ${JSON.stringify(serverScript)}],
      });
      transport.stderr?.on("data", (chunk) => {
        const match = /PIDS (\\d+) (\\d+)/.exec(chunk.toString());
        if (!match) return;
        process.stdout.write(match[0] + "\\n");
        process.exit(0);
      });
      await transport.start();
    `;

    let serverPid: number | undefined;
    let helperPid: number | undefined;
    try {
      const host = spawnSync(process.execPath, ["-e", hostScript], {
        encoding: "utf8",
        timeout: 15_000,
        windowsHide: true,
      });
      expect(host.status).toBe(0);
      const match = /PIDS (\d+) (\d+)/.exec(host.stdout ?? "");
      expect(match).not.toBeNull();
      serverPid = Number(match![1]);
      helperPid = Number(match![2]);
      expect(serverPid).toBeGreaterThan(0);
      expect(helperPid).toBeGreaterThan(0);

      expect(await waitGone(serverPid)).toBe(true);
      expect(await waitGone(helperPid)).toBe(true);
    } finally {
      forceKill(helperPid);
      forceKill(serverPid);
    }
  },
  25_000,
);

test("close() finishes within the deadline and destroys residual pipes when an escaped helper holds stdio open", async () => {
  // 模拟包装器将 stdout/stderr 交给脱离进程树的 helper 后自身立即退出。
  const launcherScript = `
    import { spawn } from "node:child_process";
    const helper = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000);"], {
      stdio: ["ignore", "inherit", "inherit"],
      detached: true,
      windowsHide: true,
    });
    helper.unref();
    console.error("HELPER " + helper.pid);
    process.exit(0);
  `;

  const transport = new TreeKillingStdioTransport({
    command: process.execPath,
    args: ["-e", launcherScript],
  });

  let helperPid: number | undefined;
  try {
    const helperReady = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for helper pid")), 10_000);
      transport.stderr?.on("data", (chunk: Buffer) => {
        const match = /HELPER (\d+)/.exec(chunk.toString());
        if (!match) return;
        clearTimeout(timer);
        resolve(Number(match[1]));
      });
    });

    await transport.start();
    helperPid = await helperReady;
    // 等待 launcher 自身退出，使逃逸 helper 独自持有继承的管道句柄。
    await new Promise((resolve) => setTimeout(resolve, 200));

    const startedAt = Date.now();
    await transport.close();
    const elapsedMs = Date.now() - startedAt;

    expect(elapsedMs).toBeLessThan(8_000);
    expect((transport.stderr as { destroyed?: boolean } | null)?.destroyed).toBe(true);
  } finally {
    forceKill(helperPid);
  }
}, 20_000);
