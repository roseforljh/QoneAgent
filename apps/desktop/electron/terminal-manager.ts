import type { AppWindow } from "./app-window";
import * as pty from "node-pty";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { app } from "electron";
import { killProcessTree } from "./process-tree";
import { resolveWindowsShell } from "./system-path";
import type { AdministratorTerminalHost, TerminalProcess } from "./administrator-terminal-host";

const TERMINAL_BATCH_MS = 8;
const TERMINAL_BATCH_MAX_CHARS = 64 * 1024;

interface TerminalSession {
  process: TerminalProcess;
  terminalId: string;
  chunks: string[];
  bufferedChars: number;
  timer?: ReturnType<typeof setTimeout>;
  cooling: boolean;
}

export class TerminalManager {
  private sessions = new Map<string, TerminalSession>();
  private getMainWindow: () => AppWindow | null;
  administratorHost: AdministratorTerminalHost | null = null;

  constructor(getMainWindow: () => AppWindow | null, private spawnPty: typeof pty.spawn = pty.spawn) {
    this.getMainWindow = getMainWindow;
  }

  public spawn(
    terminalId: string,
    shell = "powershell.exe",
    cwd?: string,
    cols = 120,
    rows = 30,
    shellArgs: string[] = [],
  ): void {
    this.kill(terminalId);

    const env = { ...process.env, TERM: "xterm-256color" } as Record<string, string>;
    const resolvedShell = process.platform === "win32" ? resolveWindowsShell(shell, env) : shell;
    if (["pwsh", "pwsh.exe"].includes(path.basename(resolvedShell).toLowerCase())) {
      // Prefer our source-patched module without changing the user's installation,
      // startup command, history, prediction or key bindings.
      const binaries = app.isPackaged ? path.join(process.resourcesPath, "binaries") : path.resolve(__dirname, "../binaries");
      const modules = path.join(binaries, "powershell");
      const activeFile = path.join(modules, "active.txt");
      if (existsSync(activeFile)) {
        const recipe = readFileSync(activeFile, "utf8").trim();
        env.PSModulePath = [path.join(modules, recipe), env.PSModulePath].filter(Boolean).join(path.delimiter);
      }
    }
    // A pseudo console, never plain pipes: a shell on pipes runs
    // non-interactively, so it neither echoes input nor ends lines with CRLF.
    const options = { cols, rows, cwd: cwd || process.cwd(), env };
    const child = this.administratorHost
      ? this.administratorHost.spawnPty(resolvedShell, shellArgs, options)
      // Bundled ConPTY keeps xterm reflow and the console-list helper in sync.
      : this.spawnPty(resolvedShell, shellArgs, { ...options, name: "xterm-256color", useConptyDll: true });

    const session: TerminalSession = { process: child, terminalId, chunks: [], bufferedChars: 0, cooling: false };
    this.sessions.set(terminalId, session);

    const emit = (channel: string, payload: unknown) => {
      const window = this.getMainWindow();
      if (window && !window.isDestroyed()) {
        window.webContents.send(channel, payload);
      }
    };
    // The same id can be reopened before the old process finishes dying. Only
    // the session that still owns this id may delete it or report its exit;
    // otherwise a late close would drop the new terminal and close its UI.
    const owns = () => this.sessions.get(terminalId) === session;

    const flush = (fromTimer = false) => {
      if (session.timer) { clearTimeout(session.timer); session.timer = undefined; }
      if (!owns()) {
        session.chunks.length = 0;
        session.bufferedChars = 0;
        session.cooling = false;
        return;
      }
      if (session.chunks.length > 0) {
        const data = session.chunks.length === 1 ? session.chunks[0]! : session.chunks.join("");
        session.chunks.length = 0;
        session.bufferedChars = 0;
        emit("terminal:data", { terminalId, data });
      }
      if (fromTimer) session.cooling = false;
    };

    // 首包零延迟直发保证按键回显跟手；8ms 冷却期内突发高频输出合并成单次 IPC，避免终端洪峰卡死渲染进程。
    child.onData((data) => {
      if (!owns() || !data) return;
      if (!session.cooling) {
        session.cooling = true;
        emit("terminal:data", { terminalId, data });
        session.timer = setTimeout(() => flush(true), TERMINAL_BATCH_MS);
        session.timer.unref?.();
        return;
      }
      session.chunks.push(data);
      session.bufferedChars += data.length;
      if (session.bufferedChars >= TERMINAL_BATCH_MAX_CHARS) {
        flush(false);
        session.timer = setTimeout(() => flush(true), TERMINAL_BATCH_MS);
        session.timer.unref?.();
      } else if (!session.timer) {
        session.timer = setTimeout(() => flush(true), TERMINAL_BATCH_MS);
        session.timer.unref?.();
      }
    });
    child.onExit(() => {
      if (!owns()) return;
      flush(true);
      this.sessions.delete(terminalId);
      emit("terminal:exit", { terminalId });
    });
  }

  public write(terminalId: string, data: string): void {
    this.sessions.get(terminalId)?.process.write(data);
  }

  public resize(terminalId: string, cols: number, rows: number): void {
    const session = this.sessions.get(terminalId);
    if (!session || !(cols > 0) || !(rows > 0)) return;
    try {
      session.process.resize(cols, rows);
    } catch {
      // The shell exited between the renderer's fit and this resize.
    }
  }

  public clear(terminalId: string): void {
    this.sessions.get(terminalId)?.process.clear();
  }

  public kill(terminalId: string): Promise<void> {
    const session = this.sessions.get(terminalId);
    if (!session) return Promise.resolve();
    if (session.timer) { clearTimeout(session.timer); session.timer = undefined; }
    session.chunks.length = 0;
    session.bufferedChars = 0;
    this.sessions.delete(terminalId);
    // A shell's children (builds, REPLs) outlive a plain kill on Windows.
    return killProcessTree(session.process);
  }

  public killAll(): void {
    for (const id of this.sessions.keys()) {
      this.kill(id);
    }
  }
}
