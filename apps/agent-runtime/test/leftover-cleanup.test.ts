import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createAgentSession, defineTool, ModelRuntime, SessionManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { closeDb, EventRepo, openDb, releaseFreePages, SessionRepo, SettingsRepo } from "@qone/database";
import { Type } from "typebox";
import { removeOldTemporaryFiles } from "../src/leftover-cleanup";
import { promptPiRun } from "../src/pi-run-prompt";
import { ProjectResources } from "../src/project-resources";
import { createResourceLoader } from "../src/skills";
import { keepToolOutputWithSessions, looseOutputDirectory, toolOutputDirectory, withToolSession } from "../src/tool-session";

const root = realpathSync(mkdtempSync(path.join(os.tmpdir(), "leftover-test-")));
afterEach(() => {
  keepToolOutputWithSessions(() => undefined);
  rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("full tool output lives in its conversation's folder and is deleted with it", async () => {
  const resources = new ProjectResources(path.join(root, "projects"));
  const alive = new Set(["chat", "other"]);
  keepToolOutputWithSessions((id) => alive.has(id) ? resources.sessionDirectory("project", id) : undefined);

  const faux = fauxProvider({ provider: "qone-output-files", models: [{ id: "test-model" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const big = defineTool({
    name: "mcp_big", label: "Big", description: "big", parameters: Type.Object({}),
    execute: async () => ({ content: [{ type: "text", text: "line of output\n".repeat(20_000) }], details: {} }),
  });
  const run = async (sessionId: string) => {
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("mcp_big", {}), fauxToolCall("codemode", { code: "return 'script output '.repeat(20000)" })]),
      fauxAssistantMessage(fauxText("done")),
    ]);
    const { session } = await createAgentSession({
      cwd: process.cwd(), sessionManager: SessionManager.inMemory(process.cwd()), modelRuntime: runtime, model: faux.getModel(),
      noTools: "builtin", tools: ["+codemode"], customTools: [big], resourceLoader: (await createResourceLoader(process.cwd(), undefined, true)).loader,
    });
    try {
      await session.bindExtensions({});
      await promptPiRun({ sessionId, runId: "run", message: "go", session, opts: { eventSessionId: sessionId }, canDelegate: false, videoNotice: "",
        webContext: () => "", memoryContext: () => "", signal: new AbortController().signal, phase: () => {} } as unknown as Parameters<typeof promptPiRun>[0]);
      return session.messages.filter((message) => message.role === "toolResult").map((message) => {
        const text = (message.content as { text?: string }[]).map((part) => part.text ?? "").join("\n");
        const file = text.match(/[^\s"[(]+[\\/]outputs[\\/][^\s"\])]+\.txt/)?.[0];
        if (!file) throw new Error(`no output file in: ${text.slice(-400)}`);
        return file;
      });
    } finally {
      await session.dispose();
    }
  };

  const own = await run("chat"), subagent = await run("chat::subagent::1"), other = await run("other");
  expect([own.length, subagent.length, other.length]).toEqual([2, 2, 2]);
  for (const file of [...own, ...subagent]) {
    expect(path.dirname(file)).toBe(path.join(resources.sessionDirectory("project", "chat"), "outputs"));
    expect(readFileSync(file, "utf8").length).toBeGreaterThan(200_000);
  }
  await resources.removeSession("project", "chat");
  expect([...own, ...subagent].filter(existsSync)).toEqual([]);
  expect(other.filter((file) => !existsSync(file))).toEqual([]);

  // Late output of a deleted conversation must not bring its folder back.
  alive.delete("chat");
  expect(withToolSession("chat", toolOutputDirectory)).toBe(looseOutputDirectory());
  expect(existsSync(resources.sessionDirectory("project", "chat"))).toBe(false);
}, 30_000);

test("removes only old files that belong to no conversation", async () => {
  const temp = path.join(root, "temp"), qoneTemp = path.join(root, "qone");
  const now = Date.now();
  const put = (file: string, days: number) => {
    const full = path.join(root, file);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, "x");
    for (const entry of [full, path.dirname(full)]) utimesSync(entry, new Date(now - days * 86_400_000), new Date(now - days * 86_400_000));
    return full;
  };
  const gone = [put("qone/qone-video-aBc123/clip.mp4", 8), put("qone/tool-output/call_1.txt", 8), put("temp/qone-updates/Qone-1.0.0.exe", 8)];
  const delivered = [put("qone/qone-audio-aBc123/given.mp3", 90)];
  const kept = [
    put("qone/qone-video-xYz789/clip.mp4", 6), put("qone/frames/1.png", 90), put("qone/qone-notes/report.md", 90),
    put("temp/pi-powershell-00454b0bb9bb674d.log", 90), put("temp/qone-screenshots/old.png", 90), put("temp/qone-my-project/report.md", 90),
  ];
  expect(await removeOldTemporaryFiles(delivered, { temp, qoneTemp, now })).toBe(gone.length);
  expect(gone.filter(existsSync)).toEqual([]);
  expect([...delivered, ...kept].filter((file) => !existsSync(file))).toEqual([]);
});

test("deleting a conversation also deletes its events and summaries, including its subagents'", () => {
  const db = openDb(":memory:");
  try {
    const sessions = new SessionRepo(db), settings = new SettingsRepo(db), events = new EventRepo(db);
    const doomed = sessions.create("a").id, kept = sessions.create("b").id;
    const ids = [doomed, `${doomed}::subagent::1`, kept, `${kept}::subagent::1`, "team:1:2:3"];
    ids.forEach((id, index) => {
      settings.set(`compaction:${id}`, { index });
      settings.set(`codemode.entries:${id}`, [index]);
      events.add({ eventId: `e${index}`, sessionId: id, runId: "r", sequence: index, type: "context.compacted", timestamp: 1, payload: {} });
    });
    settings.set(`queue:transferred:${doomed}:item`, true);
    settings.set("theme", "dark");
    sessions.delete(doomed);
    expect(ids.filter((id) => settings.get(`compaction:${id}`) || settings.get(`codemode.entries:${id}`))).toEqual(ids.slice(2));
    expect(events.list().map((event) => event.eventId).sort()).toEqual(["e2", "e3", "e4"]);
    expect([settings.get<boolean>(`queue:transferred:${doomed}:item`), settings.get<string>("theme")]).toEqual([true, "dark"]);
  } finally {
    closeDb(db);
  }
});

test("space of deleted rows goes back to the disk", async () => {
  mkdirSync(root, { recursive: true });
  const db = openDb(path.join(root, "free.db"));
  try {
    db.$client.exec("PRAGMA auto_vacuum = INCREMENTAL");
    db.$client.exec("VACUUM");
    db.$client.exec("CREATE TABLE filler (data BLOB)");
    db.$client.exec("INSERT INTO filler WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 200) SELECT zeroblob(100000) FROM n");
    db.$client.exec("DELETE FROM filler");
    expect(await releaseFreePages(db)).toBe(0);
    expect(await releaseFreePages(db, 1)).toBeGreaterThan(19_000_000);
  } finally {
    closeDb(db);
  }
});
