import type { MessageInfo, RuntimeEvent, ToolCallInfo } from "@qone/protocol";
import type { AgentState, ChatMessage, ToolCall } from "../store";
import { alignToolCallIds } from "../lib/tool-call-alignment";
import { mergeSubagentSnapshots, subagentActivity, syncSavedTools } from "../lib/subagent-state";
import { sessionStore } from "../lib/session-execution-state";

// 首屏与翻页按 30 条分页加载，避免长会话启动一次性解析数十 MB 历史工具输出。
export const HISTORY_PAGE_SIZE = 30;
type History = Extract<RuntimeEvent, { type: "session.messages" }>;
type Store = Parameters<typeof sessionStore>[0];

export function loadEarlier(store: Store) {
  const { currentSessionId: sessionId, historyBefore, historyRequestId, send, connected } = store.getState();
  if (!sessionId || !connected || !historyBefore || historyRequestId) return;
  const requestId = crypto.randomUUID();
  store.setState({ historyRequestId: requestId });
  void send({ type: "session.messages", sessionId, requestId, pageSize: HISTORY_PAGE_SIZE, beforeMessageId: historyBefore }).then(sent => {
    if (!sent) finishHistoryError(store, requestId);
  });
}

export function finishHistoryError(store: Store, requestId: string) {
  const state = store.getState();
  const id = state.historyRequestId === requestId ? state.currentSessionId
    : Object.keys(state.backgroundSessions).find(id => state.backgroundSessions[id]?.historyRequestId === requestId);
  if (!id) return false;
  sessionStore(store, id).setState({ historyRequestId: undefined });
  return true;
}

export function displayMessage(m: MessageInfo): ChatMessage {
  return { id: m.id, role: m.role, content: m.content, quote: m.quote, persisted: true, parts: m.parts,
    attachments: m.attachments, runId: m.runId, createdAt: m.createdAt, goalId: m.goalId, communication: m.communication };
}

export function displayCall(t: ToolCallInfo): ToolCall {
  let args: unknown;
  let argsText: string | undefined;
  if (t.arguments) {
    try { args = JSON.parse(t.arguments); } catch { argsText = t.arguments; }
  }
  let result: unknown;
  if (t.resultSummary !== undefined) {
    try { result = JSON.parse(t.resultSummary); } catch { result = t.resultSummary; }
  }
  return {
    toolCallId: t.id.startsWith(`${t.runId}:`) ? t.id.slice(t.runId.length + 1) : t.id,
    runId: t.runId, toolName: t.toolName, parentToolCallId: t.parentToolCallId, serverOperation: t.serverOperation, sourceSubagentId: t.sourceSubagentId,
    status: t.status === "cancelled" ? "cancelled" : t.status === "failed" ? "failed" : t.status === "running" ? "running" : t.status === "waiting_approval" ? "waiting" : "success",
    args,
    ...(argsText !== undefined ? { argsText } : {}),
    result,
    startedAt: t.startedAt, completedAt: t.completedAt, durationMs: t.durationMs,
  };
}

/** Historical pages only extend display state. Never replay queue, streaming or pending-run transitions. */
export function prependHistory(st: AgentState, msg: History): Partial<AgentState> {
  if (!msg.requestId || st.historyRequestId !== msg.requestId || st.currentSessionId !== msg.sessionId) return st;
  if (!st.historyBefore || st.historyBefore !== msg.page?.beforeMessageId || st.messages[0]?.id !== st.historyBefore) return { historyRequestId: undefined };
  const ids = new Set(st.messages.map(m => m.id));
  const earlier = msg.messages.filter(m => !ids.has(m.id)).map(displayMessage);
  const messages = [...earlier, ...st.messages];
  const historyBefore = msg.page.hasMore ? earlier[0]?.id : undefined;
  return { messages, historyBefore, historyRequestId: undefined,
    compactions: [...(msg.compactions ?? []).filter(marker => !ids.has(marker.throughMessageId)), ...st.compactions],
    ...related(st, msg.page, messages, historyBefore, true) };
}

export function refreshHistory(st: AgentState, msg: History, incoming: ChatMessage[]) {
  const page = msg.page;
  if (!page) return { messages: incoming, compactions: msg.compactions ?? [], historyBefore: undefined, historyRequestId: undefined,
    toolCalls: alignToolCallIds(st.toolCalls, incoming) };
  // A rolling tail replaces only its overlap. Never join disjoint ranges after
  // truncation, a long disconnect, or an evicted background conversation.
  const overlap = page.hasMore && !page.reset ? st.messages.findIndex(m => m.id === msg.messages[0]?.id) : -1;
  const prefix = overlap > 0 ? st.messages.slice(0, overlap) : [];
  const messages = prefix.length ? [...prefix, ...incoming] : incoming;
  const keep = new Set(prefix.map(m => m.id));
  const compactions = [...st.compactions.filter(marker => keep.has(marker.throughMessageId)), ...(msg.compactions ?? [])];
  const historyBefore = prefix.length ? st.historyBefore : page.hasMore ? msg.messages[0]?.id : undefined;
  const historyRequestId = !page.reset && historyBefore === st.historyBefore ? st.historyRequestId : undefined;
  return { messages, compactions, historyBefore, historyRequestId, ...related(st, page, messages, historyBefore, false) };
}

function related(st: AgentState, page: NonNullable<History["page"]>, messages: ChatMessage[], before: string | undefined, older: boolean) {
  const visible = new Set(messages.map(m => m.runId));
  const runs = new Map(st.runs.filter(r => older || visible.has(r.id)).map(r => [r.id, r]));
  for (const run of page.runs) if (!older || !runs.has(run.id)) runs.set(run.id, run);
  const subagents = mergeSubagentSnapshots(page.reset ? [] : st.subagents, page.subagents.map(run => ({
    ...run, messages: syncSavedTools(run.messages, run.parts),
  })));
  // Each page includes complete tool sets for its runs. Replace by run, not by
  // call ID: legacy IDs may already have been aligned with assistant parts.
  const refreshed = new Set(page.toolCalls.map(call => call.runId));
  const live = new Map<string, ToolCall>();
  const ordered = st.toolCalls.filter(call => {
    if (!page.reset && (call.runId === st.activeRunId && st.running || call.sourceSubagentId && (call.status === "running" || call.status === "waiting"))) {
      live.set(`${call.runId}:${call.toolCallId}`, call);
      return false;
    }
    return !refreshed.has(call.runId) && (older || visible.has(call.runId) || !page.reset && !!call.sourceSubagentId);
  });
  for (const row of page.toolCalls) {
    const call = displayCall(row), id = `${call.runId}:${call.toolCallId}`;
    ordered.push(live.get(id) ?? call);
    live.delete(id);
  }
  for (const call of live.values()) ordered.push(call);
  ordered.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0));
  return { runs: [...runs.values()].sort((a, b) => (b.startedAt ?? 0) - (a.startedAt ?? 0)),
    toolCalls: alignToolCallIds(ordered, messages, before ? messages[0]?.runId : undefined),
    subagents, ...subagentActivity(st, subagents) };
}
