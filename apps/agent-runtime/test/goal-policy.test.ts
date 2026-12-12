import { describe, expect, test } from "bun:test";
import { openDb, GoalRepo, MessageRepo, RunRepo, SessionRepo, SubagentRunRepo, TurnRepo, WorkspaceRepo } from "@qone/database";
import type { GoalInfo } from "@qone/protocol";
import { GOAL_BLOCKED_TURNS, goalFailureRetryAt, recordGoalBlocker } from "../src/goal-policy";
import { handleRuntimeCommand } from "../src/runtime-commands";

const USAGE_LIMIT = 'Error: oc API error (429): {"message":"The usage limit has been reached","type":"usage_limit_reached"}';
const tick = () => new Promise((resolve) => setTimeout(resolve, 2));

function fixture() {
  const db = openDb(":memory:");
  const sessions = new SessionRepo(db);
  const goals = new GoalRepo(db);
  const runs = new RunRepo(db);
  const session = sessions.create("Goal policy", "workspace");
  const goal = goals.create(session.id, "Make the app 200x faster");
  const goalRun = (status: "completed" | "failed" | "interrupted", info: GoalInfo = goal) => {
    const run = runs.create(session.id, { origin: "goal_continuation", goalId: info.id, goalEpoch: info.epoch });
    runs.finish(run.id, status);
    return run;
  };
  return { db, goals, runs, goal, goalRun };
}

describe("goal blocked audit", () => {
  test("a blocker stops the goal only after it is reported in three consecutive goal turns of the same epoch", async () => {
    const { db, goals, runs, goal, goalRun } = fixture();
    try {
      const report = { reason: "needs deploy approval", evidence: "backend changes are local" };
      const first = runs.create(goal.sessionId, { goalId: goal.id, goalEpoch: goal.epoch });
      expect(recordGoalBlocker(goals, runs, goal, first.id, report)).toBe(1);
      // Repeating the call within one turn does not count as another turn.
      expect(recordGoalBlocker(goals, runs, goal, first.id, report)).toBe(1);
      runs.finish(first.id, "completed");
      await tick();
      // Provider failures between turns are not goal turns and do not break the streak.
      goalRun("failed");
      await tick();
      const second = runs.create(goal.sessionId, { goalId: goal.id, goalEpoch: goal.epoch });
      expect(recordGoalBlocker(goals, runs, goal, second.id, report)).toBe(2);
      runs.finish(second.id, "completed");
      await tick();
      const third = runs.create(goal.sessionId, { goalId: goal.id, goalEpoch: goal.epoch });
      expect(recordGoalBlocker(goals, runs, goal, third.id, report)).toBe(GOAL_BLOCKED_TURNS);
      runs.finish(third.id, "completed");
      await tick();

      // A turn that worked without reporting a blocker resets the streak.
      goalRun("completed");
      await tick();
      const fresh = runs.create(goal.sessionId, { goalId: goal.id, goalEpoch: goal.epoch });
      expect(recordGoalBlocker(goals, runs, goal, fresh.id, report)).toBe(1);
      runs.finish(fresh.id, "completed");
      await tick();

      // A user resume starts a fresh audit.
      const resumed = goals.update(goal.id, { bumpEpoch: true });
      const afterResume = runs.create(goal.sessionId, { goalId: goal.id, goalEpoch: resumed.epoch });
      expect(recordGoalBlocker(goals, runs, resumed, afterResume.id, report)).toBe(1);
    } finally {
      db.$client.close();
    }
  });
});

describe("goal failure retry", () => {
  test("model-service failures retry with backoff capped at 30 minutes; other errors do not", async () => {
    const { db, runs, goal, goalRun } = fixture();
    try {
      const now = 1_000_000;
      expect(goalFailureRetryAt("Error: tool crashed: undefined is not a function", runs, goal, now)).toBeUndefined();
      goalRun("completed");
      await tick();
      const delays: number[] = [];
      for (let attempt = 0; attempt < 7; attempt++) {
        goalRun("failed");
        await tick();
        delays.push(goalFailureRetryAt(USAGE_LIMIT, runs, goal, now)! - now);
      }
      expect(delays).toEqual([1, 2, 4, 8, 16, 30, 30].map((minutes) => minutes * 60_000));
      expect(goalFailureRetryAt("Error: fetch failed", runs, goal, now)).toBe(now + 30 * 60_000);
      expect(goalFailureRetryAt("Error: insufficient_quota", runs, goal, now)).toBe(now + 30 * 60_000);
    } finally {
      db.$client.close();
    }
  });

  test("a goal run that fails on a usage limit waits and schedules a retry instead of blocking", async () => {
    const db = openDb(":memory:");
    try {
      const workspaceRepo = new WorkspaceRepo(db);
      const sessionRepo = new SessionRepo(db);
      const goalRepo = new GoalRepo(db);
      const runRepo = new RunRepo(db);
      const workspace = workspaceRepo.upsert("Test", process.cwd());
      const session = sessionRepo.create("Goal retry", workspace.id);
      const goal = goalRepo.create(session.id, "Keep optimizing");
      const published: GoalInfo[] = [];
      const wakeups: Array<{ goalId: string; reason: string; at: number }> = [];
      const services = {
        ensureModelsReady: async () => {},
        sessionRepo, workspaceRepo, goalRepo, runRepo,
        subagentRunRepo: new SubagentRunRepo(db), turnRepo: new TurnRepo(db), messageRepo: new MessageRepo(db),
        startingRunSessions: new Set<string>(), cancelledRuns: new Set<string>(), pendingSteers: new Map(),
        goalContinuationTimers: new Map(), assistantPartsByRun: new Map(), liveAssistantByRun: new Map(),
        assistantBuffers: new Map(), assistantStreamBuffers: new Map(), assistantMessageSequenceByRun: new Map(),
        assistantRawMessagesByRun: new Map(), initialUserMessageSeen: new Set<string>(), toolCallIds: new Map(),
        backgroundShell: { noteRun: () => {}, pendingPrompt: () => ({ jobIds: [], prompt: undefined }), markDelivered: () => {}, markPending: () => {}, onRunEnded: () => {} },
        runCheckpoints: { start: () => {} },
        touchSession: () => {}, emit: () => {}, send: () => {}, sendMessages: () => {},
        publishGoal: (info: GoalInfo) => { published.push(info); },
        persistPartialAssistant: () => undefined, releaseUndeliveredSteers: () => {}, releaseBrowserSession: async () => {},
        scheduleGoalContinuation: () => {},
        scheduleGoalWakeup: (_sessionId: string, goalId: string, reason: string, at: number) => { wakeups.push({ goalId, reason, at }); },
        subagentController: { stopChildren: async () => {} },
        adapter: { isRunning: () => false, run: async () => { throw new Error(USAGE_LIMIT.replace(/^Error: /, "")); }, disposeSession: async () => {} },
        log: { warn: () => {}, error: () => {} },
      } as unknown as Parameters<typeof handleRuntimeCommand>[1];

      const before = Date.now();
      await handleRuntimeCommand({ type: "agent.run", requestId: "goal-1", sessionId: session.id, message: "Continue", goal: true, goalContinuation: true }, services);
      await new Promise((resolve) => setTimeout(resolve, 20));

      const current = goalRepo.get(goal.id)!;
      expect(current).toMatchObject({ status: "active", waitingReason: USAGE_LIMIT, epoch: goal.epoch });
      expect(current.waitingUntil! - before).toBeGreaterThanOrEqual(60_000);
      expect(current.waitingUntil! - before).toBeLessThan(61_000);
      expect(wakeups).toEqual([{ goalId: goal.id, reason: USAGE_LIMIT, at: current.waitingUntil! }]);
      expect(published.at(-1)).toMatchObject({ status: "active", waitingReason: USAGE_LIMIT });
    } finally {
      db.$client.close();
    }
  });
});
