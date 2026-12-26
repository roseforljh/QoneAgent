import { describe, expect, test } from "bun:test";
import { openDb, GoalRepo, MessageRepo, RunRepo, SessionRepo, SubagentRunRepo, TurnRepo, WorkspaceRepo } from "@qone/database";
import type { GoalInfo, RuntimeEvent } from "@qone/protocol";
import { handleRuntimeCommand } from "../src/runtime-commands";
import { handleSessionCommand } from "../src/session-commands";

describe("goal persistence", () => {
  test("stores lifecycle state and rejects stale goal identity at the repository boundary", () => {
    const db = openDb(":memory:");
    try {
      const sessions = new SessionRepo(db);
      const session = sessions.create("Goal test", "workspace");
      const goals = new GoalRepo(db);
      const goal = goals.create(session.id, "Make the test pass", { model: "openai/gpt-test", permissionMode: "auto", thinking: "high", serverIds: ["a", "b"] });

      expect(goals.getBySession(session.id)).toMatchObject({ id: goal.id, status: "active", epoch: 1 });
      expect(goals.getOptions(goal.id)).toEqual({ model: "openai/gpt-test", permissionMode: "auto", thinking: "high", serverIds: ["a", "b"] });
      const paused = goals.update(goal.id, { status: "paused", stopReason: "user pause", bumpEpoch: true });
      expect(paused).toMatchObject({ status: "paused", stopReason: "user pause", epoch: 2 });
      const resumed = goals.update(goal.id, { status: "active", stopReason: null, bumpEpoch: true });
      expect(resumed).toMatchObject({ status: "active", epoch: 3 });

      goals.event(goal.id, session.id, "resumed", { epoch: resumed.epoch });
      goals.deleteForSession(session.id);
      expect(goals.getBySession(session.id)).toBeUndefined();
    } finally {
      db.$client.close();
    }
  });

  test("goal.get does not schedule continuation while a non-goal run or adapter run is active", async () => {
    const db = openDb(":memory:");
    try {
      const sessions = new SessionRepo(db);
      const session = sessions.create("Goal switch test", "workspace");
      const goalRepo = new GoalRepo(db);
      const runRepo = new RunRepo(db);
      const subagentRunRepo = new SubagentRunRepo(db);
      const goal = goalRepo.create(session.id, "Finish migration");
      const scheduled: Array<{ sessionId: string; goalId: string; epoch: number }> = [];
      let adapterRunning = false;
      const services = {
        goalRepo,
        runRepo,
        subagentRunRepo,
        startingRunSessions: new Set<string>(),
        adapter: { isRunning: () => adapterRunning },
        send: () => {},
        scheduleGoalWakeup: () => {},
        scheduleGoalContinuation: (sessionId: string, goalId: string, epoch: number) => {
          scheduled.push({ sessionId, goalId, epoch });
        },
      } as unknown as Parameters<typeof handleSessionCommand>[1];

      // 存在非 Goal 的活跃 run（例如普通消息或后台唤醒）时，切回会话触发 goal.get 不应重复调度续跑。
      const manualRun = runRepo.create(session.id, { origin: "manual" });
      await handleSessionCommand({ type: "goal.get", requestId: "req-1", sessionId: session.id }, services);
      expect(scheduled).toEqual([]);

      // 普通 run 结束但 adapter 仍在运行/压缩期间，也不应调度续跑。
      runRepo.finish(manualRun.id, "completed");
      adapterRunning = true;
      await handleSessionCommand({ type: "goal.get", requestId: "req-2", sessionId: session.id }, services);
      expect(scheduled).toEqual([]);

      // 会话彻底空闲时，goal.get 正常调度续跑。
      adapterRunning = false;
      await handleSessionCommand({ type: "goal.get", requestId: "req-3", sessionId: session.id }, services);
      expect(scheduled).toEqual([{ sessionId: session.id, goalId: goal.id, epoch: goal.epoch }]);
    } finally {
      db.$client.close();
    }
  });

  test("user input automatically resumes a blocked goal, binds goal tools to the turn, and continues afterward", async () => {
    const db = openDb(":memory:");
    try {
      const workspaceRepo = new WorkspaceRepo(db);
      const sessionRepo = new SessionRepo(db);
      const goalRepo = new GoalRepo(db);
      const runRepo = new RunRepo(db);
      const subagentRunRepo = new SubagentRunRepo(db);
      const turnRepo = new TurnRepo(db);
      const messageRepo = new MessageRepo(db);
      const workspace = workspaceRepo.upsert("Test", process.cwd());
      const session = sessionRepo.create("Blocked goal test", workspace.id);
      const goal = goalRepo.create(session.id, "Deploy and verify web app", { model: "old/exhausted", serverIds: [] });
      goalRepo.update(goal.id, { status: "blocked", stopReason: "Need server choice" });

      const published: GoalInfo[] = [];
      const sent: RuntimeEvent[] = [];
      const scheduled: Array<{ sessionId: string; goalId: string; epoch: number }> = [];
      const adapterCalls: Array<{ goalId?: string; goalEpoch?: number }> = [];
      let finishAdapterRun!: () => void;
      const adapterDone = new Promise<void>((resolve) => { finishAdapterRun = resolve; });

      const services = {
        ensureModelsReady: async () => {},
        sessionRepo, workspaceRepo, goalRepo, runRepo, subagentRunRepo, turnRepo, messageRepo,
        startingRunSessions: new Set<string>(),
        cancelledRuns: new Set<string>(),
        pendingSteers: new Map(),
        goalContinuationTimers: new Map(),
        assistantPartsByRun: new Map(),
        liveAssistantByRun: new Map(),
        assistantBuffers: new Map(),
        assistantStreamBuffers: new Map(),
        assistantMessageSequenceByRun: new Map(),
        assistantRawMessagesByRun: new Map(),
        initialUserMessageSeen: new Set<string>(),
        toolCallIds: new Map(),
        backgroundShell: { noteRun: () => {}, pendingPrompt: () => ({ jobIds: [], prompt: undefined }), markDelivered: () => {}, markPending: () => {}, onRunEnded: () => {} },
        runCheckpoints: { start: () => {} },
        touchSession: () => {},
        emit: () => {},
        send: (event: RuntimeEvent) => { sent.push(event); },
        sendMessages: () => {},
        publishGoal: (info: GoalInfo) => { published.push(info); },
        persistPartialAssistant: () => undefined,
        releaseUndeliveredSteers: () => {},
        releaseBrowserSession: async () => {},
        scheduleGoalContinuation: (sessionId: string, goalId: string, epoch: number) => { scheduled.push({ sessionId, goalId, epoch }); },
        adapter: {
          isRunning: () => false,
          run: async (_sessionId: string, _message: string, opts: { goalId?: string; goalEpoch?: number }) => {
            adapterCalls.push({ goalId: opts.goalId, goalEpoch: opts.goalEpoch });
            await adapterDone;
          },
          disposeSession: async () => {},
          sendToSession: async () => true,
        },
        log: { warn: () => {}, error: () => {} },
      } as unknown as Parameters<typeof handleRuntimeCommand>[1];

      // 定时任务或后台通知不会把阻塞目标错误地自动恢复。
      await handleRuntimeCommand({
        type: "agent.run", requestId: "sched-1", sessionId: session.id, message: "daily check", origin: "schedule",
        notice: { content: "daily check", communication: { fromId: "schedule:1", fromTitle: "Schedule", toId: session.id, toTitle: session.title } },
      }, services);
      finishAdapterRun();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(goalRepo.get(goal.id)?.status).toBe("blocked");
      expect(published).toEqual([]);
      expect(adapterCalls).toEqual([{ goalId: undefined, goalEpoch: undefined }]);

      // 用户发送协助消息后，目标立刻恢复为 active，且本轮绑定 goalId/goalEpoch，同时不把跟进消息标成 goal 起手消息。
      let finishUserRun!: () => void;
      const userRunDone = new Promise<void>((resolve) => { finishUserRun = resolve; });
      (services.adapter as unknown as { run: (s: string, m: string, opts: { goalId?: string; goalEpoch?: number }) => Promise<void> }).run = async (_s, _m, opts) => {
        adapterCalls.push({ goalId: opts.goalId, goalEpoch: opts.goalEpoch });
        await userRunDone;
      };
      await handleRuntimeCommand({
        type: "agent.run", requestId: "user-unblock", sessionId: session.id, message: "部署到 412 服务器再测", model: "new/model", thinking: "high",
      }, services);

      // 用户切换模型后发的消息决定后续自动续跑使用的模型。
      expect(goalRepo.getOptions(goal.id)).toMatchObject({ model: "new/model", thinking: "high" });

      const resumed = goalRepo.get(goal.id)!;
      expect(resumed).toMatchObject({ status: "active", epoch: 2, stopReason: undefined });
      expect(published).toHaveLength(1);
      expect(published[0]).toMatchObject({ id: goal.id, status: "active", epoch: 2 });
      const userMessages = messageRepo.listMetaBySession(session.id).filter((m) => m.content === "部署到 412 服务器再测");
      expect(userMessages[0]?.goalId).toBeNull();

      finishUserRun();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(adapterCalls[1]).toEqual({ goalId: goal.id, goalEpoch: 2 });
      expect(scheduled).toEqual([{ sessionId: session.id, goalId: goal.id, epoch: 2 }]);
    } finally {
      db.$client.close();
    }
  });

  test("agent.steer resumes a blocked goal without breaking the active goal run epoch, and goal.resume defers when busy", async () => {
    const db = openDb(":memory:");
    try {
      const sessionRepo = new SessionRepo(db);
      const goalRepo = new GoalRepo(db);
      const runRepo = new RunRepo(db);
      const subagentRunRepo = new SubagentRunRepo(db);
      const messageRepo = new MessageRepo(db);
      const session = sessionRepo.create("Steer goal test", "workspace");
      const goal = goalRepo.create(session.id, "Complete rollout");
      const activeRun = runRepo.create(session.id, { origin: "goal_kickoff", goalId: goal.id, goalEpoch: goal.epoch });
      goalRepo.update(goal.id, { status: "blocked", stopReason: "Waiting on user answer" });

      const published: GoalInfo[] = [];
      const sent: RuntimeEvent[] = [];
      const services = {
        sessionRepo, goalRepo, runRepo, subagentRunRepo, messageRepo,
        startingRunSessions: new Set<string>(),
        cancelledRuns: new Set<string>(),
        pendingSteers: new Map(),
        goalContinuationTimers: new Map(),
        send: (event: RuntimeEvent) => { sent.push(event); },
        publishGoal: (info: GoalInfo) => { published.push(info); },
        adapter: { isRunning: () => true, confirmsQueuedInput: () => true, sendToSession: async () => true },
        handle: async () => { throw new Error("should not launch duplicate run"); },
        log: { warn: () => {}, error: () => {} },
      } as unknown as Parameters<typeof handleRuntimeCommand>[1];

      await handleRuntimeCommand({
        type: "agent.steer", requestId: "steer-1", sessionId: session.id, runId: activeRun.id, queueItemId: "q-1", message: "用 412 继续",
      }, services);
      expect(goalRepo.get(goal.id)).toMatchObject({ status: "active", epoch: goal.epoch, stopReason: undefined });
      expect(published[0]).toMatchObject({ id: goal.id, status: "active", epoch: goal.epoch });

      // 若存在非 Goal 的运行中任务，手动点击 goal.resume 只更新目标状态并返回 pong，不触发重复运行报错。
      runRepo.finish(activeRun.id, "completed");
      goalRepo.update(goal.id, { status: "paused", stopReason: "Paused by user" });
      runRepo.create(session.id, { origin: "manual" });
      await handleSessionCommand({ type: "goal.resume", requestId: "resume-busy", sessionId: session.id }, services as unknown as Parameters<typeof handleSessionCommand>[1]);
      expect(goalRepo.get(goal.id)?.status).toBe("active");
      expect(sent.at(-1)).toEqual({ type: "pong", requestId: "resume-busy" });
    } finally {
      db.$client.close();
    }
  });

  test("goal.pause keeps the active turn running to completion and suppresses follow-up continuation, while mid-turn resume re-enables continuation", async () => {
    const db = openDb(":memory:");
    try {
      const workspaceRepo = new WorkspaceRepo(db);
      const sessionRepo = new SessionRepo(db);
      const goalRepo = new GoalRepo(db);
      const runRepo = new RunRepo(db);
      const subagentRunRepo = new SubagentRunRepo(db);
      const turnRepo = new TurnRepo(db);
      const messageRepo = new MessageRepo(db);
      const workspace = workspaceRepo.upsert("Test", process.cwd());
      const session = sessionRepo.create("Pause mid-run test", workspace.id);
      const goal = goalRepo.create(session.id, "Finish current work");

      const stoppedRuns: string[] = [];
      const scheduled: Array<{ sessionId: string; goalId: string; epoch: number }> = [];
      const emitted: string[] = [];
      let finishTurn!: () => void;
      const turnDone = new Promise<void>((resolve) => { finishTurn = resolve; });

      const services = {
        ensureModelsReady: async () => {},
        sessionRepo, workspaceRepo, goalRepo, runRepo, subagentRunRepo, turnRepo, messageRepo,
        startingRunSessions: new Set<string>(),
        cancelledRuns: new Set<string>(),
        pendingSteers: new Map(),
        goalContinuationTimers: new Map(),
        assistantPartsByRun: new Map(),
        liveAssistantByRun: new Map(),
        assistantBuffers: new Map(),
        assistantStreamBuffers: new Map(),
        assistantMessageSequenceByRun: new Map(),
        assistantRawMessagesByRun: new Map(),
        initialUserMessageSeen: new Set<string>(),
        toolCallIds: new Map(),
        backgroundShell: { noteRun: () => {}, pendingPrompt: () => ({ jobIds: [], prompt: undefined }), markDelivered: () => {}, markPending: () => {}, onRunEnded: () => {} },
        runCheckpoints: { start: () => {} },
        touchSession: () => {},
        emit: (type: string) => { emitted.push(type); },
        send: () => {},
        sendMessages: () => {},
        publishGoal: () => {},
        persistPartialAssistant: () => undefined,
        releaseUndeliveredSteers: () => {},
        releaseBrowserSession: async () => {},
        scheduleGoalContinuation: (sessionId: string, goalId: string, epoch: number) => { scheduled.push({ sessionId, goalId, epoch }); },
        adapter: {
          isRunning: () => false,
          stop: (runId: string) => { stoppedRuns.push(runId); return true; },
          waitForRun: async () => true,
          run: async () => { await turnDone; },
          disposeSession: async () => {},
        },
        handle: async () => { throw new Error("should not start duplicate run"); },
        log: { warn: () => {}, error: () => {} },
      } as unknown as Parameters<typeof handleRuntimeCommand>[1];

      // 场景 1：执行过程中点击暂停目标，不能中止当前轮次，轮次正常完成后不再自动续跑。
      await handleRuntimeCommand({ type: "agent.run", requestId: "run-1", sessionId: session.id, message: "继续执行", goal: true }, services);
      await handleSessionCommand({ type: "goal.pause", requestId: "pause-1", sessionId: session.id }, services as unknown as Parameters<typeof handleSessionCommand>[1]);
      expect(stoppedRuns).toEqual([]);
      expect(services.cancelledRuns.size).toBe(0);
      expect(goalRepo.get(goal.id)?.status).toBe("paused");

      finishTurn();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(emitted).toContain("agent.completed");
      expect(emitted).not.toContain("agent.cancelled");
      expect(scheduled).toEqual([]);

      // 场景 2：暂停后又在当前轮次结束前点击恢复，同样不打断当前轮次，轮次完成后按最新 epoch 自动续跑。
      goalRepo.update(goal.id, { status: "active", stopReason: null, bumpEpoch: true });
      let finishTurn2!: () => void;
      const turn2Done = new Promise<void>((resolve) => { finishTurn2 = resolve; });
      (services.adapter as unknown as { run: () => Promise<void> }).run = async () => { await turn2Done; };
      await handleRuntimeCommand({ type: "agent.run", requestId: "run-2", sessionId: session.id, message: "第二轮", goal: true }, services);
      await handleSessionCommand({ type: "goal.pause", requestId: "pause-2", sessionId: session.id }, services as unknown as Parameters<typeof handleSessionCommand>[1]);
      await handleSessionCommand({ type: "goal.resume", requestId: "resume-2", sessionId: session.id, model: "switched/model" }, services as unknown as Parameters<typeof handleSessionCommand>[1]);
      expect(goalRepo.getOptions(goal.id).model).toBe("switched/model");
      expect(stoppedRuns).toEqual([]);
      const resumedEpoch = goalRepo.get(goal.id)!.epoch;

      finishTurn2();
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(scheduled).toEqual([{ sessionId: session.id, goalId: goal.id, epoch: resumedEpoch }]);
    } finally {
      db.$client.close();
    }
  });

  test("goal.clear removes the goal without stopping the current goal turn", async () => {
    const db = openDb(":memory:");
    try {
      const sessionRepo = new SessionRepo(db);
      const goalRepo = new GoalRepo(db);
      const runRepo = new RunRepo(db);
      const session = sessionRepo.create("Clear goal", "workspace");
      const goal = goalRepo.create(session.id, "Keep going");
      const run = runRepo.create(session.id, { origin: "goal_kickoff", goalId: goal.id, goalEpoch: goal.epoch });
      const stopped: string[] = [];
      const sent: RuntimeEvent[] = [];
      const services = {
        goalRepo, runRepo, cancelledRuns: new Set<string>(), goalContinuationTimers: new Map(),
        adapter: { stop: (id: string) => { stopped.push(id); }, waitForRun: async () => {} },
        send: (event: RuntimeEvent) => { sent.push(event); },
      } as unknown as Parameters<typeof handleSessionCommand>[1];

      await handleSessionCommand({ type: "goal.clear", requestId: "clear-1", sessionId: session.id }, services);

      expect(stopped).toEqual([]);
      expect(runRepo.get(run.id)?.status).toBe("running");
      expect(goalRepo.getBySession(session.id)).toBeUndefined();
      expect(sent).toContainEqual({ type: "goal.cleared", sessionId: session.id, goalId: goal.id });
    } finally {
      db.$client.close();
    }
  });
});
