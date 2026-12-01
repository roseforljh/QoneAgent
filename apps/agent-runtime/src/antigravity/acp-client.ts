import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { AntigravityAuthMethodInfo, AntigravityModelOption, RunThinkingLevel } from "@qone/protocol";
import { createLogger } from "@qone/shared";
import { resolveAntigravityChildEnv } from "./proxy-env.js";

const log = createLogger("antigravity-acp");

export interface AcpSelectOption {
  value: string;
  name: string;
  description?: string;
}

export interface AcpSelectGroup {
  group: string;
  name: string;
  options: AcpSelectOption[];
}

export interface AcpConfigOption {
  id: string;
  name: string;
  description?: string;
  category?: string;
  type: "select" | "boolean" | string;
  currentValue: string | boolean;
  options?: Array<AcpSelectOption | AcpSelectGroup>;
}

export interface AcpInitializeResult {
  protocolVersion: number;
  agentCapabilities?: {
    loadSession?: boolean;
    sessionCapabilities?: { resume?: Record<string, unknown> };
    promptCapabilities?: { image?: boolean; audio?: boolean; embeddedContext?: boolean };
    mcpCapabilities?: { http?: boolean; sse?: boolean };
    auth?: { logout?: Record<string, unknown> | null };
  };
  agentInfo?: { name?: string; title?: string; version?: string };
  authMethods?: AntigravityAuthMethodInfo[];
}

export interface AcpSessionNewResult {
  sessionId: string;
  configOptions?: AcpConfigOption[];
  _meta?: {
    antigravity?: {
      tier?: { name?: string; id?: string };
    };
  };
}

export interface AcpPermissionOption {
  optionId: string;
  name: string;
  kind?: "allow_once" | "allow_always" | "reject_once" | "reject_always" | string;
}

export interface AcpPermissionRequest {
  sessionId: string;
  toolCall: {
    toolCallId: string;
    title?: string;
    name?: string;
    kind?: string;
    rawInput?: unknown;
    locations?: Array<{ path?: string; line?: number }>;
  };
  options: AcpPermissionOption[];
}

export type AcpPermissionOutcome =
  | { outcome: "selected"; optionId: string }
  | { outcome: "cancelled" };

export interface AcpMcpServerSpec {
  name: string;
  command?: string;
  args?: string[];
  env?: Array<{ name: string; value: string }>;
  type?: "http" | "sse";
  url?: string;
  headers?: Array<{ name: string; value: string }>;
}

export interface AcpParsedConfigOptions {
  modelConfigId?: string;
  currentModelId?: string;
  thoughtConfigId?: string;
  currentThoughtValue?: string;
  models: AntigravityModelOption[];
  thoughtValues: Map<RunThinkingLevel, string>;
  supportedThinkingLevels: RunThinkingLevel[];
}

interface PendingRpc {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
}

export class AcpRpcError extends Error {
  readonly code: number;
  readonly data?: unknown;

  constructor(code: number, message: string, data?: unknown) {
    super(message);
    this.name = "AcpRpcError";
    this.code = code;
    this.data = data;
  }
}

export function isAcpAuthRequiredError(error: unknown): boolean {
  if (error instanceof AcpRpcError && error.code === -32000) return true;
  const text = String(error instanceof Error ? error.message : error).toLowerCase();
  return text.includes("authentication required") || text.includes("auth_required") || text.includes("not authenticated");
}

function flattenSelectOptions(options?: Array<AcpSelectOption | AcpSelectGroup>): AcpSelectOption[] {
  if (!Array.isArray(options)) return [];
  const flat: AcpSelectOption[] = [];
  for (const item of options) {
    if (item && typeof item === "object" && "options" in item && Array.isArray(item.options)) {
      for (const child of item.options) {
        if (child && typeof child.value === "string") flat.push(child);
      }
    } else if (item && typeof item === "object" && "value" in item && typeof item.value === "string") {
      flat.push(item);
    }
  }
  return flat;
}

/** 将 ACP 思考档位选项映射为 QoneAgent 标准档位，保留原始 value 用于回传。 */
export function normalizeAcpThinkingValue(value: string, name?: string): RunThinkingLevel | undefined {
  const token = `${value} ${name ?? ""}`.trim().toLowerCase();
  if (/\b(?:off|none|disabled)\b/.test(token)) return "none";
  if (/\bminimal\b/.test(token)) return "minimal";
  if (/\b(?:xhigh|extra(?:[\s_-]?high)?)\b/.test(token)) return "xhigh";
  if (/\bmax\b/.test(token)) return "max";
  if (/\bhigh\b/.test(token)) return "high";
  if (/\bmedium\b/.test(token)) return "medium";
  if (/\blow\b/.test(token)) return "low";
  return undefined;
}

/** 从 ACP 会话返回的 configOptions 提取动态模型与思考档位，严禁硬编码模型清单。 */
export function parseAcpConfigOptions(configOptions?: AcpConfigOption[]): AcpParsedConfigOptions {
  const thoughtValues = new Map<RunThinkingLevel, string>();
  const supportedThinkingLevels: RunThinkingLevel[] = [];
  let modelOption: AcpConfigOption | undefined;
  let thoughtOption: AcpConfigOption | undefined;

  for (const option of configOptions ?? []) {
    if (!option || option.type !== "select") continue;
    const idLower = option.id.toLowerCase();
    const catLower = (option.category ?? "").toLowerCase();
    if (!modelOption && (catLower === "model" || idLower === "model")) {
      modelOption = option;
    } else if (!thoughtOption && (catLower === "thought_level" || idLower.includes("thought") || idLower.includes("think") || idLower.includes("effort"))) {
      thoughtOption = option;
    }
  }

  if (thoughtOption) {
    for (const item of flattenSelectOptions(thoughtOption.options)) {
      const normalized = normalizeAcpThinkingValue(item.value, item.name);
      if (normalized && !thoughtValues.has(normalized)) {
        thoughtValues.set(normalized, item.value);
        supportedThinkingLevels.push(normalized);
      }
    }
  }

  const models: AntigravityModelOption[] = [];
  if (modelOption) {
    for (const item of flattenSelectOptions(modelOption.options)) {
      models.push({
        id: item.value,
        label: item.name || item.value,
        description: item.description,
        ...(supportedThinkingLevels.length ? { thinkingLevels: [...supportedThinkingLevels] } : {}),
      });
    }
  }

  return {
    modelConfigId: modelOption?.id,
    currentModelId: typeof modelOption?.currentValue === "string" ? modelOption.currentValue : undefined,
    thoughtConfigId: thoughtOption?.id,
    currentThoughtValue: typeof thoughtOption?.currentValue === "string" ? thoughtOption.currentValue : undefined,
    models,
    thoughtValues,
    supportedThinkingLevels,
  };
}

export interface AcpClientOptions {
  binaryPath: string;
  cwd?: string;
  sandbox?: boolean;
  extraArgs?: string[];
  env?: NodeJS.ProcessEnv;
  onSessionUpdate?: (sessionId: string, update: Record<string, unknown>) => void;
  onPermissionRequest?: (request: AcpPermissionRequest) => Promise<AcpPermissionOutcome>;
  onExit?: (code: number | null, signal: NodeJS.Signals | null, stderr: string) => void;
}

/**
 * 标准 ACP v1 (Agent Client Protocol) JSON-RPC 2.0 over stdio 客户端。
 * 仅驱动未修改的官方 `agy acp` 子进程，绝不读取或代理任何 OAuth 凭据。
 */
export class AntigravityAcpClient {
  private proc: ChildProcessWithoutNullStreams | undefined;
  private nextId = 1;
  private pending = new Map<number, PendingRpc>();
  private stdoutBuffer = "";
  private stderrChunks: string[] = [];
  private closed = false;
  private initialized: AcpInitializeResult | undefined;
  private readonly options: AcpClientOptions;

  constructor(options: AcpClientOptions) {
    this.options = options;
  }

  get capabilities() {
    return this.initialized?.agentCapabilities;
  }

  get authMethods(): AntigravityAuthMethodInfo[] {
    return this.initialized?.authMethods ?? [];
  }

  get isAlive(): boolean {
    return Boolean(this.proc && !this.closed && this.proc.exitCode === null);
  }

  async start(): Promise<AcpInitializeResult> {
    if (this.initialized && this.isAlive) return this.initialized;
    this.closed = false;
    this.stderrChunks = [];
    const args = ["acp", ...(this.options.sandbox ? ["--sandbox"] : []), ...(this.options.extraArgs ?? [])];
    const isWindowsBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(this.options.binaryPath);
    const command = isWindowsBatch ? (process.env.ComSpec || "cmd.exe") : this.options.binaryPath;
    const spawnArgs = isWindowsBatch ? ["/d", "/s", "/c", this.options.binaryPath, ...args] : args;
    const env = this.options.env ?? (await resolveAntigravityChildEnv()).env;
    const child = spawn(command, spawnArgs, {
      cwd: this.options.cwd || process.cwd(),
      env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    this.proc = child;
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => this.handleStdout(chunk));
    child.stderr.on("data", (chunk: string) => {
      this.stderrChunks.push(chunk);
      if (this.stderrChunks.length > 40) this.stderrChunks.shift();
    });
    child.on("error", (error) => {
      this.failAllPending(new Error(`Antigravity ACP process error: ${error.message}`));
    });
    child.on("exit", (code, signal) => {
      this.closed = true;
      const stderrText = this.stderrChunks.join("").trim();
      this.failAllPending(new Error(stderrText || `Antigravity ACP exited (${code ?? signal ?? "unknown"})`));
      this.options.onExit?.(code, signal, stderrText);
    });

    const result = await this.request<AcpInitializeResult>("initialize", {
      protocolVersion: 1,
      clientCapabilities: {
        auth: { terminal: false },
      },
      clientInfo: {
        name: "qone-agent",
        title: "QoneAgent",
        version: "0.1.0",
      },
    }, 30_000);
    this.initialized = result;
    return result;
  }

  async authenticate(methodId: string, timeoutMs = 180_000): Promise<unknown> {
    return this.request("authenticate", { methodId }, timeoutMs);
  }

  /** 调用官方 ACP logout 清除本机安全密钥环中的登录态。 */
  async logout(timeoutMs = 15_000): Promise<unknown> {
    return this.request("logout", {}, timeoutMs);
  }

  async createSession(cwd: string, mcpServers: AcpMcpServerSpec[] = [], meta?: Record<string, unknown>): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>("session/new", { cwd, mcpServers, ...(meta ? { _meta: meta } : {}) }, 30_000);
  }

  /** ACP `session/resume`: reattach an earlier session in a new process, keeping its context without replaying it. */
  async resumeSession(sessionId: string, cwd: string, mcpServers: AcpMcpServerSpec[] = [], meta?: Record<string, unknown>): Promise<AcpSessionNewResult> {
    return this.request<AcpSessionNewResult>("session/resume", { sessionId, cwd, mcpServers, ...(meta ? { _meta: meta } : {}) }, 30_000);
  }

  async setConfigOption(sessionId: string, configId: string, value: string | boolean): Promise<{ configOptions?: AcpConfigOption[] }> {
    return this.request<{ configOptions?: AcpConfigOption[] }>(
      "session/set_config_option",
      { sessionId, configId, value },
      15_000,
    );
  }

  async prompt(sessionId: string, prompt: Array<Record<string, unknown>>): Promise<{ stopReason?: string; usage?: Record<string, unknown> }> {
    return this.request<{ stopReason?: string; usage?: Record<string, unknown> }>(
      "session/prompt",
      { sessionId, prompt },
      0,
    );
  }

  cancel(sessionId: string): void {
    this.notify("session/cancel", { sessionId });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const child = this.proc;
    this.proc = undefined;
    this.failAllPending(new Error("Antigravity ACP client closed"));
    if (!child || child.exitCode !== null) return;
    try {
      child.stdin.end();
    } catch { /* ignore */ }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        resolve();
      }, 1500);
      child.once("exit", () => { clearTimeout(timer); resolve(); });
    });
  }

  private request<T = unknown>(method: string, params: Record<string, unknown>, timeoutMs: number): Promise<T> {
    if (!this.proc || this.closed || !this.proc.stdin.writable) {
      return Promise.reject(new Error("Antigravity ACP process is not running"));
    }
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      const entry: PendingRpc = {
        resolve: (value) => resolve(value as T),
        reject,
      };
      if (timeoutMs > 0) {
        entry.timer = setTimeout(() => {
          this.pending.delete(id);
          reject(new Error(`Antigravity ACP request '${method}' timed out after ${timeoutMs}ms`));
        }, timeoutMs);
      }
      this.pending.set(id, entry);
      this.writeMessage({ jsonrpc: "2.0", id, method, params });
    });
  }

  private notify(method: string, params: Record<string, unknown>): void {
    if (!this.proc || this.closed || !this.proc.stdin.writable) return;
    this.writeMessage({ jsonrpc: "2.0", method, params });
  }

  private writeMessage(message: Record<string, unknown>): void {
    try {
      this.proc?.stdin.write(`${JSON.stringify(message)}\n`);
    } catch (error) {
      log.warn("failed writing ACP message", { error: String(error) });
    }
  }

  private handleStdout(chunk: string): void {
    this.stdoutBuffer += chunk;
    let newlineIndex = this.stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = this.stdoutBuffer.slice(0, newlineIndex).trim();
      this.stdoutBuffer = this.stdoutBuffer.slice(newlineIndex + 1);
      if (line) this.handleLine(line);
      newlineIndex = this.stdoutBuffer.indexOf("\n");
    }
  }

  private handleLine(line: string): void {
    let message: Record<string, unknown>;
    try {
      message = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    // 1. 响应客户端发起的 RPC 请求
    if ("id" in message && !("method" in message)) {
      const id = Number(message.id);
      const pending = this.pending.get(id);
      if (!pending) return;
      this.pending.delete(id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error && typeof message.error === "object") {
        const err = message.error as { code?: unknown; message?: unknown; data?: unknown };
        pending.reject(new AcpRpcError(Number(err.code ?? -32000), String(err.message ?? "ACP RPC error"), err.data));
      } else {
        pending.resolve(message.result);
      }
      return;
    }

    // 2. 服务端发起的双向请求（例如 session/request_permission）
    if ("id" in message && typeof message.method === "string") {
      const rpcId = message.id;
      const method = message.method;
      const params = (message.params && typeof message.params === "object" ? message.params : {}) as Record<string, unknown>;
      void this.handleServerRequest(rpcId, method, params);
      return;
    }

    // 3. 服务端单向通知（session/update）
    if (message.method === "session/update" && message.params && typeof message.params === "object") {
      const params = message.params as { sessionId?: unknown; update?: unknown };
      if (typeof params.sessionId === "string" && params.update && typeof params.update === "object") {
        this.options.onSessionUpdate?.(params.sessionId, params.update as Record<string, unknown>);
      }
    }
  }

  private async handleServerRequest(rpcId: unknown, method: string, params: Record<string, unknown>): Promise<void> {
    if (method === "session/request_permission") {
      const request = params as unknown as AcpPermissionRequest;
      try {
        const outcome: AcpPermissionOutcome = this.options.onPermissionRequest
          ? await this.options.onPermissionRequest(request)
          : { outcome: "cancelled" };
        this.writeMessage({ jsonrpc: "2.0", id: rpcId, result: { outcome } });
      } catch (error) {
        this.writeMessage({
          jsonrpc: "2.0",
          id: rpcId,
          error: { code: -32000, message: error instanceof Error ? error.message : String(error) },
        });
      }
      return;
    }

    this.writeMessage({
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Unsupported client RPC method: ${method}` },
    });
  }

  private failAllPending(error: Error): void {
    for (const [id, entry] of this.pending) {
      if (entry.timer) clearTimeout(entry.timer);
      entry.reject(error);
      this.pending.delete(id);
    }
  }
}
