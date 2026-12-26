import {
  createAgentSession,
  createReadTool, createPowerShellTool, createFindTool, createLsTool,
  SessionManager, SettingsManager,
  type AgentSession, type ToolDefinition, type ResourceLoader,
  ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Credential, CredentialStore, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import { retryAssistantCall, type RetryPolicy } from "@earendil-works/pi-ai";
import { rm } from "node:fs/promises";
import { ANTIGRAVITY_PROVIDER_ID, LOCAL_LLM_PROVIDER_ID, antigravityContextWindow, detectImageModel, normalizeThinkingLevelForApi, supportsMemorySummary, type AgentEvent, type ImageApiFormat, type MessageAttachmentInfo, type ModelConfigInfo, type ProviderApiType, type RunPermissionMode, type RunThinkingLevel, type SubagentRuntimeConfig } from "@qone/protocol";
import { fitLocalMemory, localBackgroundOptions, localProvider } from "./local-llm/provider.js";
import { waitForBackgroundLoad } from "./local-llm/server.js";
import { createLogger } from "@qone/shared";
import { subscribeSessionEvents } from "./pi-session-events.js";
import { createSubagentFinalizationCheck, installSubagentFinalizationGuard } from "./subagent-finalization-guard.js";
import { delegationPolicy, type DelegationTurn } from "./subagent-delegation.js";
import { subagentRoster } from "./subagents.js";
import { contextTokens, subscribeContextUsage } from "./context-usage.js";
import { SessionInputQueue } from "./session-input-queue.js";
import { SIDE_CHAT_INSTRUCTIONS } from "./side-conversation.js";
import { createFileChangeTools, ReadNotices } from "./file-change-tools.js";
import { createMediaTools, createInternalTools, mediaToolHostFor } from "./pi-tool-kit.js";
import { ApprovalQueue, withPermission, type PermissionRuleStore } from "./permissions.js";
import { withBrowserSessionId } from "./app-opencli-bridge.js";
import { withToolSession } from "./tool-session.js";
import { elevatedPowerShell } from "./elevated-powershell.js";
import { createResourceLoader, sessionResourceLoader } from "./skills.js";
import { runImageGeneration, runSpeechGeneration, runVideoGeneration, type GenerationContext } from "./media-generation-runner.js";
import { createSubagentTools } from "./subagent-tools.js";
import type { SubagentSelection } from "./subagent-selection.js";
import { googleMediaContent, isGoogleGeminiApi } from "./google-media.js";
import { createConfiguredModelStream } from "./pi-provider-stream.js";
import { ModelMetadataResolver } from "./model-resolver.js";
import { configuredCapabilities } from "./media-capabilities.js";
import { createPiSessionEntries, imageContent, materializeModelInputs, promptWithAttachments, videoAttachmentNotice, type PersistedPiMessage } from "./pi-attachments.js";
import type { DouyinBridge } from "./douyin-bridge.js";
import { assertModelToolNames, extractTextContent, fetchProviderModels, splitModelName } from "./pi-message-utils.js";
import { prepareTitlePrompt } from "./session-title.js";
import { applyToolExposure, usedToolNames } from "./tool-exposure.js";
import { compactionReserveTokens, DEFAULT_PI_COMPACTION_PREFERENCES, normalizePiCompactionPreferences, type PiCompactionPreferences } from "./pi-compaction.js";
import type { AppMediaService } from "./app-media-service.js";
import type { EmbeddedOpenCliRunner } from "./browser-sync.js";
import { promptPiRun } from "./pi-run-prompt.js";
import { executionContextExtension, formatAntigravityExecutionEnvironment, stabilizeServerTargets, type ServerExecutionTarget } from "./execution-context.js";
import { captureCompactedContext } from "./session-compaction.js";
import { createSpillSearchTool } from "./output-spill-index.js";
import { failStalledOutput } from "./stream-stall.js";
import { observeRequestUsage, observeStreamResult, type ProviderUsageReport } from "./usage-capture.js";
import { executionAdviceExtension } from "./execution-advice.js";
import { codemodeGrep } from "./codemode-grep.js";
import type { ExecutionAdvice } from "./execution-feedback.js";
import { chunkedCompactionExtension } from "./compaction-chunking.js";
import { contextDedupeExtension } from "./context-dedupe.js";
import { MEMORY_GUIDANCE } from "./memory/memory-service.js";
import { memoryDeliveryExtension, type MemoryAddition, type MemoryDelivery } from "./memory/memory-context.js";
import { collectEvictableIdleSessions, touchSessionLru } from "./session-lru.js";
import type { BackgroundShellJobs } from "./background-shell.js";
import type { SecretInputs } from "./secret-input.js";
import type { AntigravityAcpRuntime, AntigravityRuntimeHooks } from "./antigravity/acp-runtime.js";
import { createAntigravityCodemodeTool } from "./antigravity/codemode-bridge.js";
import { formatDeferredToolCatalog } from "./antigravity/deferred-tools.js";
import { projectAntigravityForPi } from "./antigravity/history.js";
import { readGlobalInstructions } from "./global-instructions.js";
import { withCurrentPath } from "./tool-path.js";

const log = createLogger("pi-adapter");
/** Pi's default retry settings (settings.retry), applied to background completions. */
const BACKGROUND_RETRY: RetryPolicy = { enabled: true, maxRetries: 3, baseDelayMs: 2_000 };
export const PI_REQUEST_OVERRIDES = { httpIdleTimeoutMs: 0 } as const;
export { compactionReserveTokens, DEFAULT_PI_COMPACTION_PREFERENCES, normalizePiCompactionPreferences } from "./pi-compaction.js";
export type { PiCompactionPreferences } from "./pi-compaction.js";

const isOfficialAnthropic = (model: { api: string; baseUrl: string }) => {
  if (model.api !== "anthropic-messages") return false;
  try { return new URL(model.baseUrl).hostname.toLowerCase() === "api.anthropic.com"; }
  catch { return false; }
};

type EmitFn = (event: AgentEvent) => void;
type RunEmitFn = (type: string, payload: unknown) => void;
type DelegateSubagent = (input: SubagentSelection & { parentSessionId: string; parentRunId: string; parentSubagentId?: string; depth?: number; toolCallId: string; task: string; title: string; reason: string; expectedResult: string; mediaAttachment?: MessageAttachmentInfo & { temporary?: boolean }; fallbackModel?: string; permissionMode: RunPermissionMode; serverIds?: string[]; background?: boolean; signal?: AbortSignal }) => Promise<string>;
type SubagentController = import("./subagent-runner.js").SubagentController;

export interface GoalRuntimeBridge {
  get(sessionId: string, goalId: string, epoch: number, runId: string): unknown;
  complete(sessionId: string, goalId: string, epoch: number, runId: string, summary: string): unknown;
  blocked(sessionId: string, goalId: string, epoch: number, runId: string, reason: string, evidence: string): unknown;
  wait(sessionId: string, goalId: string, epoch: number, runId: string, reason: string, resumeAfterMs?: number): unknown;
}

export { imageContent, promptWithAttachments, createPiSessionEntries } from "./pi-attachments.js";
export type { PersistedPiMessage } from "./pi-attachments.js";

interface PiAdapterHooks {
  onMessage?: (sessionId: string, runId: string, role: "assistant" | "tool", content: string) => void;
  onAssistantFinal?: (sessionId: string, runId: string, content: string) => void;
  onTool?: (sessionId: string, runId: string, phase: "start" | "update" | "end", name: string, args?: unknown, result?: unknown, toolCallId?: string, parentToolCallId?: string, durationMs?: number) => void;
  webAccessContext?: (sessionId: string, task?: string) => string;
  /** Long-term memory for top-level conversations only; side chats and subagents never read or write it. */
  memoryContext?: (sessionId: string, message: string, modelName?: string) => string;
  memoryAddition?: (sessionId: string, runId: string, delivery: MemoryDelivery) => MemoryAddition | undefined;
  memoryTools?: (sessionId: string) => ToolDefinition[];
  /** Raw provider usage for the execution statistics page; exactly once per completed model request. */
  usageObserved?: (sessionId: string | undefined, usage: ProviderUsageReport, source: "chat" | "memory" | "other") => void;
  executionAdvice?: ExecutionAdvice;
  experienceRun?: import("./memory/experience-run.js").ExperienceLookup;
  executionLearning?: Parameters<typeof executionAdviceExtension>[1];
  executionModel?: (runId: string, model: string) => void;
  /** The chat a side conversation was opened from, so its usage is not lost or misattributed. */
  sideConversationOwner?: (sideSessionId: string) => string | undefined;
  deliveryTools?: (sessionId: string, workspacePath: string, activeRunId: () => string | undefined) => ToolDefinition[];
  /** Secrets typed straight into Qone: the prompt tool, shell variables, and output masking. */
  secrets?: Pick<SecretInputs, "tool" | "env" | "wrap">;
  /** The user's SSH servers; they go through the normal approval wrapper. */
  serverTools?: (workspacePath: string, serverIds: readonly string[], sessionId: string) => ToolDefinition[];
  serverSummary?: (serverIds: readonly string[]) => string;
  serverTargets?: (serverIds: readonly string[]) => ServerExecutionTarget[];
  onCustomEntry?: (sessionId: string, entry: unknown) => void;
  onAutomaticCompaction?: (sessionId: string, runId: string, context: unknown[]) => void;
  onGeneratedMedia?: (sessionId: string, runId: string, data: Uint8Array | ReadableStream<Uint8Array>, mimeType: string, extension: string, signal: AbortSignal) => Promise<string>;
}

/**
 * 隔离会话（如团队模式成员执行）：不读写会话库、记忆、子代理与后台任务，
 * 工具调用先经 gate 判定，返回拒绝原因时在审批前直接拒绝。
 */
export interface IsolatedSessionPolicy {
  gate(toolName: string, args: unknown): string | undefined;
  /** 会话专属的内部工具（不经审批），用于提交结构化结果。 */
  tools?: ToolDefinition[];
  /** 稳定的缓存复用键（例如按群聊 ID），用于 prompt_cache_key 与服务器状态稳定化，与并发隔离用 sessionId 解耦。 */
  cacheKey?: string;
}

export class PiAdapter {
  private isSideConversation: (sessionId: string) => boolean = () => false;
  setSideConversationResolver(resolve: (sessionId: string) => boolean) { this.isSideConversation = resolve; }
  private isolatedSession: (sessionId: string) => IsolatedSessionPolicy | undefined = () => undefined;
  setIsolatedSessionResolver(resolve: (sessionId: string) => IsolatedSessionPolicy | undefined) { this.isolatedSession = resolve; }
  private emit: EmitFn;
  private sessions = new Map<string, AgentSession>();
  private runs = new Map<string, AgentSession>();
  private activeRunIds = new Map<string, string>();
  private readonly sessionInputs = new SessionInputQueue();
  private runModes = new Map<string, RunPermissionMode>();
  /** Mode of the ended turn whose script still runs in the background, and the sessions such scripts call tools through. */
  private scriptModes = new Map<string, RunPermissionMode>();
  private scriptSessions = new Map<string, AgentSession[]>();
  private sessionEpochs = new Map<string, object>();
  private stoppedRuns = new Set<string>();
  private forceRejects = new Map<string, (reason: Error) => void>();
  private seq = 0;
  private customTools: ToolDefinition[] = [];
  private toolScopes = new WeakMap<AgentSession, string>();
  private sessionServerTargets = new Map<string, readonly ServerExecutionTarget[]>();
  /** 隔离会话的服务器状态稳定快照，与主会话分池，避免一次性或高频团队键挤出普通会话的 256 槽位。 */
  private isolatedServerTargets = new Map<string, readonly ServerExecutionTarget[]>();
  private staleSessions = new Set<string>();
  /** 复用已学习的网关 Schema 降级映射，避免模型配置刷新后再次触发 400 并改变工具前缀。 */
  private readonly streamConfiguredModel = createConfiguredModelStream();
  private approvals = new ApprovalQueue();
  private pendingApprovalIds = new Map<string, Set<string>>();
  private hooks: PiAdapterHooks;
  private delegateSubagent?: DelegateSubagent;
  private subagentController?: SubagentController;
  private backgroundShell?: BackgroundShellJobs;
  private subagentPolicy?: () => SubagentRuntimeConfig;
  private delegationTurns = new Map<string, DelegationTurn>();
  private resourceLoaders = new Map<string, ResourceLoader>();
  private resourceLoaderLoads = new Map<string, Promise<ResourceLoader>>();
  private sessionResourceKeys = new Map<string, string>();
  private modelRuntime?: ModelRuntime;
  private modelRuntimeLoad?: Promise<ModelRuntime>;
  private async ensureModelRuntime(): Promise<ModelRuntime> {
    if (this.modelRuntime) return this.modelRuntime;
    const store = new Map<string, Credential>();
    // 使用轻量纯对象内存凭据库，避免 esbuild 对 pi-ai 懒初始化 class 裁剪导致的运行时构造失败，且绝不触碰 ~/.pi/agent 磁盘文件。
    const credentials: CredentialStore = {
      async read(providerId) { return store.get(providerId); },
      async list() { return [...store.entries()].map(([providerId, credential]) => ({ providerId, type: credential.type })); },
      async modify(providerId, fn) {
        const next = await fn(store.get(providerId));
        if (next === undefined) store.delete(providerId);
        else store.set(providerId, next);
        return next;
      },
      async delete(providerId) { store.delete(providerId); },
    };
    const loading = this.modelRuntimeLoad ??= ModelRuntime.create({
      allowModelNetwork: false,
      refreshOnCreate: false,
      modelsPath: null,
      credentials,
    });
    try { return this.modelRuntime ??= await loading; }
    finally { if (this.modelRuntimeLoad === loading) this.modelRuntimeLoad = undefined; }
  }
  private thinkingLevels = new Map<string, ThinkingLevel>();
  private modelApiTypes = new Map<string, ProviderApiType>();
  private modelApiKeys = new Map<string, string>();
  private configuredModelConfigs: ModelConfigInfo[] = [];
  private configuredModelConfigFingerprint = "";
  private queuedModelConfigFingerprint?: string;
  private imageModelConfigs = new Map<string, ModelConfigInfo>();
  private speechModelConfigs = new Map<string, ModelConfigInfo>();
  private videoModelConfigs = new Map<string, ModelConfigInfo>();
  private antigravityModelConfigs = new Map<string, ModelConfigInfo>();
  private antigravityRuntime?: AntigravityAcpRuntime;
  private generationRunControllers = new Map<string, AbortController>();
  private videoTempDirs = new Map<string, Set<string>>();
  private downloadedVideoPaths = new Map<string, Map<string, string>>();
  private mediaAttachmentRefs = new Map<string, Map<string, MessageAttachmentInfo>>();
  private mediaRunControllers = new Map<string, AbortController>();
  private sessionFinalizers = new WeakMap<AgentSession, (runId: string) => void>();
  private registerMediaDirectory(runId: string, directory: string): void {
    const directories = this.videoTempDirs.get(runId) ?? new Set<string>();
    directories.add(directory);
    this.videoTempDirs.set(runId, directories);
  }

  private rememberVideoAttachments(runId: string, attachments: readonly MessageAttachmentInfo[] | undefined): string {
    const refs = this.mediaAttachmentRefs.get(runId) ?? new Map<string, MessageAttachmentInfo>();
    const notice = videoAttachmentNotice(attachments, refs);
    if (notice) this.mediaAttachmentRefs.set(runId, refs);
    return notice;
  }
  private goalBridge?: GoalRuntimeBridge;
  private modelConfigurationQueue: Promise<void> = Promise.resolve();
  private readonly sessionSettingsManagers = new Map<string, SettingsManager>();
  private readonly compactingSessions = new Set<string>();
  private compactionPreferences: PiCompactionPreferences;
  private memoryDeliveries = new Map<string, () => MemoryAddition | undefined>();
  private modelMetadataResolver = new ModelMetadataResolver({ providerModelsFetcher: fetchProviderModels });

  constructor(
    emit: EmitFn,
    hooks: PiAdapterHooks = {},
    private permissionRules?: PermissionRuleStore,
    private restoreMessages?: (sessionId: string, currentRunId?: string) => PersistedPiMessage[],
    compactionPreferences: PiCompactionPreferences = DEFAULT_PI_COMPACTION_PREFERENCES,
    private douyinBridge?: DouyinBridge,
    private appMediaService?: AppMediaService,
    private openCli?: EmbeddedOpenCliRunner,
  ) {
    this.emit = emit;
    this.hooks = hooks;
    this.compactionPreferences = normalizePiCompactionPreferences(compactionPreferences);
    this.applyCompactionSettings();
  }

  private compactionOverrides() {
    const modelOverrides = Object.fromEntries(
      (this.modelRuntime?.getModels() ?? [])
        .filter((model) => Number.isSafeInteger(model.contextWindow) && model.contextWindow > 0)
        .map((model) => [model.provider + "/" + model.id, {
          // Pi triggers when contextTokens > contextWindow - reserveTokens.
          // Mapping the user percentage here keeps the UI independent of the
          // model's actual context window while retaining Pi's own compaction.
          reserveTokens: compactionReserveTokens(model.contextWindow, this.compactionPreferences.compactionThreshold),
        }]),
    );
    return {
      compaction: {
        enabled: this.compactionPreferences.autoCompactionEnabled,
        modelOverrides,
      },
    };
  }

  private applyCompactionSettings(): void {
    const overrides = this.compactionOverrides();
    for (const manager of this.sessionSettingsManagers.values()) manager.applyOverrides(overrides);
  }

  setCompactionPreferences(value: PiCompactionPreferences): PiCompactionPreferences {
    this.compactionPreferences = normalizePiCompactionPreferences(value);
    this.applyCompactionSettings();
    for (const session of this.sessions.values()) session.setAutoCompactionEnabled(this.compactionPreferences.autoCompactionEnabled);
    return this.compactionPreferences;
  }

  getCompactionPreferences(): PiCompactionPreferences {
    return { ...this.compactionPreferences };
  }

  // Called once at boot after MCP manager finishes loading.
  async setCustomTools(tools: ToolDefinition[]) {
    this.customTools = tools;
    for (const [sessionId, session] of this.sessions) {
      if (session.isIdle) {
        await this.disposeSession(sessionId, false);
      } else {
        // Do not interrupt an active run. It will be recreated after settling.
        this.staleSessions.add(sessionId);
      }
    }
  }

  async configureModels(configs: ModelConfigInfo[], force = false): Promise<void> {
    // Commands and credential restoration arrive concurrently over NDJSON.
    // Serialize registry replacement so an older, slower /models request
    // cannot overwrite a newer model configuration.
    const snapshot = configs.map((item) => ({ ...item, config: { ...item.config } }));
    const fingerprint = JSON.stringify(snapshot);
    if (!force && (fingerprint === this.configuredModelConfigFingerprint || fingerprint === this.queuedModelConfigFingerprint)) {
      return this.modelConfigurationQueue;
    }
    const operation = this.modelConfigurationQueue.then(() => this.applyModelConfiguration(snapshot));
    this.modelConfigurationQueue = operation.catch(() => undefined);
    this.queuedModelConfigFingerprint = fingerprint;
    return operation.then(() => {
      this.configuredModelConfigFingerprint = fingerprint;
      if (this.queuedModelConfigFingerprint === fingerprint) this.queuedModelConfigFingerprint = undefined;
    }, (error) => {
      if (this.queuedModelConfigFingerprint === fingerprint) this.queuedModelConfigFingerprint = undefined;
      throw error;
    });
  }

  setSubagentDispatcher(dispatcher: DelegateSubagent) {
    this.delegateSubagent = dispatcher;
  }

  setSubagentController(controller: SubagentController) {
    this.subagentController = controller;
  }

  setBackgroundShell(jobs: BackgroundShellJobs) { this.backgroundShell = jobs; }

  /** Only top-level chats: a background result is delivered as a new turn, and a subagent or side chat has none to wake. */
  private backgroundFor(sessionId: string, eventSessionId: string, topLevel: boolean, unattended: boolean) {
    return topLevel ? this.backgroundShell?.toolkit(eventSessionId, { auto: !unattended, blocked: () => Boolean(this.pendingApprovalIds.get(sessionId)?.size) }, (tool) => this.hooks.secrets?.wrap(tool) ?? tool) : undefined;
  }
  private toolMode(sessionId: string): RunPermissionMode { return this.runModes.get(sessionId) ?? this.scriptModes.get(sessionId) ?? "ask"; }
  /** Ends the turn's permission state. A script left in the background keeps the mode it ran under. */
  private clearRunPermissions(sessionId: string): void {
    const mode = this.runModes.get(sessionId);
    if (mode && this.backgroundShell?.hasScripts(sessionId)) this.scriptModes.set(sessionId, mode);
    else this.scriptModes.delete(sessionId);
    this.runModes.delete(sessionId);
    for (const id of this.pendingApprovalIds.get(sessionId) ?? []) this.approvals.reject(id);
    this.pendingApprovalIds.delete(sessionId);
  }

  setSubagentPolicy(policy: () => SubagentRuntimeConfig) { this.subagentPolicy = policy; }

  delegationEnabled(runId: string) {
    const turn = this.delegationTurns.get(runId);
    return turn && !turn.optedOut && turn.policy.level !== "off";
  }

  private delegationTurn(sessionId: string) {
    const runId = this.activeRunIds.get(sessionId);
    return runId ? this.delegationTurns.get(runId) : undefined;
  }

  private rosterFor(policy: DelegationTurn["policy"]): string {
    return policy.level === "off" ? "" : subagentRoster(this.subagentController?.catalog?.());
  }

  private subagentContext(sessionId: string, eventSessionId: string) {
    return {
      eventSessionId, runId: () => this.activeRunIds.get(sessionId), turn: () => this.delegationTurn(sessionId),
      controller: () => this.subagentController, delegate: this.delegateSubagent, push: this.push.bind(this),
      permissionMode: () => this.runModes.get(sessionId) ?? "ask",
      mediaMimeType: (runId: string, path: string) => this.downloadedVideoPaths.get(runId)?.get(path),
      completeText: (preferredModel: string | undefined, system: string, user: string, maxTokens: number, signal: AbortSignal) =>
        this.completeText(undefined, preferredModel, system, user, maxTokens, signal),
    };
  }

  setGoalBridge(bridge: GoalRuntimeBridge) {
    this.goalBridge = bridge;
  }

  setAntigravityRuntime(runtime: AntigravityAcpRuntime) {
    this.antigravityRuntime = runtime;
  }

  antigravityHooks(): AntigravityRuntimeHooks {
    return {
      push: (type, payload, sessionId, runId) => this.push(type, payload, sessionId, runId),
      onMessage: this.hooks.onMessage,
      onAssistantFinal: this.hooks.onAssistantFinal,
      onTool: this.hooks.onTool,
      executionModel: this.hooks.executionModel,
      usageObserved: this.hooks.usageObserved,
      executionAdvice: this.hooks.executionAdvice,
      experienceRun: this.hooks.experienceRun,
    };
  }

  async refreshSkills(): Promise<void> {
    this.resourceLoaders.clear();
    this.resourceLoaderLoads.clear();
    await this.invalidateSessions();
  }

  /** Rebuild sessions on their next run, e.g. after their tool set changes. Active runs are not interrupted. */
  async invalidateSessions(): Promise<void> {
    for (const [sessionId, session] of this.sessions) {
      if (session.isIdle) {
        await this.disposeSession(sessionId, false);
      } else {
        this.staleSessions.add(sessionId);
      }
    }
  }

  private async applyModelConfiguration(configs: ModelConfigInfo[]): Promise<void> {
    this.modelRuntime = await this.ensureModelRuntime();
    this.configuredModelConfigs = configs;
    this.imageModelConfigs = new Map();
    this.speechModelConfigs = new Map();
    this.videoModelConfigs = new Map();
    this.antigravityModelConfigs = new Map();
    const grouped = new Map<string, ModelConfigInfo[]>();
    this.modelApiTypes = new Map(configs.filter((item) => item.enabled).map((item) => [`${item.provider}/${item.model}`, item.config.apiType as ProviderApiType]));
    this.thinkingLevels = new Map(configs.filter((item) => item.enabled).map((item) => {
      const configured = normalizeThinkingLevelForApi(item.config.thinking, item.config.apiType as ProviderApiType);
      const level = configured === "none" ? "off" : configured;
      return [`${item.provider}/${item.model}`, level as ThinkingLevel];
    }));
    for (const config of configs.filter((item) => item.enabled)) {
      if (config.config.apiType === "antigravity-acp" || config.provider === ANTIGRAVITY_PROVIDER_ID) {
        this.antigravityModelConfigs.set(config.id, config);
        this.antigravityModelConfigs.set(`${config.provider}/${config.model}`, config);
        continue;
      }
      grouped.set(config.provider, [...(grouped.get(config.provider) ?? []), config]);
    }
    for (const provider of this.modelRuntime.getRegisteredProviderIds()) if (!grouped.has(provider)) this.modelRuntime.unregisterProvider(provider);
    for (const [provider, models] of grouped) {
      if (provider === LOCAL_LLM_PROVIDER_ID) {
        this.modelRuntime.registerNativeProvider(localProvider(models, this.streamConfiguredModel));
        // Native registration refreshes asynchronously; background completions read the auth snapshot immediately.
        await this.modelRuntime.refresh({ allowNetwork: false });
        continue;
      }
      const resolved = await Promise.all(models.map((item) => this.modelMetadataResolver.resolve({
        provider,
        model: item.model,
        config: { ...item.config, apiType: String(item.config.apiType ?? "openai-compatible") },
        apiKey: this.modelApiKeys.get(provider),
      })));
      for (const [index, item] of models.entries()) {
        // Vertex Gemini is a conversation transport, not a Developer API media-generation endpoint.
        if (resolved[index]!.api === "google-vertex") continue;
        const raw = item.config;
        const metadata = resolved[index]!.metadata;
        const detected = detectImageModel({
          model: item.model,
          provider: item.provider,
          apiType: typeof raw.apiType === "string" ? raw.apiType : undefined,
          imageApiFormat: typeof raw.imageApiFormat === "string" ? raw.imageApiFormat as ImageApiFormat : undefined,
          input: Array.isArray(raw.input) ? raw.input as string[] : undefined,
          output: Array.isArray(raw.output) ? raw.output as string[] : undefined,
          manualInput: Boolean(raw.metadataOverrides && typeof raw.metadataOverrides === "object" && (raw.metadataOverrides as Record<string, unknown>).input === true),
          manualOutput: Boolean(raw.metadataOverrides && typeof raw.metadataOverrides === "object" && (raw.metadataOverrides as Record<string, unknown>).output === true),
          metadata,
        });
        if (detected.isImageModel) {
          // Keep the resolved provider capability in the transient config so
          // the run path uses the same detection result before the UI saves it.
          this.imageModelConfigs.set(item.id, { ...item, config: { ...raw, modelMetadata: metadata } });
        } else if (configuredCapabilities(configs, `${item.provider}/${item.model}`).output.includes("video")) {
          this.videoModelConfigs.set(item.id, { ...item, config: { ...raw, modelMetadata: metadata } });
        } else if (configuredCapabilities(configs, `${item.provider}/${item.model}`).output.includes("audio")) {
          this.speechModelConfigs.set(item.id, { ...item, config: { ...raw, modelMetadata: metadata } });
        }
      }
      const firstResolved = resolved[0]!;
      const streamConfigured = (model: Model<Api>, context: TranscriptContext, options?: SimpleStreamOptions) =>
        this.streamConfiguredModel(model, context, options,
          configuredCapabilities(this.configuredModelConfigs, `${model.provider}/${model.id}`).input);
      const providerModels: Model<Api>[] = models.map((item, index) => {
        const model = resolved[index]!;
        const configuredInput = configuredCapabilities(this.configuredModelConfigs, `${item.provider}/${item.model}`).input;
        return {
          id: item.model,
          name: model.name,
          provider,
          api: model.api as Api,
          baseUrl: model.baseUrl,
          reasoning: model.reasoning,
          input: configuredInput.includes("image") ? ["text", "image"] as ("text" | "image")[] : ["text"] as ("text" | "image")[],
          cost: model.cost,
          contextWindow: model.contextWindow,
          maxTokens: model.maxTokens,
          ...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
          // Pi enables Anthropic message threads only for its own "anthropic" provider id;
          // Qone provider ids are user-defined, so opt in for the official endpoint here.
          ...(model.compat || isOfficialAnthropic(model) ? { compat: ({ ...(isOfficialAnthropic(model) ? { supportsMessageThreads: true } : {}), ...model.compat }) as never } : {}),
          ...(model.samplingParams ? { samplingParams: model.samplingParams } : {}),
        };
      });
      // 同一供应商（如聚合网关）常混配 google / claude / codex / openai-compatible 多种协议；
      // registerProvider 仅拦截与首模型 api 一致的模型，其余模型会绕过 streamConfiguredModel，
      // 因此直接注册原生 Provider 字面量对象（不依赖 pi-ai 懒初始化工厂），确保所有协议均受控。
      this.modelRuntime.registerNativeProvider({
        id: provider,
        name: provider,
        baseUrl: firstResolved.baseUrl,
        auth: {
          apiKey: {
            name: "API key",
            login: async () => { throw new Error("Interactive API key login is not supported"); },
            resolve: async ({ credential, signal }) => {
              signal.throwIfAborted();
              return credential?.key ? { auth: { apiKey: credential.key }, env: credential.env, source: "stored credential" } : undefined;
            },
          },
        },
        getModels: () => providerModels,
        getAllModels: () => providerModels,
        stream: streamConfigured as never,
        streamSimple: streamConfigured,
      });
    }
    this.applyCompactionSettings();
    for (const sessionId of this.sessions.keys()) this.staleSessions.add(sessionId);
  }

  private thinkingLevelForModel(modelName: string): ThinkingLevel | undefined {
    const direct = this.thinkingLevels.get(modelName);
    if (direct) return direct;
    const [provider, model] = splitModelName(modelName);
    return this.thinkingLevels.get(`${provider}/${model}`) ?? this.thinkingLevels.get(`${provider}:${model}`);
  }

  async disposeSession(sessionId: string, includeAntigravity = true): Promise<void> {
    this.sessionEpochs.delete(sessionId);
    const session = this.sessions.get(sessionId);
    this.sessions.delete(sessionId);
    this.sessionSettingsManagers.delete(sessionId);
    this.staleSessions.delete(sessionId);
    // 普通会话需跨重建保留 sessionServerTargets；仅清理无 cacheKey 的一次性隔离会话条目。
    this.isolatedServerTargets.delete(sessionId);
    const key = this.sessionResourceKeys.get(sessionId);
    this.sessionResourceKeys.delete(sessionId);
    if (key && ![...this.sessionResourceKeys.values()].includes(key)) {
      this.resourceLoaders.delete(key);
      this.resourceLoaderLoads.delete(key);
    }
    // A background script still calls tools through its session; the end of a later turn disposes it.
    const sessions = [...this.scriptSessions.get(sessionId) ?? [], ...(session ? [session] : [])], held = this.backgroundShell?.hasScripts(sessionId);
    if (held) this.scriptSessions.set(sessionId, sessions); else this.scriptSessions.delete(sessionId);
    if (!held) for (const item of sessions) await item.dispose();
    if (includeAntigravity && this.antigravityRuntime) await this.antigravityRuntime.disposeSession(sessionId);
  }

  getSessions(): AgentSession[] { return [...this.sessions.values()]; }

  /** Store credentials only in the live process and hand them to Pi's
   * provider runtime. The desktop persists the same value in Credential
   * Manager; it is never written to SQLite. */
  async setSecret(key: string, value: string): Promise<void> {
    const provider = key.startsWith("model.apiKey:") ? key.slice("model.apiKey:".length) : key;
    if (key.startsWith("model.apiKey:")) this.modelApiKeys.set(provider, value);
    this.modelRuntime = await this.ensureModelRuntime();
    await this.modelRuntime.setRuntimeApiKey(provider, value);
    if (key.startsWith("model.apiKey:") && this.configuredModelConfigs.length > 0) {
      this.modelMetadataResolver.invalidateProviderCatalog(provider);
      await this.configureModels(this.configuredModelConfigs, true).catch((error) => {
        log.warn("model metadata refresh failed", { provider, err: String(error) });
      });
    }
  }

  isRunning(sessionId: string): boolean {
    return this.compactingSessions.has(sessionId) || this.activeRunIds.has(sessionId);
  }

  get hasActiveWork() { return this.activeRunIds.size > 0 || this.compactingSessions.size > 0; }
  activeRunId(sessionId: string): string | undefined { return this.activeRunIds.get(sessionId); }

  isDirectGenerationModel(modelName: string): boolean {
    return this.imageModelConfigs.has(modelName) || this.videoModelConfigs.has(modelName) || this.speechModelConfigs.has(modelName);
  }

  /** 解析 Antigravity 模型配置；若后台刚探测到新模型尚未完成落库同步，仍按 antigravity-acp 兜底路由而非错误回落到 Pi。 */
  private resolveAntigravityModel(modelName: string | undefined): ModelConfigInfo | undefined {
    if (!modelName) return undefined;
    const direct = this.antigravityModelConfigs.get(modelName);
    if (direct) return direct;
    const prefix = `${ANTIGRAVITY_PROVIDER_ID}/`;
    if (modelName.startsWith(prefix) && this.antigravityRuntime) {
      const modelId = modelName.slice(prefix.length).trim();
      if (modelId) {
        return {
          id: modelName,
          provider: ANTIGRAVITY_PROVIDER_ID,
          model: modelId,
          enabled: true,
          updatedAt: Date.now(),
          config: {
            providerApiType: "antigravity-acp",
            apiType: "antigravity-acp",
            baseUrl: "",
            maxContext: antigravityContextWindow(modelId),
          },
        };
      }
    }
    return undefined;
  }

  /** `undefined`: an Antigravity session compacted its own context with agy's `/compact`, so Qone keeps its transcript as is. */
  async compactSession(sessionId: string, cwd: string, modelName: string): Promise<unknown[] | undefined> {
    if (this.isRunning(sessionId)) throw new Error("session already has an active run or compaction");
    const agyConfig = this.resolveAntigravityModel(modelName);
    if (agyConfig) {
      if (!this.antigravityRuntime) throw new Error("Antigravity ACP runtime is not initialized");
      this.compactingSessions.add(sessionId);
      try {
        await this.antigravityRuntime.compactSession(sessionId);
        return undefined;
      } finally {
        this.compactingSessions.delete(sessionId);
      }
    }
    this.compactingSessions.add(sessionId);
    try {
      const session = await this.getSession(sessionId, cwd, modelName);
      if (!session.isIdle) throw new Error("session is busy");
      const settings = this.sessionSettingsManagers.get(sessionId)!;
      const keepRecentTokens = settings.getCompactionKeepRecentTokens(session.model);
      // Pi's manual entry point still uses keepRecentTokens. Zero makes the
      // action independent of the automatic threshold and short-chat budget.
      settings.applyOverrides({ compaction: { keepRecentTokens: 0 } });
      try {
        await session.compact();
        return captureCompactedContext(session);
      } finally {
        settings.applyOverrides({ compaction: { keepRecentTokens } });
      }
    } finally {
      this.compactingSessions.delete(sessionId);
      if (this.restoreMessages && !this.isRunning(sessionId)) await this.disposeSession(sessionId);
    }
  }

  async getContextUsage(sessionId: string, cwd: string, modelName: string): Promise<{ tokens: number; contextWindow: number }> {
    const agyConfig = this.resolveAntigravityModel(modelName);
    if (agyConfig) {
      const fallbackWindow = typeof agyConfig.config.maxContext === "number" && agyConfig.config.maxContext > 0
        ? agyConfig.config.maxContext
        : antigravityContextWindow(agyConfig.model);
      const history = this.restoreMessages?.(sessionId);
      return this.antigravityRuntime
        ? this.antigravityRuntime.getContextUsage(sessionId, fallbackWindow, history)
        : { tokens: 0, contextWindow: fallbackWindow };
    }
    const [provider, modelId] = splitModelName(modelName);
    this.modelRuntime = await this.ensureModelRuntime();
    const model = this.modelRuntime.getModel(provider, modelId);
    if (!model) throw new Error(`configured model not found: ${modelName}`);
    const existing = this.sessions.get(sessionId);
    if (!existing && this.isRunning(sessionId)) throw new Error("session context is not ready yet");
    const session = existing && !(this.staleSessions.has(sessionId) && existing.isIdle)
      ? existing
      : await this.getSession(sessionId, cwd, modelName);
    try {
      return { tokens: contextTokens(session), contextWindow: model.contextWindow };
    } finally {
      if (this.restoreMessages && session.isIdle && !this.isRunning(sessionId)) await this.disposeSession(sessionId, false);
    }
  }

  async deleteSecret(key: string): Promise<void> {
    const provider = key.startsWith("model.apiKey:") ? key.slice("model.apiKey:".length) : key;
    if (key.startsWith("model.apiKey:")) this.modelApiKeys.delete(provider);
    this.modelMetadataResolver.invalidateProviderCatalog(provider);
    if (this.modelRuntime) await this.modelRuntime.removeRuntimeApiKey(provider);
    if (key.startsWith("model.apiKey:") && this.configuredModelConfigs.length > 0) {
      await this.configureModels(this.configuredModelConfigs, true).catch((error) => {
        log.warn("model metadata refresh after credential removal failed", { provider, err: String(error) });
      });
    }
  }

  async generateTitle(prompt: string, preferredModel?: string, signal = new AbortController().signal, selection: { modelId?: string; thinking?: RunThinkingLevel } = {}): Promise<string> {
    const system = "Generate a concise conversation title from the user's first message in the same language as the message. Reply immediately with ONLY a raw JSON object: {\"title\":\"...\"}. No markdown fences, no explanation, never answer the user. Keep it under 8 words in English or 16 Chinese characters.";
    const result = await this.completeText(selection.modelId, preferredModel, system, prepareTitlePrompt(prompt), 1024, signal,
      { task: "title", thinking: selection.thinking });
    return result.text.trim();
  }

  /** Tool-free calls never inherit the main conversation's cache key, system prompt or thinking override. */
  async completeText(modelId: string | undefined, preferredModel: string | undefined, systemPrompt: string, prompt: string,
    maxTokens: number, signal: AbortSignal, options?: { task: "memory" | "title" | "dictation"; thinking?: RunThinkingLevel; shrink?: (fraction: number) => string }): Promise<{ text: string; tokens: number }> {
    await this.modelConfigurationQueue;
    signal.throwIfAborted();
    const runtime = await this.ensureModelRuntime();
    const models = this.configuredModelConfigs.filter(config => supportsMemorySummary(config) && !this.isDirectGenerationModel(config.id) && runtime.hasConfiguredAuth(config.provider));
    // A pinned selection never falls back to an unrelated (possibly metered) provider.
    const preferred = preferredModel && splitModelName(preferredModel).join("/");
    const configured = modelId ? models.find(config => config.id === modelId)
      : models.find(config => config.id === preferredModel || `${config.provider}/${config.model}` === preferred) ?? models[0];
    const model = configured && runtime.getModel(configured.provider, configured.model);
    if (!model || !configured) throw new Error(modelId ? `configured memory model unavailable: ${modelId}` : "no authenticated text model available for background tasks");
    const quick = Boolean(options && options.task !== "memory");
    const local = model.provider === LOCAL_LLM_PROVIDER_ID;
    // Automatic model selection may also resolve to local weights, before token counting.
    if (local && (options?.task === "memory" || options?.task === "title")) await waitForBackgroundLoad(model.id, signal);
    const effort = options?.thinking && normalizeThinkingLevelForApi(options.thinking, configured.config.apiType as ProviderApiType);
    const reasoning = model.reasoning && effort && effort !== "none" ? effort : undefined;
    const requestOptions: SimpleStreamOptions = {
      maxTokens: model.maxTokens > 0 ? Math.min(maxTokens, model.maxTokens) : maxTokens,
      cacheRetention: "none", reasoning,
      ...(local && options ? localBackgroundOptions(model, maxTokens, reasoning, options.task) : {}),
    };
    if (local && options?.shrink) {
      prompt = await fitLocalMemory(model, systemPrompt, prompt, requestOptions, AbortSignal.any([signal, AbortSignal.timeout(90_000)]), options.shrink);
    }
    const request = async () => {
      const observed = observeRequestUsage(String(model.api), model, undefined,
        usage => this.hooks.usageObserved?.(undefined, usage, quick ? "other" : "memory"));
      const result = await runtime.completeSimple(model, {
        systemPrompt, messages: [{ role: "user", content: prompt, timestamp: Date.now() }],
      }, { ...requestOptions, signal: AbortSignal.any([signal, AbortSignal.timeout(local ? 180_000 : quick ? 20_000 : 90_000)]),
        onProviderStreamEvent: observed.onProviderStreamEvent,
      });
      observed.reportUsage?.(result.usage);
      return result;
    };
    const response = quick ? await request() : await retryAssistantCall(request, BACKGROUND_RETRY, signal);
    if (response.stopReason === "error" || response.stopReason === "aborted") throw new Error(response.errorMessage || "model request failed");
    return { text: extractTextContent(response), tokens: response.usage.totalTokens || response.usage.input + response.usage.output };
  }

  private push(type: string, payload: unknown, sessionId: string, runId?: string) {
    if (runId && !this.forceRejects.has(runId)) return;
    this.emit({
      eventId: crypto.randomUUID(),
      sequence: this.seq++,
      type,
      sessionId,
      runId,
      timestamp: Date.now(),
      payload,
    });
  }

  private getSession(...args: Parameters<PiAdapter["createSession"]>): Promise<AgentSession> {
    const runId = this.activeRunIds.get(args[0]), owner = runId ? this.forceRejects.get(runId) : undefined;
    const isCurrent = () => !runId || this.activeRunIds.get(args[0]) === runId && this.forceRejects.get(runId) === owner;
    return this.sessionInputs.run(args[0], () => {
      if (!isCurrent()) throw new Error("run aborted");
      return this.createSession(...args).catch(async error => {
        if (!this.sessions.has(args[0]) && isCurrent()) await this.disposeSession(args[0], false);
        throw error;
      });
    });
  }
  private async createSession(sessionId: string, cwd?: string, modelName?: string, thinkingOverride?: RunThinkingLevel, eventSessionId = sessionId, mcpServerId?: string, subagentDepth = 0, subagentRunId?: string, goalId?: string, goalEpoch?: number, goalRunId?: string, serverIds?: string[], freshContext = false): Promise<AgentSession> {
    const scope = [...new Set(serverIds ?? [])].sort();
    const policy = this.delegationTurn(sessionId)?.policy ?? delegationPolicy(this.subagentPolicy?.(), { subagentRunId, subagentDepth });
    const roster = this.rosterFor(policy);
    const scopeKey = JSON.stringify([scope, policy, roster]);
    const modelKey = modelName ? splitModelName(modelName).join("/") : undefined;
    const apiType = modelKey ? this.modelApiTypes.get(modelKey) : undefined;
    const override = thinkingOverride ? normalizeThinkingLevelForApi(thinkingOverride, apiType) : undefined;
    const thinking = override ? (override === "none" ? "off" : override) : modelName ? this.thinkingLevelForModel(modelName) : undefined;
    const existing = this.sessions.get(sessionId);
    if (existing) {
      if ((mcpServerId || freshContext) && !existing.isIdle) throw new Error("session is busy");
      if ((mcpServerId || freshContext || Boolean(goalId) || this.staleSessions.has(sessionId) || (serverIds !== undefined && this.toolScopes.get(existing) !== scopeKey)) && existing.isIdle) {
        await this.disposeSession(sessionId, false);
      } else {
      if (modelName) {
        this.modelRuntime = await this.ensureModelRuntime();
        const [provider, modelId] = splitModelName(modelName);
        const nextModel = this.modelRuntime.getModel(provider, modelId);
        if (!nextModel) throw new Error(`configured model not found: ${modelName}`);
        const currentModel = existing.agent.state.model;
        if (currentModel && `${currentModel.provider}/${currentModel.id}` !== modelName && existing.isIdle) {
          await this.disposeSession(sessionId, false);
          return this.createSession(sessionId, cwd, modelName, thinkingOverride, eventSessionId, mcpServerId, subagentDepth, subagentRunId, goalId, goalEpoch, goalRunId, serverIds, freshContext);
        }
        await existing.setModel(nextModel);
         if (thinking) existing.setThinkingLevel(thinking);
      }
      touchSessionLru(this.sessions, sessionId, existing); return existing;
      }
    }

    const epoch = {};
    this.sessionEpochs.set(sessionId, epoch);
    const isCurrent = () => this.sessionEpochs.get(sessionId) === epoch;
    const workspacePath = cwd ?? process.cwd();
    const sideConversation = this.isSideConversation(sessionId);
    const isolated = this.isolatedSession(sessionId);
    const resourceKey = sideConversation
      ? `${subagentDepth > 0 ? "subagent-side-chat" : "side-chat"}:${sessionId}`
      : subagentDepth > 0 ? `subagent:${workspacePath}` : workspacePath;
    this.sessionResourceKeys.set(sessionId, resourceKey);
    let resourceLoader = this.resourceLoaders.get(resourceKey);
    if (!resourceLoader) {
      let loading = this.resourceLoaderLoads.get(resourceKey);
      if (!loading) {
        loading = createResourceLoader(workspacePath, sideConversation ? SIDE_CHAT_INSTRUCTIONS : undefined, true, subagentDepth > 0)
          .then(({ loader }) => loader);
        this.resourceLoaderLoads.set(resourceKey, loading);
      }
      try {
        resourceLoader = await loading;
        if (this.resourceLoaderLoads.get(resourceKey) === loading) this.resourceLoaders.set(resourceKey, resourceLoader);
      } finally {
        if (this.resourceLoaderLoads.get(resourceKey) === loading) this.resourceLoaderLoads.delete(resourceKey);
      }
    }
    if (!isCurrent()) throw new Error("run aborted");
    const powershell = createPowerShellTool(workspacePath, {
      operations: elevatedPowerShell,
      // PowerShell 7 can emit ANSI color codes for formatted objects. The
      // tool output is sent to the chat as plain text, so those codes would
      // become visible as garbled characters instead of colors.
      spawnHook: ({ command, env, ...context }) => ({
        ...context,
        env: withCurrentPath({ ...env, ...this.hooks.secrets?.env(eventSessionId) }),
        command: "try { $PSStyle.OutputRendering = 'PlainText' } catch {}\n" + command,
      }),
    });
    Object.assign(powershell, { promptGuidelines: [
      ...((powershell as ToolDefinition).promptGuidelines ?? []),
      "Keep long-running tests and builds streaming: run commands directly rather than adding buffering pipelines such as Select-Object -Last or tail just to shorten output. The tool already truncates output and saves the full log. Preserve pipelines explicitly requested by the user.",
    ] });
    const background = this.backgroundFor(sessionId, eventSessionId, subagentDepth === 0 && !sideConversation && !mcpServerId && !isolated, freshContext || Boolean(goalId));
    const grep = codemodeGrep(workspacePath);
    const notices = new ReadNotices();
    const builtinTools = [
      createReadTool(workspacePath),
      background ? background.shell(powershell as ToolDefinition) : powershell,
      ...createFileChangeTools(workspacePath, notices),
      grep.tool,
      createFindTool(workspacePath),
      createLsTool(workspacePath),
    ];
    const customTools = mcpServerId
      ? this.customTools.filter((tool) => (tool as ToolDefinition & { qoneToolName?: string }).qoneToolName?.startsWith(`mcp:${mcpServerId}:`))
      : this.customTools;
    const subagentContext = this.subagentContext(sessionId, eventSessionId);
    const subagentTools = sideConversation || isolated ? [] : createSubagentTools({
      ...subagentContext, policy, roster, subagentRunId, subagentDepth, modelName, serverIds: scope,
    });
    const mediaTools = createMediaTools(mediaToolHostFor({
      activeRunIds: this.activeRunIds,
      sessions: this.sessions as never,
      configuredModelConfigs: this.configuredModelConfigs,
      downloadedVideoPaths: this.downloadedVideoPaths,
      mediaAttachmentRefs: this.mediaAttachmentRefs,
      videoTempDirs: this.videoTempDirs,
      douyinBridge: this.douyinBridge,
      appMediaService: this.appMediaService,
      openCli: this.openCli,
      registerMediaDirectory: (runId, directory) => this.registerMediaDirectory(runId, directory),
    }, sessionId), workspacePath, modelName);
    const memoryTools = sideConversation || subagentDepth > 0 || mcpServerId || isolated ? [] : this.hooks.memoryTools?.(sessionId) ?? [];
    const deliveryTools = subagentDepth > 0 || mcpServerId || isolated ? [] : [
      ...this.hooks.deliveryTools?.(eventSessionId, workspacePath, () => this.activeRunIds.get(sessionId)) ?? [],
      ...this.hooks.secrets ? [this.hooks.secrets.tool(eventSessionId, workspacePath, scope)] : [],
    ];
    const internalTools = [...createInternalTools(this.goalBridge, eventSessionId, goalId, goalEpoch, goalRunId), ...memoryTools, ...deliveryTools, createSpillSearchTool(), ...(background ? [background.tool] : []), ...(isolated?.tools ?? [])];
    const internalToolNames = new Set(internalTools.map((tool) => tool.name));
    internalToolNames.add("finalize_response");
    const serverTools = (mcpServerId ? [] : this.hooks.serverTools?.(workspacePath, scope, eventSessionId) ?? []).map((tool) => background?.server(tool) ?? tool);
    // 确保内置浏览器与 OpenCLI 工具在 codemode 等异步调用路径中始终携带当前会话 ID。
    const withBrowserSession = (tool: ToolDefinition): ToolDefinition => {
      const owner = eventSessionId ?? sessionId;
      return tool.name.startsWith("qone_browser_") || tool.name.startsWith("qone_opencli_") || tool.name.startsWith("qone_twitter_")
        ? { ...tool, execute: (...args) => withToolSession(owner, () => withBrowserSessionId(owner, () => tool.execute(...args))) }
        : { ...tool, execute: (...args) => withToolSession(owner, () => tool.execute(...args)) };
    };
    const gated = (tool: ToolDefinition): ToolDefinition => !isolated || internalToolNames.has(tool.name) ? tool : {
      ...tool,
      execute: (id, params, ...rest) => {
        const reason = isolated.gate((tool as ToolDefinition & { qoneToolName?: string }).qoneToolName ?? tool.name, params);
        return reason
          ? Promise.resolve({ content: [{ type: "text" as const, text: reason }], details: { denied: true, reason: "isolated-policy" }, isError: true } as never)
          : tool.execute(id, params, ...rest);
      },
    };
    const wrapped = [...builtinTools, ...customTools, ...subagentTools, ...mediaTools, ...serverTools, ...internalTools].map((t) =>
      gated(withPermission(withBrowserSession(this.hooks.secrets?.wrap(t) ?? t), {
        queue: this.approvals,
        workspacePath,
        rules: this.permissionRules,
        mode: () => this.toolMode(sessionId),
        internal: internalToolNames.has(t.name),
        isActive: (id) => isCurrent() || Boolean(this.backgroundShell?.ownsCall(eventSessionId, id)),
        canAsk: isCurrent,
        emitApproval: (approvalId, toolName, args, toolCallId) => {
          if (!isCurrent()) { this.approvals.reject(approvalId); return; }
          const pending = this.pendingApprovalIds.get(sessionId) ?? new Set<string>();
          pending.add(approvalId);
          this.pendingApprovalIds.set(sessionId, pending);
          this.push("approval.requested", { approvalId, toolName, args, toolCallId }, eventSessionId, this.activeRunIds.get(sessionId));
        },
        emitResolved: (approvalId, toolCallId, approved) => {
          this.removePendingApproval(approvalId);
          if (!isCurrent()) return;
          this.push("approval.resolved", { approvalId, toolCallId, approved }, eventSessionId, this.activeRunIds.get(sessionId));
        },
      }))
    );
    assertModelToolNames(wrapped.map((tool) => tool.name));
    // Integrations load on demand (tool_search / codemode); see tool-exposure.ts.
    // A session bound to one MCP server exists to call exactly those tools: keep them declared.
    const loadout = mcpServerId ? { tools: wrapped }
      : applyToolExposure(wrapped, { name: "servers", description: this.hooks.serverSummary?.(scope) ?? "SSH servers" });

    const toolNameByModelName = new Map(wrapped.map((tool) => [
      tool.name,
      (tool as ToolDefinition & { qoneToolName?: string }).qoneToolName ?? tool.name,
    ]));

    let modelRuntime: ModelRuntime | undefined;
    let model: ReturnType<ModelRuntime["getModel"]> | undefined;
    if (modelName) {
      this.modelRuntime = await this.ensureModelRuntime();
      modelRuntime = this.modelRuntime;
      const [provider, modelId] = splitModelName(modelName);
      model = modelRuntime.getModel(provider, modelId);
      if (!model) throw new Error(`configured model not found: ${modelName}`);
    }
    const sessionSettings = SettingsManager.inMemory();
    sessionSettings.applyOverrides(this.compactionOverrides());
    const history = isolated || freshContext ? [] : this.restoreMessages?.(sessionId, this.activeRunIds.get(sessionId)) ?? [];
    const restoredMessages = model ? projectAntigravityForPi(history,
      sessionSettings.getCompactionKeepRecentTokens(model), Math.floor(model.contextWindow / 2)) : history;
    const input = model ? configuredCapabilities(this.configuredModelConfigs, `${model.provider}/${model.id}`).input : undefined;
    const preparedMessages = await Promise.all(restoredMessages.map(async (message) => message.role !== "user" ? message : {
      ...message, attachments: await materializeModelInputs(message.attachments, isGoogleGeminiApi(model?.api), input, true),
    }));
    // 独立上下文轮次（如定时任务）使用独立缓存键，避免与所属会话抢占 prompt_cache_key。
    const cacheSessionId = isolated?.cacheKey ?? (freshContext ? (goalRunId ?? crypto.randomUUID()) : sessionId);
    const sessionManager = SessionManager.inMemory(workspacePath, undefined,
      createPiSessionEntries(workspacePath, preparedMessages, model, input, cacheSessionId));
    // Allow Pi's longer default silence during reasoning, but time SDK progress, not HTTP bytes.
    const thinkingIdleMs = sessionSettings.getHttpIdleTimeoutMs();
    sessionSettings.applyOverrides(PI_REQUEST_OVERRIDES);
    const mainChat = !isolated && !sideConversation && !subagentRunId && !mcpServerId && !freshContext;
    const { session } = await createAgentSession({
      cwd: workspacePath,
      sessionManager,
      noTools: "builtin", tools: ["+codemode", "+tool_search"],
      customTools: loadout.tools,
      resourceLoader: await sessionResourceLoader(resourceLoader, workspacePath, mainChat ? "stable" : true, [
        executionContextExtension({
          localTools: builtinTools.map(tool => tool.name),
          serverTools: serverTools.map(tool => tool.name),
          servers: () => mcpServerId ? [] : this.hooks.serverTargets?.(scope) ?? [],
          stabilizeServers: (targets) => {
            const targetCache = isolated || freshContext ? this.isolatedServerTargets : this.sessionServerTargets;
            const targetKey = isolated || freshContext ? cacheSessionId : sessionId;
            const next = stabilizeServerTargets(targetCache.get(targetKey), targets);
            if (!next.length) {
              targetCache.delete(targetKey);
            } else {
              targetCache.delete(targetKey);
              targetCache.set(targetKey, next);
              if (targetCache.size > 256) {
                const oldest = targetCache.keys().next().value;
                if (oldest !== undefined) targetCache.delete(oldest);
              }
            }
            return next;
          },
        }),
        notices.extension, grep.extension,
        ...(this.hooks.executionAdvice ? [executionAdviceExtension(this.hooks.executionAdvice, this.hooks.executionLearning,
          () => this.hooks.experienceRun?.(this.activeRunIds.get(sessionId) ?? ""))] : []),
        chunkedCompactionExtension(() => session.agent.streamFunction),
        contextDedupeExtension(() => session.messages, [MEMORY_GUIDANCE]),
        ...(this.hooks.memoryAddition ? [memoryDeliveryExtension(() => {
          const runId = this.activeRunIds.get(sessionId);
          if (!runId || !isCurrent()) return;
          const delivery = this.memoryDeliveries.get(runId);
          this.memoryDeliveries.delete(runId);
          return delivery?.();
        })] : []),
      ], [], background?.script),
      modelRuntime,
      settingsManager: sessionSettings,
      model,
      thinkingLevel: thinking,
    });
    await session.bindExtensions({}).catch(async (error) => { await session.dispose(); throw error; });
    if (!isCurrent()) { session.dispose(); throw new Error("run aborted"); }
    // A side chat has no statistics row of its own; its requests belong to the conversation it
    // was opened from. A run starts after this session's messages are restored, so this one
    // lookup is the request's owner for every request this session makes afterwards.
    const usageSessionId = sideConversation ? this.hooks.sideConversationOwner?.(sessionId) ?? eventSessionId : eventSessionId;
    // Wrap the per-request scope: this request's raw chunks mark its cache flag and its
    // finished result reports once. The stream object itself is returned untouched, so
    // the agent loop's `for await (... of response)` keeps working exactly as before.
    const originalStream = session.agent.streamFunction;
    const reportUsage = (usage: ProviderUsageReport) => this.hooks.usageObserved?.(isolated ? undefined : usageSessionId, usage, mcpServerId || subagentRunId || sideConversation || isolated ? "other" : "chat");
    session.agent.streamFunction = async (streamModel, context, options) => {
      const runId = this.activeRunIds.get(sessionId);
      let failed = false;
      const cancel = new AbortController();
      const observedOptions: SimpleStreamOptions = {
        ...options,
        signal: options?.signal ? AbortSignal.any([options.signal, cancel.signal]) : cancel.signal,
        onResponse: (response, model) => {
          if (runId && this.runs.get(runId) === session && isCurrent() && (failed || response.status >= 400)) {
            failed = response.status >= 400;
            this.push("model.request.response", { status: response.status }, eventSessionId, runId);
          }
          return options?.onResponse?.(response, model);
        },
      };
      const observed = observeRequestUsage(String(streamModel.api), streamModel, observedOptions, reportUsage);
      const stream = await originalStream(streamModel, context, observed);
      observeStreamResult(stream, observed);
      failStalledOutput(stream, cancel, { model: streamModel, signal: options?.signal, thinkingIdleMs });
      return stream;
    };
    // Qone rebuilds sessions from its own message store, which does not keep Pi's
    // loadout entries. Re-declare on-demand tools the restored history already used.
    const deferred = new Set(loadout.tools.filter((tool) => (tool as { exposure?: string }).exposure === "deferred").map((tool) => tool.name));
    const reload = [...usedToolNames(restoredMessages.map((message) => message.rawMessage))].filter((name) => deferred.has(name));
    if (reload.length) session.setActiveToolsByName([...session.getActiveToolNames(), ...reload]);
    installSubagentFinalizationGuard(session, subagentContext);
    try {
      assertModelToolNames(session.getActiveToolNames());
    } catch (error) {
      await session.dispose();
      throw error;
    }

    const onAutomaticCompaction = this.hooks.onAutomaticCompaction;
    if (onAutomaticCompaction && eventSessionId === sessionId && !subagentRunId && !isolated && !freshContext) session.subscribe((event) => {
      if (event.type !== "compaction_end" || !event.result || event.aborted || event.reason === "manual" || !isCurrent()) return;
      const runId = this.activeRunIds.get(sessionId);
      if (runId && this.runs.get(runId) === session) {
        onAutomaticCompaction(sessionId, runId, captureCompactedContext(session));
        // 若该会话此前保留有 Antigravity ACP 进程或恢复记录，压缩后一并释放，避免切回 Antigravity 时持有压缩前旧上下文。
        if (this.antigravityRuntime) void this.antigravityRuntime.disposeSession(sessionId);
      }
    });
    if (eventSessionId === sessionId && !freshContext) subscribeContextUsage(session, (usage) => {
      if (!isCurrent()) return;
      const activeModel = session.model;
      const model = this.configuredModelConfigs.find((config) => config.provider === activeModel?.provider && config.model === activeModel?.id)?.id;
      if (model) this.push("context.usage", { model, ...usage }, sessionId, this.activeRunIds.get(sessionId));
    });
    this.sessionFinalizers.set(session, subscribeSessionEvents({
      sessionId, eventSessionId, session, runs: this.runs, activeRunIds: this.activeRunIds, isCurrent, hasScripts: () => Boolean(this.backgroundShell?.hasScripts(eventSessionId)),
      toolNameByModelName, hooks: isolated ? {} : this.hooks,
      push: (type, payload, fromSessionId, runId) => this.push(type, payload, fromSessionId, runId),
    }));

    touchSessionLru(this.sessions, sessionId, session);
    this.sessionSettingsManagers.set(sessionId, sessionSettings);
    this.toolScopes.set(session, scopeKey);
    for (const staleId of collectEvictableIdleSessions(this.sessions, sessionId, (id, item) => !item.isIdle || this.activeRunIds.has(id) || this.compactingSessions.has(id) || Boolean(this.pendingApprovalIds.get(id)?.size))) void this.disposeSession(staleId, false);
    return session;
  }

  /** 组装通过本地 MCP Bridge 暴露给 Antigravity ACP 的 QoneAgent 专属工具集（含服务器、浏览器、子代理、媒体、密钥、记忆与目标）。 */
  private buildAntigravityTools(
    sessionId: string,
    workspacePath: string,
    modelName: string,
    runId: string,
    opts: Parameters<PiAdapter["run"]>[2],
    history?: readonly PersistedPiMessage[],
  ): { tools: ToolDefinition[]; serverToolNames: string[]; toolCatalog: string } {
    const eventSessionId = opts.eventSessionId ?? sessionId;
    const subagentDepth = opts.subagentDepth ?? 0;
    const scope = [...new Set(opts.serverIds ?? [])].sort();
    const sideConversation = this.isSideConversation(sessionId);
    const isolated = this.isolatedSession(sessionId);
    const isActive = () => this.activeRunIds.get(sessionId) === runId && !this.stoppedRuns.has(runId);

    // 全部用户已连接的外部 MCP 工具与 QoneAgent 内置工具统一经 QoneAcpMcpBridge 暴露，
    // 复用 McpManager 已解密的真实凭据、禁用状态、权限策略与 Elicitation，不再向 agy 传未解密占位符。
    const customTools = opts.mcpServerId
      ? this.customTools.filter((tool) => (tool as ToolDefinition & { qoneToolName?: string }).qoneToolName?.startsWith(`mcp:${opts.mcpServerId}:`))
      : this.customTools;
    const policy = this.delegationTurn(sessionId)?.policy ?? delegationPolicy(this.subagentPolicy?.(), opts);
    const subagentTools = sideConversation || isolated ? [] : createSubagentTools({
      ...this.subagentContext(sessionId, eventSessionId), modelName, subagentDepth, subagentRunId: opts.subagentRunId, serverIds: scope,
      policy, roster: this.rosterFor(policy),
    });
    const [agyProvider, agyModelId] = splitModelName(modelName);
    const baseMediaHost = mediaToolHostFor({
      activeRunIds: this.activeRunIds,
      sessions: this.sessions as never,
      configuredModelConfigs: this.configuredModelConfigs,
      downloadedVideoPaths: this.downloadedVideoPaths,
      mediaAttachmentRefs: this.mediaAttachmentRefs,
      videoTempDirs: this.videoTempDirs,
      douyinBridge: this.douyinBridge,
      appMediaService: this.appMediaService,
      openCli: this.openCli,
      registerMediaDirectory: (activeRunId, directory) => this.registerMediaDirectory(activeRunId, directory),
    }, sessionId);
    const mediaTools = createMediaTools({
      ...baseMediaHost,
      modelOf: () => ({ provider: agyProvider, id: agyModelId, api: "antigravity-acp" }),
    }, workspacePath, modelName);
    const memoryTools = sideConversation || subagentDepth > 0 || opts.mcpServerId || isolated ? [] : this.hooks.memoryTools?.(sessionId) ?? [];
    const deliveryTools = subagentDepth > 0 || opts.mcpServerId || isolated ? [] : [
      ...this.hooks.deliveryTools?.(eventSessionId, workspacePath, () => this.activeRunIds.get(sessionId)) ?? [],
      ...this.hooks.secrets ? [this.hooks.secrets.tool(eventSessionId, workspacePath, scope)] : [],
    ];
    const goalTools = createInternalTools(this.goalBridge, eventSessionId, opts.goalId, opts.goalEpoch, runId)
      .filter((tool) => tool.name !== "qone_set_activity_title");
    const background = this.backgroundFor(sessionId, eventSessionId, subagentDepth === 0 && !sideConversation && !opts.mcpServerId && !isolated, Boolean(opts.freshContext || opts.goalId));
    const internalTools = [...goalTools, ...memoryTools, ...deliveryTools, createSpillSearchTool(), ...(background ? [background.tool] : []), ...(isolated?.tools ?? [])];
    const internalToolNames = new Set(internalTools.map((tool) => tool.name));
    const serverTools = (opts.mcpServerId ? [] : this.hooks.serverTools?.(workspacePath, scope, eventSessionId) ?? []).map((tool) => background?.server(tool) ?? tool);

    const withBrowserSession = (tool: ToolDefinition): ToolDefinition => {
      return tool.name.startsWith("qone_browser_") || tool.name.startsWith("qone_opencli_") || tool.name.startsWith("qone_twitter_")
        ? { ...tool, execute: (...args) => withToolSession(eventSessionId, () => withBrowserSessionId(eventSessionId, () => tool.execute(...args))) }
        : { ...tool, execute: (...args) => withToolSession(eventSessionId, () => tool.execute(...args)) };
    };
    const gated = (tool: ToolDefinition): ToolDefinition => !isolated || internalToolNames.has(tool.name) ? tool : {
      ...tool,
      execute: (id, params, ...rest) => {
        const reason = isolated.gate((tool as ToolDefinition & { qoneToolName?: string }).qoneToolName ?? tool.name, params);
        return reason
          ? Promise.resolve({ content: [{ type: "text" as const, text: reason }], details: { denied: true, reason: "isolated-policy" }, isError: true } as never)
          : tool.execute(id, params, ...rest);
      },
    };

    const wrappedTools = [...customTools, ...subagentTools, ...mediaTools, ...serverTools, ...internalTools].map((t) =>
      gated(withPermission(withBrowserSession(this.hooks.secrets?.wrap(t) ?? t), {
        queue: this.approvals,
        workspacePath,
        rules: this.permissionRules,
        mode: () => this.toolMode(sessionId),
        internal: internalToolNames.has(t.name),
        isActive: (id) => isActive() || Boolean(this.backgroundShell?.ownsCall(eventSessionId, id)),
        canAsk: isActive,
        emitApproval: (approvalId, toolName, args, toolCallId) => {
          if (!isActive()) { this.approvals.reject(approvalId); return; }
          const pending = this.pendingApprovalIds.get(sessionId) ?? new Set<string>();
          pending.add(approvalId);
          this.pendingApprovalIds.set(sessionId, pending);
          this.push("approval.requested", { approvalId, toolName, args, toolCallId }, eventSessionId, this.activeRunIds.get(sessionId));
        },
        emitResolved: (approvalId, toolCallId, approved) => {
          this.removePendingApproval(approvalId);
          if (!isActive()) return;
          this.push("approval.resolved", { approvalId, toolCallId, approved }, eventSessionId, this.activeRunIds.get(sessionId));
        },
      })),
    );
    const initialCodemodeEntries = (history ?? [])
      .filter((msg) => msg.role === "custom" && msg.rawMessage)
      .map((msg) => msg.rawMessage);
    const serverToolNames = serverTools.map((tool) => tool.name);
    // Same on-demand split as Pi; server tools stay declared because the execution environment names them.
    // 先挂载 namespace/aliases/instructions，再传入 codemode，使 api({ namespace }) 与 describeNamespace() 可见完整元信息。
    const loadout = opts.mcpServerId ? { tools: wrappedTools, namespaces: "" } : applyToolExposure(wrappedTools);
    const codemodeTool = createAntigravityCodemodeTool({
      callableTools: loadout.tools,
      initialEntries: initialCodemodeEntries,
      onCustomEntry: (entry) => this.hooks.onCustomEntry?.(sessionId, entry),
    });
    return {
      tools: codemodeTool ? [...loadout.tools, background?.script(codemodeTool) ?? codemodeTool] : loadout.tools,
      serverToolNames,
      toolCatalog: formatDeferredToolCatalog(loadout.namespaces),
    };
  }

  approve(approvalId: string): boolean {
    if (this.antigravityRuntime?.approve(approvalId)) return true;
    const approved = this.approvals.approve(approvalId);
    if (approved) this.removePendingApproval(approvalId);
    return approved;
  }

  reject(approvalId: string): boolean {
    if (this.antigravityRuntime?.reject(approvalId)) return true;
    const rejected = this.approvals.reject(approvalId);
    if (rejected) this.removePendingApproval(approvalId);
    return rejected;
  }

  setPermissionMode(sessionId: string, mode: RunPermissionMode): void {
    this.runModes.set(sessionId, mode);
    this.antigravityRuntime?.setPermissionMode(sessionId, mode);
    const pending = this.pendingApprovalIds.get(sessionId);
    if (pending) for (const approvalId of pending) this.approvals.reevaluate(approvalId);
  }

  private removePendingApproval(approvalId: string): void {
    for (const [sessionId, pending] of this.pendingApprovalIds) {
      if (!pending.delete(approvalId)) continue;
      if (pending.size === 0) this.pendingApprovalIds.delete(sessionId);
      return;
    }
  }

  async run(
    sessionId: string,
    message: string,
    opts: { serverIds?: string[]; model?: string; cwd?: string; runId?: string; permissionMode?: RunPermissionMode; thinking?: RunThinkingLevel; attachments?: MessageAttachmentInfo[]; eventSessionId?: string; mcpServerId?: string; subagentDepth?: number; subagentRunId?: string; goalId?: string; goalEpoch?: number; memoryUserMessage?: string; freshContext?: boolean; internalTurn?: boolean },
    runEmit: RunEmitFn
  ): Promise<void> {
    if (this.activeRunIds.has(sessionId) || this.compactingSessions.has(sessionId)) throw new Error(`session ${sessionId} already has an active run or compaction`);
    const runId = opts.runId ?? crypto.randomUUID();
    const policy = delegationPolicy(this.subagentPolicy?.(), opts);
    if (!this.delegateSubagent || this.isSideConversation(sessionId) || this.isolatedSession(sessionId)) policy.level = "off";
    this.delegationTurns.set(runId, { policy, request: opts.memoryUserMessage ?? message, internal: opts.internalTurn });
    this.activeRunIds.set(sessionId, runId);
    // A forced stop settles the run at once, even while a tool ignores its abort signal.
    let rejectForce!: (reason: Error) => void;
    const forced = new Promise<never>((_resolve, reject) => { rejectForce = reject; this.forceRejects.set(runId, reject); });
    try {
      await Promise.race([this.execute(sessionId, runId, message, opts, (type, payload) => {
        if (this.forceRejects.get(runId) === rejectForce && this.activeRunIds.get(sessionId) === runId) runEmit(type, payload);
      }), forced]);
    } finally {
      if (this.forceRejects.get(runId) === rejectForce) {
        this.forceRejects.delete(runId);
        this.delegationTurns.delete(runId);
      }
    }
  }

  private async execute(
    sessionId: string,
    runId: string,
    message: string,
    opts: Parameters<PiAdapter["run"]>[2],
    runEmit: RunEmitFn,
  ): Promise<void> {
    const mediaController = new AbortController();
    this.mediaRunControllers.set(runId, mediaController);
    // Keep the selected mode ordered with IPC entry into the run.
    this.runModes.set(sessionId, opts.permissionMode ?? this.runModes.get(sessionId) ?? "ask");
    const configuredImageModel = opts.model ? this.imageModelConfigs.get(opts.model) : undefined;
    const configuredSpeechModel = opts.model ? this.speechModelConfigs.get(opts.model) : undefined;
    const configuredVideoModel = opts.model ? this.videoModelConfigs.get(opts.model) : undefined;
    const configuredAntigravityModel = this.resolveAntigravityModel(opts.model);
    const isolated = Boolean(this.isolatedSession(sessionId));
    let session: AgentSession | undefined;
    try {
      if (configuredAntigravityModel) {
        if (!this.antigravityRuntime) throw new Error("Antigravity ACP runtime is not initialized");
        if (this.stoppedRuns.has(runId)) throw new Error("run aborted");
        // 若此前该会话留存有空闲 Pi 会话，标记失效并释放，保证后续切回 Pi 模型时重新从 SQLite 载入 Antigravity 轮次。
        const stalePiSession = this.sessions.get(sessionId);
        if (stalePiSession?.isIdle) {
          this.sessions.delete(sessionId);
          this.sessionSettingsManagers.delete(sessionId);
          this.staleSessions.add(sessionId);
          try { stalePiSession.dispose(); } catch { /* 忽略已释放会话错误 */ }
        }
        const isFresh = Boolean(opts.freshContext || opts.subagentRunId);
        const history = !isFresh && !isolated ? this.restoreMessages?.(sessionId, runId) : undefined;
        const contextWindow = typeof configuredAntigravityModel.config.maxContext === "number" && configuredAntigravityModel.config.maxContext > 0
          ? configuredAntigravityModel.config.maxContext
          : antigravityContextWindow(configuredAntigravityModel.id);
        // agy compacts its own context with its built-in `/compact`; Qone's transcript and checkpoints stay unchanged.
        const autoCompactAllowed = !isFresh && !isolated && !opts.subagentRunId && !opts.mcpServerId
          && !this.isSideConversation(sessionId)
          && (opts.eventSessionId ?? sessionId) === sessionId
          && this.compactionPreferences.autoCompactionEnabled;
        if (autoCompactAllowed && this.antigravityRuntime.hasSession(sessionId)) {
          const usage = this.antigravityRuntime.getContextUsage(sessionId, contextWindow, history);
          const triggerTokens = Math.ceil(usage.contextWindow * (this.compactionPreferences.compactionThreshold / 100));
          if (usage.tokens >= triggerTokens) {
            try {
              await this.antigravityRuntime.compactSession(sessionId, mediaController.signal);
            } catch (error) {
              if (mediaController.signal.aborted) throw error;
              log.warn("antigravity automatic compaction failed, continuing without compaction", { sessionId, error: String(error) });
            }
          }
        }
        const memoryAllowed = !opts.subagentRunId && !opts.mcpServerId && !this.isSideConversation(sessionId) && !isolated && !opts.freshContext;
        const memoryContext = memoryAllowed ? this.hooks.memoryContext?.(sessionId, opts.memoryUserMessage ?? "", opts.model) ?? "" : "";
        const workspacePath = opts.cwd || process.cwd();
        const { tools: bridgedTools, serverToolNames, toolCatalog } = this.buildAntigravityTools(sessionId, workspacePath, configuredAntigravityModel.id, runId, opts, history);
        // agy 看不到 Qone 的系统提示词，必须单独下发执行环境，否则模型拿着服务器 IP 自己在本机 ssh/paramiko 直连。
        const serverTargets = serverToolNames.length ? this.hooks.serverTargets?.(opts.serverIds ?? []) ?? [] : [];
        const environment = formatAntigravityExecutionEnvironment({ cwd: workspacePath, serverTools: serverToolNames, servers: serverTargets });
        const webContext = isolated ? "" : this.hooks.webAccessContext?.(opts.eventSessionId ?? sessionId, message) ?? "";
        const extraContext = [environment, memoryContext].filter(Boolean).join("\n\n") || undefined;
        await this.antigravityRuntime.run(sessionId, message, {
          model: configuredAntigravityModel.id,
          modelConfigId: configuredAntigravityModel.id,
          contextWindow,
          cwd: workspacePath,
          runId,
          eventSessionId: opts.eventSessionId ?? sessionId,
          permissionMode: this.runModes.get(sessionId) ?? opts.permissionMode ?? "ask",
          thinking: opts.thinking,
          attachments: opts.attachments,
          history,
          extraContext,
          toolCatalog,
          webContext,
          // Same memory block Pi appends to the user message; `retained` is what this ACP session already saw.
          memoryAddition: memoryAllowed && opts.memoryUserMessage !== undefined && this.hooks.memoryAddition
            ? (retained) => mediaController.signal.aborted ? undefined : this.hooks.memoryAddition!(sessionId, runId, { retained, rules: [readGlobalInstructions()] })
            : undefined,
          tools: bridgedTools,
          checkSubagents: createSubagentFinalizationCheck(this.subagentContext(sessionId, opts.eventSessionId ?? sessionId)),
          freshContext: isFresh,
          isolated,
          signal: mediaController.signal,
        });
        runEmit("agent.prompt_done", { runId });
        return;
      }
      if (configuredImageModel) {
        if (this.stoppedRuns.has(runId)) throw new Error("run aborted");
        const modelInputs = await materializeModelInputs(opts.attachments, true, ["image"]);
        mediaController.signal.throwIfAborted();
        await this.runImageGeneration(sessionId, runId, message, modelInputs, configuredImageModel);
        runEmit("agent.prompt_done", { runId });
        return;
      }
      if (configuredSpeechModel) {
        if (this.stoppedRuns.has(runId)) throw new Error("run aborted");
        await this.runSpeechGeneration(opts.eventSessionId ?? sessionId, runId, message, configuredSpeechModel);
        runEmit("agent.prompt_done", { runId });
        return;
      }
      if (configuredVideoModel) {
        if (this.stoppedRuns.has(runId)) throw new Error("run aborted");
        await this.runVideoGeneration(opts.eventSessionId ?? sessionId, runId, message, configuredVideoModel);
        runEmit("agent.prompt_done", { runId });
        return;
      }
      session = await this.getSession(sessionId, opts.cwd, opts.model, opts.thinking, opts.eventSessionId ?? sessionId, opts.mcpServerId, opts.subagentDepth, opts.subagentRunId, opts.goalId, opts.goalEpoch, runId, opts.serverIds ?? [], Boolean(opts.freshContext));
      mediaController.signal.throwIfAborted();
      this.runs.set(runId, session);
      const previousAssistants = new Set(session.messages.filter((item) => item.role === "assistant"));
      const selectedModel = session.agent.state.model;
      if (selectedModel && !isolated) this.hooks.executionModel?.(runId, `${selectedModel.provider}/${selectedModel.id}`);
      const capabilities = selectedModel ? configuredCapabilities(this.configuredModelConfigs, `${selectedModel.provider}/${selectedModel.id}`) : undefined;
      const canDelegate = Boolean(this.delegationEnabled(runId));
      const memoryAllowed = !opts.subagentRunId && !opts.mcpServerId && !this.isSideConversation(sessionId) && !isolated && !opts.freshContext;
      if (memoryAllowed && opts.memoryUserMessage !== undefined && this.hooks.memoryAddition) {
        const current = session;
        this.memoryDeliveries.set(runId, () => !mediaController.signal.aborted ? this.hooks.memoryAddition!(sessionId, runId, {
          retained: current.messages.filter(({ role }) => role === "user"),
          rules: [...current.resourceLoader.getAgentsFiles().agentsFiles.map(({ content }) => content), ...current.resourceLoader.getAppendSystemPrompt()],
        }) : undefined);
      }
      await promptPiRun({
        sessionId, runId, message, session, opts, capabilities, canDelegate,
        delegate: this.delegateSubagent, catalog: this.subagentController?.catalog?.(),
        videoNotice: this.rememberVideoAttachments(runId, opts.attachments),
        webContext: () => isolated ? "" : this.hooks.webAccessContext?.(opts.eventSessionId ?? sessionId, message) ?? "",
        memoryContext: () => memoryAllowed ? this.hooks.memoryContext?.(sessionId, opts.memoryUserMessage ?? "", opts.model) ?? "" : "",
        signal: mediaController.signal,
        phase: phase => this.push("media.phase", { phase: "provider-processing", status: phase }, opts.eventSessionId ?? sessionId, runId),
      });
      // Compaction can shrink the transcript below its initial length mid-run.
      const final = session.messages.filter((item) => item.role === "assistant").at(-1);
      if (final && !previousAssistants.has(final)) {
        // Usage is taken once per completed turn by the stream wrapper, whatever the
        // stop reason: a failed request still consumed tokens.
        if (final.stopReason === "error") throw new Error(final.errorMessage || "Model request failed");
        if (final.stopReason === "aborted" && !this.stoppedRuns.has(runId)) throw new Error(final.errorMessage || "Model request aborted");
      }
      runEmit("agent.prompt_done", { runId });
    } catch (error) {
      // Pi cannot resume this in-memory transcript after its compaction continuation
      // lands on an assistant message. Rebuild from persisted messages on the next run.
      if (this.activeRunIds.get(sessionId) === runId && String(error).includes("Cannot continue from message role: assistant")) this.staleSessions.add(sessionId);
      throw error;
    } finally {
      // Child resume reuses a run id; identity, not the id alone, owns these maps.
      if (this.mediaRunControllers.get(runId) === mediaController) {
        const directories = this.videoTempDirs.get(runId);
        this.videoTempDirs.delete(runId);
        this.downloadedVideoPaths.delete(runId);
        this.mediaAttachmentRefs.delete(runId);
        this.memoryDeliveries.delete(runId);
        if (directories) await Promise.all([...directories].map(directory => rm(directory, { recursive: true, force: true }).catch(error => log.warn("failed to clean downloaded video", { directory, error: String(error) }))));
        if (this.mediaRunControllers.get(runId) === mediaController && this.activeRunIds.get(sessionId) === runId) {
          this.runs.delete(runId);
          this.clearRunPermissions(sessionId);
          try {
            if (configuredAntigravityModel) {
              if (opts.mcpServerId || isolated || opts.freshContext || opts.subagentRunId) await this.disposeSession(sessionId);
            } else if (!session || opts.mcpServerId || isolated || opts.freshContext || ((this.restoreMessages || this.staleSessions.has(sessionId)) && session.isIdle)) {
              await this.disposeSession(sessionId, false);
            }
            if (opts.freshContext) this.isolatedServerTargets.delete(runId);
          } finally {
            if (this.mediaRunControllers.get(runId) === mediaController && this.activeRunIds.get(sessionId) === runId) {
              this.activeRunIds.delete(sessionId);
            }
          }
        }
        if (this.mediaRunControllers.get(runId) === mediaController) {
          this.mediaRunControllers.delete(runId);
          this.stoppedRuns.delete(runId);
        }
      }
    }
  }

  private generationContext(): GenerationContext {
    return {
      apiKeyFor: (provider) => this.modelApiKeys.get(provider),
      push: (type, payload, sessionId, runId) => this.push(type, payload, sessionId, runId),
      onGeneratedMedia: this.hooks.onGeneratedMedia,
      trackController: (runId, controller) => this.generationRunControllers.set(runId, controller),
      releaseController: (runId, controller) => { if (this.generationRunControllers.get(runId) === controller) this.generationRunControllers.delete(runId); },
    };
  }

  private runImageGeneration(sessionId: string, runId: string, prompt: string, attachments: MessageAttachmentInfo[] | undefined, config: ModelConfigInfo) {
    return runImageGeneration(this.generationContext(), sessionId, runId, prompt, attachments, config);
  }

  private runSpeechGeneration(sessionId: string, runId: string, text: string, config: ModelConfigInfo) {
    return runSpeechGeneration(this.generationContext(), sessionId, runId, text, config);
  }

  private runVideoGeneration(sessionId: string, runId: string, prompt: string, config: ModelConfigInfo) {
    return runVideoGeneration(this.generationContext(), sessionId, runId, prompt, config);
  }

  stopAll(): string[] {
    const runIds = [...this.activeRunIds.values()];
    for (const runId of runIds) this.stop(runId);
    return runIds;
  }

  stop(runId: string): boolean {
    const session = this.runs.get(runId);
    const agyActive = this.antigravityRuntime?.hasActiveRun(runId) ?? false;
    if (!session && !agyActive && ![...this.activeRunIds.values()].includes(runId)) return false;
    this.stoppedRuns.add(runId);
    this.mediaRunControllers.get(runId)?.abort();
    this.generationRunControllers.get(runId)?.abort();
    if (agyActive) this.antigravityRuntime?.stop(runId);
    if (session) void session.abort().catch(error => log.warn("session abort failed", { runId, error: String(error) }));
    log.info("run aborted", { runId });
    return true;
  }

  /** Detach non-cooperating work; only its own resources may be cleaned up later. */
  forceStop(runId: string): boolean {
    if (!this.stop(runId)) return false;
    this.antigravityRuntime?.forceStop(runId);
    const session = this.runs.get(runId);
    if (session) this.sessionFinalizers.get(session)?.(runId);
    const sessionId = [...this.activeRunIds].find(([, id]) => id === runId)?.[0];
    if (sessionId) {
      this.activeRunIds.delete(sessionId);
      this.sessionInputs.clear(sessionId);
      this.clearRunPermissions(sessionId);
      void this.disposeSession(sessionId).catch((error) => log.warn("forced session disposal failed", { runId, error: String(error) }));
    }
    this.runs.delete(runId);
    this.stoppedRuns.delete(runId);
    this.forceRejects.get(runId)?.(new Error("run aborted"));
    log.info("run force-stopped", { runId });
    return true;
  }

  hasSession(sessionId: string): boolean { return this.sessions.has(sessionId) || Boolean(this.antigravityRuntime?.hasSession(sessionId)); }

  async waitForRun(runId: string, timeoutMs = 10_000): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while ([...this.activeRunIds.values()].includes(runId) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    return ![...this.activeRunIds.values()].includes(runId);
  }

  /** agy never reports when it reads a queued message; its turn stays open until it has. */
  confirmsQueuedInput(runId: string): boolean { return !this.antigravityRuntime?.hasActiveRun(runId); }

  /** Queue a child update at the next turn without aborting generation or tools. */
  queueSubagentUpdateNow(sessionId: string, message: string, expectedRunId = this.activeRunIds.get(sessionId)): boolean {
    if (this.antigravityRuntime?.hasSession(sessionId) && expectedRunId
      && this.activeRunIds.get(sessionId) === expectedRunId
      && this.antigravityRuntime.hasActiveRun(expectedRunId)
      && !this.stoppedRuns.has(expectedRunId)) {
      void this.antigravityRuntime.steer(sessionId, message);
      return true;
    }
    const session = this.activeRunIds.has(sessionId) ? this.sessions.get(sessionId) : undefined;
    if (!session || !expectedRunId || this.activeRunIds.get(sessionId) !== expectedRunId
      || this.runs.get(expectedRunId) !== session || this.stoppedRuns.has(expectedRunId) || !session.isStreaming) return false;
    try {
      session.agent.steer({ role: "user", content: [{ type: "text", text: message }], timestamp: Date.now(), qoneInternal: true } as never);
      return true;
    } catch (error) {
      log.warn("failed to queue subagent update", { sessionId, runId: expectedRunId, error: String(error) });
      return false;
    }
  }

  async sendToSession(sessionId: string, message: string, mode: "steer" | "follow_up", attachments?: MessageAttachmentInfo[], expectedRunId = this.activeRunIds.get(sessionId)): Promise<boolean> {
    if (mode === "steer" && this.antigravityRuntime?.hasSession(sessionId) && expectedRunId && this.antigravityRuntime.hasActiveRun(expectedRunId)) {
      return this.antigravityRuntime.steer(sessionId, message, attachments);
    }
    const owner = expectedRunId ? this.forceRejects.get(expectedRunId) : undefined;
    return this.sessionInputs.run(sessionId, async () => {
      const session = this.activeRunIds.has(sessionId) ? this.sessions.get(sessionId) : undefined;
      const isCurrentRun = () => Boolean(expectedRunId && this.activeRunIds.get(sessionId) === expectedRunId && this.forceRejects.get(expectedRunId) === owner
        && this.sessions.get(sessionId) === session && !this.stoppedRuns.has(expectedRunId) && session?.isStreaming);
      if (!session || !isCurrentRun()) return false;
      const selectedModel = session.agent.state.model;
      const isGoogle = isGoogleGeminiApi(selectedModel?.api);
      const isCompletions = selectedModel?.api === "openai-completions";
      const input = selectedModel ? configuredCapabilities(this.configuredModelConfigs, `${selectedModel.provider}/${selectedModel.id}`).input : undefined;
      const runId = this.activeRunIds.get(sessionId);
      const videoAttachmentNotice = runId ? this.rememberVideoAttachments(runId, attachments) : "";
      const modelAttachments = await materializeModelInputs(attachments, isGoogle, input);
      const prompt = [videoAttachmentNotice, promptWithAttachments(message, attachments, Boolean(input?.includes("video") || input?.includes("audio")), input)].filter(Boolean).join("\n");
      const images = isGoogle ? googleMediaContent(modelAttachments, input)
        : [...imageContent(modelAttachments, input), ...(isCompletions ? googleMediaContent(modelAttachments?.filter((item) => item.mimeType.startsWith("audio/")), input) : [])];
      // Reject file preparation that outlived its target run, including a replacement run.
      if (!isCurrentRun()) return false;
      if (mode === "steer") await session.steer(prompt, images);
      else await session.followUp(prompt, images);
      if (!isCurrentRun()) {
        // Clear orphaned input only while this still owns the session.
        const activeRun = this.activeRunIds.get(sessionId);
        if ((!activeRun || activeRun === expectedRunId) && (!activeRun || this.forceRejects.get(activeRun) === owner) && this.sessions.get(sessionId) === session) session.clearQueue();
        return false;
      }
      return true;
    });
  }

  clearSessionQueue(sessionId: string): void { this.sessions.get(sessionId)?.clearQueue(); }
}
