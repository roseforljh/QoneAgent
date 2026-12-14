import type { SessionInfo } from "@qone/protocol";
import type { AgentState } from "../store";
import { sessionActivityAt } from "./session-recency";

export function isSidebarSessionRunning(state: Pick<AgentState, "runningSessionIds" | "subagentRunningSessionIds" | "compactionStatuses" | "autoCompactionStatuses">, sessionId: string) {
  return state.runningSessionIds.includes(sessionId) || state.subagentRunningSessionIds.includes(sessionId)
    || Boolean(state.compactionStatuses[sessionId] || state.autoCompactionStatuses[sessionId]);
}

/** The latest chats by user activity across every project, newest first. */
/** Chats listed under "Recent" in the expanded sidebar and the collapsed rail. */
export const RECENT_SIDEBAR_SESSION_LIMIT = 5;

export function recentSidebarSessions<T extends Pick<SessionInfo, "updatedAt" | "lastUserMessageAt" | "createdAt">>(sessions: readonly T[], limit: number): T[] {
  return [...sessions].sort((a, b) => sessionActivityAt(b) - sessionActivityAt(a) || b.createdAt - a.createdAt).slice(0, limit);
}

export function createSidebarSessionsSelector() {
  let previous: SessionInfo[] = [];
  let source: readonly SessionInfo[] | undefined;
  return (sessions: readonly SessionInfo[]) => {
    if (source === sessions) return previous;
    source = sessions;
    const byId = new Map(previous.map((item) => [item.id, item]));
    const next = sessions.map((session) => {
      const saved = byId.get(session.id);
      const updatedAt = sessionActivityAt(session);
      if (saved && saved.title === session.title && saved.workspaceId === session.workspaceId && saved.createdAt === session.createdAt
        && saved.updatedAt === updatedAt && saved.lastUserMessageAt === session.lastUserMessageAt) return saved;
      return { id: session.id, title: session.title, workspaceId: session.workspaceId, createdAt: session.createdAt, updatedAt, lastUserMessageAt: session.lastUserMessageAt };
    });
    if (next.length !== previous.length || next.some((item, index) => item !== previous[index])) previous = next;
    return previous;
  };
}
