import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { createLogger } from "@qone/shared";
import type { AcpMcpServerSpec } from "./acp-client.js";
import { BRIDGE_CALL_TOOL, BRIDGE_DISCOVERY_TOOLS, BRIDGE_TOOL_SEARCH, isDeferredTool, searchDeferredTools } from "./deferred-tools.js";

const log = createLogger("antigravity-mcp-bridge");

export const QONE_BRIDGE_MCP_SERVER_NAME = "qone";

const QONE_BRIDGE_PREFIX_RE = /^mcp(?:_qone_|__qone__|:qone:)(.+)$/i;
const MAX_BODY_BYTES = 10 * 1024 * 1024;

export interface BridgeNativeToolResult {
  content: Array<Record<string, unknown>>;
  details?: unknown;
  isError?: boolean;
}

export interface BridgeCallContext {
  toolCallId: string;
  signal?: AbortSignal;
  onUpdate?: (partial: unknown) => void;
  onCompleted?: (result: BridgeNativeToolResult) => void;
  experience?: () => import("../memory/experience-run.js").ExperienceRun | undefined;
  /** Text appended to a failed result before agy sees it. */
  feedback?: (args: unknown, result: BridgeNativeToolResult) => string | undefined;
}

interface RegisteredBridgeSession {
  token: string;
  /** Declared tools: listed to agy. */
  tools: Map<string, ToolDefinition>;
  toolList: ToolDefinition[];
  /** Deferred tools: hidden from tools/list, found with tool_search. */
  deferred: Map<string, ToolDefinition>;
  /** 按 bridgeToolKey 索引全部工具；同键多工具时为 null，不猜。 */
  byKey: Map<string, ToolDefinition | null>;
  resolveCallContext?: (toolName: string) => BridgeCallContext | undefined;
}

/**
 * 工具名里 `-` 与 `_` 视为同一字符：MCP 工具名保留服务器 id 的连字符（`mcp_claude-abc_x`），
 * 而命名空间名和 codemode 标识符都换成下划线（`mcp_claude_abc`），模型照着拼出的名字只差这一处。
 */
export const bridgeToolKey = (name: string): string => name.replace(/-/g, "_");

function partitionTools(tools: readonly ToolDefinition[]): Pick<RegisteredBridgeSession, "tools" | "toolList" | "deferred" | "byKey"> {
  const toolList = tools.filter((tool) => !isDeferredTool(tool));
  const byKey = new Map<string, ToolDefinition | null>();
  for (const tool of tools) {
    const key = bridgeToolKey(tool.name);
    byKey.set(key, byKey.has(key) ? null : tool);
  }
  return {
    byKey,
    tools: new Map(toolList.map((tool) => [tool.name, tool])),
    toolList,
    deferred: new Map(tools.filter(isDeferredTool).map((tool) => [tool.name, tool])),
  };
}

export function isQoneBridgeToolName(rawName: string | undefined): boolean {
  return Boolean(rawName && QONE_BRIDGE_PREFIX_RE.test(rawName.trim()));
}

export function stripQoneBridgeToolPrefix(rawName: string): string {
  const match = QONE_BRIDGE_PREFIX_RE.exec(rawName.trim());
  return match?.[1] ? match[1] : rawName;
}

/**
 * agy runs MCP tools through its own `call_mcp_tool` ({ ServerName, ToolName, Arguments }). A call to the qone
 * server is the bridged tool itself: return it as `mcp_qone_<tool>` with its own arguments.
 */
export function unwrapAgyMcpCall(rawName: unknown, input: unknown): { name: string; input: unknown } | undefined {
  if (typeof rawName !== "string" || rawName.trim() !== "call_mcp_tool") return undefined;
  const call = asRecord(input);
  if (call?.ServerName !== QONE_BRIDGE_MCP_SERVER_NAME || typeof call.ToolName !== "string" || !call.ToolName) return undefined;
  return { name: `mcp_${QONE_BRIDGE_MCP_SERVER_NAME}_${call.ToolName}`, input: call.Arguments ?? {} };
}

/**
 * Restart agy only when what it was told changes: the declared tools and whether on-demand tools exist.
 * Deferred tools are served live by tool_search, so MCP servers connecting or dropping never restart it.
 */
export function computeBridgeToolsSignature(tools: readonly ToolDefinition[] | undefined): string {
  if (!tools?.length) return "";
  const declared = tools.filter((tool) => !isDeferredTool(tool)).map((tool) => `${tool.name}\0${tool.description ?? ""}`);
  return [...declared, ...(tools.some(isDeferredTool) ? ["\0deferred"] : [])].join("\n");
}

/** agy exposes a bridged tool as `mcp_qone_<name>` and silently drops any tool whose full name exceeds 64 characters. */
const MAX_BRIDGE_TOOL_NAME_LENGTH = 64 - `mcp_${QONE_BRIDGE_MCP_SERVER_NAME}_`.length;

/** Shorten over-long names with a stable hash suffix so every tool survives agy's name limit. */
export function fitBridgeToolNames(tools: readonly ToolDefinition[]): ToolDefinition[] {
  const used = new Set(tools.filter((tool) => tool.name.length <= MAX_BRIDGE_TOOL_NAME_LENGTH).map((tool) => tool.name));
  return tools.map((tool) => {
    if (tool.name.length <= MAX_BRIDGE_TOOL_NAME_LENGTH) return tool;
    const hash = createHash("sha1").update(tool.name).digest("hex").slice(0, 8);
    let name = `${tool.name.slice(0, MAX_BRIDGE_TOOL_NAME_LENGTH - hash.length - 1)}_${hash}`;
    for (let index = 2; used.has(name); index++) name = `${name.slice(0, MAX_BRIDGE_TOOL_NAME_LENGTH - String(index).length - 1)}_${index}`;
    used.add(name);
    // Keep the original name for display and history; only the wire name is shortened.
    const qoneToolName = (tool as ToolDefinition & { qoneToolName?: string }).qoneToolName ?? tool.name;
    return { ...tool, name, qoneToolName } as ToolDefinition;
  });
}

/** 映射暴露给模型的安全工具名到 QoneAgent 逻辑工具名（如 `mcp:mcp-exa:web_fetch_exa`）。 */
export function buildBridgeDisplayNameMap(tools: readonly ToolDefinition[] | undefined): Map<string, string> {
  const map = new Map<string, string>();
  for (const tool of tools ?? []) {
    const logical = (tool as ToolDefinition & { qoneToolName?: string }).qoneToolName;
    if (typeof logical === "string" && logical) map.set(tool.name, logical);
  }
  // 下划线写法也映射到同一逻辑名，桥接层按 bridgeToolKey 容错执行后，卡片与审批仍能对上。
  for (const [name, logical] of [...map]) {
    const key = bridgeToolKey(name);
    if (!map.has(key)) map.set(key, logical);
  }
  return map;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function sanitizeSchemaNode(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeSchemaNode);
  const obj = asRecord(node);
  if (!obj) return node;

  // TypeBox 的 Type.Union([Type.Literal("a"), Type.Literal("b")]) 转为通用 JSON Schema enum，提升 Gemini/MCP 兼容性。
  if (Array.isArray(obj.anyOf) && obj.anyOf.length > 0) {
    const literalValues: string[] = [];
    let allStringLiterals = true;
    for (const branch of obj.anyOf) {
      const rec = asRecord(branch);
      if (rec && typeof rec.const === "string") {
        literalValues.push(rec.const);
      } else {
        allStringLiterals = false;
        break;
      }
    }
    if (allStringLiterals) {
      const result: Record<string, unknown> = { type: "string", enum: literalValues };
      if (typeof obj.description === "string") result.description = obj.description;
      if (obj.default !== undefined) result.default = obj.default;
      return result;
    }
  }

  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (key === "$schema" || value === undefined) continue;
    out[key] = sanitizeSchemaNode(value);
  }
  return out;
}

/** 将 TypeBox 参数 Schema 规范化为标准 MCP JSON Schema 对象。 */
export function sanitizeMcpInputSchema(parameters: unknown): Record<string, unknown> {
  const cleaned = asRecord(sanitizeSchemaNode(parameters));
  if (!cleaned) return { type: "object", properties: {} };
  return {
    ...cleaned,
    type: typeof cleaned.type === "string" ? cleaned.type : "object",
    properties: asRecord(cleaned.properties) ?? {},
  };
}

function safeTokenEqual(expected: string, actual: string): boolean {
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

function normalizeNativeResult(raw: unknown): BridgeNativeToolResult {
  const rec = asRecord(raw);
  const rawContent = Array.isArray(rec?.content) ? rec.content : undefined;
  const content: Array<Record<string, unknown>> = [];
  if (rawContent) {
    for (const item of rawContent) {
      const block = asRecord(item);
      if (!block) continue;
      if (block.type === "text" && typeof block.text === "string") {
        content.push({ type: "text", text: block.text });
      } else if (block.type === "image" && typeof block.data === "string") {
        content.push({
          type: "image",
          data: block.data,
          mimeType: typeof block.mimeType === "string" ? block.mimeType : "image/png",
        });
      }
    }
  }
  if (!content.length) {
    const fallback = typeof raw === "string"
      ? raw
      : raw !== undefined && raw !== null
        ? JSON.stringify(raw)
        : "Done";
    content.push({ type: "text", text: fallback });
  }
  return {
    content,
    ...(rec && "details" in rec && rec.details !== undefined ? { details: rec.details } : {}),
    ...(rec?.isError === true ? { isError: true } : {}),
  };
}

function readRequestBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    req.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy();
        reject(new Error("Request body too large"));
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
    req.on("error", reject);
  });
}

function writeJson(res: ServerResponse, status: number, body: unknown, extraHeaders?: Record<string, string>): void {
  res.writeHead(status, { "content-type": "application/json", ...extraHeaders });
  res.end(JSON.stringify(body));
}

/**
 * 进程内只监听 127.0.0.1 的标准 Streamable HTTP MCP 桥接服务：
 * 将 QoneAgent 的内置专属工具（SSH 服务器、内置浏览器、子代理、媒体、密钥、记忆写入、目标等）
 * 通过官方 `agy acp` 的 `session/new` `mcpServers` 参数合规暴露给 Antigravity 会话。
 */
export class QoneAcpMcpBridge {
  private server: Server | undefined;
  private port: number | undefined;
  private starting: Promise<number> | undefined;
  private readonly sessions = new Map<string, RegisteredBridgeSession>();

  private async ensureListening(): Promise<number> {
    if (this.port !== undefined && this.server?.listening) return this.port;
    if (this.starting) return this.starting;
    this.starting = new Promise<number>((resolve, reject) => {
      const server = createServer((req, res) => {
        void this.handleHttp(req, res).catch((error) => {
          log.warn("mcp bridge request failed", { error: String(error) });
          if (!res.headersSent) writeJson(res, 500, { jsonrpc: "2.0", error: { code: -32603, message: "Internal error" } });
        });
      });
      server.on("error", reject);
      server.listen(0, "127.0.0.1", () => {
        const address = server.address();
        if (!address || typeof address === "string") {
          server.close();
          reject(new Error("Failed to bind Antigravity MCP bridge"));
          return;
        }
        this.server = server;
        this.port = address.port;
        resolve(address.port);
      });
    }).finally(() => {
      this.starting = undefined;
    });
    return this.starting;
  }

  async registerSession(
    sessionId: string,
    tools: readonly ToolDefinition[],
    resolveCallContext?: (toolName: string) => BridgeCallContext | undefined,
  ): Promise<AcpMcpServerSpec> {
    const port = await this.ensureListening();
    const existing = this.sessions.get(sessionId);
    const token = existing?.token ?? randomBytes(24).toString("hex");
    this.sessions.set(sessionId, { token, ...partitionTools(tools), resolveCallContext });
    return {
      name: QONE_BRIDGE_MCP_SERVER_NAME,
      type: "http",
      url: `http://127.0.0.1:${port}/mcp/${encodeURIComponent(sessionId)}`,
      headers: [{ name: "Authorization", value: `Bearer ${token}` }],
    };
  }

  updateSession(
    sessionId: string,
    tools: readonly ToolDefinition[],
    resolveCallContext?: (toolName: string) => BridgeCallContext | undefined,
  ): void {
    const existing = this.sessions.get(sessionId);
    if (!existing) return;
    Object.assign(existing, partitionTools(tools), { resolveCallContext });
  }

  unregisterSession(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  async close(): Promise<void> {
    this.sessions.clear();
    const server = this.server;
    this.server = undefined;
    this.port = undefined;
    if (!server) return;
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
  }

  private async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "";
    const pathname = rawUrl.split("?")[0] ?? "";
    const match = /^\/mcp\/([^/]+)$/.exec(pathname);
    if (!match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const sessionId = decodeURIComponent(match[1]!);
    const session = this.sessions.get(sessionId);
    if (!session) {
      res.writeHead(404);
      res.end();
      return;
    }
    const authHeader = typeof req.headers.authorization === "string" ? req.headers.authorization : "";
    const bearer = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!bearer || !safeTokenEqual(session.token, bearer)) {
      res.writeHead(401);
      res.end();
      return;
    }

    if (req.method === "DELETE") {
      res.writeHead(200);
      res.end();
      return;
    }
    if (req.method !== "POST") {
      res.writeHead(405);
      res.end();
      return;
    }

    const bodyText = await readRequestBody(req);
    let msg: Record<string, unknown>;
    try {
      msg = asRecord(JSON.parse(bodyText || "{}")) ?? {};
    } catch {
      writeJson(res, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } });
      return;
    }

    const id = msg.id;
    const method = typeof msg.method === "string" ? msg.method : "";
    const params = asRecord(msg.params) ?? {};

    // JSON-RPC 通知（如 notifications/initialized）无 id，按 MCP 规范返回 202。
    if (id === undefined || id === null) {
      res.writeHead(202);
      res.end();
      return;
    }

    if (method === "initialize") {
      const protocolVersion = typeof params.protocolVersion === "string" && params.protocolVersion
        ? params.protocolVersion
        : "2025-03-26";
      writeJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion,
          capabilities: { tools: {} },
          serverInfo: { name: QONE_BRIDGE_MCP_SERVER_NAME, version: "1.0.0" },
        },
      }, { "mcp-session-id": sessionId });
      return;
    }

    if (method === "ping") {
      writeJson(res, 200, { jsonrpc: "2.0", id, result: {} });
      return;
    }

    if (method === "tools/list") {
      writeJson(res, 200, {
        jsonrpc: "2.0",
        id,
        result: {
          tools: [
            ...session.toolList.map((tool) => ({
              name: tool.name,
              description: tool.description || tool.label || tool.name,
              inputSchema: sanitizeMcpInputSchema(tool.parameters),
            })),
            ...(session.deferred.size ? BRIDGE_DISCOVERY_TOOLS : []),
          ],
        },
      });
      return;
    }

    if (method === "resources/list") {
      writeJson(res, 200, { jsonrpc: "2.0", id, result: { resources: [] } });
      return;
    }

    if (method === "prompts/list") {
      writeJson(res, 200, { jsonrpc: "2.0", id, result: { prompts: [] } });
      return;
    }

    if (method === "tools/call") {
      const requested = typeof params.name === "string" ? params.name : "";
      const requestedArgs = asRecord(params.arguments) ?? {};
      if (requested === BRIDGE_TOOL_SEARCH && session.deferred.size) {
        try {
          const limit = typeof requestedArgs.limit === "number" ? requestedArgs.limit : undefined;
          const query = typeof requestedArgs.query === "string" ? requestedArgs.query : undefined;
          const namespace = typeof requestedArgs.namespace === "string" ? requestedArgs.namespace : undefined;
          const { text } = await searchDeferredTools(session.deferred, query, limit, (tool) => sanitizeMcpInputSchema(tool.parameters), namespace);
          writeJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text }] } });
        } catch (error) {
          writeJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true } });
        }
        return;
      }
      // call_tool runs a deferred tool under its own name, so approvals, timeline cards and results match a direct call.
      const viaCallTool = requested === BRIDGE_CALL_TOOL && session.deferred.size > 0;
      const requestedTool = viaCallTool ? String(requestedArgs.name ?? "") : requested;
      // agy 的 call_mcp_tool 会不经 call_tool 直接点名延迟工具，同样执行。
      const tool = session.tools.get(requestedTool) ?? session.deferred.get(requestedTool) ?? session.byKey.get(bridgeToolKey(requestedTool)) ?? undefined;
      if (!tool) {
        if (viaCallTool) {
          writeJson(res, 200, { jsonrpc: "2.0", id, result: { content: [{ type: "text", text: `Unknown tool: ${requestedTool}. Find the exact name with tool_search first.` }], isError: true } });
          return;
        }
        writeJson(res, 200, {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${requestedTool}` },
        });
        return;
      }
      const toolName = tool.name;
      const args = viaCallTool ? asRecord(requestedArgs.arguments) ?? {} : requestedArgs;
      const callCtx = session.resolveCallContext?.(toolName);
      const toolCallId = callCtx?.toolCallId ?? crypto.randomUUID();
      try { callCtx?.experience?.()?.prepare(toolCallId, toolName, args); } catch { /* Optional advice. */ }
      const resultNote = (result: BridgeNativeToolResult) => {
        const note = result.isError ? callCtx?.feedback?.(args, result) : undefined;
        try {
          const skill = callCtx?.experience?.()?.finish(toolCallId, Boolean(result.isError), result.content, result.details);
          return [note, skill].filter(Boolean).join("\n");
        } catch { return note; }
      };
      try {
        const rawResult = await tool.execute(
          toolCallId,
          args as never,
          callCtx?.signal,
          callCtx?.onUpdate,
          undefined as never,
        );
        const normalized = normalizeNativeResult(rawResult);
        callCtx?.onCompleted?.(normalized);
        const note = resultNote(normalized);
        writeJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: note ? [...normalized.content, { type: "text", text: note }] : normalized.content,
            ...(normalized.isError ? { isError: true } : {}),
          },
        });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const failed: BridgeNativeToolResult = {
          content: [{ type: "text", text: message }],
          isError: true,
        };
        callCtx?.onCompleted?.(failed);
        const note = resultNote(failed);
        writeJson(res, 200, {
          jsonrpc: "2.0",
          id,
          result: {
            content: note ? [...failed.content, { type: "text", text: note }] : failed.content,
            isError: true,
          },
        });
      }
      return;
    }

    writeJson(res, 200, {
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: `Method not found: ${method}` },
    });
  }
}
