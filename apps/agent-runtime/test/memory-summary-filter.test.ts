import { expect, test } from "bun:test";
import { closeDb, MessageRepo, openDb, RunRepo, SessionRepo, SettingsRepo, ToolCallRepo } from "@qone/database";
import { ACTIVITY_TITLE_TOOL } from "@qone/protocol";
import { MemoryStore } from "../src/memory/memory-store";
import { MemoryConsolidator } from "../src/memory/memory-consolidator";
import { questionOnlyAppend } from "../src/memory/memory-chunks";

function exchange(content: string, hasWork = false) {
  return [{ role: "user", content, hasWork }, { role: "assistant", content: "answer", hasWork }];
}

test("defer only standalone Q&A with no work; preserve requests, decisions and mixed turns", () => {
  expect(questionOnlyAppend([...exchange("这个跟会话摘要有啥区别"), ...exchange("How does it work?")])).toBe(true);
  expect(questionOnlyAppend(exchange("会很费 token 吗"))).toBe(true);
  expect(questionOnlyAppend(exchange("北京现在几点？"))).toBe(true);
  expect(questionOnlyAppend(exchange("现在几点？", true))).toBe(false);
  expect(questionOnlyAppend(exchange("你能帮我改一下吗？"))).toBe(false);
  expect(questionOnlyAppend([...exchange("现在几点？"), { role: "user", content: "", hasWork: true }])).toBe(false);
  expect(questionOnlyAppend(exchange("以后都用中文回答好吗？"))).toBe(false);
  expect(questionOnlyAppend(exchange("Can you always use Bun?"))).toBe(false);
  expect(questionOnlyAppend(exchange("用中文回答。这个功能费钱吗？"))).toBe(false);
  expect(questionOnlyAppend([...exchange("怎么做？"), ...exchange("C")])).toBe(false);
  expect(questionOnlyAppend(exchange("怎么做？").map(({ role, content }) => ({ role, content })))).toBe(false);
});

test("SQLite transcript: Q&A costs no calls, work is summarized, later Q&A keeps prior memory across restarts", async () => {
  const db = openDb(":memory:");
  try {
    const session = new SessionRepo(db).create("Task");
    const messages = new MessageRepo(db), runs = new RunRepo(db), tools = new ToolCallRepo(db);
    const settings = new SettingsRepo(db);
    const store = new MemoryStore(settings);
    store.setEnabled(true);
    const prompts: string[] = [];
    let overviews = 0, transcripts = 0;
    const refresh = () => new MemoryConsolidator(new MemoryStore(settings), {
      candidates: () => [session],
      transcript: id => { transcripts++; return messages.visibleTextBySession(id); },
    }).runOnce(async (system, user) => {
      if (system.includes("Consolidate")) {
        overviews++;
        return { text: JSON.stringify({ overview: "## Tasks\nWork", preferences: [] }), tokens: 1 };
      }
      prompts.push(user);
      return { text: JSON.stringify({ title: "Task", summary: `Work ${prompts.length}` }), tokens: 1 };
    }, store.settings().version);
    const turn = (input: string, answer: string, tool?: string) => {
      const run = runs.create(session.id);
      messages.add(session.id, "user", input, run.id);
      if (tool) tools.finish(tools.start(run.id, tool).id, "success", "TOOL_RESULT_NOT_FOR_SUMMARY");
      messages.add(session.id, "assistant", answer, run.id);
      runs.finish(run.id, "completed");
      session.updatedAt++;
    };
    turn("这两种方案有什么区别？", "A 更快，B 较省钱。", ACTIVITY_TITLE_TOOL);
    await refresh();
    await refresh();
    expect(transcripts).toBe(1);
    expect(store.summaries()).toEqual([]);
    expect(store.state().stats.calls).toBe(0);
    turn("以后默认用 B", "好");
    await refresh();
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain("B 较省钱");
    expect(prompts[0]).toContain("以后默认用 B");
    const saved = store.summary(session.id);
    turn("这样会很慢吗？", "不会");
    await refresh();
    turn("为什么？", "有缓存");
    await refresh();
    expect(store.summary(session.id)).toEqual(saved);
    expect(store.chunks(session.id)?.sourceUpdatedAt).toBe(session.updatedAt);
    expect(overviews).toBe(1);
    expect(prompts).toHaveLength(1);
    turn("缓存启用了吗？", "已检查", "read");
    await refresh();
    expect(prompts).toHaveLength(2);
    expect(prompts[1]).toContain("缓存启用了吗");
    expect(prompts[1]).not.toContain("TOOL_RESULT_NOT_FOR_SUMMARY");
    expect(overviews).toBe(2);
    // Editing old work at the same time as appending a question invalidates the prefix.
    const first = messages.listBySession(session.id)[0]!;
    db.$client.prepare("UPDATE messages SET content = ? WHERE id = ?").run("修正之前的决定", first.id);
    turn("还有区别吗？", "有");
    await refresh();
    expect(prompts[2]).toContain("修正之前的决定");
  } finally { closeDb(db); }
});
