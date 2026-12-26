import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import {
  ANTIGRAVITY_PROVIDER_ID,
  antigravityContextWindow,
  normalizeThinkingLevelForApi,
  type MessageAttachmentInfo,
  type RunPermissionMode,
  type RunThinkingLevel,
} from "@qone/protocol";
import { ApprovalQueue } from "../permissions.js";
import type { PersistedPiMessage } from "../pi-attachments.js";
import type { ProviderUsageReport } from "../usage-capture.js";
import { FailureFeedback, type ExecutionAdvice } from "../execution-feedback.js";
import { estimateHistoryTokens } from "./history.js";
export { buildAntigravityHistoryContext } from "./history.js";
import { buildPromptBlocks, buildTurnInput, type TurnDeliveryState, type TurnInputOptions } from "./turn-input.js";
import { BRIDGE_CALL_TOOL } from "./deferred-tools.js";
import { TurnPrompts } from "./turn-prompts.js";
import { BackgroundCommandWatch } from "./background-command-watch.js";
import {
  AntigravityAcpClient,
  parseAcpConfigOptions,
  type AcpConfigOption,
  type AcpMcpServerSpec,
  type AcpParsedConfigOptions,
  type AcpPermissionOutcome,
  type AcpPermissionRequest,
} from "./acp-client.js";
import { openAcpSession, toSessionRecord, type AcpSessionStore } from "./session-resume.js";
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
  fitBridgeToolNames,
  isQoneBridgeToolName,
  unwrapAgyMcpCall,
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
import { readAntigravityAccountKey } from "./account.js";
import { collectEvictableIdleSessions, MAX_IDLE_ACP_SESSIONS, touchSessionLru } from "../session-lru.js";

const DEFAULT_IDLE_ACP_TIMEOUT_MS = 10 * 60_000;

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
  executionAdvice?: ExecutionAdvice;
  experienceRun?: import("../memory/experience-run.js").ExperienceLookup;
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
  /** On-demand tool namespaces (see deferred-tools.ts). */
  toolCatalog?: string;
  /** Web access route memory (see web-access-memory.ts). */
  webContext?: string;
  memoryAddition?: TurnInputOptions["memoryAddition"];
  tools?: ToolDefinition[];
  checkSubagents?: (signal: AbortSignal) => Promise<string | undefined>;
  freshContext?: boolean;
  isolated?: boolean;
  signal?: AbortSignal;
}

interface AcpSessionSlot extends TurnDeliveryState {
  client: AntigravityAcpClient;
  acpSessionId: string;
  cwd: string;
  sandbox: boolean;
  proxyKey: string;
  /** Account agy signed in with at spawn; a different one means the process must restart to use it. */
  accountKey: string;
  toolsSignature: string;
  systemPrompt: string;
  toolDisplayNames: Map<string, string>;
  parsedConfig: AcpParsedConfigOptions;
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
  prompts: TurnPrompts;
  commandWatch: BackgroundCommandWatch;
  messageStarted: boolean;
  contentIndex: number;
  activeBlock: "text" | "reasoning" | null;
  textParts: string[];
  reasoningParts: string[];
  pendingToolCalls: Array<{ id: string; name: string; arguments: unknown }>;
  tools: Map<string, TrackedTool>;
  allAssistantText: string[];
  feedback: FailureFeedback;
  usage?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number; cacheReported: boolean };
}

export type { AcpSessionRecord, AcpSessionStore } from "./session-resume.js";

/**
 * Antigravity ACP 会话管理器：
 * 将 QoneAgent 的对话、子代理与审批体系桥接到官方 `agy acp` 协议，
 * 对上层输出与 PiAdapter 完全一致的事件流。
 */
export class AntigravityAcpRuntime {
  private readonly sessions = new Map<string, AcpSessionSlot>();
  /** agy processes still starting, not in `sessions` yet; releasing the session must close these too. */
  private readonly starting = new Map<string, AntigravityAcpClient>();
  private readonly idleTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly closingClients = new Set<Promise<void>>();
  private readonly activeTurnsByRun = new Map<string, { sessionId: string; slot: AcpSessionSlot; turn: ActiveTurnState }>();
  private readonly pendingApprovalsBySession = new Map<string, Set<string>>();
  private readonly approvals = new ApprovalQueue();
  private readonly mcpBridge = new QoneAcpMcpBridge();
  private readonly hooks: AntigravityRuntimeHooks;
  private readonly resolveBinary: () => Promise<string>;
  private readonly getSandbox: () => boolean;
  private readonly store?: AcpSessionStore;
  /** QoneAgent's own instructions (Qone.md and configuration guide), appended to agy's system prompt. */
  private readonly systemPrompt: () => string;
  private readonly maxIdleSessions: number;
  private readonly idleTimeoutMs: number;
  private readonly commandCheckMs?: number;

  constructor(options: { hooks: AntigravityRuntimeHooks; resolveBinary: () => Promise<string>; getSandbox: () => boolean; store?: AcpSessionStore; systemPrompt?: () => string; maxIdleSessions?: number; idleTimeoutMs?: number; commandCheckMs?: number }) {
    this.hooks = options.hooks;
    this.resolveBinary = options.resolveBinary;
    this.getSandbox = options.getSandbox;
    this.store = options.store;
    this.systemPrompt = options.systemPrompt ?? (() => "");
    this.maxIdleSessions = options.maxIdleSessions ?? MAX_IDLE_ACP_SESSIONS;
    this.idleTimeoutMs = options.idleTimeoutMs ?? DEFAULT_IDLE_ACP_TIMEOUT_MS;
    this.commandCheckMs = options.commandCheckMs;
  }

  private clearIdleTimer(sessionId: string): void {
    const timer = this.idleTimers.get(sessionId);
    if (timer) { clearTimeout(timer); this.idleTimers.delete(sessionId); }
  }
  private isSlotBusy = (sessionId: string, slot: AcpSessionSlot) => Boolean(slot.activeTurn || this.pendingApprovalsBySession.get(sessionId)?.size);
  /** 空闲超时后释放 agy 子进程，保留 store 恢复记录以便下次 session/resume。 */
  private scheduleIdleRelease(sessionId: string): void {
    this.clearIdleTimer(sessionId);
    if (this.idleTimeoutMs <= 0) return;
    const timer = setTimeout(() => {
      this.idleTimers.delete(sessionId);
      const slot = this.sessions.get(sessionId);
      if (slot && !this.isSlotBusy(sessionId, slot)) void this.releaseSession(sessionId);
    }, this.idleTimeoutMs);
    timer.unref?.();
    this.idleTimers.set(sessionId, timer);
  }

  hasActiveRun(runId: string): boolean {
    return this.activeTurnsByRun.has(runId);
  }

  hasSession(sessionId: string): boolean {
    return this.sessions.has(sessionId);
  }

  /** agy 上报的上下文占用；进程重启后取恢复记录里的最近值，从未在 agy 运行过才按已持久化历史估算。 */
  getContextUsage(
    sessionId: string,
    fallbackContextWindow: number,
    history?: readonly PersistedPiMessage[],
  ): { tokens: number; contextWindow: number } {
    const reported = this.sessions.get(sessionId)?.contextUsage ?? this.store?.get(sessionId)?.contextUsage;
    if (reported) return { ...reported, contextWindow: Math.min(reported.contextWindow, fallbackContextWindow > 0 ? fallbackContextWindow : reported.contextWindow) };
    return {
      tokens: estimateHistoryTokens(history),
      contextWindow: fallbackContextWindow > 0 ? fallbackContextWindow : 1_048_576,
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

  /** 在活动会话运行期间直接向 ACP 发送补充提示（ACP 原生支持 steering），回合会等它处理完才结束。 */
  async steer(sessionId: string, message: string, attachments?: MessageAttachmentInfo[]): Promise<boolean> {
    const slot = this.sessions.get(sessionId);
    const turn = slot?.activeTurn;
    if (!slot || !turn || !slot.client.isAlive) return false;
    const blocks = attachments?.length ? await buildPromptBlocks(message, attachments, Boolean(slot.client.capabilities?.promptCapabilities?.image)) : [{ type: "text", text: message }];
    if (slot.activeTurn !== turn || turn.abortController.signal.aborted || !slot.client.isAlive) return false;
    turn.prompts.steer(blocks, Boolean(this.pendingApprovalsBySession.get(sessionId)?.size));
    return true;
  }

  /** End the ACP session and forget it: the next turn starts a new ACP session from the persisted history. */
  async disposeSession(sessionId: string): Promise<void> {
    this.store?.set(sessionId, undefined);
    await this.releaseSession(sessionId);
  }

  /** Stop the agy process but keep the resume record, e.g. when only its tools or environment changed. */
  private async releaseSession(sessionId: string): Promise<void> {
    this.clearIdleTimer(sessionId);
    const clients = [this.sessions.get(sessionId)?.client, this.starting.get(sessionId)];
    this.sessions.delete(sessionId);
    this.starting.delete(sessionId);
    this.mcpBridge.unregisterSession(sessionId);
    const pending = this.pendingApprovalsBySession.get(sessionId);
    if (pending) {
      for (const approvalId of pending) this.approvals.reject(approvalId);
      this.pendingApprovalsBySession.delete(sessionId);
    }
    for (const client of clients) {
      if (!client) continue;
      // 旧 ACP 进程与新会话完全隔离，后台异步关闭以避免阻塞编辑撤回等交互路径。
      const closing = client.close()
        .catch(() => undefined)
        .finally(() => { this.closingClients.delete(closing); });
      this.closingClients.add(closing);
    }
  }

  /** Runtime shutdown: stop every agy process but keep resume records so the next launch continues each session. */
  async disposeAll(): Promise<void> {
    const ids = new Set([...this.sessions.keys(), ...this.starting.keys()]);
    await Promise.all([...ids].map((id) => this.releaseSession(id)));
    if (this.closingClients.size > 0) {
      await Promise.all([...this.closingClients]);
    }
    await this.mcpBridge.close();
  }

  /** Stop agy processes between turns (e.g. after an account switch); running turns finish and restart on their next turn. */
  async releaseIdle(): Promise<void> {
    await Promise.all([...this.sessions].filter(([, slot]) => !slot.activeTurn).map(([id]) => this.releaseSession(id)));
  }

  async run(sessionId: string, message: string, opts: AntigravityRunOptions): Promise<void> {
    const modelId = opts.model.startsWith(`${ANTIGRAVITY_PROVIDER_ID}/`)
      ? opts.model.slice(ANTIGRAVITY_PROVIDER_ID.length + 1)
      : opts.model;
    const { slot, isNew } = await this.ensureSession(sessionId, opts.cwd, Boolean(opts.freshContext), opts.tools, opts.signal);
    if (opts.signal?.aborted) this.scheduleIdleRelease(sessionId); // Stopped while agy was starting: never send the message.
    opts.signal?.throwIfAborted();
    const input = buildTurnInput(slot, {
      message,
      history: opts.history,
      extraContext: opts.extraContext,
      toolCatalog: opts.toolCatalog,
      webContext: opts.webContext,
      memoryAddition: opts.memoryAddition,
      hasAttachments: Boolean(opts.attachments?.length),
      contextless: Boolean(opts.freshContext || opts.isolated),
    }, isNew);
    const effectiveMessage = input.text;
    slot.ownRunIds.add(opts.runId);
    if (!opts.freshContext && !opts.isolated) this.store?.set(sessionId, toSessionRecord(slot));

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
      contextWindow: typeof opts.contextWindow === "number" && opts.contextWindow > 0 ? opts.contextWindow : antigravityContextWindow(modelId),
      permissionMode: opts.permissionMode,
      isolated: Boolean(opts.isolated),
      abortController,
      prompts: new TurnPrompts((blocks) => slot.client.prompt(slot.acpSessionId, blocks)),
      commandWatch: new BackgroundCommandWatch(
        () => this.pendingApprovalsBySession.get(sessionId)?.size ? [] : [...turn.tools.values()].filter((tool) => !tool.finished),
        (prompt) => {
          this.flushAssistantMessage(turn, "stop");
          turn.allAssistantText.push("\n\n");
          void this.steer(sessionId, prompt);
        }, this.commandCheckMs),
      messageStarted: false,
      contentIndex: 0,
      activeBlock: null,
      textParts: [],
      reasoningParts: [],
      pendingToolCalls: [],
      tools: new Map(),
      allAssistantText: [],
      feedback: new FailureFeedback(),
    };
    slot.activeTurn = turn;
    this.activeTurnsByRun.set(opts.runId, { sessionId, slot, turn });

    try {
      await this.applySessionOptions(slot, modelId, opts.thinking);
      if (!opts.isolated) {
        this.hooks.executionModel?.(opts.runId, `${ANTIGRAVITY_PROVIDER_ID}/${modelId}`);
      }

      this.hooks.push("turn.started", {}, opts.eventSessionId, opts.runId);
      // Persist the memory-augmented user message on the run's user row, as Pi does on message_end.
      if (input.userMessage) this.hooks.push("message.completed", { message: input.userMessage }, opts.eventSessionId, opts.runId);
      this.hooks.push("model.request.started", {}, opts.eventSessionId, opts.runId);

      let promptBlocks: Array<Record<string, unknown>> | undefined = await buildPromptBlocks(effectiveMessage, opts.attachments, Boolean(slot.client.capabilities?.promptCapabilities?.image));
      while (!abortController.signal.aborted) {
        if (promptBlocks) turn.prompts.send(promptBlocks);
        const result = await turn.prompts.settle();
        if (result.usage) this.recordUsage(slot, turn, result.usage, false);
        this.finishOpenTools(turn, abortController.signal.aborted);
        const cancelled = result.stopReason === "cancelled" || abortController.signal.aborted;
        this.flushAssistantMessage(turn, cancelled ? "aborted" : "stop");
        if (cancelled || (result.stopReason && result.stopReason !== "end_turn")) break;
        promptBlocks = turn.prompts.takeHeld();
        const reminder = promptBlocks ? undefined : await opts.checkSubagents?.(abortController.signal);
        if (reminder) promptBlocks = [{ type: "text", text: reminder }];
        if (!promptBlocks && !turn.prompts.pending) break;
        this.hooks.push("model.request.started", {}, opts.eventSessionId, opts.runId);
      }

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
      turn.commandWatch.stop();
      opts.signal?.removeEventListener("abort", onExternalAbort);
      if (slot.activeTurn === turn) slot.activeTurn = undefined;
      this.activeTurnsByRun.delete(opts.runId);
      if (opts.freshContext || opts.isolated) {
        await this.disposeSession(sessionId);
      } else {
        this.persistSession(sessionId, slot);
        this.scheduleIdleRelease(sessionId);
      }
    }
  }

  /**
   * Compact with agy's own `/compact` command inside this conversation's ACP session: the official
   * harness summarizes its own context. Qone never runs agy as a summarizer or text-completion backend,
   * which the Antigravity terms (section 6b) forbid.
   */
  async compactSession(sessionId: string, signal?: AbortSignal): Promise<void> {
    const live = this.sessions.get(sessionId);
    const record = this.store?.get(sessionId);
    if (!live?.client.isAlive && !record) throw new Error("This conversation has no Antigravity context to compact yet");
    const slot = live?.client.isAlive ? live : (await this.ensureSession(sessionId, record!.cwd, false)).slot;
    const onAbort = () => slot.client.cancel(slot.acpSessionId);
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      await slot.client.prompt(slot.acpSessionId, [{ type: "text", text: "/compact" }]);
      // agy /compact 上报的 usage_update 是压缩摘要调用本身（含压缩前完整输入），并非压缩后剩余上下文；
      // 置为 0 以等待下一轮真实对话上报压缩后的实际占用，避免切会话后回退到未压缩历史估算或展示压缩前高占比。
      slot.contextUsage = { tokens: 0, contextWindow: slot.contextUsage?.contextWindow ?? 1_048_576 };
    } finally {
      signal?.removeEventListener("abort", onAbort);
      this.persistSession(sessionId, slot);
      if (!slot.activeTurn) this.scheduleIdleRelease(sessionId);
    }
  }

  /** Saves the resume record with agy's latest context usage, unless the session was disposed meanwhile. */
  private persistSession(sessionId: string, slot: AcpSessionSlot): void {
    if (this.sessions.get(sessionId) === slot) this.store?.set(sessionId, toSessionRecord(slot));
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
        experience: () => this.hooks.experienceRun?.(turn.runId),
        onCompleted: (result) => {
          if (matched) matched.bridgeResult = result;
        },
        feedback: (args, result) => turn.feedback.failed(displayName, args, result,
          (tool, reason, input) => this.hooks.executionAdvice?.(ANTIGRAVITY_PROVIDER_ID, turn.modelId, tool, reason, input)),
      };
    };
  }

  private async ensureSession(sessionId: string, cwd: string, freshContext: boolean, tools?: readonly ToolDefinition[], signal?: AbortSignal): Promise<{ slot: AcpSessionSlot; isNew: boolean }> {
    const sandbox = this.getSandbox();
    const [{ env, proxyKey }, accountKey] = await Promise.all([resolveAntigravityChildEnv(), readAntigravityAccountKey()]);
    const bridgedTools = tools?.length ? fitBridgeToolNames(tools) : [];
    const toolsSignature = computeBridgeToolsSignature(bridgedTools);
    const toolDisplayNames = buildBridgeDisplayNameMap(bridgedTools);
    const existing = this.sessions.get(sessionId);
    const resolver = this.buildBridgeCallResolver(sessionId);
    const systemPrompt = this.systemPrompt();
    if (!freshContext && existing && existing.client.isAlive && existing.cwd === cwd && existing.sandbox === sandbox && existing.proxyKey === proxyKey && existing.accountKey === accountKey && existing.toolsSignature === toolsSignature && existing.systemPrompt === systemPrompt) {
      this.clearIdleTimer(sessionId);
      touchSessionLru(this.sessions, sessionId, existing);
      existing.toolDisplayNames = toolDisplayNames;
      if (bridgedTools.length) this.mcpBridge.updateSession(sessionId, bridgedTools, resolver);
      return { slot: existing, isNew: false };
    }
    const binaryPath = await this.resolveBinary();
    signal?.throwIfAborted();
    if (freshContext) await this.disposeSession(sessionId);
    else await this.releaseSession(sessionId);

    const mcpServers: AcpMcpServerSpec[] = bridgedTools.length
      ? [await this.mcpBridge.registerSession(sessionId, bridgedTools, resolver)]
      : [];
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
    this.starting.set(sessionId, client);
    const { created, record } = await client.start()
      .then(() => openAcpSession(client, this.store, sessionId, cwd, freshContext, mcpServers, systemPrompt))
      .catch(async (error: unknown) => {
        // Once released, the bridge registration may already belong to a newer start.
        if (this.starting.get(sessionId) === client) await this.releaseSession(sessionId);
        await client.close().catch(() => undefined);
        throw error;
      });
    if (this.starting.get(sessionId) !== client) throw new Error("run aborted");
    this.starting.delete(sessionId);
    const slot: AcpSessionSlot = {
      client, acpSessionId: created.sessionId, cwd, sandbox, proxyKey, accountKey, toolsSignature, systemPrompt, toolDisplayNames,
      parsedConfig: parseAcpConfigOptions(created.configOptions),
      ownRunIds: new Set(record?.ownRunIds),
      syncedHistoryKeys: new Set(),
      syncedAt: record?.syncedAt ?? 0,
      catalogKey: record?.catalogKey,
      webContextKey: record?.webContextKey,
      contextUsage: record?.contextUsage,
    };
    touchSessionLru(this.sessions, sessionId, slot);
    // 驱逐超出上限的最旧空闲 agy 进程，保留恢复记录控制常驻内存。
    for (const staleId of collectEvictableIdleSessions(this.sessions, sessionId, (id, item) => this.isSlotBusy(id, item), this.maxIdleSessions)) {
      void this.releaseSession(staleId);
    }
    return { slot, isNew: !record };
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

  private handleSessionUpdate(slot: AcpSessionSlot, update: Record<string, unknown>): void {
    const kind = String(update.sessionUpdate ?? "");
    if (kind === "config_option_update" && Array.isArray(update.configOptions)) {
      slot.parsedConfig = parseAcpConfigOptions(update.configOptions as AcpConfigOption[]);
      return;
    }
    const turn = slot.activeTurn;
    if (!turn) {
      // 回合外（如 /compact）的 usage_update 为摘要请求自身计费占用，不覆盖上下文窗口用量。
      return;
    }

    if (kind !== "tool_call_update" || isAcpToolTerminalStatus(String(update.status))) turn.commandWatch.touch();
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
    // agy reports a bridged tool as its generic `call_mcp_tool`; show and record the tool it runs.
    const agyCall = unwrapAgyMcpCall(update.name, update.rawInput ?? update.args);
    const rawName = agyCall?.name ?? (typeof update.name === "string" && update.name ? update.name : undefined);
    const title = !agyCall && typeof update.title === "string" && update.title ? update.title : undefined;
    const locations = Array.isArray(update.locations) ? update.locations as AcpLocation[] : undefined;
    const normalizedName = rawName
      ? normalizeAcpToolName(rawName, kind)
      : existing?.name ?? normalizeAcpToolName(undefined, kind);

    const rawInput = agyCall
      ? agyCall.input
      : update.rawInput !== undefined && update.rawInput !== null
        ? update.rawInput
        : update.args !== undefined && update.args !== null
          ? update.args
          : undefined;
    // A deferred tool run through call_tool is shown and recorded as that tool, exactly like a direct call.
    const viaCallTool = normalizedName === BRIDGE_CALL_TOOL;
    const callInput = viaCallTool && rawInput && typeof rawInput === "object" ? rawInput as { name?: unknown; arguments?: unknown } : undefined;
    const callTarget = typeof callInput?.name === "string" && callInput.name ? callInput.name : undefined;
    const toolName = callTarget
      ? slot.toolDisplayNames.get(callTarget) ?? callTarget
      : viaCallTool && existing ? existing.name : slot.toolDisplayNames.get(normalizedName) ?? normalizedName;
    const toolInput = callTarget ? callInput?.arguments ?? {} : rawInput;
    // agy's title describes the call_tool wrapper ("Run mcp_qone_call_tool"), not the tool it runs.
    const toolTitle = viaCallTool ? undefined : title;
    const normalizedArgs = toolInput !== undefined || toolTitle || locations?.length
      ? normalizeAcpToolArgs(toolName, toolInput ?? existing?.args, toolTitle, locations)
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
      || unwrapAgyMcpCall(request.toolCall.name, request.toolCall.rawInput)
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
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 };
    const { input, output, cacheRead, cacheWrite, total: totalTokens } = turn.usage ?? none;
    const usage = { input, output, cacheRead, cacheWrite, totalTokens, cost: none };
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
    // agy reports the base model window (1M) for every model; Antigravity's documented window is the cap.
    const contextWindow = Math.min(rawSize ?? turn.contextWindow, turn.contextWindow);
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
