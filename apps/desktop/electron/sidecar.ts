import type { AppWindow } from "./app-window";
import { spawn, type ChildProcess } from "node:child_process";
import readline from "node:readline";
import path from "node:path";
import { app, session, Notification } from "electron";
import { getRootDataDir } from "./data-paths";
import { getSecrets, persistRuntimeSecret } from "./secret-store";
import { killProcessTree } from "./process-tree";
import { elevatedTerminalEnv, type ShellHostRequest } from "@qone/protocol/terminal-host";
import type { AdministratorTerminalHost } from "./administrator-terminal-host";
import { nativeCopy } from "./native-menus";
import { readToolSystemProxy } from "./tool-proxy";
import { toolProxyEnvironmentKey } from "@qone/protocol/proxy-environment";

const SECRET_EVENT_TYPES = new Set([
  "mcp.credentials.request",
  "claude-code.credentials",
  "mcp.oauth.token",
  "mcp.oauth.credential",
  "mcp.oauth.invalidated",
]);

const IMMEDIATE_FLUSH_TYPES = new Set([
  "pong",
  "session.list",
  "session.created",
  "session.messages",
  "session.search",
  "workspace.list",
  "workspace.files",
  "workspace.git",
  "workspace.gitDiff",
  "model.list",
  "file.read",
  "file.preview",
  "error",
]);

function shouldFlushImmediately(item: unknown): boolean {
  if (!item || typeof item !== "object") return false;
  const type = (item as { type?: unknown }).type;
  return typeof type === "string" && IMMEDIATE_FLUSH_TYPES.has(type);
}

function requiresSecretInterception(event: unknown): boolean {
  if (!event || typeof event !== "object") return false;
  const type = (event as { type?: unknown }).type;
  return typeof type === "string" && SECRET_EVENT_TYPES.has(type);
}

export class SidecarManager {
  private child: ChildProcess | null = null;
  administratorHost: AdministratorTerminalHost | null = null;
  private exiting: Promise<void> = Promise.resolve();
  private generation = 0;
  private starting: Promise<void> | undefined;
  private readiness: Promise<void> = Promise.resolve();
  private batchQueue: unknown[] = [];
  private batchTimer: NodeJS.Timeout | null = null;
  private inFlightAsync = 0;
  private getMainWindow: () => AppWindow | null;

  constructor(getMainWindow: () => AppWindow | null) {
    this.getMainWindow = getMainWindow;
  }

  /** The runtime bundle runs on this Electron binary in Node mode; dev mode keeps it rebuilt by esbuild watch. */
  private runtimeScript(): string {
    if (process.env.QONE_AGENT_RUNTIME) return path.resolve(process.env.QONE_AGENT_RUNTIME);
    return app.isPackaged
      ? path.join(process.resourcesPath, "binaries", "qone-runtime.mjs")
      : path.resolve(__dirname, "../binaries/qone-runtime.mjs");
  }

  public start(ready = this.readiness, prefetchedProxy?: Promise<Record<string, string> | undefined>): Promise<void> {
    this.readiness = ready;
    this.stop();
    const generation = ++this.generation;
    // Gate sends while PATH is refreshed or the previous process tree exits.
    return this.starting = Promise.all([this.exiting, ready, prefetchedProxy ?? readToolSystemProxy()]).then(([, , proxy]) => {
      if (generation === this.generation) this.spawnRuntime(generation, proxy);
    });
  }

  private spawnRuntime(currentGen: number, proxy?: Record<string, string>): void {
    const script = this.runtimeScript();
    const host = this.administratorHost;
    const env = { ...process.env };
    delete env[elevatedTerminalEnv];
    if (host) env[elevatedTerminalEnv] = "1";

    const child = spawn(process.execPath, [script], {
      cwd: path.dirname(script),
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: "1",
        QONE_SYSTEM_PROXY: "1",
        [toolProxyEnvironmentKey]: JSON.stringify(proxy ?? {}),
        QONE_DATA_DIR: getRootDataDir(),
        // Bundled Node tools run on this Electron binary with ELECTRON_RUN_AS_NODE.
        QONE_NODE_EXECUTABLE: process.execPath,
      },
      stdio: ["pipe", "pipe", "inherit", "ipc"],
      windowsHide: true,
    });

    this.child = child;
    // Runtime IPC is a separate channel, not the renderer-facing JSON protocol.
    child.on("message", (message: ShellHostRequest | { type: "network.proxy.resolve"; id: string; origin: string }) => {
      if (this.generation !== currentGen || !message || typeof message.id !== "string") return;
      if (message.type === "network.proxy.resolve") {
        // Resolve only the origin; never send credentials or private query parameters.
        const url = typeof message.origin === "string" ? URL.parse(message.origin) : null;
        if (!url || !["https:", "http:"].includes(url.protocol) || url.origin !== message.origin) return;
        void (app.isReady() ? Promise.resolve() : app.whenReady())
          .then(() => session.defaultSession.resolveProxy(url.origin))
          .catch(() => null)
          .then(route => {
            if (this.generation === currentGen && child.connected) child.send({ type: "network.proxy.resolved", id: message.id, route }, () => {});
          });
      } else if (host && (message.type === "terminal-host.exec" || message.type === "terminal-host.cancel")) {
        if (message.type === "terminal-host.exec" && (typeof message.command !== "string" || typeof message.cwd !== "string")) return;
        host.shell(child, message, response => {
          if (child.connected) child.send(response, () => {});
        });
      }
    });
    if (host) child.once("disconnect", () => host.cancelShells(child));
    // A failed write rejects its caller and also emits a separate stream error.
    child.stdin?.on("error", (error) => console.error("[sidecar] input pipe failed:", error));
    child.on("error", (error) => console.error("[sidecar] process error:", error));

    if (!child.stdout) {
      console.error("[sidecar] agent-runtime stdout not available");
      return;
    }

    const rl = readline.createInterface({ input: child.stdout, terminal: false });
    rl.on("error", (error) => console.error("[sidecar] output pipe failed:", error));

    rl.on("line", (line) => {
      if (this.generation !== currentGen || !line.trim()) return;
      void this.handleRuntimeLine(line, currentGen);
    });

    child.on("close", (code) => {
      // Lines still awaiting secret storage reach the renderer before the exit notice.
      void this.lines.then(() => {
        if (this.generation !== currentGen) return;
        this.flushBatch();
        this.emitToWindow([{ type: "runtime.exited", code }]);
      });
    });
  }

  // Secret storage is async; chaining keeps runtime events in their original order.
  private lines: Promise<void> = Promise.resolve();
  private handleRuntimeLine(rawLine: string, generation = this.generation): Promise<void> {
    // 绝大多数流式事件不含凭据；当无待决异步行时直接同步入队，消除每行 Promise 链与微任务开销。
    if (this.inFlightAsync === 0 && this.generation === generation) {
      let parsed: unknown;
      let parseFailed = false;
      try { parsed = JSON.parse(rawLine); } catch { parseFailed = true; }
      if (parseFailed) {
        this.enqueueBatch(rawLine);
        return this.lines;
      }
      const list = Array.isArray(parsed) ? parsed : [parsed];
      let needsAsync = false;
      for (let i = 0; i < list.length; i++) {
        if (requiresSecretInterception(list[i])) { needsAsync = true; break; }
      }
      if (!needsAsync) {
        this.forwardEvents(list);
        return this.lines;
      }
      this.inFlightAsync++;
      this.lines = this.lines
        .then(() => { if (this.generation === generation) return this.processParsedEvents(list); })
        .catch(error => console.error("[sidecar] runtime line failed:", error))
        .finally(() => { this.inFlightAsync--; });
      return this.lines;
    }

    this.inFlightAsync++;
    this.lines = this.lines
      .then(() => { if (this.generation === generation) return this.processRuntimeLine(rawLine); })
      .catch(error => console.error("[sidecar] runtime line failed:", error))
      .finally(() => { this.inFlightAsync--; });
    return this.lines;
  }

  private forwardEvents(events: readonly unknown[]): void {
    let flushNow = false;
    for (let i = 0; i < events.length; i++) {
      const event = events[i];
      if (!event || typeof event !== "object") continue;
      const record = event as { type?: unknown; event?: { type?: unknown } };
      if (record.type === "agent.event" && record.event?.type === "agent.completed") {
        try {
          new Notification({
            title: "QoneAgent",
            body: nativeCopy.completed,
          }).show();
        } catch (e) {
          console.error("[sidecar] notification failed:", e);
        }
      }
      if (shouldFlushImmediately(event)) flushNow = true;
      this.batchQueue.push(event);
    }
    if (flushNow || this.batchQueue.length >= 16) {
      this.flushBatch();
    } else if (this.batchQueue.length > 0 && !this.batchTimer) {
      this.batchTimer = setTimeout(() => {
        this.flushBatch();
      }, 8);
    }
  }

  private async processRuntimeLine(rawLine: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawLine);
    } catch {
      this.enqueueBatch(rawLine);
      return;
    }
    const list = Array.isArray(parsed) ? parsed : [parsed];
    let needsAsync = false;
    for (let i = 0; i < list.length; i++) {
      if (requiresSecretInterception(list[i])) { needsAsync = true; break; }
    }
    if (!needsAsync) {
      this.forwardEvents(list);
      return;
    }
    await this.processParsedEvents(list);
  }

  private async processParsedEvents(list: readonly unknown[]): Promise<void> {
    // Batched payloads arrive as NDJSON arrays; intercept every event so no
    // credential-bearing event slips through to the renderer.
    const events = (await Promise.all(list
      .map(async (event): Promise<unknown[]> => {
        if (!requiresSecretInterception(event)) return [event];
        const record = event as { type?: string; requestId?: unknown; keys?: unknown };
        if (record.type === "mcp.credentials.request") {
          const { requestId, keys } = record;
          if (typeof requestId !== "string") return [];
          let values: Record<string, string> = {}, ok = false;
          try {
            if (!Array.isArray(keys) || keys.some(key => typeof key !== "string")) throw new Error();
            values = await getSecrets(keys);
            ok = true;
          } catch { /* A read failure is not a missing credential or an expired login. */ }
          void this.send(JSON.stringify({ type: "mcp.credentials.restored", requestId, values, ok })).catch(() => {});
          return [];
        }
        const persisted = await persistRuntimeSecret(event, (requestId, saved) => {
          void this.send(JSON.stringify({ type: "claude-code.credentials.saved", requestId, saved })).catch(() => {});
        });
        return Array.isArray(persisted) ? persisted : [persisted];
      }))).flat()
      .filter((event): event is object => event !== null);

    this.forwardEvents(events);
  }

  private enqueueBatch(item: unknown): void {
    this.batchQueue.push(item);
    if (this.batchQueue.length >= 16) {
      this.flushBatch();
    } else if (!this.batchTimer) {
      this.batchTimer = setTimeout(() => {
        this.flushBatch();
      }, 8);
    }
  }

  private flushBatch(): void {
    if (this.batchTimer) {
      clearTimeout(this.batchTimer);
      this.batchTimer = null;
    }
    if (this.batchQueue.length === 0) return;
    const batch = [...this.batchQueue];
    this.batchQueue = [];
    this.emitToWindow(batch);
  }

  private emitToWindow(payload: unknown): void {
    const window = this.getMainWindow();
    if (window && !window.isDestroyed()) {
      window.webContents.send("runtime-event", payload);
    }
  }

  public async send(cmd: string): Promise<void> {
    const generation = this.generation;
    await this.starting;
    return new Promise((resolve, reject) => {
      if (generation !== this.generation || !this.child || !this.child.stdin || this.child.stdin.destroyed) {
        return reject(new Error("agent runtime is not running"));
      }
      this.child.stdin.write(cmd + "\n", "utf8", (error) => {
        if (error) reject(error);
        else resolve();
      });
    });
  }

  public restart(): Promise<void> {
    return this.start();
  }

  public stop(): void {
    this.generation++;
    this.flushBatch();
    const child = this.child;
    this.child = null;
    if (!child) return;
    const closed = new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) { resolve(); return; }
      child.once("close", () => resolve());
    });
    // Join both the wrapper's pipes and the tree walker before opening the next DB.
    this.exiting = Promise.all([closed, killProcessTree(child)]).then(() => {});
  }
}
