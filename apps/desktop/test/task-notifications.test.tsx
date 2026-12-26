import { afterEach, beforeEach, expect, test } from "bun:test";
import { createQoneMessageQueue } from "../src/lib/qone-message-queue";
import {
  _resetTaskNotificationsForTest,
  dropHeldGoalNotice,
  notifyAgentTaskFinished,
  notifyGoalStatusTransition,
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
  }, "通知功能开发", true);

  // 目标达成与随后的回合结束合并为一条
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

test("目标在回合中达成时等收尾再弹，且只弹一条；回合外受阻立即弹，被停下则不弹", () => {
  const goal = { id: "g", sessionId: "s", objective: "x", epoch: 1, createdAt: 1, updatedAt: 2 };
  notifyGoalStatusTransition({ ...goal, status: "complete", stopReason: "全部完成" }, "会话", true);
  expect(dispatched).toEqual([]);
  notifyAgentTaskFinished({ sessionId: "s", sessionTitle: "会话", status: "completed", summary: "说完了" });
  expect(dispatched.map((item) => item.body)).toEqual(["全部完成"]);

  notifyGoalStatusTransition({ ...goal, id: "g2", status: "blocked", stopReason: "缺账号" }, "会话");
  expect(dispatched.map((item) => item.body)).toEqual(["全部完成", "缺账号"]);

  notifyGoalStatusTransition({ ...goal, id: "g3", status: "complete", stopReason: "作废" }, "会话", true);
  dropHeldGoalNotice("s");
  notifyAgentTaskFinished({ sessionId: "s", sessionTitle: "会话", status: "running", summary: "服务已启动" });
  expect(dispatched.at(-1)).toMatchObject({ body: "服务已启动" });
  expect(dispatched).toHaveLength(3);
});

test("hasNext: 排队消息会自动发出时为真，被用户停下或没有排队时为假", async () => {
  let running = true;
  const sent: string[] = [];
  const queue = createQoneMessageQueue({
    sessionId: "has-next", isRunning: () => running, send: (_message, id) => { sent.push(id); return true; }, steer: async () => true, sync: () => {},
  });
  const message = { role: "user", content: [{ type: "text", text: "接着做" }], attachments: [], parentId: null, sourceId: null, runConfig: undefined, createdAt: new Date(), metadata: { custom: {} } } as never;
  expect(queue.hasNext()).toBe(false);
  queue.controller.notifyBusy();
  queue.adapter.enqueue(message);
  await Bun.sleep(5);
  expect(queue.hasNext()).toBe(true);
  queue.pauseAfterStop();
  expect(queue.hasNext()).toBe(false);

  const next = createQoneMessageQueue({
    sessionId: "has-next-2", isRunning: () => running, send: (_message, id) => { sent.push(id); return true; }, steer: async () => true, sync: () => {},
  });
  next.controller.notifyBusy();
  next.adapter.enqueue(message);
  await Bun.sleep(5);
  // 回合一结束就开始发送，发送途中也算还有下一条。
  running = false;
  next.controller.notifyIdle();
  expect(next.hasNext()).toBe(true);
  await Bun.sleep(5);
  expect(sent).toHaveLength(1);
  next.settleSend(sent[0]!, true);
  expect(next.hasNext()).toBe(false);
});
