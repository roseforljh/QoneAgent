import { readFile } from "node:fs/promises";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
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
import type { ProviderUsageReport } from "../usage-capture.js";
import {
  buildAntigravityCompactionTranscript,
  buildAntigravityHistoryContext,
  COMPACTION_SYSTEM_PROMPT,
  estimateHistoryTokens,
} from "./history.js";
export { buildAntigravityHistoryContext } from "./history.js";
import {
  AntigravityAcpClient,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type AcpMcpServerSpec,
  type AcpParsedConfigOptions,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
} from "./acp-client.js";
import {
  extractAcpContentText,
  extractAcpFileChanges,
  formatAcpToolResult,
  isAcpAutoSafeToolKind,
  isAcpToolTerminalStatus,
  normalizeAcpToolArgs,
  normalizeAcpToolName,
  pickAcpPermissionOption,
  type AcpLocation,
} from "./acp-tool-normalizer.js";
import {
  buildBridgeDisplayNameMap,
  computeBridgeToolsSignature,
  isQoneBridgeToolName,
  QoneAcpMcpBridge,
  type BridgeCallContext,
  type BridgeNativeToolResult,
} from "./mcp-bridge.js";
import {
  captureBeforeSnapshots,
  collectDiskFileChanges,
  extractAcpMutationPaths,
} from "./file-change-tracker.js";
import { resolveAntigravityChildEnv } from "./proxy-env.js";

const log = createLogger("antigravity-runtime");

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
  tools?: ToolDefinition[];
  freshContext?: boolean;
  isolated?: boolean;
  signal?: AbortSignal;
}

interface AcpSessionSlot {
  client: AntigravityAcpClient;
  acpSessionId: string;
  cwd: string;
  sandbox: boolean;
  proxyKey: string;
  toolsSignature: string;
  toolDisplayNames: Map<string, string>;
  parsedConfig: AcpParsedConfigOptions;
  ownRunIds: Set<string>;
  syncedHistoryKeys: Set<string>;
  contextUsage?: { tokens: number; contextWindow: number };
  hasContextUsageUpdate?: boolean;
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
  bridgeResult?: BridgeNativeToolResult;
  accumulatedContent: unknown[];
  fileSnapshots: Map<string, string | null>;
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
  private readonly mcpBridge = new QoneAcpMcpBridge();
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
    return {
      tokens: estimateHistoryTokens(history),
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
    this.mcpBridge.unregisterSession(sessionId);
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
    await this.mcpBridge.close();
  }

  async run(sessionId: string, message: string, opts: AntigravityRunOptions): Promise<void> {
    const modelId = opts.model.startsWith(`${ANTIGRAVITY_PROVIDER_ID}/`)
      ? opts.model.slice(ANTIGRAVITY_PROVIDER_ID.length + 1)
      : opts.model;
    const { slot, isNew } = await this.ensureSession(sessionId, opts.cwd, Boolean(opts.freshContext), opts.tools);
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

  /**
   * 压缩 Antigravity 会话历史：使用当前官方 ACP 模型生成续接摘要并释放旧 ACP 进程，
   * 返回与 QoneAgent `SessionCompactionCheckpoint` 兼容的 `compactionSummary` 结构。
   */
  async compactSession(
    sessionId: string,
    modelName: string,
    history: readonly PersistedPiMessage[] | undefined,
    fallbackContextWindow: number,
    signal?: AbortSignal,
  ): Promise<Array<{ role: "compactionSummary"; summary: string; tokensBefore: number; timestamp: number }>> {
    const transcript = buildAntigravityCompactionTranscript(history);
    if (!transcript) throw new Error("There is no session content to compact");
    const tokensBefore = this.getContextUsage(sessionId, fallbackContextWindow, history).tokens;
    const summary = await this.completeText(
      modelName,
      COMPACTION_SYSTEM_PROMPT,
      `Please compact the following conversation into a continuation summary:\n\n${transcript}`,
      signal,
    );
    if (!summary?.trim()) throw new Error("Antigravity compaction returned an empty summary");
    await this.disposeSession(sessionId);
    return [{
      role: "compactionSummary",
      summary: summary.trim(),
      tokensBefore,
      timestamp: Date.now(),
    }];
  }

  private buildBridgeCallResolver(sessionId: string): (toolName: string) => BridgeCallContext | undefined {
    return (toolName: string) => {
      const slot = this.sessions.get(sessionId);
      const turn = slot?.activeTurn;
      if (!turn) return undefined;
      const displayName = slot.toolDisplayNames.get(toolName) ?? toolName;
      let matched: TrackedTool | undefined;
      for (const tracked of turn.tools.values()) {
        if ((tracked.name === displayName || tracked.name === toolName) && !tracked.finished) matched = tracked;
      }
      const toolCallId = matched?.toolCallId ?? crypto.randomUUID();
      return {
        toolCallId,
        signal: turn.abortController.signal,
        onUpdate: (partial) => {
          this.hooks.push("tool.updated", { toolCallId, toolName: displayName, update: partial }, turn.eventSessionId, turn.runId);
          this.hooks.onTool?.(turn.eventSessionId, turn.runId, "update", displayName, undefined, partial, toolCallId);
        },
        onCompleted: (result) => {
          if (matched) matched.bridgeResult = result;
        },
      };
    };
  }

  private async ensureSession(
    sessionId: string,
    cwd: string,
    freshContext: boolean,
    tools?: readonly ToolDefinition[],
  ): Promise<{ slot: AcpSessionSlot; isNew: boolean }> {
    const sandbox = this.getSandbox();
    const { env, proxyKey } = await resolveAntigravityChildEnv();
    const toolsSignature = computeBridgeToolsSignature(tools);
    const toolDisplayNames = buildBridgeDisplayNameMap(tools);
    const existing = this.sessions.get(sessionId);
    const resolver = this.buildBridgeCallResolver(sessionId);
    if (!freshContext && existing && existing.client.isAlive && existing.cwd === cwd && existing.sandbox === sandbox && existing.proxyKey === proxyKey && existing.toolsSignature === toolsSignature) {
      existing.toolDisplayNames = toolDisplayNames;
      if (tools?.length) this.mcpBridge.updateSession(sessionId, tools, resolver);
      return { slot: existing, isNew: false };
    }
    if (existing) await this.disposeSession(sessionId);

    const binaryPath = await this.resolveBinary();
    const mcpServers: AcpMcpServerSpec[] = [...this.getMcpServers()];
    if (tools?.length) {
      mcpServers.push(await this.mcpBridge.registerSession(sessionId, tools, resolver));
    }
    const client = new AntigravityAcpClient({
      binaryPath,
      cwd,
      sandbox,
      env,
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
        if (current?.client === client) {
          this.sessions.delete(sessionId);
          this.mcpBridge.unregisterSession(sessionId);
        }
      },
    });
    await client.start();
    const created = await client.createSession(cwd, mcpServers);
    const slot: AcpSessionSlot = {
      client,
      acpSessionId: created.sessionId,
      cwd,
      sandbox,
      proxyKey,
      toolsSignature,
      toolDisplayNames,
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
        const delta = extractAcpContentText(update.content);
        if (delta) turn.textParts.push(delta);
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      const delta = extractAcpContentText(update.content);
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
      const delta = extractAcpContentText(update.content);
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
      this.handleToolCall(slot, turn, update, false);
      return;
    }

    if (kind === "tool_call_update") {
      this.handleToolCall(slot, turn, update, true);
      return;
    }

    if (kind === "usage_update") {
      this.recordUsage(slot, turn, update, true);
    }
  }

  private handleToolCall(slot: AcpSessionSlot, turn: ActiveTurnState, update: Record<string, unknown>, isUpdate: boolean): void {
    const toolCallId = typeof update.toolCallId === "string" && update.toolCallId ? update.toolCallId : crypto.randomUUID();
    const existing = turn.tools.get(toolCallId);
    const kind = typeof update.kind === "string" ? update.kind : existing?.kind;
    const rawName = typeof update.name === "string" && update.name ? update.name : undefined;
    const title = typeof update.title === "string" && update.title ? update.title : undefined;
    const locations = Array.isArray(update.locations) ? update.locations as AcpLocation[] : undefined;
    const normalizedName = rawName
      ? normalizeAcpToolName(rawName, kind)
      : existing?.name ?? normalizeAcpToolName(undefined, kind);
    const toolName = slot.toolDisplayNames.get(normalizedName) ?? normalizedName;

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
      accumulatedContent: [],
      fileSnapshots: new Map(),
    };
    const argsImproved = existing && JSON.stringify(existing.args) !== JSON.stringify(normalizedArgs);
    tracked.name = toolName;
    tracked.args = normalizedArgs;
    if (kind) tracked.kind = kind;
    if (update.content !== undefined && update.content !== null) {
      if (Array.isArray(update.content)) tracked.accumulatedContent.push(...update.content);
      else tracked.accumulatedContent.push(update.content);
    }
    const terminal = isAcpToolTerminalStatus(status);
    if (!terminal && !tracked.finished) {
      const mutationPaths = extractAcpMutationPaths(tracked.name, tracked.kind, tracked.args, slot.cwd, locations);
      if (mutationPaths.length) captureBeforeSnapshots(tracked.fileSnapshots, mutationPaths);
    }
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

    if (terminal) {
      if (tracked.finished) return;
      tracked.finished = true;
      const bridgeResult = tracked.bridgeResult;
      const isError = terminal === "failed" || Boolean(bridgeResult?.isError);
      const diskChanges = !bridgeResult?.details ? collectDiskFileChanges(tracked.fileSnapshots) : [];
      const diffContent = tracked.accumulatedContent.length ? tracked.accumulatedContent : update.content;
      const acpChanges = !isError && !bridgeResult?.details
        ? extractAcpFileChanges(tracked.name, tracked.kind, tracked.args, diffContent, update.rawOutput)
        : [];
      const fileChanges = diskChanges.length ? diskChanges : acpChanges;
      const result = bridgeResult
        ? {
            content: bridgeResult.content,
            ...(bridgeResult.details !== undefined ? { details: bridgeResult.details } : {}),
            ...(isError ? { isError: true } : {}),
          }
        : formatAcpToolResult(tracked.name, update.rawOutput, update.content, isError, fileChanges);
      const durationMs = Math.max(0, Date.now() - tracked.startedAt);
      this.hooks.push(isError ? "tool.failed" : "tool.completed", {
        toolCallId,
        toolName: tracked.name,
        result,
        isError,
        durationMs,
      }, turn.eventSessionId, turn.runId);
      // 同步写入标准 Pi toolResult 记录（含 details），保证跨模型切换与中断恢复均可完整还原。
      this.hooks.push("message.completed", {
        message: {
          role: "toolResult",
          toolCallId,
          toolName: tracked.name,
          content: result.content,
          ...(result.details !== undefined ? { details: result.details } : {}),
          isError,
          timestamp: Date.now(),
        },
      }, turn.eventSessionId, turn.runId);
      this.hooks.onTool?.(turn.eventSessionId, turn.runId, "end", tracked.name, tracked.args, result, toolCallId, undefined, durationMs);
      return;
    }

    if (isUpdate && (update.content !== undefined || update.rawOutput !== undefined)) {
      const partial = formatAcpToolResult(tracked.name, update.rawOutput, update.content, false);
      this.hooks.push("tool.updated", { toolCallId, toolName: tracked.name, update: partial }, turn.eventSessionId, turn.runId);
      this.hooks.onTool?.(turn.eventSessionId, turn.runId, "update", tracked.name, undefined, partial, toolCallId);
    }
  }

  private async handlePermissionRequest(turn: ActiveTurnState, request: AcpPermissionRequest): Promise<AcpPermissionOutcome> {
    if (turn.abortController.signal.aborted) return { outcome: "cancelled" };

    // QoneAgent 桥接工具（mcp_qone_*）在桥接层已完整执行 withPermission 审批策略，此处直接放行避免双重弹窗。
    // 完全放行模式，或 auto 模式下的纯只读非敏感操作直接放行。
    if (isQoneBridgeToolName(request.toolCall.name)
      || turn.permissionMode === "full"
      || (turn.permissionMode === "auto" && isAcpAutoSafeToolKind(request))) {
      const allowOption = pickAcpPermissionOption(request.options, true);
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
        if (turn.permissionMode === "auto" && isAcpAutoSafeToolKind(request)) return "allow";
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
    const chosen = pickAcpPermissionOption(request.options, approved);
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
    const usage = turn.usage
      ? {
          input: turn.usage.input,
          output: turn.usage.output,
          cacheRead: turn.usage.cacheRead,
          cacheWrite: turn.usage.cacheWrite,
          totalTokens: turn.usage.total,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        }
      : {
          input: 0,
          output: 0,
          cacheRead: 0,
          cacheWrite: 0,
          totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
        };
    this.hooks.push("message.completed", {
      message: {
        role: "assistant",
        content,
        api: "antigravity-acp",
        provider: ANTIGRAVITY_PROVIDER_ID,
        model: turn.modelId,
        usage,
        stopReason,
        timestamp: Date.now(),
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
      this.hooks.push("message.completed", {
        message: {
          role: "toolResult",
          toolCallId: tracked.toolCallId,
          toolName: tracked.name,
          content: result.content,
          ...(result.details !== undefined ? { details: result.details } : {}),
          isError: cancelled,
          timestamp: Date.now(),
        },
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

    // ACP usage_update 的 used/size 才是真实上下文窗口占用；
    // session/prompt 返回的 usage 是本轮多步工具调用的累计计费 Token（可能数倍于窗口），绝不能覆盖真实窗口占用。
    if (isContextUpdate && rawUsed !== undefined && rawUsed > 0) {
      slot.hasContextUsageUpdate = true;
    }
    const contextWindow = rawSize ?? slot.contextUsage?.contextWindow ?? turn.contextWindow;
    const contextTokens = rawUsed !== undefined
      ? (rawUsed === 0 && (slot.contextUsage?.tokens ?? 0) > 0 ? slot.contextUsage!.tokens : rawUsed)
      : (!slot.hasContextUsageUpdate && input + cacheRead + cacheWrite > 0
          ? Math.min(contextWindow, Math.round(input + cacheRead + cacheWrite + output))
          : undefined);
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
