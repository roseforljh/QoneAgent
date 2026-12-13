import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, ConfigFile, ExecutionIncidentRepo, ExecutionLessonRepo, ExecutionUsageRepo, openDb, PreferencesRepo, RunRepo } from "@qone/database";
import { ExecutionRecorder } from "../src/execution-recorder.js";
import { ExecutionStats } from "../src/execution-stats.js";

test("output speed is time-weighted per model and per conversation, ignoring untimed requests", () => {
  const dir = mkdtempSync(join(tmpdir(), "qone-execution-speed-"));
  const db = openDb(":memory:");
  const incidents = new ExecutionIncidentRepo(db);
  const runs = new RunRepo(db);
  const recorder: ExecutionRecorder = new ExecutionRecorder(incidents, runs, () => true);
  const stats = new ExecutionStats({
    usage: new ExecutionUsageRepo(db), incidents, lessons: new ExecutionLessonRepo(db), recorder,
    prefs: new PreferencesRepo(new ConfigFile(join(dir, "settings.json"))), models: () => [],
    onError: (error) => { throw error; },
  });
  try {
    const usage = { provider: "p", model: "m", cache: "unknown" as const, input: 10, cacheRead: 0, cacheWrite: 0 };
    stats.observe("s1", { ...usage, output: 100, durationMs: 1_000 });
    stats.observe("s1", { ...usage, output: 300, durationMs: 1_000 });
    stats.observe("s1", { ...usage, output: 50 }); // Untimed (older rows, non-streamed calls): no speed claim.
    stats.observe("s1", { ...usage, output: 999, durationMs: 1 }, "other"); // Side work is not the conversation's speed.
    stats.observe("s2", { ...usage, model: "fast", output: 500, durationMs: 1_000 });

    // 400 tokens over 2 s, not the mean of 100 and 300 t/s.
    expect(stats.session("s1")).toEqual({ outputTokens: 400, durationMs: 2_000 });
    expect(stats.session("missing")).toEqual({ outputTokens: 0, durationMs: 0 });

    const period = stats.state("today").period;
    const row = (model: string) => period.rows.find((item) => item.model === model)!;
    expect(row("m")).toMatchObject({ outputTokens: 1_449, timedOutputTokens: 1_399, durationMs: 2_001 });
    expect(row("m").tokensPerSecond).toBe(Math.round(1_399_000 / 2_001 * 10) / 10);
    expect(row("fast").tokensPerSecond).toBe(500);
    expect(period.total.tokensPerSecond).toBe(Math.round(1_899_000 / 3_001 * 10) / 10);
    expect(period.sources.find((item) => item.source === "chat")!.total.tokensPerSecond).toBe(300);
  } finally {
    stats.close();
    closeDb(db);
    rmSync(dir, { recursive: true, force: true });
  }
});
