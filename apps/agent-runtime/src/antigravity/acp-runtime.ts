import { readFile } from "node:fs/promises";
import {
  ANTIGRAVITY_PROVIDER_ID,
  normalizeThinkingLevelForApi,
  type MessageAttachmentInfo,
  type RunPermissionMode,
  type RunThinkingLevel,
} from "@qone/protocol";
import { createLogger } from "@qone/shared";
import { ApprovalQueue } from "../permissions.js";
import type { PersistedPiMessage } from "../pi-attachments.js";
import { extractTextContent } from "../pi-message-utils.js";
import type { ProviderUsageReport } from "../usage-capture.js";
import {
  AntigravityAcpClient,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type AcpMcpServerSpec,
  type AcpParsedConfigOptions,
  type AcpPermissionOption,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
} from "./acp-client.js";
import {
  cleanAcpCommandOutput,
  extractAcpFileChanges,
  isAcpToolTerminalStatus,
  normalizeAcpToolArgs,
  normalizeAcpToolName,
  type AcpLocation,
} from "./acp-tool-normalizer.js";

const log = createLogger("antigravity-runtime");

const PROTECTED_PATH_RE = /(?:^|[/\\])(?:\.ssh|\.aws|\.gnupg)(?:[/\\]|$)/i;

export interface AntigravityRuntimeHooks {
  push(type: string, payload: unknown, sessionId: string, runId?: string): void;
  onMessage?: (sessionId: string, runId: string, role: "assistant" | "tool", content: string) => void;
  onAssistantFinal?: (sessionId: string, runId: string, content: string) => void;
  onTool?: (
    sessionId: string,
    runId: string,
    phase: "start" | "update" | "end",
    name: string,
    args?: unknown,
    result?: unknown,
    toolCallId?: string,
    parentToolCallId?: string,
    durationMs?: number,
  ) => void;
  executionModel?: (runId: string, model: string) => void;
  usageObserved?: (sessionId: string | undefined, usage: ProviderUsageReport, source: "chat" | "memory" | "other") => void;
}

export interface AntigravityRunOptions {
  model: string;
  modelConfigId?: string;
  contextWindow?: number;
  cwd: string;
  runId: string;
  eventSessionId: string;
  permissionMode: RunPermissionMode;
  thinking?: RunThinkingLevel;
  attachments?: MessageAttachmentInfo[];
  history?: readonly PersistedPiMessage[];
  extraContext?: string;
  freshContext?: boolean;
  isolated?: boolean;
  signal?: AbortSignal;
}

interface AcpSessionSlot {
  client: AntigravityAcpClient;
  acpSessionId: string;
  cwd: string;
  sandbox: boolean;
  parsedConfig: AcpParsedConfigOptions;
  ownRunIds: Set<string>;
  syncedHistoryKeys: Set<string>;
  contextUsage?: { tokens: number; contextWindow: number };
  activeTurn?: ActiveTurnState;
}

interface TrackedTool {
  toolCallId: string;
  name: string;
  args: unknown;
  kind?: string;
  startedAt: number;
  emittedStart: boolean;
  finished: boolean;
}

interface ActiveTurnState {
  sessionId: string;
  eventSessionId: string;
  runId: string;
  modelId: string;
  modelConfigId: string;
  contextWindow: number;
  permissionMode: RunPermissionMode;
  isolated: boolean;
  abortController: AbortController;
  messageStarted: boolean;
  contentIndex: number;
  activeBlock: "text" | "reasoning" | null;
  textParts: string[];
  reasoningParts: string[];
  pendingToolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  tools: Map<string, TrackedTool>;
  allAssistantText: string[];
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cacheReported: boolean };
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractTextFromContent).filter(Boolean).join("\n");
  }
  const obj = asRecord(content);
  if (!obj) return "";
  if (obj.type === "text" && typeof obj.text === "string") return obj.text;
  if (obj.type === "content" && obj.content) return extractTextFromContent(obj.content);
  if (obj.type === "diff") {
    const filePath = typeof obj.path === "string" ? obj.path : "";
    const newText = typeof obj.newText === "string" ? obj.newText : "";
    return filePath ? `Edited ${filePath}\n${newText}` : newText;
  }
  if (typeof obj.text === "string") return obj.text;
  return "";
}

function formatToolResult(
  toolName: string,
  rawOutput: unknown,
  content: unknown,
  isError: boolean,
  fileChanges?: readonly unknown[],
): { content: Array<{ type: "text"; text: string }>; isError?: boolean; details?: unknown } {
  const rawRecord = asRecord(rawOutput);
  const rawOutputText = typeof rawOutput === "string"
    ? rawOutput
    : typeof rawRecord?.output === "string"
      ? rawRecord.output
      : rawOutput !== undefined && rawOutput !== null
        ? JSON.stringify(rawOutput, null, 2)
        : "";
  const rawText = extractTextFromContent(content) || rawOutputText;
  const text = toolName === "run_command" ? cleanAcpCommandOutput(rawText) : rawText;
  const hasFileChanges = Boolean(fileChanges?.length);
  const details = hasFileChanges
    ? (rawRecord ? { ...rawRecord, fileChanges } : { ...(rawOutput !== undefined && rawOutput !== null ? { rawOutput } : {}), fileChanges })
    : (rawOutput !== undefined && rawOutput !== null ? rawOutput : undefined);
  return {
    content: [{ type: "text", text: text || (isError ? "Tool execution failed" : "Done") }],
    ...(isError ? { isError: true } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

function pickPermissionOption(options: AcpPermissionOption[], approve: boolean): AcpPermissionOption | undefined {
  if (approve) {
    return options.find((item) => item.kind === "allow_once")
      ?? options.find((item) => item.kind === "allow_always")
      ?? options.find((item) => /allow|approve|yes/i.test(`${item.kind ?? ""} ${item.name}`));
  }
  return options.find((item) => item.kind === "reject_once")
    ?? options.find((item) => item.kind === "reject_always")
    ?? options.find((item) => /reject|deny|cancel|no/i.test(`${item.kind ?? ""} ${item.name}`));
}

function touchesProtectedLocation(request: AcpPermissionRequest): boolean {
  for (const location of request.toolCall.locations ?? []) {
    if (location.path && PROTECTED_PATH_RE.test(location.path.replaceAll("\\", "/"))) return true;
  }
  const serialized = typeof request.toolCall.rawInput === "string"
    ? request.toolCall.rawInput
    : request.toolCall.rawInput ? JSON.stringify(request.toolCall.rawInput) : "";
  return Boolean(serialized && PROTECTED_PATH_RE.test(serialized.replaceAll("\\", "/")));
}

function isAutoSafeToolKind(request: AcpPermissionRequest): boolean {
  const kind = (request.toolCall.kind ?? "").toLowerCase();
  return (kind === "read" || kind === "search" || kind === "think") && !touchesProtectedLocation(request);
}

const HISTORY_MAX_MESSAGES = 40;
const HISTORY_MAX_CHARS = 48_000;

function persistedMessageKey(msg: PersistedPiMessage): string {
  const withId = msg as PersistedPiMessage & { id?: unknown };
  if (typeof withId.id === "string" && withId.id) return withId.id;
  const body = msg.compaction?.summary || msg.content || "";
  return `${msg.role}:${msg.createdAt}:${body.slice(0, 64)}`;
}

function persistedMessageRunId(msg: PersistedPiMessage): string | undefined {
  const withRun = msg as PersistedPiMessage & { runId?: unknown };
  return typeof withRun.runId === "string" && withRun.runId ? withRun.runId : undefined;
}

function persistedMessageText(msg: PersistedPiMessage): string {
  if (msg.compaction?.summary) return `[Compacted conversation summary]\n${msg.compaction.summary.trim()}`;
  const direct = typeof msg.content === "string" ? msg.content.trim() : "";
  if (direct) return direct;
  if (msg.rawMessage) return extractTextContent(msg.rawMessage).trim();
  return "";
}

/** 将尚未进入当前 ACP 会话的历史对话整理为紧凑上下文块（优先保留最新轮次）。 */
export function buildAntigravityHistoryContext(
  history: readonly PersistedPiMessage[] | undefined,
  ownRunIds: ReadonlySet<string>,
  syncedHistoryKeys: Set<string>,
  isNewSession: boolean,
): string {
  if (!history?.length) return "";
  const pendingEntries: Array<{ roleLabel: string; text: string }> = [];
  for (const msg of history) {
    const key = persistedMessageKey(msg);
    if (syncedHistoryKeys.has(key)) continue;
    syncedHistoryKeys.add(key);

    const runId = persistedMessageRunId(msg);
    if (!isNewSession && runId && ownRunIds.has(runId)) continue;

    if (msg.compaction?.summary) {
      pendingEntries.push({ roleLabel: "Summary", text: msg.compaction.summary.trim() });
      continue;
    }
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = persistedMessageText(msg);
    if (!text) continue;
    pendingEntries.push({
      roleLabel: msg.role === "user" ? "User" : "Assistant",
      text: text.length > 8_000 ? `${text.slice(0, 8_000)}\n...[truncated]` : text,
    });
  }
  if (!pendingEntries.length) return "";

  const selected: string[] = [];
  let totalChars = 0;
  for (let i = pendingEntries.length - 1; i >= 0 && selected.length < HISTORY_MAX_MESSAGES; i--) {
    const item = pendingEntries[i]!;
    const formatted = `${item.roleLabel}:\n${item.text}`;
    if (selected.length > 0 && totalChars + formatted.length > HISTORY_MAX_CHARS) break;
    selected.push(formatted);
    totalChars += formatted.length;
  }
  selected.reverse();
  const heading = isNewSession
    ? "The following is the prior conversation history from this thread. Continue directly from this context when answering the latest user message."
    : "Additional messages exchanged in this thread via another model since your last turn:";
  return `<conversation_history>\n${heading}\n\n${selected.join("\n\n---\n\n")}\n</conversation_history>`;
}

/**
 * Antigravity ACP 会话管理器：
 * 将 QoneAgent 的对话、子代理与审批体系桥接到官方 `agy acp` 协议，
 * 对上层输出与 PiAdapter 完全一致的事件流。
 */
export class AntigravityAcpRuntime {
  private readonly sessions = new Map<string, AcpSessionSlot>();
  private readonly closingClients = new Set<Promise<void>>();
  private readonly activeTurnsByRun = new Map<string, { sessionId: string; slot: AcpSessionSlot; turn: ActiveTurnState }>();
  private readonly pendingApprovalsBySession = new Map<string, Set<string>>();
  private readonly approvals = new ApprovalQueue();
  private readonly hooks: AntigravityRuntimeHooks;
  private readonly resolveBinary: () => Promise<string>;
  private readonly getSandbox: () => boolean;
  private readonly getMcpServers: () => AcpMcpServerSpec[];

  constructor(options: {
    hooks: AntigravityRuntimeHooks;
    resolveBinary: () => Promise<string>;
    getSandbox: () => boolean;
    getMcpServers?: () => AcpMcpServerSpec[];
  }) {
    this.hooks = options.hooks;
    this.resolveBinary = options.resolveBinary;
    this.getSandbox = options.getSandbox;
    this.getMcpServers = options.getMcpServers ?? (() => []);
  }

  hasActiveRun(runId: string): boolean {
    return this.activeTurnsByRun.has(runId);
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** 返回当前 ACP 会话的上下文占用（若尚未运行过则按已持久化历史做估算）。 */
  getContextUsage(
    sessionId: string,
    fallbackContextWindow: number,
    history?: readonly PersistedPiMessage[],
  ): { tokens: number; contextWindow: number } {
    const slot = this.sessions.get(sessionId);
    if (slot?.contextUsage) return { ...slot.contextUsage };
    let chars = 0;
    for (const msg of history ?? []) {
      const text = persistedMessageText(msg);
      if (text) chars += text.length;
    }
    return {
      tokens: chars > 0 ? Math.ceil(chars / 4) : 0,
      contextWindow: fallbackContextWindow > 0 ? fallbackContextWindow : 1_000_000,
    };
  }

  approve(approvalId: string): boolean {
    const ok = this.approvals.approve(approvalId);
    if (ok) this.removePendingApproval(approvalId);
    return ok;
  }

  reject(approvalId: string): boolean {
    const ok = this.approvals.reject(approvalId);
    if (ok) this.removePendingApproval(approvalId);
    return ok;
  }

  setPermissionMode(sessionId: string, mode: RunPermissionMode): void {
    const slot = this.sessions.get(sessionId);
    if (slot?.activeTurn) slot.activeTurn.permissionMode = mode;
    const pending = this.pendingApprovalsBySession.get(sessionId);
    if (pending) {
      for (const approvalId of pending) this.approvals.reevaluate(approvalId);
    }
  }

  stop(runId: string): boolean {
    const entry = this.activeTurnsByRun.get(runId);
    if (!entry) return false;
    entry.turn.abortController.abort();
    entry.slot.client.cancel(entry.slot.acpSessionId);
    return true;
  }

  forceStop(runId: string): boolean {
    const entry = this.activeTurnsByRun.get(runId);
    if (!entry) return false;
    entry.turn.abortController.abort();
    entry.slot.client.cancel(entry.slot.acpSessionId);
    const pending = this.pendingApprovalsBySession.get(entry.sessionId);
    if (pending) {
      for (const approvalId of pending) this.approvals.reject(approvalId);
      this.pendingApprovalsBySession.delete(entry.sessionId);
    }
    void this.disposeSession(entry.sessionId);
    return true;
  }

  /** 在活动会话运行期间直接向 ACP 发送补充提示（ACP 原生支持 steering）。 */
  async steer(sessionId: string, message: string): Promise<boolean> {
    const slot = this.sessions.get(sessionId);
    if (!slot?.activeTurn || !slot.client.isAlive) return false;
    try {
      void slot.client.prompt(slot.acpSessionId, [{ type: "text", text: message }]).catch((error) => {
        log.warn("antigravity steer prompt failed", { sessionId, error: String(error) });
      });
      return true;
    } catch {
      return false;
    }
  }

  async disposeSession(sessionId: string): Promise<void> {
    const slot = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    const pending = this.pendingApprovalsBySession.get(sessionId);
    if (pending) {
      for (const approvalId of pending) this.approvals.reject(approvalId);
      this.pendingApprovalsBySession.delete(sessionId);
    }
    if (slot) {
      // 旧 ACP 进程与新会话完全隔离，后台异步关闭以避免阻塞编辑撤回等交互路径。
      const closing = slot.client.close()
        .catch(() => undefined)
        .finally(() => { this.closingClients.delete(closing); });
      this.closingClients.add(closing);
    }
  }

  async disposeAll(): Promise<void> {
    const ids = [...this.sessions.keys()];
    await Promise.all(ids.map((id) => this.disposeSession(id)));
    if (this.closingClients.size > 0) {
      await Promise.all([...this.closingClients]);
    }
  }

  async run(sessionId: string, message: string, opts: AntigravityRunOptions): Promise<void> {
    const modelId = opts.model.startsWith(`${ANTIGRAVITY_PROVIDER_ID}/`)
      ? opts.model.slice(ANTIGRAVITY_PROVIDER_ID.length + 1)
      : opts.model;
    const { slot, isNew } = await this.ensureSession(sessionId, opts.cwd, Boolean(opts.freshContext));
    const historyBlock = !opts.freshContext && !opts.isolated
      ? buildAntigravityHistoryContext(opts.history, slot.ownRunIds, slot.syncedHistoryKeys, isNew)
      : "";
    const effectiveMessage = [opts.extraContext?.trim(), historyBlock, message].filter(Boolean).join("\n\n");
    slot.ownRunIds.add(opts.runId);

    const abortController = new AbortController();
    const onExternalAbort = () => {
      abortController.abort();
      slot.client.cancel(slot.acpSessionId);
    };
    opts.signal?.addEventListener("abort", onExternalAbort, { once: true });

    const turn: ActiveTurnState = {
      sessionId,
      eventSessionId: opts.eventSessionId,
      runId: opts.runId,
      modelId,
      modelConfigId: opts.modelConfigId || `${ANTIGRAVITY_PROVIDER_ID}/${modelId}`,
      contextWindow: typeof opts.contextWindow === "number" && opts.contextWindow > 0 ? opts.contextWindow : 1_000_000,
      permissionMode: opts.permissionMode,
      isolated: Boolean(opts.isolated),
      abortController,
      messageStarted: false,
      contentIndex: 0,
      activeBlock: null,
      textParts: [],
      reasoningParts: [],
      pendingToolCalls: [],
      tools: new Map(),
      allAssistantText: [],
    };
    slot.activeTurn = turn;
    this.activeTurnsByRun.set(opts.runId, { sessionId, slot, turn });

    try {
      await this.applySessionOptions(slot, modelId, opts.thinking);
      if (!opts.isolated) {
        this.hooks.executionModel?.(opts.runId, `${ANTIGRAVITY_PROVIDER_ID}/${modelId}`);
      }

      this.hooks.push("turn.started", {}, opts.eventSessionId, opts.runId);
      this.hooks.push("model.request.started", {}, opts.eventSessionId, opts.runId);

      const promptBlocks = await this.buildPromptBlocks(effectiveMessage, opts.attachments, Boolean(slot.client.capabilities?.promptCapabilities?.image));
      const result = await slot.client.prompt(slot.acpSessionId, promptBlocks);

      if (result.usage) this.recordUsage(slot, turn, result.usage, false);
      this.finishOpenTools(turn, turn.abortController.signal.aborted);
      this.flushAssistantMessage(turn, result.stopReason === "cancelled" || turn.abortController.signal.aborted ? "aborted" : "stop");

      const fullText = turn.allAssistantText.join("").trim();
      if (fullText && !turn.abortController.signal.aborted) {
        this.hooks.onAssistantFinal?.(opts.eventSessionId, opts.runId, fullText);
      }

      if (turn.usage && !opts.isolated) {
        this.hooks.usageObserved?.(opts.eventSessionId, {
          provider: ANTIGRAVITY_PROVIDER_ID,
          model: modelId,
          cache: turn.usage.cacheReported ? "reported" : "unknown",
          input: turn.usage.input,
          output: turn.usage.output,
          cacheRead: turn.usage.cacheRead,
          cacheWrite: turn.usage.cacheWrite,
        }, "chat");
      }

      this.hooks.push("turn.completed", {}, opts.eventSessionId, opts.runId);
    } finally {
      opts.signal?.removeEventListener("abort", onExternalAbort);
      if (slot.activeTurn === turn) slot.activeTurn = undefined;
      this.activeTurnsByRun.delete(opts.runId);
      if (opts.freshContext || opts.isolated) {
        await this.disposeSession(sessionId);
      }
    }
  }

  /** 供标题生成等单次文本补全场景复用，无需 HTTP API Key。 */
  async completeText(modelName: string, systemPrompt: string, userPrompt: string, signal?: AbortSignal): Promise<string | undefined> {
    const tempSessionId = `antigravity-oneshot-${crypto.randomUUID()}`;
    const chunks: string[] = [];
    const { slot } = await this.ensureSession(tempSessionId, process.cwd(), true);
    const modelId = modelName.startsWith(`${ANTIGRAVITY_PROVIDER_ID}/`)
      ? modelName.slice(ANTIGRAVITY_PROVIDER_ID.length + 1)
      : modelName;
    const abortController = new AbortController();
    const onAbort = () => {
      abortController.abort();
      slot.client.cancel(slot.acpSessionId);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    slot.activeTurn = {
      sessionId: tempSessionId,
      eventSessionId: tempSessionId,
      runId: tempSessionId,
      modelId,
      modelConfigId: `${ANTIGRAVITY_PROVIDER_ID}/${modelId}`,
      contextWindow: 1_000_000,
      permissionMode: "ask",
      isolated: true,
      abortController,
      messageStarted: false,
      contentIndex: 0,
      activeBlock: null,
      textParts: chunks,
      reasoningParts: [],
      pendingToolCalls: [],
      tools: new Map(),
      allAssistantText: [],
    };
    try {
      await this.applySessionOptions(slot, modelId, undefined);
      const combined = systemPrompt ? `${systemPrompt}\n\n${userPrompt}` : userPrompt;
      await slot.client.prompt(slot.acpSessionId, [{ type: "text", text: combined }]);
      const output = [...slot.activeTurn.allAssistantText, ...chunks].join("").trim();
      return output || undefined;
    } catch {
      return undefined;
    } finally {
      signal?.removeEventListener("abort", onAbort);
      await this.disposeSession(tempSessionId);
    }
  }

  private async ensureSession(sessionId: string, cwd: string, freshContext: boolean): Promise<{ slot: AcpSessionSlot; isNew: boolean }> {
    const sandbox = this.getSandbox();
    const existing = this.sessions.get(sessionId);
    if (!freshContext && existing && existing.client.isAlive && existing.cwd === cwd && existing.sandbox === sandbox) {
      return { slot: existing, isNew: false };
    }
    if (existing) await this.disposeSession(sessionId);

    const binaryPath = await this.resolveBinary();
    const client = new AntigravityAcpClient({
      binaryPath,
      cwd,
      sandbox,
      onSessionUpdate: (_acpSessionId, update) => {
        const slot = this.sessions.get(sessionId);
        if (slot) this.handleSessionUpdate(slot, update);
      },
      onPermissionRequest: async (request) => {
        const slot = this.sessions.get(sessionId);
        if (!slot?.activeTurn) return { outcome: "cancelled" };
        return this.handlePermissionRequest(slot.activeTurn, request);
      },
      onExit: () => {
        const current = this.sessions.get(sessionId);
        if (current?.client === client) this.sessions.delete(sessionId);
      },
    });
    await client.start();
    const created = await client.createSession(cwd, this.getMcpServers());
    const slot: AcpSessionSlot = {
      client,
      acpSessionId: created.sessionId,
      cwd,
      sandbox,
      parsedConfig: parseAcpConfigOptions(created.configOptions),
      ownRunIds: new Set(),
      syncedHistoryKeys: new Set(),
    };
    this.sessions.set(sessionId, slot);
    return { slot, isNew: true };
  }

  private async applySessionOptions(slot: AcpSessionSlot, modelId: string, thinking?: RunThinkingLevel): Promise<void> {
    const { parsedConfig } = slot;
    if (parsedConfig.modelConfigId && modelId && parsedConfig.currentModelId !== modelId) {
      const matched = parsedConfig.models.find((item) => item.id === modelId);
      if (matched) {
        const updated = await slot.client.setConfigOption(slot.acpSessionId, parsedConfig.modelConfigId, matched.id);
        if (updated.configOptions) slot.parsedConfig = parseAcpConfigOptions(updated.configOptions);
        else slot.parsedConfig.currentModelId = matched.id;
      }
    }
    if (thinking && slot.parsedConfig.thoughtConfigId && slot.parsedConfig.supportedThinkingLevels.length > 0) {
      const normalized = normalizeThinkingLevelForApi(thinking, "antigravity-acp", slot.parsedConfig.supportedThinkingLevels);
      const acpValue = slot.parsedConfig.thoughtValues.get(normalized);
      if (acpValue && slot.parsedConfig.currentThoughtValue !== acpValue) {
        const updated = await slot.client.setConfigOption(slot.acpSessionId, slot.parsedConfig.thoughtConfigId, acpValue);
        if (updated.configOptions) slot.parsedConfig = parseAcpConfigOptions(updated.configOptions);
        else slot.parsedConfig.currentThoughtValue = acpValue;
      }
    }
  }

  private async buildPromptBlocks(
    message: string,
    attachments: MessageAttachmentInfo[] | undefined,
    supportsImage: boolean,
  ): Promise<Array<Record<string, unknown>>> {
    const blocks: Array<Record<string, unknown>> = [];
    if (message) blocks.push({ type: "text", text: message });
    for (const attachment of attachments ?? []) {
      const mimeType = attachment.mimeType || "";
      if (supportsImage && mimeType.startsWith("image/")) {
        const inlineBase64 = attachment.data
          ? attachment.data.replace(/^data:[^;]+;base64,/i, "").trim()
          : "";
        if (inlineBase64) {
          blocks.push({ type: "image", mimeType, data: inlineBase64 });
          continue;
        }
        if (attachment.localPath) {
          try {
            const data = await readFile(attachment.localPath);
            blocks.push({ type: "image", mimeType, data: data.toString("base64") });
            continue;
          } catch { /* 读取失败退回路径引用 */ }
        }
      }
      const refPath = attachment.localPath || attachment.name;
      if (refPath) {
        blocks.push({ type: "text", text: `[Attachment: ${attachment.name} (${refPath})]` });
      }
    }
    return blocks.length ? blocks : [{ type: "text", text: "" }];
  }

  private handleSessionUpdate(slot: AcpSessionSlot, update: Record<string, unknown>): void {
    const kind = String(update.sessionUpdate ?? "");
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      slot.parsedConfig = parseAcpConfigOptions(update.configOptions as AcpConfigOption[]);
      return;
    }
    const turn = slot.activeTurn;
    if (!turn) return;

    if (turn.isolated && turn.runId.startsWith("antigravity-oneshot-")) {
      if (kind === "agent_message_chunk") {
        const delta = extractTextFromContent(update.content);
        if (delta) turn.textParts.push(delta);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const delta = extractTextFromContent(update.content);
      if (!delta) return;
      this.ensureMessageStarted(turn);
      if (turn.activeBlock !== "reasoning") {
        this.closeActiveBlock(turn);
        turn.activeBlock = "reasoning";
        this.hooks.push("message.block.started", { blockType: "reasoning", contentIndex: turn.contentIndex }, turn.eventSessionId, turn.runId);
      }
      turn.reasoningParts.push(delta);
      this.hooks.push("message.reasoning.delta", { delta, contentIndex: turn.contentIndex }, turn.eventSessionId, turn.runId);
      return;
    }

    if (kind === "agent_message_chunk") {
      const delta = extractTextFromContent(update.content);
      if (!delta) return;
      this.ensureMessageStarted(turn);
      if (turn.activeBlock !== "text") {
        this.closeActiveBlock(turn);
        turn.activeBlock = "text";
        this.hooks.push("message.block.started", { blockType: "text", contentIndex: turn.contentIndex }, turn.eventSessionId, turn.runId);
      }
      turn.textParts.push(delta);
      turn.allAssistantText.push(delta);
      this.hooks.push("message.delta", { delta, contentIndex: turn.contentIndex }, turn.eventSessionId, turn.runId);
      this.hooks.onMessage?.(turn.eventSessionId, turn.runId, "assistant", delta);
      return;
    }

    if (kind === "tool_call") {
      this.handleToolCall(turn, update, false);
      return;
    }

    if (kind === "tool_call_update") {
      this.handleToolCall(turn, update, true);
      return;
    }

    if (kind === "usage_update") {
      this.recordUsage(slot, turn, update, true);
    }
  }

  private handleToolCall(turn: ActiveTurnState, update: Record<string, unknown>, isUpdate: boolean): void {
    const toolCallId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : crypto.randomUUID();
    const existing = turn.tools.get(toolCallId);
    const kind = typeof update.kind === "string" ? update.kind : existing?.kind;
    const rawName = typeof update.name === "string" && update.name ? update.name : undefined;
    const title = typeof update.title === "string" && update.title ? update.title : undefined;
    const locations = Array.isArray(update.locations) ? update.locations as AcpLocation[] : undefined;
    const toolName = rawName
      ? normalizeAcpToolName(rawName, kind)
      : existing?.name ?? normalizeAcpToolName(undefined, kind);

    const rawInput = update.rawInput !== undefined && update.rawInput !== null
      ? update.rawInput
      : update.args !== undefined && update.args !== null
        ? update.args
        : undefined;
    const normalizedArgs = rawInput !== undefined || title || locations?.length
      ? normalizeAcpToolArgs(toolName, rawInput ?? existing?.args, title, locations)
      : (existing?.args ?? {});
    const status = typeof update.status === "string" ? update.status : (existing ? "in_progress" : "pending");

    const tracked: TrackedTool = existing ?? {
      toolCallId,
      name: toolName,
      args: normalizedArgs,
      kind,
      startedAt: Date.now(),
      emittedStart: false,
      finished: false,
    };
    const argsImproved = existing && JSON.stringify(existing.args) !== JSON.stringify(normalizedArgs);
    tracked.name = toolName;
    tracked.args = normalizedArgs;
    if (kind) tracked.kind = kind;
    turn.tools.set(toolCallId, tracked);

    if (!tracked.emittedStart) {
      this.ensureMessageStarted(turn);
      this.closeActiveBlock(turn);
      const blockIndex = turn.contentIndex++;
      turn.pendingToolCalls.push({ id: toolCallId, name: toolName, arguments: normalizedArgs });
      this.hooks.push("message.block.started", {
        blockType: "tool-call",
        contentIndex: blockIndex,
        toolCallId,
        toolName,
        args: normalizedArgs,
      }, turn.eventSessionId, turn.runId);
      this.hooks.push("message.block.completed", {
        blockType: "tool-call",
        contentIndex: blockIndex,
        toolCallId,
        toolName,
        args: normalizedArgs,
      }, turn.eventSessionId, turn.runId);
      // 先结算当前助手消息再发 tool.started，确保后续 tool.completed 的结果正确回填到 assistantParts。
      this.flushAssistantMessage(turn, "toolUse");
      tracked.emittedStart = true;
      this.hooks.push("tool.started", { toolCallId, toolName, args: normalizedArgs }, turn.eventSessionId, turn.runId);
      this.hooks.onTool?.(turn.eventSessionId, turn.runId, "start", toolName, normalizedArgs, undefined, toolCallId);
    } else if (argsImproved && !tracked.finished) {
      // 某些工具在首次 tool_call 后通过 tool_call_update 才补全参数/路径，同步刷新前端卡片目标文本。
      this.hooks.push("tool.started", { toolCallId, toolName: tracked.name, args: normalizedArgs }, turn.eventSessionId, turn.runId);
    }

    const terminal = isAcpToolTerminalStatus(status);
    if (terminal) {
      if (tracked.finished) return;
      tracked.finished = true;
      const isError = terminal === "failed";
      const fileChanges = !isError
        ? extractAcpFileChanges(tracked.name, tracked.kind, tracked.args, update.content, update.rawOutput)
        : [];
      const result = formatToolResult(tracked.name, update.rawOutput, update.content, isError, fileChanges);
      const durationMs = Math.max(0, Date.now() - tracked.startedAt);
      this.hooks.push(isError ? "tool.failed" : "tool.completed", {
        toolCallId,
        toolName: tracked.name,
        result,
        isError,
        durationMs,
      }, turn.eventSessionId, turn.runId);
      this.hooks.onTool?.(turn.eventSessionId, turn.runId, "end", tracked.name, tracked.args, result, toolCallId, undefined, durationMs);
      return;
    }

    if (isUpdate && (update.content !== undefined || update.rawOutput !== undefined)) {
      const partial = formatToolResult(tracked.name, update.rawOutput, update.content, false);
      this.hooks.push("tool.updated", { toolCallId, toolName: tracked.name, update: partial }, turn.eventSessionId, turn.runId);
      this.hooks.onTool?.(turn.eventSessionId, turn.runId, "update", tracked.name, undefined, partial, toolCallId);
    }
  }

  private async handlePermissionRequest(turn: ActiveTurnState, request: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    if (turn.abortController.signal.aborted) return { outcome: "cancelled" };

    // 完全放行模式，或 auto 模式下的纯只读非敏感操作直接放行。
    if (turn.permissionMode === "full" || (turn.permissionMode === "auto" && isAutoSafeToolKind(request))) {
      const allowOption = pickPermissionOption(request.options, true);
      return allowOption ? { outcome: "selected", optionId: allowOption.optionId } : { outcome: "cancelled" };
    }

    const approvalId = crypto.randomUUID();
    const tracked = turn.tools.get(request.toolCall.toolCallId);
    const toolName = tracked?.name || normalizeAcpToolName(request.toolCall.name, request.toolCall.kind);
    const args = normalizeAcpToolArgs(
      toolName,
      request.toolCall.rawInput ?? tracked?.args,
      request.toolCall.title,
      request.toolCall.locations,
    );

    const pendingSet = this.pendingApprovalsBySession.get(turn.sessionId) ?? new Set<string>();
    pendingSet.add(approvalId);
    this.pendingApprovalsBySession.set(turn.sessionId, pendingSet);

    const approval = this.approvals.request(
      approvalId,
      toolName,
      args,
      turn.abortController.signal,
      () => {
        if (turn.permissionMode === "full") return "allow";
        if (turn.permissionMode === "auto" && isAutoSafeToolKind(request)) return "allow";
        return "ask";
      },
    );
    this.hooks.push("approval.requested", {
      approvalId,
      toolName,
      args,
      toolCallId: request.toolCall.toolCallId,
    }, turn.eventSessionId, turn.runId);

    const approved = await approval;
    this.removePendingApproval(approvalId);
    this.hooks.push("approval.resolved", {
      approvalId,
      toolCallId: request.toolCall.toolCallId,
      approved,
    }, turn.eventSessionId, turn.runId);

    if (turn.abortController.signal.aborted) return { outcome: "cancelled" };
    const chosen = pickPermissionOption(request.options, approved);
    return chosen ? { outcome: "selected", optionId: chosen.optionId } : { outcome: "cancelled" };
  }

  private ensureMessageStarted(turn: ActiveTurnState): void {
    if (turn.messageStarted) return;
    turn.messageStarted = true;
    turn.contentIndex = 0;
    turn.activeBlock = null;
    this.hooks.push("message.started", { message: { role: "assistant" } }, turn.eventSessionId, turn.runId);
  }

  private closeActiveBlock(turn: ActiveTurnState): void {
    if (!turn.activeBlock) return;
    if (turn.activeBlock === "reasoning") {
      this.hooks.push("message.block.completed", { blockType: "reasoning", contentIndex: turn.contentIndex }, turn.eventSessionId, turn.runId);
    }
    turn.contentIndex++;
    turn.activeBlock = null;
  }

  private flushAssistantMessage(turn: ActiveTurnState, stopReason: "stop" | "toolUse" | "aborted"): void {
    if (!turn.messageStarted) return;
    this.closeActiveBlock(turn);
    const content: Array<Record<string, unknown>> = [];
    const reasoning = turn.reasoningParts.join("");
    const text = turn.textParts.join("");
    if (reasoning) content.push({ type: "thinking", thinking: reasoning });
    if (text) content.push({ type: "text", text });
    for (const call of turn.pendingToolCalls) {
      content.push({ type: "toolCall", id: call.id, name: call.name, arguments: call.arguments });
    }
    this.hooks.push("message.completed", {
      message: {
        role: "assistant",
        content,
        stopReason,
        ...(turn.usage ? { usage: turn.usage } : {}),
      },
    }, turn.eventSessionId, turn.runId);

    turn.messageStarted = false;
    turn.contentIndex = 0;
    turn.activeBlock = null;
    turn.textParts = [];
    turn.reasoningParts = [];
    turn.pendingToolCalls = [];
  }

  private finishOpenTools(turn: ActiveTurnState, cancelled: boolean): void {
    for (const tracked of turn.tools.values()) {
      if (!tracked.emittedStart || tracked.finished) continue;
      tracked.finished = true;
      const result = {
        content: [{ type: "text" as const, text: cancelled ? "Cancelled" : "Done" }],
        ...(cancelled ? { isError: true, details: { cancelled: true } } : {}),
      };
      this.hooks.push(cancelled ? "tool.failed" : "tool.completed", {
        toolCallId: tracked.toolCallId,
        toolName: tracked.name,
        result,
        isError: cancelled,
        durationMs: Math.max(0, Date.now() - tracked.startedAt),
      }, turn.eventSessionId, turn.runId);
    }
  }

  private recordUsage(
    slot: AcpSessionSlot,
    turn: ActiveTurnState,
    raw: Record<string, unknown>,
    isContextUpdate: boolean,
  ): void {
    const rawUsed = typeof raw.used === "number" && Number.isFinite(raw.used) && raw.used >= 0 ? Math.round(raw.used) : undefined;
    const rawSize = typeof raw.size === "number" && Number.isFinite(raw.size) && raw.size > 0 ? Math.round(raw.size) : undefined;

    const input = Number(raw.inputTokens ?? raw.input_tokens ?? (!isContextUpdate ? raw.used ?? 0 : 0)) || 0;
    const output = Number(raw.outputTokens ?? raw.output_tokens ?? 0) || 0;
    const rawCacheRead = raw.cachedReadTokens ?? raw.cacheReadTokens ?? raw.cache_read_tokens;
    const cacheRead = Number(rawCacheRead ?? 0) || 0;
    const cacheWrite = Number(raw.cachedWriteTokens ?? raw.cacheWriteTokens ?? raw.cache_write_tokens ?? 0) || 0;
    const cacheReported = typeof rawCacheRead === "number" && Number.isFinite(rawCacheRead);
    const total = Number(raw.totalTokens ?? raw.total_tokens ?? 0) || (input + output + cacheRead + cacheWrite);
    if (!isContextUpdate && (total > 0 || cacheReported)) {
      turn.usage = { input, output, cacheRead, cacheWrite, total, cacheReported };
    }

    const contextTokens = rawUsed ?? (input + cacheRead + cacheWrite > 0 ? Math.round(input + cacheRead + cacheWrite + output) : undefined);
    const contextWindow = rawSize ?? slot.contextUsage?.contextWindow ?? turn.contextWindow;
    if (contextTokens !== undefined && contextWindow > 0) {
      const prev = slot.contextUsage;
      if (!prev || prev.tokens !== contextTokens || prev.contextWindow !== contextWindow) {
        slot.contextUsage = { tokens: contextTokens, contextWindow };
        if (!turn.isolated) {
          this.hooks.push("context.usage", {
            model: turn.modelConfigId,
            tokens: contextTokens,
            contextWindow,
          }, turn.eventSessionId, turn.runId);
        }
      }
    }
  }

  private removePendingApproval(approvalId: string): void {
    for (const [sessionId, pending] of this.pendingApprovalsBySession) {
      if (!pending.delete(approvalId)) continue;
      if (pending.size === 0) this.pendingApprovalsBySession.delete(sessionId);
      return;
    }
  }
}
