import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { closeDb, ConfigFile, EventRepo, MessageRepo, openDb, PreferencesRepo, RunRepo, SessionRepo, SettingsRepo, SubagentRunRepo, ToolCallRepo, WorkspaceRepo } from "../src/index";
import { persistedToolResult, toolFileChanges } from "@qone/protocol";

describe("disk I/O hygiene", () => {
  test("events run_id and compaction queries use indexes instead of table scans", () => {
    const db = openDb(":memory:");
    try {
      const byRun = db.$client.prepare("EXPLAIN QUERY PLAN DELETE FROM events WHERE run_id = ?").all("r1") as { detail: string }[];
      expect(byRun.some(({ detail }) => detail.startsWith("SCAN "))).toBe(false);

      const compactions = db.$client.prepare(
        "EXPLAIN QUERY PLAN SELECT * FROM events WHERE session_id = ? AND type IN ('context.compacted', 'context.compaction.interrupted', 'context.compaction.started', 'agent.steer.delivered')",
      ).all("s1") as { detail: string }[];
      expect(compactions.some(({ detail }) => detail.includes("idx_events_session_type_seq"))).toBe(true);
    } finally {
      closeDb(db);
    }
  });

  test("prunes legacy non-replayed events once on open while keeping durable events", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "qone-io-prune-"));
    const dbPath = path.join(dir, "qone.db");
    try {
      const first = openDb(dbPath);
      const events = new EventRepo(first);
      events.add({ eventId: "e1", sessionId: "s1", runId: "r1", sequence: 1, type: "context.usage", timestamp: 1, payload: { tokens: 10 } });
      events.add({ eventId: "e2", sessionId: "s1", runId: "r1", sequence: 2, type: "message.completed", timestamp: 2, payload: { big: "x" } });
      events.add({ eventId: "e3", sessionId: "s1", runId: "r1", sequence: 3, type: "context.compacted", timestamp: 3, payload: { id: "c1", throughMessageId: "m1" } });
      // 模拟旧库未执行过一次清理迁移。
      first.$client.prepare("DELETE FROM settings WHERE key = ?").run("db.migration.events_pruned_v1");
      closeDb(first);

      const reopened = openDb(dbPath);
      try {
        const remaining = new EventRepo(reopened).list();
        expect(remaining.map((e) => e.eventId)).toEqual(["e3"]);
      } finally {
        closeDb(reopened);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("context restore slices after compaction boundary and web access query filters tool names", () => {
    const db = openDb(":memory:");
    try {
      const sessions = new SessionRepo(db);
      const messages = new MessageRepo(db);
      const runs = new RunRepo(db);
      const toolCalls = new ToolCallRepo(db);
      const session = sessions.create("test");
      const m1 = messages.add(session.id, "user", "old", "r1", undefined, undefined, undefined, undefined, undefined, undefined, { role: "user", content: "old" });
      const m2 = messages.add(session.id, "assistant", "new", "r2", undefined, undefined, undefined, undefined, undefined, undefined, { role: "assistant", content: "new" });
      const sliced = messages.listForContextRestore(session.id, m1.id);
      expect(sliced.slicedAfterBoundary).toBe(true);
      expect(sliced.rows.map((r) => r.id)).toEqual([m2.id]);

      const scheduledRun = runs.create(session.id, { origin: "schedule" });
      const mScheduledUser = messages.add(session.id, "user", "cron prompt", scheduledRun.id, "p/m");
      const mScheduledAssistant = messages.add(session.id, "assistant", "cron reply", scheduledRun.id, "p/m", undefined, undefined, undefined, undefined, undefined, { role: "assistant", content: "cron reply" });
      expect(messages.listForDisplay(session.id).map((r) => r.id)).toContain(mScheduledUser.id);
      expect(messages.listForDisplay(session.id).map((r) => r.id)).toContain(mScheduledAssistant.id);
      expect(messages.listForContextRestore(session.id).rows.map((r) => r.id)).toEqual([m1.id, m2.id]);
      expect(messages.listForContextRestore(session.id, m1.id).rows.map((r) => r.id)).toEqual([m2.id]);
      expect(messages.visibleTextBySession(session.id).map((r) => r.content)).toEqual(["old", "new"]);

      const run = runs.create(session.id);
      const t1 = toolCalls.start(run.id, "powershell", { command: "dir" }, "c1");
      toolCalls.finish(t1.id, "success", { output: "huge" });
      const t2 = toolCalls.start(run.id, "qone_browser_open", { url: "https://example.com" }, "c2");
      toolCalls.finish(t2.id, "success", { ok: true });
      const t3 = toolCalls.start(run.id, "mcp:exa:web_fetch_exa", { urls: ["https://docs.example.com"] }, "c3");
      toolCalls.finish(t3.id, "success", { ok: true });
      const t4 = toolCalls.start(run.id, "mcp:db:query_rows", { table: "users" }, "c4");
      toolCalls.finish(t4.id, "success", { rows: [] });
      const t5 = toolCalls.start(run.id, "qone_browser_extract", {}, "c5");
      toolCalls.finish(t5.id, "success", { text: "body" });
      const web = toolCalls.listWebAccessBySession(session.id);
      expect(web.map((t) => t.toolName)).toEqual(["qone_browser_open", "mcp:exa:web_fetch_exa", "qone_browser_extract"]);
      const recent = toolCalls.listRecentWebAccess();
      expect(recent.map((t) => t.toolName)).toEqual(["qone_browser_open", "mcp:exa:web_fetch_exa"]);
    } finally {
      closeDb(db);
    }
  });

  test("compact ConfigFile writes minified JSON and PreferencesRepo isolates single keys", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "qone-io-state-"));
    const file = path.join(dir, "state.json");
    try {
      const cfg = new ConfigFile(file, undefined, { compact: true, reloadBeforeWrite: false });
      const repo = new PreferencesRepo(cfg, "cache");
      repo.set("a", { nested: [1, 2, 3] });
      repo.set("b", "ok");
      const raw = readFileSync(file, "utf8");
      expect(raw.trim().includes("\n")).toBe(false);
      expect(repo.get("a")).toEqual({ nested: [1, 2, 3] });
      repo.delete("a");
      expect(repo.get("a")).toBeUndefined();
      expect(repo.get("b")).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("persistedToolResult bounds huge text, preserves fileChanges, and stays idempotent", () => {
    const hugeOutput = "A".repeat(80_000);
    const hugePatch = "P".repeat(50_000);
    const payload = {
      content: [{ type: "text", text: hugeOutput }],
      details: { fileChanges: [{ path: "a.ts", oldContent: null, newContent: hugePatch }] },
    };
    const once = persistedToolResult(payload, 16_384) as typeof payload;
    expect(once.content[0]!.text.length).toBeLessThanOrEqual(16_384);
    expect(once.content[0]!.text).toContain("truncated");
    expect(toolFileChanges(once)).toEqual(payload.details.fileChanges);
    expect(persistedToolResult(once, 16_384)).toEqual(once);
  });

  test("pruneCompactedRawMessages clears only pre-checkpoint assistant raw_message and keeps post-checkpoint intact", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "qone-io-compact-"));
    const dbPath = path.join(dir, "qone.db");
    try {
      const first = openDb(dbPath);
      first.$client.exec("CREATE TABLE IF NOT EXISTS browser_items (id TEXT PRIMARY KEY)");
      const sessions = new SessionRepo(first);
      const messages = new MessageRepo(first);
      const settings = new SettingsRepo(first);
      const session = sessions.create("compact-test");
      const u1 = messages.add(session.id, "user", "hi", "r1", undefined, undefined, undefined, undefined, undefined, undefined, { role: "user", content: "hi" });
      const a1 = messages.add(session.id, "assistant", "old reply", "r1", undefined, undefined, undefined, undefined, undefined, undefined, [{ role: "assistant", content: "old huge raw" }]);
      const u2 = messages.add(session.id, "user", "next", "r2", undefined, undefined, undefined, undefined, undefined, undefined, { role: "user", content: "next" });
      const a2 = messages.add(session.id, "assistant", "live reply", "r2", undefined, undefined, undefined, undefined, undefined, undefined, [{ role: "assistant", content: "live raw must stay" }]);
      settings.set(`compaction:${session.id}`, { throughMessageId: a1.id, context: [{ role: "compactionSummary", summary: "s", tokensBefore: 100 }] });
      first.$client.prepare("DELETE FROM settings WHERE key = ?").run("db.migration.storage_prune_v2");
      closeDb(first);

      const reopened = openDb(dbPath);
      try {
        const hasBrowserItems = reopened.$client.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='browser_items'").get();
        expect(hasBrowserItems).toBeUndefined();
        const rows = new Map(new MessageRepo(reopened).listBySession(session.id).map((m) => [m.id, m]));
        expect(rows.get(u1.id)!.rawMessage).not.toBeNull();
        expect(rows.get(a1.id)!.rawMessage).toBeNull();
        expect(rows.get(u2.id)!.rawMessage).not.toBeNull();
        expect(rows.get(a2.id)!.rawMessage).toBe(JSON.stringify([{ role: "assistant", content: "live raw must stay" }]));
      } finally {
        closeDb(reopened);
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("searchForMemory matches cross-project sessions across messages, handles CJK queries without spaces, and ranks older relevant chats ahead of newer noise", () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "qone-search-mem-"));
    const db = openDb(path.join(dir, "qone.db"));
    try {
      const workspaces = new WorkspaceRepo(db);
      const sessions = new SessionRepo(db);
      const messages = new MessageRepo(db);
      const wsA = workspaces.upsert("SimpleNet", path.join(dir, "simplenet"));
      const wsB = workspaces.upsert("QoneAgent", path.join(dir, "qoneagent"));

      // 老会话：关键词分散在不同消息中，且中英文混写带空格
      const oldRelevant = sessions.create("俄罗斯节点排查", wsA.id);
      messages.add(oldRelevant.id, "user", "先检查一下俄罗斯对 CF 的 16KB 限制问题");
      messages.add(oldRelevant.id, "assistant", "已确认问题，稍后整理部署方案");
      messages.add(oldRelevant.id, "user", "机器人部署到哪台机器？");
      messages.add(oldRelevant.id, "assistant", "最终结论：机器人已部署到 412-de 服务器的 /opt/simplenet-bot 目录");
      db.$client.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(Date.now() - 10 * 86_400_000, oldRelevant.id);

      // 制造 25 个更新的弱相关会话（只顺带提过“限制”），验证老高相关会话不会被按 updated_at 盲截挤掉
      for (let i = 0; i < 25; i++) {
        const noise = sessions.create(`日常讨论 ${i}`, wsB.id);
        messages.add(noise.id, "user", `这个接口有频率限制吗 ${i}`);
      }

      const active = sessions.create("当前会话", wsB.id);
      messages.add(active.id, "user", "俄罗斯对 CF 的 16KB 限制 412-de");

      // 1. 中文无空格 + 多余词也能跨项目命中，且排除当前会话
      const cjkHits = sessions.searchForMemory("俄罗斯CF限制规则", { excludeId: active.id, preferredWorkspaceId: wsB.id, limit: 10 });
      expect(cjkHits.map((h) => h.session.id)).not.toContain(active.id);
      expect(cjkHits[0]?.session.id).toBe(oldRelevant.id);
      expect(cjkHits[0]?.content).toContain("16KB");

      // 2. 跨消息关键词（"16KB" 在第 1 条，"412-de" 在第 4 条）能联合命中并抽出互补片段
      const crossMsgHits = sessions.searchForMemory("16 KB 412-de 机器人", { excludeId: active.id, preferredWorkspaceId: wsB.id, limit: 10 });
      expect(crossMsgHits[0]?.session.id).toBe(oldRelevant.id);
      expect(crossMsgHits[0]?.content).toContain("16KB");
      expect(crossMsgHits[0]?.content).toContain("412-de");

      // 3. 含通信标记的 extra 消息：普通 search() 可命中，scoped 记忆检索自动排除
      const commSession = sessions.create("协作通知", wsA.id);
      messages.add(commSession.id, "user", "独有通信暗号XYZ99", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        fromId: "peer-1", fromTitle: "Peer", toId: commSession.id, toTitle: "协作通知",
      });
      expect(sessions.search("XYZ99").map((r) => r.session.id)).toContain(commSession.id);
      expect(sessions.searchForMemory("XYZ99", { excludeId: active.id, limit: 10 })).toEqual([]);
    } finally {
      closeDb(db);
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("hot DB queries return exact results without full-session scans or N+1 subagent lookups", () => {
    const db = openDb(":memory:");
    try {
      const workspaces = new WorkspaceRepo(db);
      const sessions = new SessionRepo(db);
      const messages = new MessageRepo(db);
      const runs = new RunRepo(db);
      const subagents = new SubagentRunRepo(db);
      const ws = workspaces.upsert("Hot", "C:/hot");
      const session = sessions.create("Long session", ws.id);

      const main1 = runs.create(session.id);
      runs.setModel(main1.id, "gpt-5");
      runs.finish(main1.id, "completed");

      const childRun = runs.create(session.id);
      runs.setModel(childRun.id, "subagent-model");
      subagents.create({ runId: childRun.id, parentSessionId: session.id, parentRunId: main1.id, toolCallId: "tc-1", title: "child", task: "work" });

      // 仅子代理处于 running 时，主会话不算活跃且 latestMainModel 跳过子代理模型
      expect(runs.hasActiveMainRun(session.id)).toBe(false);
      expect(runs.latestMainModel(session.id)).toBe("gpt-5");

      const main2 = runs.create(session.id);
      expect(runs.hasActiveMainRun(session.id)).toBe(true);

      const u1 = messages.add(session.id, "user", "hello", main1.id, undefined, undefined, [{ type: "image", name: "a.png", mimeType: "image/png", localPath: "/tmp/a.png" }]);
      messages.add(session.id, "assistant", "world", main1.id);
      const u2 = messages.add(session.id, "user", "retry me", main2.id);
      messages.add(session.id, "user", "child note", main2.id, undefined, undefined, undefined, undefined, undefined, undefined, undefined, {
        fromId: "c1", fromTitle: "child", toId: session.id, toTitle: "main",
      });
      const u3 = messages.add(session.id, "user", "retry me", main2.id);

      expect(messages.latestUserMessageIdForRun(session.id, main2.id)).toBe(u3.id);
      expect(messages.latestMessageId(session.id)).toBe(u3.id);
      expect(messages.findRepeatedTailUserMessageId(session.id, { content: "retry me" })).toBe(u3.id);
      expect(messages.findRepeatedTailUserMessageId(session.id, { content: "different" })).toBeUndefined();
      // 末尾连续重复普通用户消息（无通信消息阻隔）应回溯到最早那条
      const u4 = messages.add(session.id, "user", "retry me", main2.id);
      expect(messages.findRepeatedTailUserMessageId(session.id, { content: "retry me" })).toBe(u3.id);
      expect(messages.latestMessageId(session.id)).toBe(u4.id);

      expect(messages.listRecentText(session.id, 2).map((m) => m.content)).toEqual(["retry me", "retry me"]);
      expect(messages.listRunUserAttachments(session.id, main1.id).map((a) => a.name)).toEqual(["a.png"]);
      expect(u1.id).toBeTruthy();
      expect(u2.id).toBeTruthy();

      subagents.appendMessage(childRun.id, "user", "m0");
      subagents.appendMessage(childRun.id, "assistant", "m1");
      subagents.appendMessage(childRun.id, "assistant", "m2");
      expect(subagents.listRecentMessages(childRun.id, 2).map((m) => m.content)).toEqual(["m1", "m2"]);
    } finally {
      closeDb(db);
    }
  });
});
