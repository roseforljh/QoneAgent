import { isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import type { GoalRepo, RunRepo } from "@qone/database";
import type { GoalInfo } from "@qone/protocol";

/** Consecutive goal turns that must report the same blocker before the goal really stops (Codex's blocked audit). */
export const GOAL_BLOCKED_TURNS = 3;
const RETRY_BASE_MS = 60_000;
const RETRY_MAX_MS = 30 * 60_000;

export function goalContinuationPrompt(objective: string) {
  return [
    "Continue working toward the goal. Inspect the current state first, then make the next useful changes.",
    "If the full goal cannot be finished now, make concrete progress and leave it active; never shrink the goal to what already works.",
    "If one step needs the user's approval or an unavailable device or resource, set it aside and keep working on every other part that moves the goal forward.",
    "Call goal_complete only when current evidence proves every requirement is met.",
    `Call goal_blocked only when no useful work remains without user input or an external change; it takes effect after the same blocker persists for ${GOAL_BLOCKED_TURNS} consecutive goal turns.`,
    "",
    `Goal: ${objective}`,
  ].join("\n");
}

/** Records a blocker report and returns how many consecutive goal turns of this epoch, including this one, reported one. */
export function recordGoalBlocker(goals: GoalRepo, runs: RunRepo, goal: GoalInfo, runId: string, payload: { reason: string; evidence: string }) {
  const reported = goals.eventRunIds(goal.id, "block_requested");
  let turns = 1;
  for (const run of runs.listBySession(goal.sessionId)) {
    if (run.id === runId || run.goalId !== goal.id || run.status === "failed" || run.status === "interrupted") continue;
    if (run.goalEpoch !== goal.epoch || !reported.has(run.id)) break;
    turns++;
  }
  goals.event(goal.id, goal.sessionId, "block_requested", { ...payload, turns }, runId);
  return turns;
}

/** Model-service failures (rate or usage limits, outages, dropped connections) clear up on their own, so the goal waits and retries. */
export function goalFailureRetryAt(error: string, runs: RunRepo, goal: GoalInfo, now = Date.now()) {
  const transient = /usage.?limit|quota|allowance/i.test(error)
    || isRetryableAssistantError({ stopReason: "error", errorMessage: error } as AssistantMessage);
  if (!transient) return undefined;
  let failures = 0;
  for (const run of runs.listBySession(goal.sessionId)) {
    if (run.goalId !== goal.id) continue;
    if (run.status !== "failed") break;
    failures++;
  }
  return now + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.max(0, failures - 1));
}

/** A failed goal run waits and retries on model-service failures; any other failure blocks the goal with the error. */
export function settleFailedGoalRun(services: {
  goalRepo: GoalRepo; runRepo: RunRepo; publishGoal(goal: GoalInfo): void;
  scheduleGoalWakeup(sessionId: string, goalId: string, reason: string, waitingUntil: number): void;
}, goal: GoalInfo, runId: string, error: string) {
  const current = services.goalRepo.get(goal.id);
  if (current?.status !== "active" || current.epoch !== goal.epoch) return;
  const retryAt = goalFailureRetryAt(error, services.runRepo, current);
  const updated = services.goalRepo.update(goal.id, retryAt ? { waitingReason: error, waitingUntil: retryAt } : { status: "blocked", stopReason: error });
  services.goalRepo.event(goal.id, goal.sessionId, "error", { error, retryAt }, runId);
  services.publishGoal(updated);
  if (retryAt) services.scheduleGoalWakeup(goal.sessionId, goal.id, error, retryAt);
}
