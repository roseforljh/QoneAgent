import { historySubagents, type RunRepo } from "@qone/database";
import type { RunInfo, SubagentRunInfo, ToolCallInfo } from "@qone/protocol";
import type { runtimeCommandServices } from "./index.js";
import { subagentInfoFromRows } from "./subagent-runner.js";

export function historyRelated(
  services: ReturnType<typeof runtimeCommandServices>, sessionId: string, runs: ReturnType<RunRepo["listBySession"]>,
  coveredTools?: ReadonlyMap<string, ReadonlySet<string>>,
): { runs: RunInfo[]; toolCalls: ToolCallInfo[]; subagents: SubagentRunInfo[] } {
  if (!runs.length) return { runs: [], toolCalls: [], subagents: [] };
  const family = historySubagents(services.db, sessionId, runs.map(run => run.id));
  const roots = runs.filter(run => !family.has(run.id));
  const runIds = [...roots.map(run => run.id), ...family.keys()];
  const toolCalls = services.toolCallRepo.listBySession(sessionId, runIds)
    .filter(call => !family.has(call.runId) || call.toolName.startsWith("server_"))
    .map(t => {
      const rawToolCallId = t.id.startsWith(`${t.runId}:`) ? t.id.slice(t.runId.length + 1) : t.id;
      // 已在同页消息 parts 中完整下发 args 与 result 的普通工具调用省略重复大文本，前端对齐阶段零拷贝复用 part 引用。
      const coveredByPart = !t.parentToolCallId && !family.has(t.runId) && !t.serverOperation
        && Boolean(coveredTools?.get(t.runId)?.has(rawToolCallId));
      return {
        parentToolCallId: t.parentToolCallId ?? undefined,
        serverOperation: t.serverOperation ? JSON.parse(t.serverOperation) : undefined,
        sourceSubagentId: family.has(t.runId) ? t.runId : undefined,
        id: t.id, runId: t.runId, toolName: t.toolName,
        arguments: coveredByPart ? undefined : (t.arguments ?? undefined),
        resultSummary: coveredByPart ? undefined : (t.resultSummary ?? undefined),
        status: t.status, startedAt: t.startedAt ?? undefined, completedAt: t.completedAt ?? undefined,
        durationMs: t.durationMs ?? undefined,
      };
    });
  return {
    runs: roots.map(r => ({
      id: r.id, sessionId: r.sessionId, status: r.status as RunInfo["status"],
      startedAt: r.startedAt ?? undefined, completedAt: r.completedAt ?? undefined, error: r.error ?? undefined,
    })),
    toolCalls,
    subagents: Array.from(family.values(), ({ row, run, children, messages }) => services.subagentPublisher.snapshot(
      subagentInfoFromRows(row, run, children, messages, services.subagentStreams, services.assistantPartsByRun.get(row.runId)),
    )),
  };
}
