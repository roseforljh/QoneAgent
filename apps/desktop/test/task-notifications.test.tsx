import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  _resetTaskNotificationsForTest,
  notifyAgentTaskFinished,
  notifyBackgroundJobUpdate,
  notifyGoalStatusTransition,
  seedBackgroundJobs,
  sendTestDesktopNotification,
  setTaskNotificationMode,
} from "../src/lib/task-notifications";

const dispatched: Array<{ title: string; body: string; onlyWhenUnfocused: boolean; sessionId?: string }> = [];

beforeEach(() => {
  dispatched.length = 0;
  _resetTaskNotificationsForTest("background", async (args) => {
    dispatched.push(args);
    return true;
  });
});

afterEach(() => {
  dispatched.length = 0;
  _resetTaskNotificationsForTest("background");
});

test("任务完成与目标达成通过原生系统通知派发，且自动去重重复完成事件", () => {
  notifyGoalStatusTransition({
    id: "goal-1",
    sessionId: "s-goal",
    objective: "完成通知功能",
    status: "complete",
    stopReason: "全部测试通过",
    epoch: 1,
    createdAt: 1,
    updatedAt: 2,
  }, "通知功能开发");

  // 紧随目标完成后的同一会话 agent.completed 应自动去重
  notifyAgentTaskFinished({
    sessionId: "s-goal",
    sessionTitle: "通知功能开发",
    status: "completed",
    summary: "已完成",
  });

  expect(dispatched.length).toBe(1);
  expect(dispatched[0]).toMatchObject({
    sessionId: "s-goal",
    onlyWhenUnfocused: true,
    body: "全部测试通过",
  });
  expect(dispatched[0]!.title).toContain("通知功能开发");
});

test("always / off 策略与测试通知按预期控制 onlyWhenUnfocused 标志", async () => {
  setTaskNotificationMode("always");
  notifyAgentTaskFinished({
    sessionId: "s-1",
    sessionTitle: "常规会话",
    status: "completed",
    summary: "处理完毕",
  });
  expect(dispatched.length).toBe(1);
  expect(dispatched[0]!.onlyWhenUnfocused).toBe(false);

  dispatched.length = 0;
  setTaskNotificationMode("off");
  notifyAgentTaskFinished({
    sessionId: "s-2",
    sessionTitle: "静音会话",
    status: "completed",
    summary: "不应发送",
  });
  expect(dispatched.length).toBe(0);

  // 测试通知即使在 off 模式下也可主动触发一次验证
  await sendTestDesktopNotification();
  expect(dispatched.length).toBe(1);
  expect(dispatched[0]!.onlyWhenUnfocused).toBe(false);
});

test("后台命令仅在从运行态转终态时触发系统通知，批量加载历史不误弹", () => {
  seedBackgroundJobs([{
    id: "old-job",
    sessionId: "s-1",
    command: "echo done",
    status: "exited",
    exitCode: 0,
    startedAt: 1,
    endedAt: 2,
    output: "",
  }]);
  notifyBackgroundJobUpdate({
    id: "old-job",
    sessionId: "s-1",
    command: "echo done",
    status: "exited",
    exitCode: 0,
    startedAt: 1,
    endedAt: 2,
    output: "",
  }, "老会话");
  expect(dispatched.length).toBe(0);

  notifyBackgroundJobUpdate({
    id: "live-job",
    sessionId: "s-2",
    command: "bun run build",
    status: "running",
    startedAt: 1,
    output: "",
  }, "构建会话");
  notifyBackgroundJobUpdate({
    id: "live-job",
    sessionId: "s-2",
    command: "bun run build",
    status: "exited",
    exitCode: 0,
    startedAt: 1,
    endedAt: 3,
    output: "",
  }, "构建会话");

  expect(dispatched.length).toBe(1);
  expect(dispatched[0]!.sessionId).toBe("s-2");
  expect(dispatched[0]!.title).toContain("构建会话");
  expect(dispatched[0]!.body).toContain("bun run build");
});
