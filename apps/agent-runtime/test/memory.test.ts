import { describe, expect, test } from "bun:test";
import type { SettingsRepo } from "@qone/database";
import { MEMORY_AUTOMATIC_PREFERENCES_PER_SCOPE, MEMORY_PREFERENCE_MAX_LENGTH } from "@qone/protocol";
import { MEMORY_SOURCE_WINDOW_MS, MemoryStore } from "../src/memory/memory-store";
import { MemoryConsolidator } from "../src/memory/memory-consolidator";
import { MemoryService, MEMORY_EXPLORE_TOOL, MEMORY_TOOL } from "../src/memory/memory-service";
import { memoryAddition } from "../src/memory/memory-context";
import { applyToolExposure } from "../src/tool-exposure";
import { computeBridgeToolsSignature } from "../src/antigravity/mcp-bridge";

function repo() {
  const values = new Map<string, unknown>();
  return { get: (key: string) => structuredClone(values.get(key)), set: (key: string, value: unknown) => values.set(key, value),
    transaction: <T>(write: () => T) => write() } as unknown as SettingsRepo;
}

const NOW = 100 * 24 * 60 * 60_000;
const OVERVIEW = "## User profile\nNone\n## User preferences\nNone\n## General tips\nNone\n## What's in memory\n### Qone\n- [conv:a] 2026-01-01 — memory work";
const consolidation = (preferences: unknown[] = []) => JSON.stringify({ overview: OVERVIEW, preferences });

describe("memory", () => {
  test("small context windows retain both ends and only allow automatic preferences from evidence actually sent", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const items = ["a", "b"].map((id, i) => ({ id, title: id, updatedAt: NOW - i, workspaceId: "w" }));
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => items,
      transcript: id => [{ role: "user", content: `Always include results for ${id}.` }, { role: "assistant", content: "x".repeat(1000) + "TEST_END" }],
    }, () => NOW);
    await consolidator.runOnce(async (system, user, _, shrink) => {
      const smaller = shrink!(0.5);
      if (!system.includes("Consolidate")) {
        expect(smaller).toContain("Always include");
        expect(smaller).toEndWith("TEST_END");
        return { text: JSON.stringify({ title: "Task", summary: "Completed the task." }), tokens: 10 };
      }
      expect(user).toContain("conv:b");
      expect(smaller).not.toContain("conv:b");
      expect(JSON.parse(smaller.split("\n").at(-1)!)).toEqual([{ id: "a", workspaceId: "w", excerpts: ["Always include results for a."] }]);
      return { text: consolidation([{ content: "Include results for b.", scope: "workspace", basis: "explicit",
        evidence: [{ id: "b", quote: "Always include results for b." }] }]), tokens: 10 };
    }, store.settings().version);
    expect(store.summaries()).toHaveLength(2);
    expect(store.overview()?.automaticPreferences).toEqual([]);
  });

  test("summarizes newly settled chats immediately, skips active chats and does not repeat unchanged work", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const sessions = [
      { id: "a", title: "A", updatedAt: NOW - 1 },
      { id: "current", title: "C", updatedAt: NOW, active: true },
    ];
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => sessions,
      transcript: () => [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    }, () => NOW);
    const calls: string[] = [];
    const complete = async (system: string) => {
      calls.push(system.includes("Consolidate") ? "overview" : "summary");
      return { text: system.includes("Consolidate") ? consolidation() : JSON.stringify({ title: "Memory", summary: "token sk-abcdefghijkl was used" }), tokens: 10 };
    };
    await consolidator.runOnce(complete, store.settings().version);
    expect(calls).toEqual(["summary", "overview"]);
    expect(store.summaries().map((item) => item.id)).toEqual(["a"]);
    expect(store.summary("a")!.content).toContain("[REDACTED]");
    expect(store.state().stats).toMatchObject({ calls: 2, tokens: 20 });

    await consolidator.runOnce(complete, store.settings().version);
    expect(calls).toHaveLength(2);

    const stale = store.settings().version;
    store.forgetSummary("a");
    await consolidator.runOnce(complete, stale);
    expect(calls).toHaveLength(2);
    expect(store.summary("a")).toBeUndefined();
  });

  test("turn events share a trailing refresh without delaying manual refresh or restoring a forgotten summary", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    let now = Date.now();
    const session = { id: "a", title: "A", updatedAt: now, lastUserMessageAt: now };
    const lines: { role: string; content: string }[] = [];
    const prompts: string[] = [];
    const flushed = Promise.withResolvers<void>();
    const service = new MemoryService({
      store, now: () => now, consolidateIntervalMs: 100,
      source: { candidates: () => [session], transcript: () => lines },
      searchConversations: () => [], onError: flushed.reject,
      onChange: () => { if (prompts.length === 2) flushed.resolve(); },
      complete: () => async (system, prompt) => {
        if (system.includes("Consolidate")) return { text: consolidation(), tokens: 1 };
        prompts.push(prompt);
        return { text: '{"title":"A","summary":"Saved"}', tokens: 1 };
      },
    });
    const turn = (content: string) => {
      lines.push({ role: "user", content }, { role: "assistant", content: "OK" });
      session.lastUserMessageAt = session.updatedAt = ++now;
      return service.refreshAfterTurn();
    };
    try {
      await turn("first");
      await turn("second");
      await turn("final");
      expect(prompts).toHaveLength(1);
      now += 100;
      await flushed.promise;
      expect(prompts).toHaveLength(2);
      expect(prompts[1]).toContain("second");
      expect(prompts[1]).toContain("final");
      await turn("manual");
      await service.refresh();
      expect(prompts).toHaveLength(3);
      expect(prompts[2]).toContain("manual");
      await turn("pending at deletion");
      store.forgetSummary("a");
      session.updatedAt = ++now;
      await service.refresh();
      expect(store.summary("a")).toBeUndefined();
      expect(prompts).toHaveLength(3);
      now = store.allSummaries().a!.generatedAt + 100;
      await turn("new turn");
      expect(prompts).toHaveLength(4);
    } finally { service.close(); }
  });

  test("local boot waits for a quiet batch and interrupted overviews retry without redoing saved summaries", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    let now = NOW;
    let modelId = "qone.local/qwen3.5-9b";
    const started = Promise.withResolvers<AbortSignal>();
    const errors: unknown[] = [], calls: string[] = [];
    const service = new MemoryService({
      store, now: () => now, consolidateIntervalMs: 100, overviewIntervalMs: 86_400_000,
      modelSelection: () => ({ modelId }),
      source: { candidates: () => [{ id: "a", title: "A", updatedAt: NOW }],
        transcript: () => [{ role: "user", content: "hello" }, { role: "assistant", content: "world" }] },
      searchConversations: () => [], onChange() {}, onError: error => errors.push(error),
      complete: (id, signal) => async system => {
        calls.push(`${id}:${system.includes("Consolidate") ? "overview" : "summary"}`);
        if (!system.includes("Consolidate")) return { text: '{"title":"A","summary":"Saved"}', tokens: 1 };
        if (calls.length === 2) {
          started.resolve(signal);
          await new Promise<void>((_, reject) => signal.addEventListener("abort", () => reject(signal.reason), { once: true }));
        }
        return { text: consolidation(), tokens: 1 };
      },
    });
    try {
      await service.refreshAfterSelection();
      await service.refreshAfterTurn();
      expect(calls).toEqual([]);
      now += 100;
      const pending = service.refresh();
      const signal = await started.promise;
      service.context("chat", "hi", "openai/gpt-5");
      expect(signal.aborted).toBe(false);
      service.context("chat", "hi", "qone.local/qwen3.5-4b");
      expect(signal.aborted).toBe(true);
      await pending;
      expect(store.overview()).toBeUndefined();
      expect(store.summary("a")?.content).toBe("Saved");
      modelId = "qone.local/qwen3.5-4b";
      await service.refreshAfterSelection();
      await service.refresh();
      expect(calls).toHaveLength(2);
      now += 100;
      await service.refresh();
      expect(calls).toEqual(["qone.local/qwen3.5-9b:summary", "qone.local/qwen3.5-9b:overview", "qone.local/qwen3.5-4b:overview"]);
      expect(store.overview()?.content).toBe(OVERVIEW);
      expect(errors).toEqual([]);
    } finally { service.close(); }
  });

  test("only changes to transcript text invalidate a verified summary, even after restart", async () => {
    const settings = repo();
    const store = new MemoryStore(settings);
    store.setEnabled(true);
    const session = { id: "a", title: "old", updatedAt: NOW - 10 };
    const lines = [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }];
    const source = { candidates: () => [session], transcript: () => lines };
    const run = () => new MemoryConsolidator(new MemoryStore(settings), source, () => NOW).runOnce(async (system) => ({
      text: system.includes("Consolidate") ? consolidation() : JSON.stringify({ title: "A", summary: lines[1]!.content }), tokens: 1,
    }), store.settings().version);
    await run();
    const summary = store.summary("a");
    session.title = "renamed";
    session.updatedAt++;
    await run();
    await run();
    expect(store.state().stats.calls).toBe(2);
    expect(store.summary("a")).toEqual(summary);
    expect(store.chunks("a")?.sourceUpdatedAt).toBe(session.updatedAt);
    lines[1]!.content = "edited";
    session.updatedAt++;
    await run();
    expect(store.summary("a")?.content).toBe("edited");
    expect(store.state().stats.calls).toBe(4);
  });

  test("retries an invalid summary and keeps a refresh requested while the model is running", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const asked = Promise.withResolvers<void>();
    const answer = Promise.withResolvers<void>();
    const errors: unknown[] = [];
    const updatedAt = Date.now() - 1_000;
    let attempts = 0;
    const service = new MemoryService({
      store,
      source: {
        candidates: () => [{ id: "a", title: "A", updatedAt }],
        transcript: () => [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
      },
      searchConversations: () => [], onChange: () => {}, onError: error => errors.push(error),
      complete: () => async (system) => {
        if (system.includes("Consolidate")) return { text: consolidation(), tokens: 1 };
        if (++attempts === 1) {
          asked.resolve();
          await answer.promise;
          return { text: "invalid summary", tokens: 1 };
        }
        expect(store.allSummaries()).toEqual({});
        return { text: '{"title":"A","summary":"Saved"}', tokens: 1 };
      },
    });
    const first = service.refresh();
    await asked.promise;
    const second = service.refresh();
    answer.resolve();
    await Promise.all([first, second]);
    expect(attempts).toBe(2);
    expect(errors).toHaveLength(1);
    expect(store.summary("a")?.content).toBe("Saved");
  });

  test("applies grounded preferences immediately, replaces the snapshot, and preserves edits and removals", async () => {
    const settings = repo();
    const store = new MemoryStore(settings);
    store.setEnabled(true);
    const quote = "Here, check the shortest reproducing test first.";
    const global = "For all projects, I prefer commands with clear exit status.";
    const secret = "secret: test-private-fixture";
    const now = Date.now();
    const sessions = [
      { id: "a", title: "A", updatedAt: now - 1, workspaceId: "workspace-a" },
      { id: "b", title: "B", updatedAt: now - 2, workspaceId: "workspace-a" },
      { id: "c", title: "C", updatedAt: now - 3, workspaceId: "workspace-b" },
    ];
    const source = {
      candidates: () => sessions,
      transcript: (id: string) => [
        { role: "user", content: id === "c" ? global : quote }, { role: "user", content: secret },
        { role: "assistant", content: "This sentence was never said by the user." },
      ],
    };
    // The summaries already exist. Upgrading the consolidation format does not repeat phase one.
    store.putSummaries(Object.fromEntries(sessions.map(({ id, title, updatedAt }) => [id, { id, title, content: "Past task", sourceUpdatedAt: updatedAt, generatedAt: now }])));
    store.setOverview({ content: OVERVIEW, generatedAt: now, fingerprint: "legacy" });
    const found = [{ id: "a", quote }, { id: "b", quote }];
    const exact = { content: "Run the smallest reproducing test first", scope: "workspace", basis: "repeated", evidence: found };
    const explicit = { content: "Show command exit statuses", scope: "global", basis: "explicit", evidence: [{ id: "c", quote: global }] };
    let response = consolidation([
      { ...exact, content: "Unjustified global inference", scope: "global" },
      { ...exact, content: "Single task flagged as repeated", evidence: found.slice(0, 1) },
      { ...exact, content: "Invented source", evidence: [...found, { id: "nonexistent", quote }] },
      { ...exact, content: "Assistant-only source", basis: "explicit", evidence: [{ id: "a", quote: "This sentence was never said by the user." }] },
      { ...exact, content: secret },
      exact, explicit,
    ]);
    const calls: string[] = [];
    const errors: unknown[] = [];
    const service = new MemoryService({ store, source, workspaceOf: (id) => sessions.find((item) => item.id === id)?.workspaceId,
      searchConversations: () => [], onChange: () => {}, onError: (error) => errors.push(error),
      complete: () => async (system, user) => {
        expect(system).toContain("Consolidate");
        expect(user).not.toContain("test-private-fixture");
        calls.push(user);
        return { text: response, tokens: 1 };
      },
    });
    await service.refresh();
    const [habit, command] = service.state().automaticPreferences!;
    expect(service.state().automaticPreferences).toHaveLength(2);
    expect(habit).toMatchObject({ content: exact.content, preference: { workspaceId: "workspace-a" }, sources: found });
    expect(command?.preference).toEqual({});
    expect(Object.keys(habit!)).not.toContain("keys");
    const delivery = { retained: [], rules: [] };
    const first = service.addition("a", "run", delivery)!;
    expect(first.preferences).toMatchObject({ [habit!.id]: { text: exact.content, automatic: true }, [command!.id]: { text: explicit.content, automatic: true } });
    expect(service.addition("c", "run", delivery)?.text).not.toContain(exact.content);
    expect(service.context("a", "current text")).not.toContain(exact.content);
    expect(store.notes()).toEqual([]);
    await service.refresh();
    expect(calls).toHaveLength(1);

    const manual = { content: "Start with the smallest useful test", preference: habit!.preference };
    store.setEnabled(false);
    expect(service.addition("a", "run", delivery)).toBeUndefined();
    service.editAutomaticPreference(command!.id, null);
    expect(() => service.editAutomaticPreference(habit!.id, { content: secret, preference: habit!.preference })).toThrow();
    expect(store.state().automaticPreferences?.map(({ id }) => id)).toEqual([habit!.id]);
    service.editAutomaticPreference(habit!.id, manual);
    store.setEnabled(true);
    const edited = service.addition("a", "run", { ...delivery, retained: [{ qoneMemoryPreferences: first.preferences }] })!;
    expect(edited.preferences).toMatchObject({ [habit!.id]: null, [command!.id]: null });
    expect(edited.text).toContain(manual.content);
    expect(service.addition("c", "run", delivery)).toBeUndefined();
    store.saveNote("Ordinary notes still update consolidation");
    response = "not JSON";
    await service.refresh();
    expect(errors).toHaveLength(1);
    const nextQuote = "In this project I always want a short verification summary.";
    sessions[0]!.updatedAt = now;
    store.putSummaries({ ...store.allSummaries(), a: { ...store.summary("a")!, sourceUpdatedAt: now } });
    const originalTranscript = source.transcript;
    source.transcript = (id) => [...originalTranscript(id), ...(id === "a" ? [{ role: "user", content: nextQuote }] : [])];
    const next = { ...exact, content: "Prefer short verification summaries", basis: "explicit", evidence: [{ id: "a", quote: nextQuote }] };
    response = consolidation([{ ...exact, content: "Paraphrased edited habit" }, { ...explicit, content: "Paraphrased removed habit" }, next]);
    await service.refresh();
    expect(calls).toHaveLength(3);
    const reopened = new MemoryStore(settings);
    expect(reopened.state().automaticPreferences?.map(({ content }) => content)).toEqual([next.content]);
    expect(reopened.notes().filter(({ preference }) => preference).map(({ content }) => content)).toEqual([manual.content]);
    reopened.putSummaries({ ...reopened.allSummaries(), a: { ...reopened.summary("a")!, sourceUpdatedAt: now - MEMORY_SOURCE_WINDOW_MS } });
    expect(reopened.state().automaticPreferences).toEqual([]);
    expect(reopened.notes().some(({ content }) => content === manual.content)).toBe(true);
  });

  test("tool saves, updates, and forgets natural requests with quoted evidence from this turn", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const service = new MemoryService({
      store, source: { candidates: () => [], transcript: () => [] }, searchConversations: () => [],
      complete: () => async () => ({ text: "", tokens: 0 }), onChange: () => {}, onError: () => {},
    });
    const run = async (args: Record<string, string>) => {
      const [tool] = service.tools("s");
      const result = await tool!.execute("t", args as never, undefined, undefined, undefined as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    // 无用户原文时（例如系统通知或续跑）禁止写入
    service.context("s", "");
    expect((await run({ action: "save", content: "不应写入", evidence: "任意" })).ok).toBe(false);
    // 任意自然语言表达均可写入，无需固定前缀，但依据必须来自本轮用户原文
    service.context("s", "我现在内核换成自己定制的 raybox 了\n把 D:\\RayBox-rx 写进记忆里！");
    expect((await run({ action: "save", content: "RayBox 源码在 D:\\RayBox-rx", evidence: "编造" })).ok).toBe(false);
    const saved = await run({ action: "save", content: "RayBox 源码在 D:\\RayBox-rx", evidence: "raybox 了 把 D:\\RayBox-rx 写进记忆里！" });
    expect(saved.ok).toBe(true);
    expect(store.notes().map((note) => note.content)).toEqual(["RayBox 源码在 D:\\RayBox-rx"]);
    expect(service.context("s", "hi")).not.toContain("RayBox");
    expect((await run({ action: "search", query: "RayBox" })).memories[0].content).toBe("RayBox 源码在 D:\\RayBox-rx");
    // 更新与遗忘同样不要求固定前缀
    service.context("s", "顺便把刚才那条内核记忆改成 KunBox 使用定制 RayBox 内核");
    expect((await run({ action: "update", id: saved.id, content: "KunBox 使用定制 RayBox 内核", evidence: "改成 KunBox 使用定制 RayBox 内核" })).ok).toBe(true);
    expect(store.notes().map((note) => note.content)).toEqual(["KunBox 使用定制 RayBox 内核"]);
    service.context("s", "这条内核记忆没用了，帮我删掉吧");
    expect((await run({ action: "forget", id: saved.id, evidence: "帮我删掉吧" })).ok).toBe(true);
    expect(store.notes()).toEqual([]);
    store.setEnabled(false);
    expect(service.tools("s").map((tool) => tool.name)).not.toContain(MEMORY_TOOL);
    expect(service.context("s", "hi")).toBe("");
  });

  test("manual and chat preferences can exceed automatic quota and stay editable with authorization", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    for (let i = 0; i < MEMORY_AUTOMATIC_PREFERENCES_PER_SCOPE; i++) store.saveNote(`global preference ${i}`, { preference: {} });
    const service = new MemoryService({
      store, source: { candidates: () => [], transcript: () => [] }, searchConversations: () => [],
      workspaceOf: () => "ws-1",
      complete: () => async () => ({ text: "", tokens: 0 }), onChange: () => {}, onError: () => {},
    });
    const run = async (args: Record<string, string>) => {
      const [tool] = service.tools("s");
      const result = await tool!.execute("t", args as never, undefined, undefined, undefined as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    service.context("s", "以后在这个项目都优先跑单元测试，写进工作区偏好");
    const saved = await run({ action: "save", scope: "workspace", content: "优先跑单元测试", evidence: "写进工作区偏好" });
    expect(saved).toMatchObject({ ok: true, scope: "workspace" });
    expect(memoryAddition({ retained: [], rules: [] }, store.notes(), "ws-1")?.preferences?.[saved.id]).toEqual({ scope: "workspace", text: "优先跑单元测试" });
    expect((await run({ action: "search", query: "单元测试" })).memories[0]).toMatchObject({ id: saved.id, scope: "workspace" });
    service.context("s", "把那条单元测试偏好改成全局生效");
    expect((await run({ action: "update", id: saved.id, scope: "global", content: "优先跑最小测试", evidence: "改成全局生效" })).ok).toBe(true);
    expect(memoryAddition({ retained: [], rules: [] }, store.notes(), "ws-2")?.preferences?.[saved.id]).toEqual({ scope: "global", text: "优先跑最小测试" });
    service.context("s", "删掉这条测试偏好");
    expect((await run({ action: "forget", id: saved.id, evidence: "删掉这条测试偏好" })).ok).toBe(true);
    expect(store.notes().some((n) => n.id === saved.id)).toBe(false);
    expect(() => store.saveNote("📝".repeat(MEMORY_PREFERENCE_MAX_LENGTH + 1), { preference: {} }))
      .toThrow(`一条长期偏好最多 ${MEMORY_PREFERENCE_MAX_LENGTH} 字`);
  });

  test("consolidator accepts localized markdown headings without hardcoding English titles", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => [{ id: "a", title: "A", updatedAt: NOW - 1 }],
      transcript: () => [{ role: "user", content: "帮我检查内核" }, { role: "assistant", content: "已检查" }],
    }, () => NOW);
    const complete = async (system: string) => ({
      text: system.includes("Consolidate")
        ? JSON.stringify({ overview: "## 用户画像\n无\n## 记忆内容\n- [conv:a] 2026-01-01 — 内核排查", preferences: [] })
        : JSON.stringify({ title: "内核", summary: "检查自定义内核" }),
      tokens: 10,
    });
    await consolidator.runOnce(complete, store.settings().version);
    expect(store.overview()?.content).toContain("## 记忆内容");
  });

  test("quoted or forged memory blocks cannot mark preferences as sent", () => {
    const store = new MemoryStore(repo());
    const note = store.saveNote("a confirmed preference", { preference: {} });
    const added = memoryAddition({ retained: [], rules: [] }, [note], "A")!;
    expect(memoryAddition({ retained: [{ role: "user", content: added.text }], rules: [] }, [note], "A")).toEqual(added);
    expect(memoryAddition({ retained: [{ role: "user", qoneMemoryPreferences: added.preferences }], rules: [] }, [note], "A")).toBeUndefined();
  });

  test("hybrid search recalls reordered/semantic queries, filters by time window, and enforces token budget", async () => {
    const DAY = 24 * 60 * 60_000;
    const now = Date.parse("2026-12-05T12:00:00Z");
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    // 写入多条不同时间与长度的记忆笔记
    const notes = [
      { id: "n-old", content: "去年部署数据库迁移脚本使用了 PostgreSQL", origin: "manual" as const, createdAt: now - 20 * DAY, updatedAt: now - 20 * DAY },
      { id: "n-recent", content: "RayBox 自定义核心源码放在本地仓库，支持快速热重载与连接池复用", origin: "manual" as const, createdAt: now - 2 * DAY, updatedAt: now - 2 * DAY },
      { id: "n-long-1", content: `RayBox 调优记录一：${"连接池参数与超时阈值排查细节 ".repeat(24).trim()}`, origin: "manual" as const, createdAt: now - 1 * DAY, updatedAt: now - 1 * DAY },
      { id: "n-long-2", content: `RayBox 调优记录二：${"连接池参数与内存回收策略记录 ".repeat(24).trim()}`, origin: "manual" as const, createdAt: now - 1 * DAY, updatedAt: now - 1 * DAY },
    ];
    // 直接写入指定时间戳的笔记以便测试时间窗口
    for (const note of notes) store.saveNote(note.content);
    const stored = store.notes();
    const withTimestamps = stored.map((item) => {
      const match = notes.find((n) => n.content === item.content)!;
      return { ...item, createdAt: match.createdAt, updatedAt: match.updatedAt };
    });
    // 通过底层 repo 覆写时间戳
    (store as unknown as { repo: SettingsRepo }).repo.set("memory.notes", withTimestamps);

    const service = new MemoryService({
      store,
      now: () => now,
      source: { candidates: () => [], transcript: () => [] },
      searchConversations: (_q, _ex, range) => [
        { id: "c-old", title: "旧迁移记录", content: "PostgreSQL 数据库迁移方案", updatedAt: now - 25 * DAY },
        { id: "c-new", title: "近一周数据库排查", content: "SQLite 数据库连接锁排查记录", updatedAt: now - 2 * DAY },
      ].filter((item) => (range?.since === undefined || item.updatedAt >= range.since)
        && (range?.until === undefined || item.updatedAt <= range.until)),
      complete: () => async () => ({ text: "", tokens: 0 }),
      onChange: () => {},
      onError: () => {},
    });
    const run = async (args: Record<string, unknown>, toolName = MEMORY_EXPLORE_TOOL) => {
      const tool = service.tools("s").find((item) => item.name === toolName);
      const result = await tool!.execute("t", args as never, undefined, undefined, undefined as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    service.context("s", "帮我查记忆");

    // 验证两全其美缓存保护：qone_memory 保持原直声明 schema，qone_memory_explore 走 deferred 不改主工具列表与 ACP 签名
    const exposed = applyToolExposure(service.tools("s"));
    const primary = exposed.tools.find((item) => item.name === MEMORY_TOOL)!;
    const explore = exposed.tools.find((item) => item.name === MEMORY_EXPLORE_TOOL)!;
    expect((primary as { exposure?: string }).exposure).toBeUndefined();
    expect((explore as { exposure?: string }).exposure).toBe("deferred");
    expect(Object.keys((primary.parameters as { properties: Record<string, unknown> }).properties)).toEqual([
      "action", "content", "id", "scope", "query", "conversation_id", "evidence",
    ]);
    const legacyWithDeferred = applyToolExposure([
      primary,
      { name: "qone_rss_read", label: "RSS", description: "rss", parameters: primary.parameters, execute: primary.execute },
    ]).tools;
    const currentWithDeferred = applyToolExposure([
      ...service.tools("s"),
      { name: "qone_rss_read", label: "RSS", description: "rss", parameters: primary.parameters, execute: primary.execute },
    ]).tools;
    expect(computeBridgeToolsSignature(currentWithDeferred)).toBe(computeBridgeToolsSignature(legacyWithDeferred));

    // 原有 qone_memory 的 search 同样直接享受混合检索（换词序可召回）
    const reordered = await run({ action: "search", query: "热重载 RayBox 本地仓库" }, MEMORY_TOOL);
    expect(reordered.ok).toBe(true);
    expect(reordered.memories[0].content).toContain("RayBox 自定义核心源码");

    // 时间范围过滤：近一周只返回最近 7 天内的条目，过滤 20 天前的旧记录
    const recentOnly = await run({ action: "search", query: "数据库", since: "近一周" });
    expect(recentOnly.ok).toBe(true);
    expect(recentOnly.memories).toEqual([]);

    const olderWindow = await run({ action: "search", query: "数据库 迁移", since: "30d", until: "2026-11-20" });
    expect(olderWindow.ok).toBe(true);
    expect(olderWindow.memories).toHaveLength(1);
    expect(olderWindow.memories[0].content).toContain("PostgreSQL");

    // 非法时间范围返回明确错误
    const invalidTime = await run({ action: "search", query: "RayBox", since: "not-a-date" });
    expect(invalidTime.ok).toBe(false);

    // Token 预算截断：严格限制返回体积不超预算并标记 truncated
    const budgeted = await run({ action: "search", query: "RayBox", max_tokens: 150 });
    expect(budgeted.ok).toBe(true);
    expect(budgeted.token_budget).toBe(150);
    expect(budgeted.tokens_used).toBeLessThanOrEqual(150);
    expect(budgeted.truncated).toBe(true);
    expect(budgeted.memories.length).toBeGreaterThanOrEqual(1);
    expect(budgeted.memories.length).toBeLessThan(3);

    // search_conversations 同样支持时间范围过滤与 token 预算
    const convRecent = await run({ action: "search_conversations", query: "数据库", since: "7d" });
    expect(convRecent.ok).toBe(true);
    expect(convRecent.results.map((r: { conversation_id: string }) => r.conversation_id)).toEqual(["c-new"]);
  });

  test("observations incrementally reinforce, refine, retire, reject forged sources, and prune deleted sessions", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const sessions = [
      { id: "s1", title: "S1", updatedAt: NOW - 10, workspaceId: "ws-a" },
      { id: "s2", title: "S2", updatedAt: NOW - 5, workspaceId: "ws-a" },
    ];
    store.putSummaries({
      s1: { id: "s1", title: "S1", content: "确认后端使用 Bun + SQLite", sourceUpdatedAt: NOW - 10, generatedAt: NOW - 10 },
    });
    let phase2Reply = JSON.stringify({
      overview: OVERVIEW,
      preferences: [],
      observations: [
        { op: "add", topic: "architecture", content: "后端运行在 Bun 与内置 SQLite 上", evidence: [{ id: "s1", quote: "确认后端使用 Bun + SQLite" }] },
        { op: "add", topic: "forged", content: "伪造来源不应入库", evidence: [{ id: "missing-session", quote: "编造" }] },
        { op: "add", topic: "secret", content: "密钥 sk-abcdefghijkl 不应入库", evidence: [{ id: "s1", quote: "确认后端使用 Bun + SQLite" }] },
      ],
    });
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => sessions.slice(0, 1),
      transcript: () => [{ role: "user", content: "确认后端使用 Bun + SQLite" }, { role: "assistant", content: "收到" }],
    }, () => NOW);
    await consolidator.runOnce(async () => ({ text: phase2Reply, tokens: 10 }), store.settings().version);

    expect(store.observations()).toHaveLength(1);
    const obsId = store.observations()[0]!.id;
    expect(store.observations()[0]).toMatchObject({ topic: "architecture", proofCount: 1, workspaceId: "ws-a" });

    // 第二轮：新增会话 s2 强化并细化已有观察，proofCount 应从 1 增至 2 且保留 firstSeenAt
    store.putSummaries({
      ...store.allSummaries(),
      s2: { id: "s2", title: "S2", content: "再次确认使用 SQLite WAL 模式", sourceUpdatedAt: NOW - 5, generatedAt: NOW - 5 },
    });
    let receivedExistingObs = "";
    phase2Reply = JSON.stringify({
      overview: OVERVIEW,
      preferences: [],
      observations: [
        { op: "refine", id: obsId, content: "后端运行在 Bun 与 SQLite WAL 模式下", evidence: [{ id: "s2", quote: "再次确认使用 SQLite WAL 模式" }] },
      ],
    });
    const consolidator2 = new MemoryConsolidator(store, {
      candidates: () => sessions,
      transcript: () => [{ role: "user", content: "再次确认" }, { role: "assistant", content: "好的" }],
    }, () => NOW + 100);
    await consolidator2.runOnce(async (_sys, user) => {
      receivedExistingObs = user;
      return { text: phase2Reply, tokens: 10 };
    }, store.settings().version);

    expect(receivedExistingObs).toContain(obsId);
    expect(store.observations()).toHaveLength(1);
    expect(store.observations()[0]).toMatchObject({
      id: obsId,
      content: "后端运行在 Bun 与 SQLite WAL 模式下",
      proofCount: 2,
      firstSeenAt: NOW,
      updatedAt: NOW + 100,
    });

    // 删除所有支撑会话后自动清理孤儿观察
    store.forgetSummary("s1");
    store.forgetSummary("s2");
    await consolidator2.runOnce(async () => ({ text: phase2Reply, tokens: 1 }), store.settings().version);
    expect(store.observations()).toEqual([]);
  });

  test("topic pages support explicit updates, overview fallback projection, cross-project visibility, and direct reads", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const sessions = [
      { id: "a", title: "A", updatedAt: NOW - 1, workspaceId: "ws-a" },
      { id: "b", title: "B", updatedAt: NOW - 1, workspaceId: "ws-b" },
    ];
    store.putSummaries({
      a: { id: "a", title: "A", content: "Alpha 架构约定", sourceUpdatedAt: NOW - 1, generatedAt: NOW - 1 },
      b: { id: "b", title: "B", content: "Beta 部署记录", sourceUpdatedAt: NOW - 1, generatedAt: NOW - 1 },
    });

    // 1. 兼容回退：未显式返回 pages 时自动从 overview 投影主题页
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => sessions,
      transcript: () => [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    }, () => NOW);
    await consolidator.runOnce(async () => ({ text: consolidation(), tokens: 10 }), store.settings().version);
    expect(store.pages().some((p) => p.slug === "qone")).toBe(true);

    // 2. 显式输出按工作区隔离的 pages，并通过 list_pages / read_page 零 LLM 成本读取
    store.saveNote("触发新一轮巩固");
    await consolidator.runOnce(async () => ({
      text: JSON.stringify({
        overview: OVERVIEW,
        preferences: [],
        pages: [
          { slug: "architecture", title: "架构约定", content: "前端使用 React，后端使用 Bun Runtime。", source_ids: ["a"] },
          { slug: "beta-ops", title: "Beta 运维", content: "仅 Beta 工作区可见的运维页面。", source_ids: ["b"] },
          { slug: "global-guide", title: "全局规范", scope: "global", content: "所有工作区通用的测试规范。", source_ids: ["a", "b"] },
        ],
      }),
      tokens: 10,
    }), store.settings().version);

    const service = new MemoryService({
      store,
      now: () => NOW,
      source: { candidates: () => sessions, transcript: () => [] },
      workspaceOf: (id) => id === "cur-a" ? "ws-a" : id === "cur-b" ? "ws-b" : sessions.find((s) => s.id === id)?.workspaceId,
      workspaceName: (id) => id === "ws-a" ? "Alpha" : id === "ws-b" ? "Beta" : id,
      searchConversations: () => [],
      complete: () => async () => { throw new Error("read_page/list_pages 不应触发 LLM 调用"); },
      onChange: () => {},
      onError: () => {},
    });
    const run = async (sessionId: string, args: Record<string, unknown>) => {
      const tool = service.tools(sessionId).find((item) => item.name === MEMORY_EXPLORE_TOOL);
      const result = await tool!.execute("t", args as never, undefined, undefined, undefined as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };
    service.context("cur-a", "查看架构页面");
    service.context("cur-b", "查看架构页面");

    const listA = await run("cur-a", { action: "list_pages" });
    expect(listA.ok).toBe(true);
    const slugsA = listA.pages.map((p: { slug: string }) => p.slug);
    expect(slugsA).toContain("architecture");
    expect(slugsA).toContain("global-guide");
    expect(slugsA).toContain("beta-ops");
    // 当前项目与全局主题页优先排在跨项目页面前面，跨项目页面附带 workspace 名称
    expect(slugsA.indexOf("architecture")).toBeLessThan(slugsA.indexOf("beta-ops"));
    expect(listA.pages.find((p: { slug: string }) => p.slug === "beta-ops")).toMatchObject({ workspace: "Beta" });

    const readA = await run("cur-a", { action: "read_page", slug: "architecture" });
    expect(readA).toMatchObject({ ok: true, slug: "architecture", title: "架构约定", workspace: "Alpha" });
    expect(readA.content).toContain("Bun Runtime");

    // 跨工作区同样可直接读取其他项目的主题页，并清楚标注所属项目
    const crossRead = await run("cur-b", { action: "read_page", slug: "architecture" });
    expect(crossRead).toMatchObject({ ok: true, slug: "architecture", workspace: "Alpha" });
    expect(crossRead.content).toContain("Bun Runtime");
  });

  test("cross-project memory search, summary reads, observation upgrades, and dense window excerpts", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const sessions = [
      { id: "s-a", title: "SimpleNet 部署", updatedAt: NOW - 2, workspaceId: "ws-a" },
      { id: "s-b", title: "KunBox 调试", updatedAt: NOW - 1, workspaceId: "ws-b" },
    ];
    store.putSummaries({
      "s-a": { id: "s-a", title: "SimpleNet 部署", content: `${"无关铺垫内容。".repeat(35)} 俄罗斯对 CF 有 16KB 限制，部署到 412-de 节点。`, sourceUpdatedAt: NOW - 2, generatedAt: NOW - 2 },
      "s-b": { id: "s-b", title: "KunBox 调试", content: "KunBox 使用本地缓存配置。", sourceUpdatedAt: NOW - 1, generatedAt: NOW - 1 },
    });

    const consolidator = new MemoryConsolidator(store, {
      candidates: () => sessions,
      transcript: () => [{ role: "user", content: "hi" }, { role: "assistant", content: "hello" }],
    }, () => NOW);
    // 先在项目 A 建立观察，再由项目 B 证据强化 -> 自动升级为跨项目全局观察（workspaceId 为 undefined）
    await consolidator.runOnce(async () => ({
      text: JSON.stringify({
        overview: OVERVIEW,
        preferences: [],
        observations: [{ op: "add", topic: "network", content: "俄罗斯对 CF 有 16KB 限制", evidence: [{ id: "s-a", quote: "俄罗斯对 CF 有 16KB 限制" }] }],
      }),
      tokens: 10,
    }), store.settings().version);
    const obsId = store.observations()[0]!.id;
    expect(store.observations()[0]!.workspaceId).toBe("ws-a");

    store.saveNote("触发跨项目观察强化");
    await consolidator.runOnce(async () => ({
      text: JSON.stringify({
        overview: OVERVIEW,
        preferences: [],
        observations: [{ op: "reinforce", id: obsId, topic: "network", content: "俄罗斯对 CF 有 16KB 限制", evidence: [{ id: "s-b", quote: "KunBox 同样受限" }] }],
      }),
      tokens: 10,
    }), store.settings().version);
    expect(store.observations()[0]!.workspaceId).toBeUndefined();
    expect(store.observations()[0]!.proofCount).toBe(2);

    const service = new MemoryService({
      store,
      now: () => NOW,
      source: { candidates: () => sessions, transcript: () => [] },
      workspaceOf: (id) => id === "cur-b" ? "ws-b" : sessions.find((s) => s.id === id)?.workspaceId,
      workspaceName: (id) => id === "ws-a" ? "SimpleNet" : id === "ws-b" ? "KunBox" : id,
      workspaceIndex: () => new Map([["s-a", "ws-a"], ["s-b", "ws-b"], ["cur-b", "ws-b"]]),
      searchConversations: () => [],
      complete: () => async () => ({ text: "", tokens: 0 }),
      onChange: () => {},
      onError: () => {},
    });
    service.context("cur-b", "查俄罗斯 CF 限制");
    const run = async (args: Record<string, unknown>) => {
      const tool = service.tools("cur-b").find((item) => item.name === MEMORY_TOOL);
      const result = await tool!.execute("t", args as never, undefined, undefined, undefined as never);
      return JSON.parse((result.content[0] as { text: string }).text);
    };

    // 在项目 B 中跨项目检索项目 A 的摘要，且中文无空格查询能精准截取包含关键内容的窗口
    const searchRes = await run({ action: "search", query: "俄罗斯CF限制" });
    expect(searchRes.ok).toBe(true);
    expect(searchRes.conversation_summaries[0]).toMatchObject({ conversation_id: "s-a", workspace: "SimpleNet" });
    expect(searchRes.conversation_summaries[0].excerpt).toContain("16KB");

    // 在项目 B 中跨项目直读项目 A 的会话摘要
    const readRes = await run({ action: "read_summary", conversation_id: "s-a" });
    expect(readRes).toMatchObject({ ok: true, conversation_id: "s-a", workspace: "SimpleNet" });
    expect(readRes.summary).toContain("412-de");
  });

  test("frozen append reuses sealed chunk summaries on follow-up turns and falls back on history edits", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    let updatedAt = NOW - 10;
    let transcript = [
      { role: "user", content: `EARLY_MARKER_CHUNK1 ${"前期架构讨论细节 ".repeat(16)}` },
      { role: "assistant", content: `已记录第一阶段结论 ${"详细技术上下文 ".repeat(16)}` },
      { role: "user", content: `SECOND_CHUNK_MARKER ${"第二阶段测试排查 ".repeat(16)}` },
      { role: "assistant", content: `第二阶段已完成部分验证 ${"日志分析结果 ".repeat(16)}` },
    ];
    const prompts: string[] = [];
    // 使用较小的块上限（260 字）触发多块切分
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => [{ id: "long-chat", title: "Long", updatedAt }],
      transcript: () => transcript,
    }, () => NOW, 260);
    const complete = async (system: string, user: string) => {
      if (system.includes("Consolidate")) return { text: consolidation(), tokens: 5 };
      prompts.push(user);
      return { text: JSON.stringify({ title: "Long", summary: `摘要版本#${prompts.length}：已保留第一阶段结论与最新进展` }), tokens: 10 };
    };

    // 首次全量摘要：落库分块与哈希
    await consolidator.runOnce(complete, store.settings().version);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("EARLY_MARKER_CHUNK1");
    expect(store.chunks("long-chat")!.chunks.length).toBeGreaterThanOrEqual(2);

    // 续聊仅在末尾追加新消息：前面已完成分块被冻结，Prompt 走增量模式且不再重复发送首块原文
    updatedAt = NOW - 5;
    transcript = [
      ...transcript,
      { role: "user", content: "TAIL_NEW_MESSAGE 继续修完最后一个用例" },
      { role: "assistant", content: "最后一个用例已修复通过" },
    ];
    await consolidator.runOnce(complete, store.settings().version);
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("Earlier frozen summary");
    expect(prompts[1]!.split("摘要版本#1")).toHaveLength(2);
    expect(prompts[1]).toContain("TAIL_NEW_MESSAGE");
    expect(prompts[1]).not.toContain("EARLY_MARKER_CHUNK1");

    // 多个封口块共享同一个旧摘要时，保留一份旧摘要和一份最新摘要。
    updatedAt = NOW - 3;
    transcript.push({ role: "user", content: "再检查一次" });
    await consolidator.runOnce(complete, store.settings().version);
    expect(prompts[2]!.match(/摘要版本#\d/g)).toEqual(["摘要版本#2", "摘要版本#1"]);

    // 若早期消息被编辑导致前缀哈希变化，安全回退为全量重切
    updatedAt = NOW - 1;
    transcript = [
      { role: "user", content: `EDITED_EARLY_MARKER ${"修改后的早期内容 ".repeat(16)}` },
      ...transcript.slice(1),
    ];
    await consolidator.runOnce(complete, store.settings().version);
    expect(prompts).toHaveLength(4);
    expect(prompts[3]).not.toContain("Earlier frozen summary");
    expect(prompts[3]).toContain("EDITED_EARLY_MARKER");
  });
});
