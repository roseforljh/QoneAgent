import { historySubagents, type RunRepo } from "@qone/database";
import type { RunInfo, SubagentRunInfo, ToolCallInfo } from "@qone/protocol";
import type { runtimeCommandServices } from "./index.js";
import { subagentInfoFromRows } from "./subagent-runner.js";

export function historyRelated(
  services: ReturnType<typeof runtimeCommandServices>, sessionId: string, runs: ReturnType<RunRepo["listBySession"]>,
  coveredTools?: string[],
): { runs: RunInfo[]; toolCalls: ToolCallInfo[]; subagents: SubagentRunInfo[] } {
  if (!runs.length) return { runs: [], toolCalls: [], subagents: [] };
  const family = historySubagents(services.db, sessionId, runs.map(run => run.id));
  const roots = runs.filter(run => !family.has(run.id));
  const childIds = [...family.keys()];
  const runIds = [...roots.map(run => run.id), ...childIds];
  const toolCalls = services.toolCallRepo.listBySession(sessionId, runIds, { childIds, coveredIds: coveredTools ?? [] })
    .map(t => ({
      parentToolCallId: t.parentToolCallId ?? undefined,
      serverOperation: t.serverOperation ? JSON.parse(t.serverOperation) : undefined,
      sourceSubagentId: family.has(t.runId) ? t.runId : undefined,
      id: t.id, runId: t.runId, toolName: t.toolName,
      arguments: t.arguments ?? undefined, resultSummary: t.resultSummary ?? undefined,
      status: t.status, startedAt: t.startedAt ?? undefined, completedAt: t.completedAt ?? undefined,
      durationMs: t.durationMs ?? undefined,
    }));
  return {
    runs: roots.map(r => ({
      id: r.id, sessionId: r.sessionId, status: r.status as RunInfo["status"],
      startedAt: r.startedAt ?? undefined, completedAt: r.completedAt ?? undefined, error: r.error ?? undefined,
    })),
    toolCalls,
    subagents: Array.from(family.values(), ({ row, run, children, messages }) => services.subagentPublisher.snapshot(
      subagentInfoFromRows(row, run, children, messages, services.subagentStreams, services.assistantPartsByRun.get(row.runId), coveredTools !== undefined),
    )),
  };
}
