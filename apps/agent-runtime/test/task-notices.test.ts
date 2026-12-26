import { expect, test } from "bun:test";
import type { GoalInfo } from "@qone/protocol";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BackgroundShellJobs } from "../src/background-shell";
import { TaskNotices } from "../src/task-notices";

function setup() {
  const state = { goal: undefined as Partial<GoalInfo> | undefined, pending: false, running: false, quiet: false, peer: false };
  const notices = new TaskNotices({
    goals: { getBySession: () => state.goal as GoalInfo | undefined },
    commands: { hasPending: () => state.pending, hasRunning: () => state.running, takeQuiet: () => { const quiet = state.quiet; state.quiet = false; return quiet; } },
    peers: { expectsTurn: () => state.peer },
  });
  const turn = (followUp = false, type = "agent.completed") => {
    notices.observe({ type: "agent.started", sessionId: "s", payload: { followUp } });
    return notices.observe({ type, sessionId: "s", payload: {} });
  };
  return { state, turn };
}

test("one task is announced once, by the turn that ends it", () => {
  const { state, turn } = setup();
  expect(turn()).toBe("completed");

  // 后台命令还在跑：这一轮不算完，命令回来后的那一轮才算。
  Object.assign(state, { pending: true, running: true });
  expect(turn()).toBeUndefined();
  Object.assign(state, { pending: false, running: false });
  expect(turn(true)).toBe("completed");

  // 和其他会话还没谈完。
  state.peer = true;
  expect(turn()).toBeUndefined();
  expect(turn(true)).toBeUndefined();
  state.peer = false;
  expect(turn(true)).toBe("completed");

  // 替别的会话干活不是用户交代给这个会话的事。
  expect(turn(true)).toBeUndefined();
  expect(turn(true, "agent.failed")).toBeUndefined();
});

test("a goal is announced when it stops going on, and a retried failure is not", () => {
  const { state, turn } = setup();
  state.goal = { status: "active" };
  expect(turn()).toBeUndefined();
  expect(turn(false, "agent.failed")).toBeUndefined();
  state.goal = { status: "active", waitingReason: "限流", waitingUntil: Date.now() + 1000 };
  expect(turn()).toBeUndefined();
  // 没有恢复时间就是在等用户。
  state.goal = { status: "active", waitingReason: "等你给账号" };
  expect(turn()).toBe("completed");
  state.goal = { status: "complete" };
  expect(turn()).toBe("completed");
});

test("failures are announced at once, stopped turns never", () => {
  const { state, turn } = setup();
  state.pending = true;
  expect(turn(false, "agent.failed")).toBe("failed");
  state.pending = false;
  expect(turn(true)).toBe("completed");
  expect(turn(false, "agent.cancelled")).toBeUndefined();
  expect(turn(true)).toBeUndefined();
});

test("a command that never ends does not keep the task silent, and its end is still announced", async () => {
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => { finish = resolve; });
  const woke: string[] = [];
  const jobs = new BackgroundShellJobs({ queueLive: () => false, wake: (_id, notice) => { woke.push(notice.prompt); return true; }, publish: () => {} }, undefined, 60_000, 30);
  const notices = new TaskNotices({ goals: { getBySession: () => undefined }, commands: jobs, peers: { expectsTurn: () => false } });
  const end = (followUp: boolean) => {
    notices.observe({ type: "agent.started", sessionId: "s", payload: { followUp } });
    return notices.observe({ type: "agent.completed", sessionId: "s", payload: {} });
  };
  const until = async (count: number) => { for (let i = 0; i < 200 && woke.length < count; i++) await Bun.sleep(10); await Bun.sleep(5); };
  const shell = { name: "powershell", label: "", description: "", parameters: { properties: {} },
    execute: async () => { await ended; return { content: [{ type: "text", text: "done" }], structuredContent: { exit_code: 0 }, details: {} }; } } as unknown as ToolDefinition;
  await jobs.wrap(shell, "s").execute("call", { command: "bun run dev", background: true } as never, undefined, undefined, undefined as never);
  expect(end(false)).toBeUndefined();
  await until(1);
  expect(end(true)).toBe("running");
  // 之后新交代的事照常算完成。
  expect(end(false)).toBe("completed");
  finish();
  await until(2);
  expect(end(true)).toBe("completed");
  expect(end(true)).toBeUndefined();
});
