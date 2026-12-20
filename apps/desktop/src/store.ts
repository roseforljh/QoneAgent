import { HISTORY_PAGE_SIZE } from "./store/message-pages";
import { localizeError } from "./lib/error-localization";
import { alignToolCallIds } from "./lib/tool-call-alignment";
import { initRuntimeBridge } from "./store-bridge";
import { mcpAvailable, repeatedUserMessageId, serverOperationInfo } from "@qone/protocol";
import { sessionById } from "./lib/store-indexes";
import { conversationSession, sessionStore, switchSessionState, type SessionExecutionState } from "./lib/session-execution-state";
import { subagentActivity } from "./lib/subagent-state";
import { updateSessionActivity } from "./lib/session-recency";
import { create } from "zustand";
import { isolateBackgroundSubscriptions } from "./lib/store-subscriptions";
import { invoke } from "./lib/desktop-bridge";
import { getQoneMessageQueue } from "./lib/qone-message-queue";
import { plainInlineQuotes } from "./lib/inline-quote";
import { applyAssistantToolEvent, applyReasoningDelta, composerRuntimePrompt, parseMcpCommand, DEFAULT_SUBAGENT_RUNTIME, REMOVED_BUILTIN_SUBAGENT_IDS, SKILL_CATALOG_TIMEOUT, type AssistantMessagePart, type CompactionMarkerInfo, type RuntimeCommand, type RuntimeEvent, type BrowserSyncStatus, type ReachChannelInfo, type SessionInfo, type SessionSearchResult, type MessageAttachmentInfo, type MessageQuoteInfo, type QueueItemInfo, type WorkspaceInfo, type WorkspaceFileInfo, type WorkspaceGitEntry, type ModelConfigInfo, type SkillInfo, type PluginInfo, type McpServerInfo, type RunInfo, type ArtifactInfo, type PermissionRuleInfo, type RunPermissionMode, type RunThinkingLevel, type SubagentConfigInfo, type SubagentRunInfo, type SubagentNotificationInfo, type GoalInfo, type BackgroundShellJobInfo } from "@qone/protocol";
import { currentRunOptions, loadNewSessionRunOptions, loadRunOptions, loadWorkspaceServerIds, saveNewSessionRunOptions, saveRunOptions, withWorkspaceServers, withRunOptionDefaults, type SessionRunOptions } from "./lib/run-options";
import { updateConversationServers, updateWorkspaceServers } from "./store/server-options";
import { getLanguageSetting, resolveLocale, translate, translateCurrent as t } from "./localization";
import { trackWorkspaceRequest, untrackWorkspaceRequest, useWorkspaceViewStore } from "./lib/workspace-view-state";
import { getPendingTruncate } from "./lib/user-message-edit";

const displayRuntimeError = (message: string) => message === "MCP_NPX_UNAVAILABLE"
  ? translate(resolveLocale(getLanguageSetting()), "mcp.nodeRequired")
  : message;

export function hasDesktopBridge() {
  return typeof window !== "undefined" && Boolean((window as any).electronBridge);
}

export interface ChatMessage {
  communication?: import("@qone/protocol").AgentCommunicationInfo;
  id: string;
  role: string;
  content: string;
  /** False until the runtime accepts this optimistic user turn. */
  persisted?: boolean;
  parts?: AssistantMessagePart[];
  attachments?: MessageAttachmentInfo[];
  quote?: MessageQuoteInfo;
  runId?: string;
  goalId?: string;
  createdAt?: number;
}

export interface ChatRunError {
  sessionId: string;
  userMessageId: string;
  detail: string;
}

export interface PendingApproval {
  id: string;
  toolName: string;
  args: unknown;
}

export interface ToolCall {
  parentToolCallId?: string;
  sourceSubagentId?: string;
  serverOperation?: import("@qone/protocol").ServerOperationInfo;
  toolCallId: string;
  runId: string;
  toolName: string;
  status: "running" | "success" | "failed" | "waiting" | "cancelled";
  args?: unknown;
  argsText?: string;
  result?: unknown;
  summary?: string;
  startedAt?: number;
  completedAt?: number;
  durationMs?: number;
}

export type ExecutionPhase = "preparing" | "downloading" | "media-attachment" | "provider-processing" | "model-generation" | "external-tool";
export interface ExecutionPhaseState {
  runId: string;
  phase: ExecutionPhase;
  startedAt: number;
  toolName?: string;
}

export interface AgentState {
  backgroundSessions: Record<string, SessionExecutionState>;
  connected: boolean;
  sessionsLoaded: boolean;
  workspacesLoaded: boolean;
  lastError?: string;
  chatRunError?: ChatRunError;
  compactionStatuses: Record<string, { requestId: string; throughMessageId: string; startedAt: number }>;
  autoCompactionStatuses: Record<string, { id: string; runId: string; throughMessageId: string; partIndex?: number; startedAt: number }>;
  compactions: CompactionMarkerInfo[];
  contextUsage?: { sessionId: string; model: string; tokens: number; contextWindow: number };
  contextUsageRequestId?: string;
  sessions: SessionInfo[];
  sideChats: Record<string, SessionInfo>;
  sideChatTransfers: Record<string, QueueItemInfo>;
  searchResults: SessionSearchResult[];
  searchLoading: boolean;
  activeSearchQuery: string;
  workspaces: WorkspaceInfo[];
  workspaceServerIds: Record<string, string[]>;
  setWorkspaceServerIds: (workspaceId: string, ids: string[]) => void;
  modelConfigs: ModelConfigInfo[];
  /** False until the runtime's first model list arrives; model-derived UI must not guess before it. */
  modelConfigsLoaded: boolean;
  selectedModelId?: string;
  setServerIds: (ids: string[], sessionId?: string) => void;
  runOptionsBySession: Record<string, SessionRunOptions>;
  /** Shared model/thinking/permission configuration for every new conversation. */
  draftRunOptions: SessionRunOptions;
  skills: SkillInfo[];
  plugins: PluginInfo[];
  mcpServers: McpServerInfo[];
  subagentConfig: SubagentConfigInfo;
  subagents: SubagentRunInfo[];
  subagentNotifications: SubagentNotificationInfo[];
  /** Background shell commands of every conversation, newest last. */
  backgroundJobs: BackgroundShellJobInfo[];
  mcpConnectingIds: string[];
  browserStatus?: BrowserSyncStatus;
  reachChannels: ReachChannelInfo[];
  runs: RunInfo[];
  artifacts: ArtifactInfo[];
  currentWorkspaceId?: string;
  workspaceLoadingId?: string;
  currentSessionId?: string;
  goal?: GoalInfo;
  messagesLoadingSessionId?: string;
  historyBefore?: string;
  historyRequestId?: string;
  draftWorkspaceId?: string;
  draftDockId: string;
  creatingSession: boolean;
  pendingMessage?: string;
  pendingGoal?: boolean;
  pendingAttachments?: MessageAttachmentInfo[];
  pendingQuote?: MessageQuoteInfo;
  pendingServerIds?: string[];
  titleGeneratingSessionIds: string[];
  messages: ChatMessage[];
  queueItems: QueueItemInfo[];
  queueLoadedSessionId?: string;
  editingQueueItem?: QueueItemInfo;
  modelRequest?: { runId: string; startedAt: number; errorStatus?: number; retry?: { attempt: number; maxAttempts: number } };
  executionPhase?: ExecutionPhaseState;
  streaming: string;
  streamingParts: AssistantMessagePart[];
  activeMessageSequence?: number;
  waitingSubagents: { runId: string; title: string }[];
  /** Tool calls whose Pi arguments are complete but execution has not started yet. */
  preparedToolCallIds: string[];
  running: boolean;
  runningSessionIds: string[];
  /** Sidebar activity only; does not keep the parent turn or composer busy. */
  subagentRunningSessionIds: string[];
  completedSessionIds: string[];
  activeRunId?: string;
  /** Stopping run; null means its id has not arrived yet. A second press forces it. */
  stoppingRunId?: string | null;
  approvals: PendingApproval[];
  toolCalls: ToolCall[];
  permissionRules: PermissionRuleInfo[];
  workspaceFiles: WorkspaceFileInfo[];
  gitStatus: string;
  gitEntries: WorkspaceGitEntry[];
  gitLoaded: boolean;
  runtimeCapabilities: string[];
  globalPrompt: string;
  globalPromptPath?: string;
  globalPromptDirectory?: string;
  globalPromptLoaded: boolean;
  autoCompactionEnabled: boolean;
  compactionThreshold: number;
  workspaceError?: string;
  openFile?: { workspaceId: string; path: string; content: string };
  gitDiffView?: { workspaceId: string; path: string; diff: string };
  pinnedWorkspaceIds: string[];
  oauthAuthorization?: { requestId: string; serverId: string; url: string; state: string };
  githubDeviceAuthorization?: { serverId: string; userCode: string; verificationUri: string; expiresAt: number };
  send: (cmd: RuntimeCommand) => Promise<boolean>;
  newSession: () => void;
  newSessionInWorkspace: (workspaceId: string) => void;
  createSessionForWorkspace: (workspaceId: string, resume?: { id: string; title: string }) => Promise<boolean>;
  renameSession: (id: string, title: string) => void;
  deleteSession: (id: string) => void;
  chooseWorkspace: () => void;
  importWorkspace: (path: string) => Promise<boolean>;
  renameWorkspace: (id: string, name: string) => void;
  deleteWorkspace: (id: string) => void;
  togglePinWorkspace: (id: string) => void;
  selectWorkspace: (id: string) => void;
  selectSession: (id: string) => void;
  searchSessions: (query: string) => void;
  /** True when the input was handed to the runtime; false when it was refused locally. */
  runAgent: (message: string, replaceFromMessageId?: string, attachments?: MessageAttachmentInfo[], queueItemId?: string, goal?: boolean, sessionId?: string, quote?: MessageQuoteInfo, continuation?: boolean, serverIds?: string[]) => boolean;
  pauseGoal: (sessionId?: string) => void;
  resumeGoal: (sessionId?: string) => void;
  clearGoal: (sessionId?: string) => void;
  stopAgent: (sessionId?: string) => void;
  steerAgent: (input: { sessionId: string; runId: string; queueItemId: string; message: string; attachments?: MessageAttachmentInfo[]; quote?: MessageQuoteInfo }) => Promise<boolean | undefined>;
  approve: (id: string, sessionId?: string) => void;
  reject: (id: string, sessionId?: string) => void;
  setPermission: (rule: Omit<PermissionRuleInfo, "updatedAt">) => void;
  refreshWorkspace: (id?: string) => void;
  setSelectedModel: (id: string, sessionId?: string) => void;
  setRunPermissionMode: (mode: RunPermissionMode, sessionId?: string) => void;
  setDefaultPermissionMode: (mode: RunPermissionMode) => void;
  setRunThinking: (modelId: string, level: RunThinkingLevel, sessionId?: string) => void;
  setCompactionSettings: (settings: { autoCompactionEnabled: boolean; compactionThreshold: number }) => void;
  compactSession: (sessionId?: string) => void;
  refreshContextUsage: (sessionId?: string) => void;
}

const rid = () => crypto.randomUUID();
function isCompactionMarker(value: unknown): value is CompactionMarkerInfo {
  if (!value || typeof value !== "object") return false;
  const marker = value as Partial<CompactionMarkerInfo>;
  return typeof marker.id === "string" && typeof marker.throughMessageId === "string" &&
    typeof marker.createdAt === "number" &&
    (marker.status === "completed" || marker.status === "interrupted") &&
    (marker.source === "manual" || marker.source === "automatic");
}
const BROWSER_AUTO_RECONNECT_KEY = "qone-browser-auto-reconnect";
const SUBAGENTS_STORAGE_KEY = "qone-subagents";
const CAPABILITY_ROUTING_STORAGE_KEY = "qone-capability-routing";
const SUBAGENT_RUNTIME_STORAGE_KEY = "qone-subagent-runtime";
const DEFAULT_COMPACTION_SETTINGS = { autoCompactionEnabled: true, compactionThreshold: 80 };

function loadLocalSubagentConfig(): SubagentConfigInfo {
  try {
    const profiles = JSON.parse(window.localStorage.getItem(SUBAGENTS_STORAGE_KEY) ?? "[]");
    const routing = JSON.parse(window.localStorage.getItem(CAPABILITY_ROUTING_STORAGE_KEY) ?? "{}");
    const runtime = JSON.parse(window.localStorage.getItem(SUBAGENT_RUNTIME_STORAGE_KEY) ?? "{}");
    return { profiles: Array.isArray(profiles) ? profiles.filter((profile) => profile && !REMOVED_BUILTIN_SUBAGENT_IDS.includes(profile.id)) : [], routing: routing && typeof routing === "object" ? routing : {}, runtime: { ...DEFAULT_SUBAGENT_RUNTIME, ...runtime }, updatedAt: Date.now() };
  } catch {
    return { profiles: [], routing: {}, runtime: DEFAULT_SUBAGENT_RUNTIME, updatedAt: Date.now() };
  }
}

function browserAutoReconnectEnabled(): boolean {
  try { return window.localStorage.getItem(BROWSER_AUTO_RECONNECT_KEY) === "1"; }
  catch { return false; }
}

function rememberBrowserConnection(): void {
  try { window.localStorage.setItem(BROWSER_AUTO_RECONNECT_KEY, "1"); }
  catch { /* Local storage may be unavailable in a restricted preview. */ }
}

const pendingAgentRuns = new Map<string, { requestId: string; sessionId: string; userMessageId: string; queueItemId?: string; runId?: string; completed?: boolean }>();
const stopRequestedSessionIds = new Set<string>();
const forceStopRequestedSessionIds = new Set<string>();
const stopRequests = new Map<string, { sessionId: string; runId: string; force?: boolean }>();
function stopRun(sessionId: string, runId: string, force = false) {
  if ([...stopRequests.values()].some(request => request.runId === runId && (!force || request.force))) return;
  const requestId = rid();
  stopRequests.set(requestId, { sessionId, runId, force });
  void useStore.getState().send({ type: "agent.stop", requestId, runId, ...(force ? { force } : {}) }).then((sent) => {
    if (!sent) stopRequests.delete(requestId);
  });
}
function finishStopRequest(sessionId: string, runId?: string) {
  const state = sessionStore(useStore, sessionId).getState();
  if (!runId || state.activeRunId === runId || (!state.activeRunId && state.stoppingRunId !== null)) {
    stopRequestedSessionIds.delete(sessionId);
    forceStopRequestedSessionIds.delete(sessionId);
    if (state.stoppingRunId !== undefined) sessionStore(useStore, sessionId).setState({ stoppingRunId: undefined });
  }
  for (const [requestId, request] of stopRequests) {
    if (request.sessionId === sessionId && (!runId || request.runId === runId)) stopRequests.delete(requestId);
  }
}
const steerRequests = new Map<string, { resolve: (accepted: boolean) => void }>();
const handshakeRequests = new Set<string>();
let metadataLookupSupported = false;
const metadataRequests = new Map<string, { resolve: (value: Extract<RuntimeEvent, { type: "model.metadata-resolved" }>["models"]) => void; reject: (error: Error) => void }>();
type CloudResponse = Extract<RuntimeEvent, { type: "skills.cloud.list" | "skills.cloud.installed" }>;
type CloudCommand = Extract<RuntimeCommand, { type: "skills.cloud.list" | "skills.cloud.install" }>;
type CloudInput = CloudCommand extends infer Command ? Command extends CloudCommand ? Omit<Command, "requestId"> : never : never;
type SkillMutationResponse = Extract<RuntimeEvent, { type: "skills.deleted" | "skills.imported" | "skills.created" | "skills.content" | "skills.updated" | "skills.builtin.changed" | "skills.dependencies.changed" }>;
type SkillMutationCommand = Extract<RuntimeCommand, { type: "skills.delete" | "skills.import" | "skills.create" | "skills.read" | "skills.update" | "skills.builtin.set-enabled" | "skills.builtin.update" | "skills.dependencies.install" }>;
type SkillMutationInput = SkillMutationCommand extends infer Command ? Command extends SkillMutationCommand ? Omit<Command, "requestId"> : never : never;
const cloudRequests = new Map<string, { resolve: (response: CloudResponse) => void; reject: (error: Error) => void }>();
const skillMutationRequests = new Map<string, { resolve: (response: SkillMutationResponse) => void; reject: (error: Error) => void }>();
const browserUrlRequests = new Map<string, { resolve: (url: string) => void; reject: (error: Error) => void }>();
const cloudInFlight = new Map<string, Promise<CloudResponse>>();
const workspaceRequests = new Map<string, RuntimeCommand["type"]>();
const mcpConnectRequests = new Map<string, string>();

function finishMcpConnection(serverId: string) {
  for (const [requestId, id] of mcpConnectRequests) if (id === serverId) mcpConnectRequests.delete(requestId);
  useStore.setState((st) => ({ mcpConnectingIds: st.mcpConnectingIds.filter((id) => id !== serverId) }));
}

export function requestModelMetadata(input: Omit<Extract<RuntimeCommand, { type: "model.resolve-metadata" }>, "type" | "requestId">): Promise<Extract<RuntimeEvent, { type: "model.metadata-resolved" }>["models"]> {
  if (!hasDesktopBridge()) return Promise.reject(new Error(t("error.runtimeUnavailable")));
  if (!useStore.getState().connected) return Promise.reject(new Error(t("error.runtimeNotConnected")));
  if (!metadataLookupSupported) return Promise.reject(new Error("MODEL_METADATA_UNSUPPORTED"));
  const requestId = rid();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { metadataRequests.delete(requestId); reject(new Error(t("error.metadataTimeout"))); }, 15_000);
    metadataRequests.set(requestId, {
      resolve: (models) => { clearTimeout(timer); metadataRequests.delete(requestId); resolve(models); },
      reject: (error) => { clearTimeout(timer); metadataRequests.delete(requestId); reject(error); },
    });
    invoke("runtime_send", { cmd: JSON.stringify({ type: "model.resolve-metadata", requestId, ...input, locale: resolveLocale(getLanguageSetting()) }) })
      .catch((error) => metadataRequests.get(requestId)?.reject(new Error(localizeError(error))));
  });
}

export function requestSkillCloud(command: CloudInput): Promise<CloudResponse> {
  if (!hasDesktopBridge() || !useStore.getState().connected) return Promise.reject(new Error(t("error.runtimeUnavailable")));
  const cacheKey = JSON.stringify(command);
  const existing = cloudInFlight.get(cacheKey);
  if (existing) return existing;
  const requestId = rid();
  const request = new Promise<CloudResponse>((resolve, reject) => {
    const timer = setTimeout(() => { cloudRequests.delete(requestId); reject(new Error(SKILL_CATALOG_TIMEOUT)); }, command.type === "skills.cloud.install" ? 120_000 : 60_000);
    cloudRequests.set(requestId, {
      resolve: (response) => { clearTimeout(timer); cloudRequests.delete(requestId); resolve(response); },
      reject: (error) => { clearTimeout(timer); cloudRequests.delete(requestId); reject(error); },
    });
    useStore.getState().send({ ...command, requestId } as CloudCommand).then((sent) => {
      if (!sent) cloudRequests.get(requestId)?.reject(new Error(t("error.cloudSendFailed")));
    });
  });
  cloudInFlight.set(cacheKey, request);
  void request.then(() => cloudInFlight.delete(cacheKey), () => cloudInFlight.delete(cacheKey));
  return request;
}

export function requestSkillMutation(command: SkillMutationInput): Promise<SkillMutationResponse> {
  if (!hasDesktopBridge() || !useStore.getState().connected) return Promise.reject(new Error(t("error.runtimeUnavailable")));
  const requestId = rid();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { skillMutationRequests.delete(requestId); reject(new Error(t("error.skillTimeout"))); }, command.type === "skills.dependencies.install" ? 360_000 : command.type === "skills.builtin.update" ? 120_000 : 20_000);
    skillMutationRequests.set(requestId, {
      resolve: (response) => { clearTimeout(timer); skillMutationRequests.delete(requestId); resolve(response); },
      reject: (error) => { clearTimeout(timer); skillMutationRequests.delete(requestId); reject(error); },
    });
    useStore.getState().send({ ...command, requestId } as SkillMutationCommand).then((sent) => {
      if (!sent) skillMutationRequests.get(requestId)?.reject(new Error(t("error.skillSendFailed")));
    });
  });
}

export function requestBrowserUrl(): Promise<string> {
  if (!hasDesktopBridge() || !useStore.getState().connected) return Promise.reject(new Error(t("error.runtimeUnavailable")));
  const requestId = rid();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { browserUrlRequests.delete(requestId); reject(new Error("BROWSER_URL_TIMEOUT")); }, 5_000);
    browserUrlRequests.set(requestId, {
      resolve: (url) => { clearTimeout(timer); browserUrlRequests.delete(requestId); resolve(url); },
      reject: (error) => { clearTimeout(timer); browserUrlRequests.delete(requestId); reject(error); },
    });
    useStore.getState().send({ type: "browser.current-url", requestId }).then((sent) => {
      if (!sent) browserUrlRequests.get(requestId)?.reject(new Error(t("error.runtimeUnavailable")));
    });
  });
}

export const useStore = create<AgentState>((set, get, api) => {
  isolateBackgroundSubscriptions(api);
  const newSessionRunOptions = loadNewSessionRunOptions();
  return ({
  backgroundSessions: {},
  connected: false,
  sessionsLoaded: !hasDesktopBridge(),
  workspacesLoaded: !hasDesktopBridge(),
  lastError: undefined,
  chatRunError: undefined,
  compactionStatuses: {},
  autoCompactionStatuses: {},
  compactions: [],
  contextUsage: undefined,
  contextUsageRequestId: undefined,
  sessions: [],
  searchResults: [],
  searchLoading: false,
  activeSearchQuery: "",
  workspaces: [],
  modelConfigs: [],
  modelConfigsLoaded: !hasDesktopBridge(),
  selectedModelId: newSessionRunOptions.modelId,
  workspaceServerIds: loadWorkspaceServerIds(),
  runOptionsBySession: loadRunOptions(),
  draftRunOptions: newSessionRunOptions,
  draftDockId: crypto.randomUUID(),
  skills: [],
  plugins: [],
  mcpServers: [],
  subagentConfig: loadLocalSubagentConfig(),
  subagents: [],
  subagentNotifications: [],
  backgroundJobs: [],
  mcpConnectingIds: [],
  browserStatus: undefined,
  reachChannels: [],
  runs: [],
  artifacts: [],
  messages: [],
  queueItems: [],
  queueLoadedSessionId: undefined,
  editingQueueItem: undefined,
  messagesLoadingSessionId: undefined,
  streaming: "",
  streamingParts: [],
  activeMessageSequence: undefined,
  waitingSubagents: [],
  preparedToolCallIds: [],
  running: false,
  runningSessionIds: [],
  subagentRunningSessionIds: [],
  completedSessionIds: [],
  draftWorkspaceId: undefined,
  creatingSession: false,
  pendingMessage: undefined,
  titleGeneratingSessionIds: [],
  activeRunId: undefined,
  approvals: [],
  toolCalls: [],
  permissionRules: [],
  workspaceFiles: [],
  gitStatus: "",
  gitEntries: [],
  gitLoaded: false,
  runtimeCapabilities: [],
  globalPrompt: "",
  globalPromptPath: undefined,
  globalPromptDirectory: undefined,
  globalPromptLoaded: !hasDesktopBridge(),
  ...DEFAULT_COMPACTION_SETTINGS,
  workspaceError: undefined,
  pinnedWorkspaceIds: (() => {
    try {
      const raw = window.localStorage.getItem("qone-pinned-workspaces");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === "string") : [];
    } catch { return []; }
  })(),

  send: (cmd) => {
    // 纯浏览器预览环境不暴露 Electron 桌面桥接。
    if (!hasDesktopBridge()) return Promise.resolve(false);
    if (cmd.type === "ping") { handshakeRequests.add(cmd.requestId); cmd = { ...cmd, historyPageSize: HISTORY_PAGE_SIZE }; }
    if (cmd.type === "workspace.files" || cmd.type === "workspace.git" || cmd.type === "workspace.gitDiff" || cmd.type === "file.read") {
      workspaceRequests.set(cmd.requestId, cmd.type);
      trackWorkspaceRequest({
        requestId: cmd.requestId,
        type: cmd.type,
        workspaceId: cmd.workspaceId,
        path: "path" in cmd ? (cmd.path as string) : undefined,
        scope: "scope" in cmd ? (cmd.scope as "staged" | "unstaged") : undefined,
      });
    }
    if (cmd.type === "mcp.connect") {
      mcpConnectRequests.set(cmd.requestId, cmd.config.id);
      set((st) => ({ mcpConnectingIds: st.mcpConnectingIds.includes(cmd.config.id) ? st.mcpConnectingIds : [...st.mcpConnectingIds, cmd.config.id] }));
    }
    if (cmd.type === "mcp.delete" || cmd.type === "mcp.disconnect") {
      finishMcpConnection(cmd.serverId);
      set((st) => ({
        oauthAuthorization: st.oauthAuthorization?.serverId === cmd.serverId ? undefined : st.oauthAuthorization,
        githubDeviceAuthorization: st.githubDeviceAuthorization?.serverId === cmd.serverId ? undefined : st.githubDeviceAuthorization,
      }));
    }
    return invoke("runtime_send", { cmd: JSON.stringify({ ...cmd, locale: resolveLocale(getLanguageSetting()) }) }).then(() => true).catch((error) => {
      console.error("runtime_send failed", error);
      if (cmd.type === "mcp.connect") finishMcpConnection(cmd.config.id);
      if (cmd.type === "agent.run" || cmd.type === "goal.start") {
        if (!cmd.messageId || !pendingAgentRuns.has(cmd.requestId)) return false;
        const pending = pendingAgentRuns.get(cmd.requestId)!;
        pendingAgentRuns.delete(cmd.requestId);
        if (pending.queueItemId) getQoneMessageQueue(cmd.sessionId)?.settleSend(pending.queueItemId, false);
        finishStopRequest(cmd.sessionId);
        {
          clearDelta(cmd.sessionId);
          sessionStore(useStore, cmd.sessionId).setState({
            chatRunError: { sessionId: cmd.sessionId, userMessageId: cmd.messageId, detail: localizeError(error) },
            running: false,
            streaming: "",
            streamingParts: [],
            activeMessageSequence: undefined,
            preparedToolCallIds: [],
            activeRunId: undefined,
          });
        }
        set((state) => ({ runningSessionIds: state.runningSessionIds.filter((id) => id !== cmd.sessionId), completedSessionIds: state.completedSessionIds.filter((id) => id !== cmd.sessionId), titleGeneratingSessionIds: state.titleGeneratingSessionIds.filter((id) => id !== cmd.sessionId) }));
      } else if (cmd.type === "agent.stop") {
        const request = stopRequests.get(cmd.requestId);
        if (request) {
          stopRequests.delete(cmd.requestId);
          finishStopRequest(request.sessionId, request.runId);
          sessionStore(useStore, request.sessionId).setState({ lastError: localizeError(error) });
          void get().send({ type: "session.runs", requestId: rid(), sessionId: request.sessionId });
        }
      } else if (cmd.type === "session.generate-title") {
        pendingTitleRequests.delete(cmd.requestId);
        set((state) => ({ titleGeneratingSessionIds: state.titleGeneratingSessionIds.filter((id) => id !== cmd.sessionId) }));
      } else if (workspaceRequests.delete(cmd.requestId)) {
        const rec = untrackWorkspaceRequest(cmd.requestId);
        if (rec?.ownerId) {
          useWorkspaceViewStore.getState().setError(rec.ownerId, localizeError(error));
        } else if (!rec || rec.workspaceId === get().currentWorkspaceId) {
          set({ lastError: localizeError(error), workspaceError: localizeError(error) });
        } else {
          set({ lastError: localizeError(error) });
        }
      } else if (cmd.type !== "session.context.get") {
        set({ lastError: localizeError(error) });
      }
      return false;
    });
  },

  newSession: () => {
    const state = get();
    const workspaceId = state.currentWorkspaceId;
    if (!workspaceId || !state.workspaces.some((workspace) => workspace.id === workspaceId)) {
      set({ lastError: t("error.projectBeforeChat") });
      return;
    }
    get().newSessionInWorkspace(workspaceId);
  },

  newSessionInWorkspace: (workspaceId) => {
    if (!get().workspaces.some((workspace) => workspace.id === workspaceId)) return;
    flushNow();
    const state = get();
    const configuredModel = state.draftRunOptions.modelId;
    const modelId = configuredModel && (state.modelConfigs.length === 0 || state.modelConfigs.some((model) => model.enabled && model.id === configuredModel))
      ? configuredModel
      : state.modelConfigs.find((model) => model.enabled)?.id;
    const defaults = modelId && modelId !== configuredModel ? { ...state.draftRunOptions, modelId } : state.draftRunOptions;
    const draftRunOptions = withWorkspaceServers(defaults, state.workspaceServerIds[workspaceId]);
    if (modelId !== configuredModel) saveNewSessionRunOptions(draftRunOptions);
    set({ currentWorkspaceId: workspaceId, workspaceLoadingId: workspaceId, workspaceFiles: [], gitStatus: "", gitEntries: [], gitLoaded: false, openFile: undefined, gitDiffView: undefined, workspaceError: undefined, currentSessionId: undefined, messagesLoadingSessionId: undefined, draftWorkspaceId: workspaceId, draftDockId: crypto.randomUUID(), selectedModelId: modelId, draftRunOptions, creatingSession: false, pendingMessage: undefined, pendingQuote: undefined, messages: [], compactions: [], streaming: "", streamingParts: [], activeMessageSequence: undefined, preparedToolCallIds: [], toolCalls: [], runs: [], subagents: [], subagentNotifications: [], artifacts: [], running: false, activeRunId: undefined, modelRequest: undefined, approvals: [], lastError: undefined, chatRunError: undefined, ...switchSessionState(state) });
    get().refreshWorkspace(workspaceId);
  },

  createSessionForWorkspace: async (workspaceId, resume) => {
    const state = get();
    if (state.creatingSession || !state.workspaces.some((workspace) => workspace.id === workspaceId)) return false;
    const draftRunOptions = resume || state.draftWorkspaceId !== workspaceId
      ? withWorkspaceServers(state.draftRunOptions, state.workspaceServerIds[workspaceId])
      : state.draftRunOptions;
    set({ creatingSession: true, currentWorkspaceId: workspaceId, draftWorkspaceId: workspaceId, draftRunOptions, lastError: undefined });
    const sent = await get().send({ type: "session.create", requestId: rid(), workspaceId,
      title: resume ? t("memory.resumeTitle", { title: resume.title || t("memory.untitled") }) : "New session", resumeFrom: resume?.id });
    if (!sent) set({ creatingSession: false, pendingMessage: undefined });
    return sent;
  },

  renameSession: (id, title) => {
    const normalizedTitle = title.trim();
    if (!normalizedTitle) return;
    get().send({ type: "session.rename", requestId: rid(), sessionId: id, title: normalizedTitle });
  },

  deleteSession: (id) => {
    void get().send({ type: "session.delete", requestId: rid(), sessionId: id });
  },

  renameWorkspace: (id, name) => {
    if (!name.trim()) return;
    get().send({ type: "workspace.rename", requestId: rid(), workspaceId: id, name: name.trim() });
  },

  deleteWorkspace: (id) => {
    get().send({ type: "workspace.delete", requestId: rid(), workspaceId: id });
  },

  setWorkspaceServerIds: (workspaceId, ids) => set((state) => updateWorkspaceServers(state, workspaceId, ids)),

  togglePinWorkspace: (id) => {
    set((s) => {
      const pinnedWorkspaceIds = s.pinnedWorkspaceIds.includes(id)
        ? s.pinnedWorkspaceIds.filter((pinnedId) => pinnedId !== id)
        : [...s.pinnedWorkspaceIds, id];
      window.localStorage.setItem("qone-pinned-workspaces", JSON.stringify(pinnedWorkspaceIds));
      return { pinnedWorkspaceIds };
    });
  },

  selectWorkspace: (id) => {
    if (!get().workspaces.some((workspace) => workspace.id === id)) return;
    set((state) => state.currentWorkspaceId === id ? {} : { currentWorkspaceId: id, workspaceLoadingId: id, workspaceFiles: [], gitStatus: "", gitEntries: [], gitLoaded: false, openFile: undefined, gitDiffView: undefined, workspaceError: undefined, ...(!state.currentSessionId ? { draftDockId: crypto.randomUUID() } : {}) });
    get().refreshWorkspace(id);
  },

  chooseWorkspace: () => {
    if (!hasDesktopBridge()) {
      set({ lastError: t("error.previewRuntime") });
      return;
    }
    invoke<string | null>("pick_workspace", { title: t("chat.importProject") })
      .then((path) => path ? get().importWorkspace(path) : undefined)
      .catch((error) => {
        console.error("workspace picker failed", error);
        set({ lastError: t("error.projectPicker", { error: localizeError(error) }) });
      });
  },

  importWorkspace: (path) => get().send({
    type: "workspace.upsert",
    requestId: rid(),
    name: path.split(/[\\/]/).filter(Boolean).pop() ?? path,
    path,
  }),

  selectSession: (id) => {
    const current = get();
    if (current.currentSessionId === id) {
      if (current.completedSessionIds.includes(id)) {
        set({ completedSessionIds: current.completedSessionIds.filter((sessionId) => sessionId !== id) });
      }
      return;
    }
    flushNow();
    const state = get();
    const result = !sessionById(state.sessions, id) && state.searchResults.find(item => item.session.id === id)?.session;
    if (result) set({ sessions: [...state.sessions, result] });
    const workspaceId = sessionById(get().sessions, id)?.workspaceId;
    const workspaceChanged = workspaceId !== undefined && workspaceId !== state.currentWorkspaceId;
    const cached = state.backgroundSessions[id];
    // A cached chat renders during history refresh; only first/pending loads block it.
    const messagesLoadingSessionId = cached?.messagesLoadingSessionId === id ? id : cached ? undefined : id;
    const storedRunOptions = state.runOptionsBySession[id];
    const needsDefaults = !storedRunOptions?.modelId || !storedRunOptions?.permissionMode;
    const sessionRunOptions = needsDefaults ? withRunOptionDefaults(storedRunOptions, state.draftRunOptions) : storedRunOptions ?? {};
    const runOptionsBySession = needsDefaults ? { ...state.runOptionsBySession, [id]: sessionRunOptions } : state.runOptionsBySession;
    if (needsDefaults) saveRunOptions(runOptionsBySession);
    set({ currentSessionId: id, completedSessionIds: state.completedSessionIds.filter((sessionId) => sessionId !== id), queueItems: [], queueLoadedSessionId: undefined, editingQueueItem: undefined, selectedModelId: sessionRunOptions.modelId, runOptionsBySession, currentWorkspaceId: workspaceId ?? state.currentWorkspaceId, ...(workspaceChanged ? { workspaceLoadingId: workspaceId, workspaceFiles: [], gitStatus: "", gitEntries: [], gitLoaded: false, openFile: undefined, gitDiffView: undefined, workspaceError: undefined } : {}), draftWorkspaceId: undefined, creatingSession: false, pendingMessage: undefined, pendingQuote: undefined, messages: [], compactions: [], streaming: "", streamingParts: [], activeMessageSequence: undefined, preparedToolCallIds: [], toolCalls: [], runs: [], subagents: [], artifacts: [], running: false, activeRunId: undefined, modelRequest: undefined, approvals: [], chatRunError: undefined, ...switchSessionState(state, id), messagesLoadingSessionId });
    requestSessionMessages(id, true);
    if (!get().runtimeCapabilities.includes("session.snapshot")) {
    get().send({ type: "goal.get", requestId: rid(), sessionId: id });
    get().send({ type: "session.queue.list", requestId: rid(), sessionId: id });
    get().send({ type: "session.toolCalls", requestId: rid(), sessionId: id });
    get().send({ type: "session.runs", requestId: rid(), sessionId: id });
    get().send({ type: "session.subagents", requestId: rid(), sessionId: id });
    if (get().runtimeCapabilities.includes("subagent.notifications")) {
      get().send({ type: "session.subagentNotifications", requestId: rid(), sessionId: id });
    }
    get().send({ type: "artifact.list", requestId: rid(), sessionId: id });
    }
    if (workspaceId) get().refreshWorkspace(workspaceId);
  },

  searchSessions: (query) => {
    const normalized = query.trim();
    if (!normalized) {
      set({ searchResults: [], searchLoading: false, activeSearchQuery: "" });
      return;
    }
    set({ searchLoading: true, activeSearchQuery: normalized });
    void get().send({ type: "session.search", requestId: rid(), query: normalized }).then((sent) => {
      if (!sent) set({ searchLoading: false });
    });
  },

  runAgent: (message, replaceFromMessageId, attachments, queueItemId, goal, sessionId, quote, continuation, serverIds) => {
    const { getState: get, setState: set } = sessionStore(useStore, sessionId);
    const runtimeText = composerRuntimePrompt(message).text;
    const mcpCommand = parseMcpCommand(runtimeText);
    if (mcpCommand) {
      const server = get().mcpServers.find((item) => item.id === mcpCommand.serverId);
      if (!mcpAvailable(server) || !(server?.toolCount && server.toolCount > 0)) {
        set({ lastError: t("error.mcpUnavailable") });
        return false;
      }
      if (!mcpCommand.text && !attachments?.length) {
        set({ lastError: t("error.mcpMessageRequired") });
        return false;
      }
      if (goal) {
        set({ lastError: t("error.goalMcpUnsupported") });
        return false;
      }
    }
    const sid = get().currentSessionId;
    if (!sid) {
      const workspaceId = get().draftWorkspaceId;
      if (!workspaceId || get().creatingSession || !get().workspaces.some((workspace) => workspace.id === workspaceId)) return false;
      set({ pendingMessage: message, pendingGoal: goal, pendingAttachments: attachments, pendingQuote: quote, pendingServerIds: [...(serverIds ?? get().draftRunOptions.serverIds ?? [])], currentWorkspaceId: workspaceId, lastError: undefined });
      get().createSessionForWorkspace(workspaceId);
      return true;
    }
    const session = conversationSession(get(), sid);
    if (!session?.workspaceId || !get().workspaces.some((workspace) => workspace.id === session.workspaceId)) return false;
    if (get().running || get().compactionStatuses[sid]) return false;
    if (!hasDesktopBridge()) { set({ lastError: t("error.runtimeDisconnected") }); return false; }
    const history = get().messages;
    replaceFromMessageId ??= repeatedUserMessageId(history, { content: message, attachments });
    const replaceIndex = replaceFromMessageId
      ? history.findIndex((item) => item.id === replaceFromMessageId && item.role === "user")
      : -1;
    if (replaceFromMessageId && replaceIndex < 0) return false;
    const persistedReplaceId = replaceIndex >= 0 && history[replaceIndex]?.persisted !== false ? replaceFromMessageId : undefined;
    if (persistedReplaceId) pendingMessageReplacements.set(sid, persistedReplaceId);
    const keptMessages = replaceIndex >= 0 ? history.slice(0, replaceIndex) : history;
    const shouldGenerateTitle = !continuation && (history.length === 0 || (keptMessages.length === 0 && session.title === "New session"));
    const keptRunIds = new Set(keptMessages.flatMap((item) => item.runId ? [item.runId] : []));
    const messageId = rid();
    const createdAt = Date.now();
    clearDelta(sid);
    const subagents = replaceIndex >= 0 ? get().subagents.filter((item) => keptRunIds.has(item.parentRunId)) : undefined;
    set((s) => ({
      ...(subagents ? { subagents, ...subagentActivity(s, subagents) } : {}),
      sessions: updateSessionActivity(s.sessions, sid, createdAt),
      messages: [...keptMessages, { id: messageId, role: "user", content: message, quote, persisted: false, attachments, goalId: goal ? "__pending_goal__" : undefined, createdAt }],
      compactions: replaceIndex >= 0 ? s.compactions.filter((marker) => keptMessages.some((item) => item.id === marker.throughMessageId)) : s.compactions,
      streaming: "",
      streamingParts: [],
      activeMessageSequence: undefined,
      preparedToolCallIds: [],
      running: true,
      runningSessionIds: s.runningSessionIds.includes(sid) ? s.runningSessionIds : [...s.runningSessionIds, sid],
      completedSessionIds: s.completedSessionIds.filter((id) => id !== sid),
      contextUsage: replaceIndex >= 0 ? undefined : s.contextUsage,
      contextUsageRequestId: undefined,
      creatingSession: false,
      pendingMessage: undefined,
      pendingGoal: undefined,
      pendingAttachments: undefined,
      pendingQuote: undefined,
      pendingServerIds: undefined,
      lastError: undefined,
      chatRunError: undefined,
      toolCalls: replaceIndex >= 0 ? s.toolCalls.filter((call) => keptRunIds.has(call.runId)) : s.toolCalls,
      runs: replaceIndex >= 0 ? s.runs.filter((run) => keptRunIds.has(run.id)) : s.runs,
      titleGeneratingSessionIds: shouldGenerateTitle && !s.titleGeneratingSessionIds.includes(sid) ? [...s.titleGeneratingSessionIds, sid] : s.titleGeneratingSessionIds,
    }));
    const { model, thinking, permissionMode, serverIds: selectedServerIds } = currentRunOptions(get(), sid);
    serverIds ??= selectedServerIds;
    const requestId = rid();
    pendingAgentRuns.set(requestId, { requestId, sessionId: sid, userMessageId: messageId, queueItemId });
    const dispatchRun = () => {
      get().send(goal
        ? { type: "goal.start", requestId, sessionId: sid, objective: message, queueItemId, attachments, quote, messageId, replaceFromMessageId: persistedReplaceId, model, permissionMode, thinking, serverIds }
        : { type: "agent.run", requestId, sessionId: sid, message, attachments, quote, messageId, replaceFromMessageId: persistedReplaceId, queueItemId, model, permissionMode, thinking, serverIds, mcpServerId: mcpCommand?.serverId, continuation });
      if (shouldGenerateTitle) {
        const titleRequestId = rid();
        pendingTitleRequests.set(titleRequestId, sid);
        const promptParts = [plainInlineQuotes(mcpCommand ? mcpCommand.text : runtimeText).trim(), quote?.text.trim(), attachments?.map((attachment) => attachment.name.trim()).filter(Boolean).join(", ")].filter(Boolean);
        get().send({ type: "session.generate-title", requestId: titleRequestId, sessionId: sid, prompt: promptParts.join("\n") || t("attachment.image"), model });
      }
    };
    const pendingTruncate = getPendingTruncate(sid);
    if (pendingTruncate) {
      // 乐观编辑撤回尚未完成时，等后端截断确认后再发新回合，防止撞上 startingRunSessions 报并发错误。
      void pendingTruncate.then((truncated) => {
        if (!pendingAgentRuns.has(requestId)) return;
        if (!truncated || stopRequestedSessionIds.has(sid)) {
          pendingAgentRuns.delete(requestId);
          set((s) => ({
            running: false,
            activeRunId: undefined,
            stoppingRunId: undefined,
            runningSessionIds: s.runningSessionIds.filter((id) => id !== sid),
            titleGeneratingSessionIds: s.titleGeneratingSessionIds.filter((id) => id !== sid),
            messages: s.messages.filter((item) => item.id !== messageId),
          }));
          if (!truncated) requestSessionMessages(sid);
          else finishStopRequest(sid);
          return;
        }
        dispatchRun();
      });
    } else {
      dispatchRun();
    }
    return true;
  },

  stopAgent: (sessionId) => {
    const store = sessionStore(useStore, sessionId);
    const { currentSessionId, activeRunId, running, stoppingRunId } = store.getState();
    if (!currentSessionId || !running) return;
    // Cancel keeps FIFO paused until an explicit send resumes it.
    getQoneMessageQueue(currentSessionId)?.pauseAfterStop();
    const force = stopRequestedSessionIds.has(currentSessionId);
    if (force) forceStopRequestedSessionIds.add(currentSessionId);
    stopRequestedSessionIds.add(currentSessionId);
    store.setState({ stoppingRunId: activeRunId ?? null });
    if (!activeRunId) { void get().send({ type: "session.runs", requestId: rid(), sessionId: currentSessionId }); return; }
    stopRun(currentSessionId, activeRunId, force || stoppingRunId === activeRunId);
  },

  pauseGoal: (sessionId = get().currentSessionId) => { if (sessionId) void get().send({ type: "goal.pause", requestId: rid(), sessionId }); },
  resumeGoal: (sessionId = get().currentSessionId) => { if (sessionId) void get().send({ type: "goal.resume", requestId: rid(), sessionId, ...currentRunOptions(sessionStore(useStore, sessionId).getState(), sessionId) }); },
  clearGoal: (sessionId = get().currentSessionId) => { if (sessionId) void get().send({ type: "goal.clear", requestId: rid(), sessionId }); },

  steerAgent: async ({ sessionId, runId, queueItemId, message, attachments, quote }) => {
    const requestId = rid();
    return new Promise<boolean | undefined>((resolve) => {
      const timer = setTimeout(() => { steerRequests.delete(requestId); resolve(undefined); }, 15_000);
      steerRequests.set(requestId, {
        resolve: (accepted) => { clearTimeout(timer); steerRequests.delete(requestId); resolve(accepted); },
      });
      get().send({ type: "agent.steer", requestId, sessionId, runId, queueItemId, message, attachments, quote }).then((sent) => {
        if (!sent) steerRequests.get(requestId)?.resolve(false);
      });
    });
  },

  approve: (id, sessionId) => {
    get().send({ type: "tool.approve", requestId: rid(), approvalId: id });
    sessionStore(useStore, sessionId).setState((s) => ({ approvals: s.approvals.filter((a) => a.id !== id) }));
  },

  reject: (id, sessionId) => {
    get().send({ type: "tool.reject", requestId: rid(), approvalId: id });
    sessionStore(useStore, sessionId).setState((s) => ({ approvals: s.approvals.filter((a) => a.id !== id) }));
  },

  setPermission: (rule) => get().send({ type: "permission.set", requestId: rid(), ...rule }),

  setCompactionSettings: (settings) => {
    const compactionThreshold = Math.min(95, Math.max(50, Math.round(settings.compactionThreshold)));
    const next = { autoCompactionEnabled: settings.autoCompactionEnabled, compactionThreshold };
    set(next);
    void get().send({ type: "compaction.settings.set", requestId: rid(), ...next });
  },
  compactSession: (sessionId) => {
    const { getState: get, setState: set } = sessionStore(useStore, sessionId);
    const { currentSessionId, selectedModelId, connected, compactionStatuses, messages, messagesLoadingSessionId, running } = get();
    if (!connected || !currentSessionId || !selectedModelId) {
      set({ lastError: t("error.compactionPrerequisites") });
      return;
    }
    if (running || messagesLoadingSessionId === currentSessionId || !messages.length || compactionStatuses[currentSessionId]) return;
    const requestId = rid();
    set((state) => ({ compactionStatuses: { ...state.compactionStatuses, [currentSessionId]: { requestId, throughMessageId: messages.at(-1)!.id, startedAt: Date.now() } }, contextUsage: undefined, contextUsageRequestId: undefined, lastError: undefined }));
    const sendCompact = () => void get().send({ type: "session.compact", requestId, sessionId: currentSessionId, model: selectedModelId }).then((sent) => {
      if (!sent) set((state) => {
        if (state.compactionStatuses[currentSessionId]?.requestId !== requestId) return state;
        const compactionStatuses = { ...state.compactionStatuses };
        delete compactionStatuses[currentSessionId];
        return { compactionStatuses };
      });
    });
    const pendingTruncate = getPendingTruncate(currentSessionId);
    if (pendingTruncate) {
      void pendingTruncate.then((truncated) => {
        if (get().compactionStatuses[currentSessionId]?.requestId !== requestId) return;
        if (!truncated) {
          set((state) => {
            if (state.compactionStatuses[currentSessionId]?.requestId !== requestId) return state;
            const compactionStatuses = { ...state.compactionStatuses };
            delete compactionStatuses[currentSessionId];
            return { compactionStatuses };
          });
          return;
        }
        sendCompact();
      });
    } else {
      sendCompact();
    }
  },
  refreshContextUsage: (sessionId) => {
    const { getState: get, setState: set } = sessionStore(useStore, sessionId);
    const { connected, currentSessionId, selectedModelId } = get();
    if (!connected || !currentSessionId || !selectedModelId) return;
    const requestId = rid();
    set({ contextUsageRequestId: requestId });
    pendingContextUsageRequests.set(requestId, currentSessionId);
    void get().send({ type: "session.context.get", requestId, sessionId: currentSessionId, model: selectedModelId }).then((sent) => {
      if (sent || !pendingContextUsageRequests.delete(requestId)) return;
      set((state) => state.contextUsageRequestId === requestId ? { contextUsageRequestId: undefined } : state);
    });
  },

  refreshWorkspace: (id = get().currentWorkspaceId) => {
    if (!id) return;
    get().send({ type: "workspace.files", requestId: rid(), workspaceId: id });
    get().send({ type: "workspace.git", requestId: rid(), workspaceId: id });
  },

  setSelectedModel: (id, sessionId) => set((state) => {
    const sid = sessionId ?? state.currentSessionId;
    const current = sid ? state.runOptionsBySession[sid] : state.draftRunOptions;
    if (current?.modelId === id && (sid !== state.currentSessionId || state.selectedModelId === id)) return state;
    if (!sid) {
      const draftRunOptions = { ...current, modelId: id };
      saveNewSessionRunOptions(draftRunOptions);
      return { selectedModelId: id, draftRunOptions };
    }
    const runOptionsBySession = { ...state.runOptionsBySession, [sid]: { ...current, modelId: id } };
    saveRunOptions(runOptionsBySession);
    return { ...(sid === state.currentSessionId ? { selectedModelId: id } : {}), runOptionsBySession };
  }),

  sideChats: {},
  sideChatTransfers: {},
  setRunPermissionMode: (mode, sessionId) => set((state) => {
    const sid = sessionId ?? state.currentSessionId;
    if (!sid) {
      const draftRunOptions = { ...state.draftRunOptions, permissionMode: mode };
      saveNewSessionRunOptions(draftRunOptions);
      return { draftRunOptions };
    }
    const runOptionsBySession = { ...state.runOptionsBySession, [sid]: { ...state.runOptionsBySession[sid], permissionMode: mode } };
    saveRunOptions(runOptionsBySession);
    void get().send({ type: "agent.permission-mode.set", requestId: rid(), sessionId: sid, permissionMode: mode });
    return { runOptionsBySession };
  }),
  setDefaultPermissionMode: (mode) => set((state) => {
    const draftRunOptions = { ...state.draftRunOptions, permissionMode: mode };
    saveNewSessionRunOptions(draftRunOptions);
    return { draftRunOptions };
  }),
  setServerIds: (ids, sessionId) => set((state) => updateConversationServers(state, ids, sessionId)),
  setRunThinking: (modelId, level, sessionId) => set((state) => {
    const sid = sessionId ?? state.currentSessionId;
    const current = sid ? state.runOptionsBySession[sid] : state.draftRunOptions;
    if (current?.thinkingByModel?.[modelId] === level) return state;
    const next = { ...current, thinkingByModel: { ...current?.thinkingByModel, [modelId]: level } };
    if (!sid) {
      saveNewSessionRunOptions(next);
      return { draftRunOptions: next };
    }
    const runOptionsBySession = { ...state.runOptionsBySession, [sid]: next };
    saveRunOptions(runOptionsBySession);
    return { runOptionsBySession };
  }),
  });
});

// Flush each session independently so navigation cannot redirect buffered tokens.
// Text, reasoning and live tool output share one ~30fps commit per session.
const deltas = new Map<string, { text: string; reasoning?: { delta: string; contentIndex?: number }; tools?: Map<string, { runId: string; update: unknown }>; timer?: ReturnType<typeof setTimeout> }>();
function bufferFor(sessionId: string) {
  let buffer = deltas.get(sessionId);
  if (!buffer) { buffer = { text: "" }; deltas.set(sessionId, buffer); }
  if (!buffer.timer) buffer.timer = setTimeout(() => flushNow(sessionId), 32);
  return buffer;
}
function queueDelta(delta: string, sessionId = useStore.getState().currentSessionId) {
  if (sessionId) bufferFor(sessionId).text += delta;
}
function queueReasoning(delta: string, contentIndex?: number, sessionId = useStore.getState().currentSessionId) {
  if (!sessionId) return;
  if (deltas.get(sessionId)?.reasoning?.contentIndex !== contentIndex) flushNow(sessionId);
  const buffer = bufferFor(sessionId);
  buffer.reasoning = { delta: (buffer.reasoning?.delta ?? "") + delta, contentIndex };
}
/** Live tool output is a snapshot: only the latest update per call matters. */
function queueToolUpdate(toolCallId: string, runId: string, update: unknown, sessionId = useStore.getState().currentSessionId) {
  if (!sessionId) return;
  const buffer = bufferFor(sessionId);
  (buffer.tools ??= new Map()).set(toolCallId, { runId, update });
}
function flushNow(sessionId = useStore.getState().currentSessionId) {
  if (!sessionId) return;
  const buffer = deltas.get(sessionId);
  if (!buffer) return;
  clearDelta(sessionId);
  const { text, reasoning, tools } = buffer;
  sessionStore(useStore, sessionId).setState((st) => {
    const streaming = text ? st.streaming + text : st.streaming;
    const streamingParts = reasoning && st.activeMessageSequence !== undefined ? applyReasoningDelta(st.streamingParts, reasoning, st.activeMessageSequence) : st.streamingParts;
    let changed = false;
    const toolCalls = tools ? st.toolCalls.map((call) => {
      const pending = tools.get(call.toolCallId);
      if (!pending || call.runId !== pending.runId || (call.status !== "running" && call.status !== "waiting")) return call;
      changed = true;
      return { ...call, status: "running" as const, result: pending.update, serverOperation: serverOperationInfo(pending.update) ?? call.serverOperation };
    }) : st.toolCalls;
    const nextTools = changed ? toolCalls : st.toolCalls;
    return streaming === st.streaming && streamingParts === st.streamingParts && nextTools === st.toolCalls ? st : { streaming, streamingParts, ...(changed ? { toolCalls } : {}) };
  });
}
function clearDelta(sessionId = useStore.getState().currentSessionId) {
  if (!sessionId) return;
  const buffer = deltas.get(sessionId);
  if (buffer?.timer) clearTimeout(buffer.timer);
  deltas.delete(sessionId);
}

function ensureStreamingToolPart(
  parts: readonly AssistantMessagePart[],
  payload: Record<string, unknown>,
  messageSequence: number,
): AssistantMessagePart[] {
  const toolCallId = typeof payload.toolCallId === "string" && payload.toolCallId
    ? payload.toolCallId
    : undefined;
  if (!toolCallId) return [...parts];
  const hasPart = parts.some((part) => part.type === "tool-call" && part.toolCallId === toolCallId);
  const next = hasPart ? [...parts] : [
    ...parts,
    {
      type: "tool-call" as const,
      toolCallId,
      toolName: typeof payload.toolName === "string" && payload.toolName ? payload.toolName : "tool",
      args: payload.args ?? payload.input ?? {},
      messageSequence,
    },
  ];
  return applyAssistantToolEvent(next, "tool.started", payload);
}

// Ignore history predating the selected turn's runtime replacement.
const pendingMessageReplacements = new Map<string, string>();
const pendingSessionMessageRequests = new Map<string, { sessionId: string }>();
const latestSessionMessageRequest = new Map<string, string>();
const pendingTitleRequests = new Map<string, string>();
// Keep request ownership after a live update or a new snapshot supersedes it.
const pendingContextUsageRequests = new Map<string, string>();

export function requestSessionMessages(sessionId: string, includeSessionState = false) {
  const requestId = rid();
  pendingSessionMessageRequests.set(requestId, { sessionId });
  latestSessionMessageRequest.set(sessionId, requestId);
  const type = includeSessionState && useStore.getState().runtimeCapabilities.includes("session.snapshot") ? "session.snapshot" : "session.messages";
  void useStore.getState().send({ type, requestId, sessionId, pageSize: useStore.getState().runtimeCapabilities.includes("session.pages") ? HISTORY_PAGE_SIZE : undefined }).then((sent) => {
    if (sent) return;
    const pending = pendingSessionMessageRequests.get(requestId);
    if (!pending) return;
    pendingSessionMessageRequests.delete(requestId);
    if (latestSessionMessageRequest.get(sessionId) !== requestId) return;
    clearSessionMessageRequests(sessionId);
    const owner = sessionStore(useStore, sessionId);
    if (owner.getState().messagesLoadingSessionId === sessionId) {
      owner.setState({ messagesLoadingSessionId: undefined, lastError: t("error.runtimeUnavailable") });
    }
  });
}

function clearSessionMessageRequests(sessionId: string) {
  for (const [requestId, pending] of pendingSessionMessageRequests) {
    if (pending.sessionId === sessionId) pendingSessionMessageRequests.delete(requestId);
  }
  latestSessionMessageRequest.delete(sessionId);
}

export function bridgeDependencies() {
  return { useStore, hasDesktopBridge, clearDelta, flushNow, queueDelta, queueReasoning, queueToolUpdate, deltas, pendingAgentRuns, stopRequestedSessionIds, forceStopRequestedSessionIds, stopRequests, pendingTitleRequests, pendingContextUsageRequests, mcpConnectRequests, metadataRequests, finishMcpConnection, handshakeRequests, steerRequests, workspaceRequests, cloudRequests, skillMutationRequests, browserUrlRequests, pendingMessageReplacements, pendingSessionMessageRequests, latestSessionMessageRequest, requestSessionMessages, clearSessionMessageRequests, stopRun, finishStopRequest, rememberBrowserConnection, browserAutoReconnectEnabled, displayRuntimeError, isCompactionMarker, alignToolCallIds, ensureStreamingToolPart, setMetadataLookupSupported: (supported: boolean) => { metadataLookupSupported = supported; } };
}

export function initBridge() { initRuntimeBridge(bridgeDependencies()); }

// IPC listeners and queues share this store's lifetime; refresh must reconnect them.
if (import.meta.hot) import.meta.hot.accept(() => window.location.reload());
