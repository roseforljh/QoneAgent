import { expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { closeDb, ConfigFile, ExecutionIncidentRepo, ExecutionLessonRepo, ExecutionUsageRepo, openDb, PreferencesRepo } from "@qone/database";
import { ExecutionStats } from "../src/execution-stats";
import { PiAdapter } from "../src/pi-adapter";

test("actual read notices cannot overwrite the source via direct or nested file tools", async () => {
  const root = mkdtempSync(join(tmpdir(), "qone-read-guard-"));
  const previous = process.env.QONE_DATA_DIR;
  process.env.QONE_DATA_DIR = join(root, "data");
  const adapter = new PiAdapter(() => {});
  const faux = fauxProvider({ provider: "guard", models: [{ id: "test" }] });
  const path = "source.txt";
  const original = "first\n" + "row\n".repeat(3000) + "keep";
  const file = join(root, path);
  const seen: string[] = [];
  try {
    writeFileSync(file, original);
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerNativeProvider(faux.provider);
    Object.assign(adapter, { modelRuntime: runtime });
    const attempt = (code: string) => fauxAssistantMessage(fauxToolCall("codemode", { code }));
    faux.setResponses([
      attempt(`const text = await tools.read({path:'source.txt',limit:1}); return tools.write({path:'./source.txt',content:text.replace('first','lost')})`),
      (ctx) => {
        seen.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage(fauxToolCall("read", { path }));
      },
      (ctx) => {
        const value = ctx.messages.at(-1)?.content;
        const content = Array.isArray(value) && value[0]?.type === "text" ? value[0].text : "";
        return fauxAssistantMessage(fauxToolCall("edit", { path, edits: [{ oldText: "first", newText: content }] }));
      },
      (ctx) => {
        seen.push(JSON.stringify(ctx.messages.at(-1)));
        return fauxAssistantMessage(fauxToolCall("edit", { path, edits: [{ oldText: "first", newText: "updated" }] }));
      },
      fauxAssistantMessage(fauxText("Done")),
    ]);
    await adapter.run("read-guard", "Edit", { cwd: root, model: "guard/test", permissionMode: "full" }, () => {});
    expect(seen[0]).toContain("read truncation notice");
    expect(seen[1]).toContain("read truncation notice");
    expect(readFileSync(file, "utf8")).toBe(original.replace("first", "updated"));
  } finally {
    await adapter.disposeSession("read-guard");
    if (previous === undefined) delete process.env.QONE_DATA_DIR; else process.env.QONE_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);

// Real SDK and local rg, separate sessions, database handles and adapters. No network.
test("after restart only an identical, verified, authorized search is corrected before execution", async () => {
  const root = mkdtempSync(join(tmpdir(), "qone-preflight-"));
  const previous = process.env.QONE_DATA_DIR;
  process.env.QONE_DATA_DIR = join(root, "data");
  const bad = { path: "target.txt", pattern: "needle(" };
  const request = (args: object) => fauxAssistantMessage(fauxToolCall("grep", args));
  const run = async (sessionId: string, calls: object[], enabled: boolean) => {
    const db = openDb(join(root, "history.db"));
    const stats = new ExecutionStats({
      prefs: new PreferencesRepo(new ConfigFile(join(root, "prefs.json"))),
      usage: new ExecutionUsageRepo(db), incidents: new ExecutionIncidentRepo(db), lessons: new ExecutionLessonRepo(db),
      recorder: { toolFailed() {}, runFailed() {} }, models: () => [], onError: (error) => { throw error; },
    });
    stats.setMemoryAccess(enabled);
    const faux = fauxProvider({ provider: "preflight", models: [{ id: "test" }] });
    const seen: string[] = [];
    const adapter = new PiAdapter(() => {}, { executionAdvice: () => undefined, executionLearning: () => stats });
    try {
      const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
      runtime.registerNativeProvider(faux.provider);
      Object.assign(adapter, { modelRuntime: runtime });
      faux.setResponses([request(calls[0]!), ...calls.map((_, i) => (context: { messages: unknown[] }) => {
        seen.push(JSON.stringify(context.messages.at(-1)));
        return calls[i + 1] ? request(calls[i + 1]!) : fauxAssistantMessage(fauxText("Done"));
      })]);
      await adapter.run(sessionId, "Search", { cwd: root, model: "preflight/test", permissionMode: "full" }, () => {});
      return seen;
    } finally {
      await adapter.disposeSession(sessionId);
      stats.close();
      closeDb(db);
    }
  };
  try {
    writeFileSync(join(root, bad.path), "needle(found)\n");
    const first = await run("learn", [bad, { ...bad, literal: true }], true);
    expect(first[0]).toContain("unclosed group");
    expect(first[1]).toContain("needle(found)");
    const next = await run("new-session", [{ ...bad }, { ...bad, literal: false }, { ...bad, pattern: "other(" }, { ...bad }], true);
    expect(next[0]).toContain("needle(found)");
    expect(next[0]).toContain("verified earlier");
    expect(next[1]).toContain("unclosed group");
    expect(next[2]).toContain("unclosed group");
    expect(next[3]).toContain("needle(found)");
    expect(next[3]).not.toContain("verified earlier");
    const revoked = await run("revoked", [{ ...bad }], false);
    expect(revoked[0]).toContain("unclosed group");
  } finally {
    if (previous === undefined) delete process.env.QONE_DATA_DIR; else process.env.QONE_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
