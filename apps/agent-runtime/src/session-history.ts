import type { AgentCommunicationInfo, AssistantMessagePart, MessageQuoteInfo } from "@qone/protocol";
import type { runtimeCommandServices } from "./index.js";
import { historyRelated } from "./session-history-related.js";

type Services = ReturnType<typeof runtimeCommandServices>;
export type HistoryWindow = { pageSize?: number; beforeMessageId?: string; reset?: boolean };

/** Display only. Model restore and compaction use their own complete history. */
export function sendHistory(services: Services, sessionId: string, requestId: string | undefined, sendEvent: Services["send"],
  { pageSize, beforeMessageId, reset }: HistoryWindow = {}) {
  const { messageRepo, eventRepo, runRepo, liveAssistantByRun } = services;
  const page = pageSize ? messageRepo.displayPage(sessionId, pageSize, beforeMessageId) : undefined;
  const history = page?.rows ?? messageRepo.listForDisplay(sessionId);
  const messageIds = new Set(history.map((message) => message.id));
  const compactions = eventRepo.listCompactions(sessionId, messageIds);
  const sessionRuns = page
    ? runRepo.forHistory(sessionId, [...new Set(history.flatMap(m => m.runId ? [m.runId] : []))], !beforeMessageId)
    : runRepo.listBySession(sessionId);
  const activeRun = sessionRuns.find((run) => liveAssistantByRun.has(run.id) && ["created", "running", "waiting_approval", "paused"].includes(run.status));
  const runModelById = new Map(sessionRuns.flatMap((run) => run.model ? [[run.id, run.model] as const] : []));
  for (const row of history) {
    if (row.runId && row.model && !runModelById.has(row.runId)) runModelById.set(row.runId, row.model);
  }
  const live = !beforeMessageId && activeRun ? liveAssistantByRun.get(activeRun.id) : undefined;
  const coveredTools = page ? new Map<string, Set<string>>() : undefined;
  const messages = history.map((m) => {
    const parsed = m.communication ? JSON.parse(m.communication) as AgentCommunicationInfo : undefined;
    const fallbackModel = parsed?.fromId.startsWith("schedule:") && !parsed.model
      ? m.model ?? (m.runId ? runModelById.get(m.runId) : undefined)
      : undefined;
    const parts = m.parts ? JSON.parse(m.parts) as AssistantMessagePart[] : undefined;
    if (coveredTools && m.runId && parts?.length) {
      let ids = coveredTools.get(m.runId);
      for (const part of parts) {
        if (part.type !== "tool-call" || part.args === undefined || part.result === undefined) continue;
        if (!ids) { ids = new Set<string>(); coveredTools.set(m.runId, ids); }
        ids.add(part.toolCallId);
      }
    }
    return {
      id: m.id, sessionId: m.sessionId, runId: m.runId ?? undefined,
      role: m.role, content: m.content,
      quote: m.quote ? JSON.parse(m.quote) as MessageQuoteInfo : undefined,
      communication: parsed ? (fallbackModel ? { ...parsed, model: fallbackModel } : parsed) : undefined,
      parts,
      attachments: m.attachments ? JSON.parse(m.attachments) : undefined,
      model: m.model ?? undefined, goalId: m.goalId ?? undefined, createdAt: m.createdAt,
    };
  });
  sendEvent({
    type: "session.messages", requestId, sessionId,
    ...(page ? { page: { hasMore: page.hasMore, beforeMessageId, reset, ...historyRelated(services, sessionId, sessionRuns, coveredTools) } } : {}),
    messages,
    compactions,
    ...(activeRun && live ? { streaming: { runId: activeRun.id, content: live.content, parts: live.parts, messageSequence: live.messageSequence, sequence: live.sequence } } : {}),
  });
  return sessionRuns;
}
