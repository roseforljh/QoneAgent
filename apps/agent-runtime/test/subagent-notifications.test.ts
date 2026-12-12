import { expect, test } from "bun:test";
import { buildSubagentNotificationPrompt, isSubagentUpdatePrompt, SUBAGENT_LEDGER_MARKER, SubagentNotificationCoordinator } from "../src/subagent-notifications";
import type { SubagentNotificationInfo } from "@qone/protocol";

const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

test("internal notice and ledger messages cannot be mistaken for a user steer delivery", () => {
  const notice = buildSubagentNotificationPrompt([]);
  expect(isSubagentUpdatePrompt({ message: { role: "user", content: [{ type: "text", text: notice }] } })).toBe(true);
  expect(isSubagentUpdatePrompt({ message: { role: "user", content: [{ type: "text", text: `${SUBAGENT_LEDGER_MARKER}\n账本` }] } })).toBe(true);
  expect(isSubagentUpdatePrompt({ message: { role: "user", content: [{ type: "text", text: "继续修复" }] } })).toBe(false);
  expect(isSubagentUpdatePrompt(`解释 ${notice}`)).toBe(false);
});

function fixture(running = true) {
  const notices = new Map<string, SubagentNotificationInfo>();
  const child = { runId: "child", parentSessionId: "session", title: "检查配置", task: "task" };
  const noticeRepo = {
    enqueue(input: Omit<SubagentNotificationInfo, "id" | "status" | "createdAt" | "deliveredAt" | "acknowledgedAt">) {
      const id = `${input.subagentRunId}:${input.version}`;
      const existing = notices.get(id);
      if (existing) return existing;
      const created: SubagentNotificationInfo = { ...input, id, status: "pending", createdAt: Date.now() };
      notices.set(id, created);
      return created;
    },
    listBySession(sessionId: string, statuses: SubagentNotificationInfo["status"][] = ["pending", "delivered"]) {
      return [...notices.values()].filter((notice) => notice.sessionId === sessionId && statuses.includes(notice.status));
    },
    listPending(sessionId: string) { return this.listBySession(sessionId, ["pending"]); },
    listUnacknowledged(sessionId: string) { return this.listBySession(sessionId); },
    markDelivered(ids: string[]) { for (const id of ids) { const notice = notices.get(id); if (notice) { notice.status = "delivered"; notice.deliveredAt = Date.now(); } } },
    markPending(ids: string[]) { for (const id of ids) { const notice = notices.get(id); if (notice) { notice.status = "pending"; delete notice.deliveredAt; } } },
    acknowledgeByRunId(runId: string) {
      const sessions = [...notices.values()].filter((notice) => notice.subagentRunId === runId && notice.status !== "acknowledged").map((notice) => notice.sessionId);
      for (const notice of notices.values()) if (notice.subagentRunId === runId) { notice.status = "acknowledged"; notice.acknowledgedAt = Date.now(); }
      return [...new Set(sessions)];
    },
  };
  const runRepo = { get: () => ({ status: running ? "running" : "completed" }) };
  const childRepo = { listBySession: () => running ? [child] : [] };
  const sent: string[] = [];
  const adapter = {
    isRunning: () => running,
    activeRunId: () => running ? "parent" : undefined,
    queueSubagentUpdateNow: (_sessionId: string, prompt: string) => { sent.push(prompt); return running; },
  };
  const published: string[] = [];
  const coordinator = new SubagentNotificationCoordinator(
    noticeRepo as never, childRepo as never, runRepo as never, adapter as never, (sessionId) => published.push(sessionId),
  );
  return { coordinator, notices, sent, published };
}

test("completion is persisted and queued at the live parent's next turn", async () => {
  const f = fixture(true);
  f.coordinator.enqueue({ sessionId: "session", subagentRunId: "child", version: 1, kind: "completed", title: "检查配置", content: "已完成" });
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toContain("child");
  expect(f.notices.get("child:1")?.status).toBe("delivered");
});

test("a live completion enters Pi's queue before the next microtask", () => {
  const f = fixture(true);
  f.coordinator.enqueue({ sessionId: "session", subagentRunId: "child", version: 1, kind: "completed", title: "检查配置" });
  expect(f.sent).toHaveLength(1);
  expect(f.notices.get("child:1")?.status).toBe("delivered");
});

test("compaction ledger delivery also enters Pi's queue synchronously", () => {
  const f = fixture(true);
  f.coordinator.scheduleLedger("session");
  expect(f.sent).toHaveLength(1);
  expect(f.sent[0]).toContain("当前会话的子代理账本");
});

test("an unchanged ledger is sent once per context, and again after compaction asks for it", () => {
  const f = fixture(true);
  expect(f.coordinator.pendingPrompt("session").prompt).toContain("当前会话的子代理账本");
  expect(f.coordinator.pendingPrompt("session").prompt).toBeUndefined();
  f.coordinator.scheduleLedger("session");
  expect(f.sent).toHaveLength(1);
  expect(f.coordinator.pendingPrompt("session").prompt).toBeUndefined();
});

test("an idle parent keeps the notification pending for the next model run", async () => {
  const f = fixture(false);
  f.coordinator.enqueue({ sessionId: "session", subagentRunId: "child", version: 1, kind: "completed", title: "检查配置" });
  await tick();
  expect(f.sent).toEqual([]);
  expect(f.notices.get("child:1")?.status).toBe("pending");
});

test("the persistent ledger includes running children and unacknowledged completions", () => {
  const f = fixture(true);
  f.coordinator.enqueue({ sessionId: "session", subagentRunId: "child", version: 1, kind: "completed", title: "检查配置" });
  const prompt = f.coordinator.pendingPrompt("session").prompt!;
  expect(prompt).toContain("当前会话的子代理账本");
  expect(prompt).toContain("仍在运行");
  expect(f.coordinator.ledgerPrompt("session")).toContain("已结束但尚未查看");
});

test("notification prompt remains compact and does not include a full child transcript", () => {
  const notification: SubagentNotificationInfo = {
    id: "child:1", sessionId: "session", subagentRunId: "child", version: 1,
    kind: "completed", status: "pending", title: "worker", summaryPreview: "结论摘要", createdAt: 1,
  };
  const prompt = buildSubagentNotificationPrompt([notification]);
  expect(prompt).toContain("结论摘要");
  expect(prompt).not.toContain("message");
  expect(prompt).toContain("在下一条回复中简短说明实际状态");
  expect(prompt).toContain("inspect_subagent(runId)");
  expect(prompt).toContain("未读取结果前不要声称已验证");
  expect(prompt).toContain("不要原样复述本内部通知");
});

test("empty ledgers and disposed sessions retain no retry timer or ledger request", () => {
  const idle = fixture(false);
  idle.coordinator.scheduleLedger("session");
  const idleState = idle.coordinator as unknown as { ledgerRequested: Set<string> };
  expect(idleState.ledgerRequested.size).toBe(0);
  const live = fixture(true);
  live.coordinator.schedule("session");
  const liveState = live.coordinator as unknown as { timers: Map<string, unknown>; ledgerRequested: Set<string> };
  expect(liveState.timers.size).toBe(1);
  live.coordinator.dispose("session");
  expect(liveState.timers.size).toBe(0);
  expect(liveState.ledgerRequested.size).toBe(0);
});

test("interrupted notifications preserve the restart reason", () => {
  const notification: SubagentNotificationInfo = {
    id: "child:2", sessionId: "session", subagentRunId: "child", version: 2,
    kind: "interrupted", status: "pending", title: "worker", summaryPreview: "该子代理因运行时重启而中断", createdAt: 1,
  };
  expect(buildSubagentNotificationPrompt([notification])).toContain("已中断");
  expect(buildSubagentNotificationPrompt([notification])).toContain("运行时重启");
});

test("unconfirmed live subagent delivery returns to pending when the run ends early", () => {
  const f = fixture(true);
  f.coordinator.enqueue({ sessionId: "session", subagentRunId: "child", version: 1, kind: "completed", title: "检查配置", content: "已完成" });
  expect(f.notices.get("child:1")?.status).toBe("delivered");
  f.coordinator.releaseUnconfirmedLive("session");
  expect(f.notices.get("child:1")?.status).toBe("pending");

  f.coordinator.flush("session");
  expect(f.notices.get("child:1")?.status).toBe("delivered");
  f.coordinator.confirmLiveDelivery("session", f.sent.at(-1)!);
  f.coordinator.releaseUnconfirmedLive("session");
  expect(f.notices.get("child:1")?.status).toBe("delivered");
});
