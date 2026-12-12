import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import path from "node:path";
import { StdioClientTransport, type StdioServerParameters } from "@modelcontextprotocol/client/stdio";

/** 宿主未完成 close() 即退出时，需要同步按树清理的 Windows MCP 子进程 PID。 */
const liveWindowsPids = new Set<number>();
let windowsExitHookInstalled = false;

function taskkillPath(): string {
  return path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe");
}

function installWindowsExitHook(): void {
  if (windowsExitHookInstalled) return;
  windowsExitHookInstalled = true;
  process.once("exit", () => {
    if (liveWindowsPids.size === 0) return;
    const pidArgs = [...liveWindowsPids].flatMap((pid) => ["/PID", String(pid)]);
    liveWindowsPids.clear();
    // 宿主异常退出时 libuv Job 仅保证结束直接子进程，包装层下的孙进程会逃逸，退出前同步按树清理。
    try {
      spawnSync(taskkillPath(), ["/F", "/T", ...pidArgs], { stdio: "ignore", timeout: 2_000, windowsHide: true });
    } catch {}
  });
}

function destroyResidualPipes(child: ChildProcess | undefined, stderrStream: unknown): void {
  for (const stream of [child?.stdin, child?.stdout, child?.stderr, stderrStream]) {
    if (stream && typeof (stream as { destroy?: unknown }).destroy === "function") {
      try {
        (stream as { destroy: () => void }).destroy();
      } catch {}
    }
  }
}

/**
 * The SDK's `close()` signals only the direct child. On Windows a stdio MCP
 * server is typically reached through `npx.cmd` → `node` → real server, so
 * killing the shim leaves the actual server and anything it spawned running.
 * `taskkill /T` walks the whole tree before the SDK's own teardown runs.
 *
 * ponytail: POSIX has no equivalent walk here; the SDK's plain SIGTERM stays
 * in place and a detached process group would need SDK changes. Add only if a
 * POSIX server is observed leaking children.
 */
export class TreeKillingStdioTransport extends StdioClientTransport {
  private closing?: Promise<void>;
  /** Last stderr output; a packaged GUI app has no console, so this is the only trace of why a server exited. */
  stderrTail = "";
  constructor(server: StdioServerParameters) {
    super({ ...server, stderr: "pipe" });
    this.stderr?.on("data", (chunk: Buffer) => {
      process.stderr.write(chunk);
      this.stderrTail = (this.stderrTail + chunk.toString()).slice(-2000);
    });
  }

  private childProcess(): ChildProcess | undefined {
    return (this as unknown as { _process?: ChildProcess })._process;
  }

  override async start(): Promise<void> {
    await super.start();
    const child = this.childProcess();
    const pid = child?.pid ?? this.pid;
    if (process.platform === "win32" && pid && (!child || (child.exitCode === null && child.signalCode === null))) {
      installWindowsExitHook();
      liveWindowsPids.add(pid);
      // 必须在子进程 exit 时立即移除：Windows 会复用已退出 PID，且 taskkill /T 无法追溯已退出进程的子树。
      child?.once("exit", () => liveWindowsPids.delete(pid));
    }
  }

  override close(): Promise<void> {
    return this.closing ??= this.closeTree();
  }

  private async closeTree(): Promise<void> {
    const child = this.childProcess();
    const pid = child?.pid ?? this.pid;
    try {
      if (pid && process.platform === "win32") {
        await killWindowsTree(pid);
      }
      await super.close();
    } finally {
      if (pid) liveWindowsPids.delete(pid);
      // 逃逸的孙进程可能继续持有继承的 stdio 管道，关闭结束后主动销毁流引用避免句柄滞留。
      destroyResidualPipes(child, this.stderr);
    }
  }
}

function killWindowsTree(pid: number): Promise<void> {
  return new Promise((resolve) => {
    const taskkill = taskkillPath();
    let killer;
    try {
      killer = spawn(taskkill, ["/F", "/T", "/PID", String(pid)], { stdio: "ignore", windowsHide: true });
    } catch {
      return resolve();
    }
    // A failed taskkill must never block the transport teardown.
    const timer = setTimeout(() => { killer.kill(); resolve(); }, 5_000);
    const finish = () => { clearTimeout(timer); resolve(); };
    killer.once("error", finish);
    killer.once("close", finish);
  });
}