import type { Db, MessageRepo, RunRepo, SessionRepo, SettingsRepo, SubagentRunRepo, ToolCallRepo, WorkspaceRepo } from "@qone/database";
import { qoneExperienceDir } from "@qone/shared";
import type { SideConversationService } from "../side-conversation.js";
import type { AgentEvent } from "@qone/protocol";
import { MemoryService, type MemoryServiceOptions } from "./memory-service.js";
import { MemoryStore } from "./memory-store.js";

/**
 * Conversation memory uses chat text for summaries and automatic preferences.
 * Execution error records have a separate permission path (ExecutionStats).
 */
export function createRuntimeMemory(input: Pick<MemoryServiceOptions, "modelSelection" | "complete" | "onChange" | "onError"> & {
  db: Db;
  settingsRepo: SettingsRepo;
  sessionRepo: SessionRepo;
  messageRepo: MessageRepo;
  runRepo: RunRepo;
  workspaceRepo: WorkspaceRepo;
  sideConversations: SideConversationService;
  subagentRunRepo: SubagentRunRepo;
  /** Tool trajectories feed procedure learning; without it memory stays fact-only. */
  toolCallRepo?: ToolCallRepo;
}) {
  const { db, settingsRepo, sessionRepo, messageRepo, runRepo, workspaceRepo, sideConversations, subagentRunRepo, toolCallRepo, modelSelection, complete, onChange, onError } = input;
  const isMemorySource = (id: string) => !sideConversations.metadata(id) && !subagentRunRepo.getByExecutionSession(id);
  // Filter execution sessions inside the indexed query, not one SQL call per chat.
  const memorySessions = (workspaceId?: string) => sessionRepo.listNonExecution(workspaceId).filter(({ id }) => !sideConversations.metadata(id));
  const workspaceOf = (id: string) => {
    const workspace = sessionRepo.get(id)?.workspaceId;
    return workspace && workspaceRepo.get(workspace) && isMemorySource(id) ? workspace : undefined;
  };
  const memory = new MemoryService({
    store: new MemoryStore(settingsRepo), modelSelection, complete, onChange, onError,
    // Conversation summaries are batched per 10 minutes; the long-term rebuild reads
    // every recent summary (tens of thousands of tokens), so it runs at most daily.
    consolidateIntervalMs: 10 * 60_000,
    overviewIntervalMs: 24 * 60 * 60_000,
    source: {
      candidates: () => {
        const active = runRepo.activeSessionIds();
        const workspaces = workspaceRepo.ids();
        return memorySessions()
          .map(({ id, title, updatedAt, lastUserMessageAt, workspaceId }) => ({ id, title, updatedAt, lastUserMessageAt, active: active.has(id),
            workspaceId: workspaceId && workspaces.has(workspaceId) ? workspaceId : undefined }));
      },
      exists: id => Boolean(sessionRepo.get(id)),
      transcript: id => messageRepo.visibleTextBySession(id),
    },
    workspaceOf,
    workspaceName: (id) => workspaceRepo.get(id)?.name,
    ...(toolCallRepo && { experience: {
      root: qoneExperienceDir(),
      trajectory: (id: string) => toolCallRepo.listBySession(id).map((row) => ({ tool: row.toolName, status: row.status, args: row.arguments, result: row.resultSummary, runId: row.runId })),
      workspaceName: (id: string) => workspaceRepo.get(id)?.name,
    } }),
    workspaceIndex: (id) => {
      const live = workspaceRepo.ids();
      return new Map(memorySessions(id).flatMap(session => session.workspaceId && live.has(session.workspaceId)
        ? [[session.id, session.workspaceId] as const] : []));
    },
    searchConversations: (query, excludeId, range) => {
      const preferredWorkspaceId = workspaceOf(excludeId);
      return sessionRepo.searchForMemory(query, {
        excludeId,
        preferredWorkspaceId,
        since: range?.since,
        until: range?.until,
        limit: 36,
      })
        .filter(({ session }) => isMemorySource(session.id))
        .map(({ session, content }) => ({
          id: session.id,
          title: session.title,
          content: content || session.title,
          updatedAt: session.updatedAt,
          workspaceId: session.workspaceId ?? undefined,
        }));
    },
    pendingContinuation: (id, runId) => {
      const selected = settingsRepo.get<string | null>(`memory.resume:${id}`);
      return selected && !messageRepo.hasPriorNativePrompt(id, runId) ? selected : undefined;
    },
  });
  return {
    memory,
    observe(event: AgentEvent) {
      if (event.type === "subagent.finished" || event.scope !== "subagent"
        && ["agent.completed", "agent.cancelled", "agent.failed"].includes(event.type)) {
        if (event.runId && event.type !== "subagent.finished") memory.finishExperienceRun(event.runId);
        void memory.refreshAfterTurn();
      }
    },
    recover(markInterrupted: () => void) {
      try {
        db.$client.transaction(() => {
          markInterrupted();
        }).immediate();
      } catch (error) {
        onError(error);
        markInterrupted();
      }
    },
  };
}
