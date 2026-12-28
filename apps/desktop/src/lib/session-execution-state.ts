import { sessionById, workspaceById } from "./store-indexes";
import type { AgentState } from "../store";

// These fields belong to a conversation, never to the selected sidebar item.
export function emptySessionState() {
  return {
    messages: [], compactions: [], streaming: "", streamingParts: [],
    activeMessageSequence: undefined, preparedToolCallIds: [], toolCalls: [], waitingSubagents: [],
    runs: [], subagents: [], subagentNotifications: [], artifacts: [], approvals: [], running: false,
    activeRunId: undefined, stoppingRunId: undefined, modelRequest: undefined, executionPhase: undefined, chatRunError: undefined,
    goal: undefined, queueItems: [], queueLoadedSessionId: undefined,
    editingQueueItem: undefined, contextUsage: undefined, contextUsageRequestId: undefined,
    messagesLoadingSessionId: undefined, historyBefore: undefined, historyRequestId: undefined,
  } satisfies Partial<AgentState>;
}

export type SessionExecutionState = Pick<AgentState, keyof ReturnType<typeof emptySessionState>>;
export const sessionKeyList: readonly (keyof SessionExecutionState)[] = Object.keys(emptySessionState()) as (keyof SessionExecutionState)[];
export const sessionStateKeys: ReadonlySet<string> = new Set(sessionKeyList);
const idleSessionState = emptySessionState();

/** Runtime state can reset; unsent edits remain owned by their conversations. */
export function queueEditsOnDisconnect(state: Pick<AgentState, "editingQueueItem" | "backgroundSessions">) {
  return {
    editingQueueItem: state.editingQueueItem,
    backgroundSessions: Object.fromEntries(Object.entries(state.backgroundSessions)
      .filter(([, session]) => session.editingQueueItem)
      .map(([id, session]) => [id, { ...emptySessionState(), editingQueueItem: session.editingQueueItem }])),
  };
}

function snapshot(state: AgentState): SessionExecutionState {
  const result = {} as Record<string, unknown>;
  for (let i = 0; i < sessionKeyList.length; i++) {
    const key = sessionKeyList[i]!;
    result[key] = state[key];
  }
  return result as unknown as SessionExecutionState;
}

const MAX_IDLE_BACKGROUND_SESSIONS = 4;

/** 正在运行、流式输出、有待审批/编辑草稿/排队消息/活跃子代理的后台会话不可淘汰。 */
function isRetainedBackgroundSession(session: SessionExecutionState): boolean {
  if (
    session.running
    || session.streaming
    || session.streamingParts.length > 0
    || session.editingQueueItem
    || session.approvals.length > 0
    || session.messagesLoadingSessionId
    || session.waitingSubagents.length > 0
    || session.queueItems.length > 0
  ) return true;
  for (let i = 0; i < session.subagents.length; i++) {
    const status = session.subagents[i]!.status;
    if (status === "running" || status === "waiting_approval" || status === "paused") return true;
  }
  return false;
}

function pruneIdleBackgroundSessions(
  backgroundSessions: Record<string, SessionExecutionState>,
  sideChats?: AgentState["sideChats"],
  activeParentSessionId?: string,
): void {
  const idleIds: string[] = [];
  for (const key in backgroundSessions) {
    const entry = backgroundSessions[key];
    // 保留当前主会话下的侧边聊天状态，避免侧边栏悬停预取把正在查看的侧边聊天挤出缓存。
    const isActiveSideChat = Boolean(activeParentSessionId && sideChats?.[key]?.sideChat?.parentSessionId === activeParentSessionId);
    if (entry && !isActiveSideChat && !isRetainedBackgroundSession(entry)) idleIds.push(key);
  }
  const excess = idleIds.length - MAX_IDLE_BACKGROUND_SESSIONS;
  for (let i = 0; i < excess; i++) delete backgroundSessions[idleIds[i]!];
}

export function switchSessionState(state: AgentState, sessionId?: string): Partial<AgentState> {
  const backgroundSessions = { ...state.backgroundSessions };
  if (state.currentSessionId) {
    // 先删后写以维持对象键的 LRU 访问顺序。
    delete backgroundSessions[state.currentSessionId];
    backgroundSessions[state.currentSessionId] = snapshot(state);
  }
  const selected = sessionId ? backgroundSessions[sessionId] : undefined;
  if (sessionId) delete backgroundSessions[sessionId];
  // 限制空闲历史会话缓存数，防止反复切会话后渲染进程堆内存无界膨胀。
  pruneIdleBackgroundSessions(backgroundSessions, state.sideChats, sessionId);
  return { ...emptySessionState(), ...selected, backgroundSessions };
}

type Store = Pick<typeof import("../store").useStore, "getState" | "setState">;

export function conversationSession(state: AgentState, sessionId = state.currentSessionId) {
  return sessionById(state.sessions, sessionId) ?? (sessionId ? state.sideChats[sessionId] : undefined);
}

export function conversationWorkspace(state: AgentState) {
  return workspaceById(state.workspaces, conversationSession(state)?.workspaceId);
}

export function selectSessionState(state: AgentState, sessionId?: string): AgentState {
  if (!sessionId || state.currentSessionId === sessionId) return state;
  return {
    ...state, ...idleSessionState, ...state.backgroundSessions[sessionId],
    currentSessionId: sessionId,
    currentWorkspaceId: conversationSession(state, sessionId)?.workspaceId,
    selectedModelId: state.runOptionsBySession[sessionId]?.modelId ?? state.draftRunOptions?.modelId,
    creatingSession: false,
  };
}

/** Route updates without ever changing the real selection or exposing another chat to React. */
export function sessionStore(store: Store, sessionId?: string): Store {
  if (!sessionId) return store;
  // A single runtime event reads the routed store several times. Keep the
  // derived view stable for the lifetime of the source snapshot so those
  // reads do not repeatedly copy the complete AgentState.
  let sourceSnapshot: AgentState | undefined;
  let derivedSnapshot: AgentState | undefined;
  const getState = (): AgentState => {
    const source = store.getState();
    if (source !== sourceSnapshot || !derivedSnapshot) {
      sourceSnapshot = source;
      derivedSnapshot = selectSessionState(source, sessionId);
    }
    return derivedSnapshot;
  };
  const setState: Store["setState"] = (update) => {
    store.setState((state) => {
      const previous = getState();
      const patch = typeof update === "function" ? update(previous) : update;
      if (patch === previous || !patch) return state;
      if (state.currentSessionId === sessionId) return patch;
      const local: Record<string, unknown> = {};
      const global: Record<string, unknown> = {};
      let hasLocal = false;
      let hasGlobal = false;
      for (const key in patch) {
        if (!Object.hasOwn(patch, key) || key === "currentSessionId") continue;
        const value = (patch as Record<string, unknown>)[key];
        if (sessionStateKeys.has(key)) {
          local[key] = value;
          hasLocal = true;
        } else {
          global[key] = value;
          hasGlobal = true;
        }
      }
      // 仅含全局字段时直接返回，避免无意义拷贝 backgroundSessions 或写入空壳后台会话。
      if (!hasLocal) return hasGlobal ? (global as Partial<AgentState>) : state;
      const backgroundSessions = { ...state.backgroundSessions };
      delete backgroundSessions[sessionId];
      backgroundSessions[sessionId] = { ...emptySessionState(), ...state.backgroundSessions[sessionId], ...local };
      pruneIdleBackgroundSessions(backgroundSessions, state.sideChats, state.currentSessionId);
      return hasGlobal ? { ...(global as Partial<AgentState>), backgroundSessions } : { backgroundSessions };
    });
  };
  return { getState, setState };
}
