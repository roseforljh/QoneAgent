import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, ConfigFile, ExecutionIncidentRepo, ExecutionLessonRepo, ExecutionUsageRepo, openDb, PreferencesRepo, RunRepo, SessionRepo, ToolCallRepo } from "@qone/database";
import { ExecutionRecorder } from "../src/execution-recorder.js";
import { ExecutionStats } from "../src/execution-stats.js";
import { ExecutionRepairs } from "../src/execution-repairs.js";
import { callKey, LearnedFixes } from "../src/learned-fixes.js";

test("local experience respects recording and grant boundaries without a summary model", () => {
  const dir = mkdtempSync(join(tmpdir(), "qone-execution-test-"));
  const db = openDb(":memory:");
  const incidents = new ExecutionIncidentRepo(db);
  const lessons = new ExecutionLessonRepo(db);
  const usage = new ExecutionUsageRepo(db);
  const runs = new RunRepo(db);
  const session = new SessionRepo(db).create("Fixture");
  let now = 100;
  const time = () => ++now;
  const prefs = new PreferencesRepo(new ConfigFile(join(dir, "settings.json")));
  prefs.set("execution.memory.analysis", true); // Old pause flag cannot authorize access for all models.
  prefs.set("execution.incident.analysis:test/m", { provider: "test", model: "m", since: 1 });
  const recorder: ExecutionRecorder = new ExecutionRecorder(incidents, runs, () => stats.recordEnabled());
  const stats: ExecutionStats = new ExecutionStats({ usage, incidents, lessons, recorder, models: () => [{ provider: "test", model: "m" }],
    prefs, onError: (err) => { throw err; } }, time);
  try {
    const run = runs.create(session.id), other = runs.create(session.id);
    runs.setModel(run.id, "test/m");
    runs.setModel(other.id, "another-provider/m"); // Records without any model configuration entry.
    const fail = (runId = run.id) => recorder.toolFailed(runId, crypto.randomUUID(), "powershell", { content: [{ type: "text", text: "Cannot find path PRIVATE_OUTPUT" }] }, time());
    const count = () => incidents.counts(0).reduce((total, row) => total + row.count, 0);
    const advice = (command = "rg needle src/*.ts") => stats.advice("test", "m", "powershell", "missing-path", { command });
    expect(stats.state("today")).toMatchObject({ recording: true, memoryAccess: false });
    fail(); fail(); fail(other.id); fail(other.id);
    expect(count()).toBe(4);
    expect(incidents.counts(0).map(({ provider, model, count }) => [provider, model, count]))
      .toEqual([["another-provider", "m", 2], ["test", "m", 2]]);
    expect(advice()).toBeUndefined();
    stats.setRecord(false);
    fail(); fail(other.id);
    expect(count()).toBe(4);
    stats.setMemoryAccess(true);
    expect(stats.state("today")).toMatchObject({ recording: false, memoryAccess: true });
    stats.setRecord(true);
    expect(advice()).toBeUndefined();
    fail();
    expect(advice()).toContain("pass a real directory");
    expect(stats.advice("another-provider", "m", "powershell", "missing-path", { command: "rg needle src/*.ts" })).toContain("pass a real directory");
    expect(advice("rg needle src")).toBeUndefined();
    expect(stats.advice("test", "m", "powershell", "timeout", { command: "rg needle src/*.ts" })).toBeUndefined();
    const saved = { provider: "test", model: "m", tool: "read", reason: "missing-path", advice: "List parent first." };
    lessons.put({ ...saved, at: time() });
    for (let i = 0; i < 10; i++) lessons.put({ ...saved, reason: `unrelated-${i}`, advice: "Wrong reason", at: time() });
    const lookup = (provider = "test") => stats.advice(provider, "m", "read", "missing-path", { path: "file" });
    expect(lookup()).toBe(saved.advice);
    expect(lookup("another-provider")).toBeUndefined();
    stats.setMemoryAccess(false);
    expect(advice()).toBeUndefined();
    expect(lookup()).toBeUndefined();
    fail();
    expect(count()).toBe(6);
    stats.setMemoryAccess(true);
    expect(advice()).toBeUndefined();
    expect(lookup()).toBeUndefined();
    expect(stats.state("today").period.total.requests).toBe(0);
    const repairs = new ExecutionRepairs(() => now);
    const observe = (toolName: string, input: object, text: string, isError = false, id = crypto.randomUUID()) => {
      repairs.start(id);
      repairs.observe({ type: "tool_result", toolName, toolCallId: id, input, isError, details: { fileChanges: [{}] },
        content: [{ type: "text", text }] } as never, "test", "m", stats);
    };
    const grep = { pattern: "PRIVATE_PATTERN(", path: "PRIVATE_PATH" };
    const literal = { ...grep, literal: true };
    const event = (toolName: string, input: object, isError: boolean) =>
      ({ toolName, toolCallId: crypto.randomUUID(), input, isError, content: [{ type: "text", text: isError ? "regex parse error" : "file:1: match" }] }) as never;
    const fixes = new LearnedFixes();
    const key = callKey(dir, "grep", grep);
    // A retry that also changed text arguments is a different call, not a switch correction.
    fixes.failed(event("grep", grep, true), stats);
    fixes.succeeded(event("grep", { ...literal, path: "another" }, false), dir, "test", "m", stats);
    expect(stats.options("grep", key)).toBeUndefined();
    fixes.failed(event("grep", grep, true), stats);
    fixes.succeeded(event("grep", literal, false), dir, "test", "m", stats);
    expect(stats.options("grep", key)).toEqual({ literal: true });
    expect(stats.options("grep", callKey("other", "grep", grep))).toBeUndefined();
    expect(stats.options("grep", callKey(dir, "grep", { ...grep, glob: "*.js" }))).toBeUndefined();
    // Tools that can change state never get an automatic correction.
    fixes.failed(event("powershell", { command: "PRIVATE_CMD", timeout: 1 }, true), stats);
    fixes.succeeded(event("powershell", { command: "PRIVATE_CMD", timeout: 60 }, false), dir, "test", "m", stats);
    expect(stats.options("powershell", callKey(dir, "powershell", { command: "PRIVATE_CMD", timeout: 1 }))).toBeUndefined();
    const edit = (oldText: string) => ({ path: grep.path, edits: [{ oldText, newText: "PRIVATE_NEW" }] });
    observe("edit", edit("PRIVATE_OLD"), "Could not find edits[0]", true);
    observe("read", { path: "other" }, "ok");
    expect(lessons.find("test", "m", "edit", "edit-mismatch", 0)).toBeUndefined();
    observe("read", { path: grep.path }, "current");
    observe("edit", edit("current"), "done");
    expect(lessons.find("test", "m", "edit", "edit-mismatch", 0)).toBe("fresh-edit");
    expect(JSON.stringify(db.$client.prepare("SELECT * FROM execution_lessons").all())).not.toContain("PRIVATE_");
    const beforeRevoke = time();
    stats.setMemoryAccess(false);
    stats.setMemoryAccess(true);
    expect(stats.options("grep", key)).toBeUndefined();
    stats.confirmRepair("test", "m", "fresh-edit", beforeRevoke);
    expect(stats.advice("test", "m", "edit", "edit-mismatch", {})).toBeUndefined();
    new ToolCallRepo(db).start(run.id, "powershell", {}, "interrupted");
    stats.setRecord(false);
    stats.recover();
    const recovered = () => db.$client.prepare("SELECT provider,reason FROM execution_incidents WHERE outcome='interrupted'").all();
    expect(recovered()).toEqual([]);
    stats.setRecord(true);
    stats.recover();
    const rows = recovered();
    expect(rows.map(row => row.provider)).toContain("another-provider");
    expect(rows.every((row) => row.reason === "outcome-unknown")).toBe(true);
    expect(JSON.stringify(db.$client.prepare("SELECT * FROM execution_incidents").all())).not.toContain("PRIVATE_OUTPUT");
    const sample = { provider: "test", model: "m", cache: "reported" as const, input: 50, output: 5, cacheRead: 20, cacheWrite: 30 };
    const sampledAt = time();
    stats.observe(undefined, sample, "memory", sampledAt);
    stats.observe(undefined, sample, "memory", sampledAt);
    stats.observe(undefined, { ...sample, cache: "unknown", input: 1000 }, "chat", sampledAt);
    const usageStats = stats.state("today").period;
    expect(usageStats.total.requests).toBe(3);
    expect(usageStats.total.cacheHitRate).toBe(20);
    expect(usageStats.sources.map(({ source, total }) => [source, total.cacheHitRate])).toEqual([["chat", undefined], ["memory", 20]]);
  } finally { stats.close(); closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});
