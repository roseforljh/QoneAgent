import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { closeDb, ConfigFile, ExecutionIncidentRepo, ExecutionLessonRepo, ExecutionUsageRepo, openDb, PreferencesRepo } from "@qone/database";
import { ExecutionStats } from "../src/execution-stats";
import { LearnedFixes, learn } from "../src/learned-fixes";

const result = (command: string, text: string, isError: boolean) =>
  ({ toolName: "powershell", toolCallId: crypto.randomUUID(), input: { command }, isError, content: [{ type: "text", text }] }) as never;

test("only the part the error quoted and the next success changed is learned", () => {
  const brace = "rg -n 'a|b' src/{one,two}.ts; rg -n x lib | rg -v 'c|d'";
  const error = "ParserError: Line | 1 | rg -n 'a|b' src/{one,two ~ Missing argument in parameter list.";
  expect(learn(brace, error, "rg -n 'a|b' src -g '*.ts'; rg -n x lib -g '!*.test.*'"))
    .toEqual([{ from: "src/{one,two}.ts", to: "src -g '*.ts'" }]);
  // Same structure with other names is not a correction; nor is an unrelated command.
  expect(learn("rg x src/a.ts", "rg: src/a.ts: not found", "rg x src/b.ts")).toEqual([]);
  expect(learn("rg x src/test*", "rg: src/test*: IO error", "Get-ChildItem -Recurse docs | Measure-Object")).toEqual([]);
  // The error never mentioned the changed text.
  expect(learn("rg x src/test*", "exit 1", "rg x src/test")).toEqual([]);
  // Neighbouring rewrites in the same retry are dropped; only the quoted token is kept.
  expect(learn("rg -n 'old|x' app/data/{sync,agent} -C2 ; git status", "ParserError: 'old|x' app/data/{sync,agent} ~",
    "rg -n 'new|y' app/data -g '*.kt' ; git status")).toEqual([{ from: "app/data/{sync,agent}", to: "app/data -g '*.kt'" }]);
});

test("a fix learned in one session warns another model only on the same structural failure", () => {
  const dir = mkdtempSync(join(tmpdir(), "qone-learned-"));
  const file = join(dir, "history.db");
  const prefs = new PreferencesRepo(new ConfigFile(join(dir, "prefs.json")));
  let now = 1000;
  const open = () => {
    const db = openDb(file);
    const stats = new ExecutionStats({ prefs, usage: new ExecutionUsageRepo(db), incidents: new ExecutionIncidentRepo(db),
      lessons: new ExecutionLessonRepo(db), recorder: { toolFailed() {}, runFailed() {} }, models: () => [],
      onError: (error) => { throw error; } }, () => now++);
    return { db, stats };
  };
  let { db, stats } = open();
  try {
    stats.setMemoryAccess(true);
    now = Date.now() + 10_000;
    const correct = (name: string, model: string) => {
      const run = new LearnedFixes();
      expect(run.failed(result(`rg -n 'x' ${name}* -g '*.ts'`, `rg: ${name}*: IO error for operation on ${name}*: (os error 123)`, true), stats)).toBeUndefined();
      run.succeeded(result(`rg -n 'x' ${name} -g '*.ts'`, `${name}/a.ts:1:x`, false), dir, "p", model, stats);
    };
    correct("apps/test", "model-a");
    // One success is not yet evidence of a rule; a second independent correction is.
    expect(stats.fixes("powershell")).toEqual([]);
    correct("apps/test", "model-b");
    stats.close(); closeDb(db);
    ({ db, stats } = open());
    const next = new LearnedFixes();
    const tip = next.failed(result("rg -n 'y' lib/spec* -g '*.js'", "rg: lib/spec*: IO error for operation on lib/spec*: (os error 123)", true), stats);
    expect(tip).toContain("`apps/test*` with `apps/test`");
    // Once per run, and not when the error is about something else.
    expect(next.failed(result("rg -n 'y' lib/spec*", "rg: lib/spec*: IO error", true), stats)).toBeUndefined();
    expect(new LearnedFixes().failed(result("rg -n 'y' lib/spec*", "Access denied", true), stats)).toBeUndefined();
    expect(new LearnedFixes().failed(result("rg -n '*' lib", "rg: '*': regex parse error", true), stats)).toBeUndefined();
    stats.setMemoryAccess(false);
    expect(new LearnedFixes().failed(result("rg y lib/spec*", "rg: lib/spec*: IO error", true), stats)).toBeUndefined();
    expect(JSON.stringify(db.$client.prepare("SELECT * FROM execution_lessons").all())).not.toContain("'x'");
  } finally { stats.close(); closeDb(db); rmSync(dir, { recursive: true, force: true }); }
});
