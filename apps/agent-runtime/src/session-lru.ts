import type { AgentSession } from "@earendil-works/pi-coding-agent";

export const MAX_IDLE_PI_SESSIONS = 6;

/** 将命中的会话移至 Map 尾部以维护 LRU 顺序。 */
export function touchSessionLru(sessions: Map<string, AgentSession>, sessionId: string, session: AgentSession): void {
  sessions.delete(sessionId);
  sessions.set(sessionId, session);
}

/** 仅回收超出上限的最旧空闲会话，运行中、压缩中或待审批会话永不驱逐。 */
export function collectEvictableIdleSessions(
  sessions: ReadonlyMap<string, AgentSession>,
  keepSessionId: string,
  isBusy: (sessionId: string, session: AgentSession) => boolean,
  maxIdle = MAX_IDLE_PI_SESSIONS,
): string[] {
  const idleIds: string[] = [];
  for (const [id, session] of sessions) {
    if (id === keepSessionId || isBusy(id, session)) continue;
    idleIds.push(id);
  }
  const excess = idleIds.length - maxIdle;
  return excess > 0 ? idleIds.slice(0, excess) : [];
}
