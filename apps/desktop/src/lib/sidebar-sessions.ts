import type { SessionInfo } from "@qone/protocol";
import type { AgentState } from "../store";
import { sessionActivityAt } from "./session-recency";
import { sessionById } from "./store-indexes";

export function isSidebarSessionRunning(state: Pick<AgentState, "runningSessionIds" | "subagentRunningSessionIds" | "compactionStatuses" | "autoCompactionStatuses">, sessionId: string) {
  return state.runningSessionIds.includes(sessionId) || state.subagentRunningSessionIds.includes(sessionId)
    || Boolean(state.compactionStatuses[sessionId] || state.autoCompactionStatuses[sessionId]);
}

/** The latest chats by user activity across every project, newest first. */
/** Chats listed under "Recent" in the expanded sidebar and the collapsed rail. */
export const RECENT_SIDEBAR_SESSION_LIMIT = 5;

export function recentSidebarSessions<T extends Pick<SessionInfo, "updatedAt" | "lastUserMessageAt" | "createdAt">>(sessions: readonly T[], limit: number): T[] {
  // Keep just the small preview, preserving input order on ties.
  const recent: T[] = [];
  if (limit <= 0) return recent;
  for (const session of sessions) {
    let index = recent.length;
    while (index > 0) {
      const other = recent[index - 1]!;
      if ((sessionActivityAt(session) - sessionActivityAt(other) || session.createdAt - other.createdAt) <= 0) break;
      index--;
    }
    if (index >= limit) continue;
    recent.splice(index, 0, session);
    if (recent.length > limit) recent.pop();
  }
  return recent;
}

export function createSidebarSessionsSelector() {
  let previous: SessionInfo[] = [];
  let source: readonly SessionInfo[] | undefined;
  return (sessions: readonly SessionInfo[]) => {
    if (source === sessions) return previous;
    source = sessions;
    const next = sessions.map((session, index) => {
      const saved = previous[index]?.id === session.id ? previous[index] : sessionById(previous, session.id);
      const updatedAt = sessionActivityAt(session);
      if (saved && saved.title === session.title && saved.workspaceId === session.workspaceId && saved.createdAt === session.createdAt
        && saved.updatedAt === updatedAt && saved.lastUserMessageAt === session.lastUserMessageAt) return saved;
      return { id: session.id, title: session.title, workspaceId: session.workspaceId, createdAt: session.createdAt, updatedAt, lastUserMessageAt: session.lastUserMessageAt };
    });
    if (next.length !== previous.length || next.some((item, index) => item !== previous[index])) previous = next;
    return previous;
  };
}
