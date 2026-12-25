import { runtimeError } from "./runtime-localization.js";
import type { SubagentController } from "./subagent-runner.js";
import { delegationGuidance, type DelegationTurn } from "./subagent-delegation.js";

export interface FinalizationGuardContext {
  runId(): string | undefined;
  controller(): SubagentController | undefined;
  turn?(): DelegationTurn | undefined;
  push(type: string, payload: unknown, sessionId: string, runId?: string): void;
  eventSessionId: string;
}

/**
 * Gates the final answer behind required subagent results. finishTurn also runs
 * after every tool batch, so tool turns and turns with queued input are left
 * alone: the parent keeps working while children run. Only an actual end-of-turn
 * with no queued work waits for the children, then asks for finalize_response.
 * Extracted from PiAdapter.getSession so the adapter only wires it up.
 */
export function installSubagentFinalizationGuard(
  session: {
    agent: {
      finishTurn?: (...args: never[]) => unknown;
      hasQueuedMessages(): boolean;
      steer(message: unknown): void;
    };
  },
  ctx: FinalizationGuardContext,
): void {
  const agent = session.agent as {
    finishTurn?: (turn: unknown, signal: AbortSignal) => Promise<unknown>;
    hasQueuedMessages(): boolean;
    steer(message: unknown): void;
  };
  const previousFinishTurn = agent.finishTurn;
  const check = createSubagentFinalizationCheck(ctx);
  agent.finishTurn = (async (turn, signal) => {
    const previous = await previousFinishTurn?.(turn, signal);
    const typedTurn = turn as { message: { stopReason?: string; content?: { type?: string }[] } };
    if (typedTurn.message.stopReason === "error" || typedTurn.message.stopReason === "aborted") return previous;
    // finishTurn also runs after every tool batch, not only when the model
    // wants to stop. Gating a tool turn would stall the parent mid-task, which
    // is exactly the "created a subagent and then nothing happens" failure.
    if (typedTurn.message.content?.some((part) => part.type === "toolCall")) return previous;
    // Queued input (a user steer or a child's message) is work the parent can
    // do now; let it proceed instead of holding the turn open.
    if (agent.hasQueuedMessages()) return previous;
    const instruction = await check(signal);
    if (!instruction) return previous;
    if (!agent.hasQueuedMessages()) {
      agent.steer({ role: "user", content: [{ type: "text", text: instruction }], timestamp: Date.now(), qoneInternal: true });
    }
    return { action: "continue" };
  }) as typeof agent.finishTurn;
}

/** Both Pi and ACP must check this run, not a previous turn's children or a tool call that failed validation. */
export function createSubagentFinalizationCheck(ctx: FinalizationGuardContext) {
  const remindersByRun = new Map<string, number>();
  const MAX_FINALIZATION_REMINDERS = 3;
  return async (signal: AbortSignal): Promise<string | undefined> => {
    const runId = ctx.runId();
    const controller = ctx.controller();
    if (!runId || !controller || signal?.aborted) return;
    let dependencies = controller.dependencyStatus?.(runId);
    const turn = ctx.turn?.();
    if (turn?.policy.level === "required" && !turn.internal && !turn.optedOut && !turn.reusedChild && !dependencies?.hasCurrentChild) {
      turn.missedDelegations = (turn.missedDelegations ?? 0) + 1;
      if (turn.missedDelegations > MAX_FINALIZATION_REMINDERS) throw runtimeError("subagent.delegation.missing");
      return `[QONE_SUBAGENT_LEDGER]\nNo subagent ran for this task. ${delegationGuidance.required}`;
    }
    if (!dependencies || (!dependencies.blocking.length && !dependencies.unacknowledged.length && dependencies.authorized !== false)) {
      remindersByRun.delete(runId);
      return;
    }
    // Every child has ended and the model has already read each result: authorize here
    // instead of discarding the written answer only to have it call finalize_response.
    if (!dependencies.blocking.length && !dependencies.unacknowledged.length
      && controller.finalize(runId, controller.list(ctx.eventSessionId).map((child) => child.runId)).ok) {
      remindersByRun.delete(runId);
      return;
    }
    const isRunning = (child: { status: string }) => ["created", "running", "waiting_approval", "paused"].includes(child.status);
    const running = dependencies.blocking.filter(isRunning);
    if (running.length) {
      ctx.push("agent.waiting_subagents", { subagents: running.map((child) => ({ runId: child.id, title: child.title })) }, ctx.eventSessionId, runId);
      try {
        await controller.waitForDependencyChange(runId, signal);
      } catch (error) {
        // An aborted turn ends normally; the child keeps running for the next
        // turn. Any other failure must not be reported as a completed turn.
        if (signal?.aborted) return;
        throw error;
      }
      dependencies = controller.dependencyStatus(runId);
    }
    // 所有子代理都已停止运行但模型连续多次未调用 finalize_response 时停止循环打回，避免无限消耗
    const stillRunning = dependencies.blocking.some(isRunning);
    const reminders = (remindersByRun.get(runId) ?? 0) + 1;
    remindersByRun.set(runId, reminders);
    if (!stillRunning && reminders > MAX_FINALIZATION_REMINDERS) {
      remindersByRun.delete(runId);
      return;
    }
    const ids = dependencies.blocking.map((child) => child.id);
    const instruction = ids.length
      ? `Required subagent results remain unresolved: ${ids.join(", ")}. Inspect each compact result, continue retryable failures with the same runId using follow_up, then call finalize_response before the final answer.`
      : "All required subagent results have been processed, but finalization has not been authorized. Call finalize_response with the handled run IDs before the final answer.";
    return `[QONE_SUBAGENT_LEDGER]\n${instruction}`;
  };
}