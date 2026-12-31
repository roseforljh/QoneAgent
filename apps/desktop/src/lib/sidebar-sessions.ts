import type { BackgroundShellJobInfo, SessionInfo } from "@qone/protocol";
import type { AgentState } from "../store";
import { sessionActivityAt } from "./session-recency";
import { sessionById } from "./store-indexes";

export type SidebarRunningState = Pick<AgentState, "runningSessionIds" | "subagentRunningSessionIds" | "compactionStatuses" | "autoCompactionStatuses"> & {
  backgroundJobRunningSessionIds?: readonly string[];
  activeGoalSessionIds?: readonly string[];
};

/** 收集当前仍有运行中后台命令的会话 ID（按出现顺序去重）。 */
export function runningBackgroundJobSessionIds(jobs: readonly BackgroundShellJobInfo[]): string[] {
  const ids: string[] = [];
  for (let i = 0; i < jobs.length; i++) {
    const job = jobs[i]!;
    if (job.status === "running" && job.sessionId && !ids.includes(job.sessionId)) ids.push(job.sessionId);
  }
  return ids;
}

let activeGoalSessionIds: string[] = [];
const goalActivityListeners = new Set<() => void>();

export function getSidebarGoalRunningIds(): readonly string[] {
  return activeGoalSessionIds;
}

export function subscribeSidebarGoalRunning(listener: () => void): () => void {
  goalActivityListeners.add(listener);
  return () => goalActivityListeners.delete(listener);
}

/** 同步侧栏中处于活跃状态的 Goal 会话集合，确保目标回合衔接与等待期间左侧栏持续转圈。 */
export function setSidebarGoalRunning(sessionId: string, active: boolean): void {
  const has = activeGoalSessionIds.includes(sessionId);
  if (has === active) return;
  activeGoalSessionIds = active ? [...activeGoalSessionIds, sessionId] : activeGoalSessionIds.filter((id) => id !== sessionId);
  for (const listener of goalActivityListeners) listener();
}

export function pruneSidebarGoalRunning(isLive: (id: string) => boolean): void {
  if (activeGoalSessionIds.every(isLive)) return;
  activeGoalSessionIds = activeGoalSessionIds.filter(isLive);
  for (const listener of goalActivityListeners) listener();
}

export function resetSidebarActivity(): void {
  if (activeGoalSessionIds.length === 0) return;
  activeGoalSessionIds = [];
  for (const listener of goalActivityListeners) listener();
}

export function isSidebarSessionRunning(state: SidebarRunningState, sessionId: string) {
  return state.runningSessionIds.includes(sessionId)
    || state.subagentRunningSessionIds.includes(sessionId)
    || Boolean(state.backgroundJobRunningSessionIds?.includes(sessionId))
    || Boolean(state.activeGoalSessionIds?.includes(sessionId))
    || Boolean(state.compactionStatuses[sessionId] || state.autoCompactionStatuses[sessionId]);
}

/** Chats listed under "Recent" in the expanded sidebar and the collapsed rail. */
export const RECENT_SIDEBAR_SESSION_LIMIT = 15;
/** Of those, how many stay visible while the list is collapsed. */
export const RECENT_SIDEBAR_SESSION_VISIBLE = 7;

/** The latest chats by user activity across every project, newest first. */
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
