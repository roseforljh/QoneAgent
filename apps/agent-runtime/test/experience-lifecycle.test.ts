import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ACTIVITY_TITLE_TOOL, type MemoryExperienceInfo as Entry } from "@qone/protocol";
import { closeDb, openDb, SettingsRepo } from "@qone/database";
import { migrateExperiences, rankExperiences, reviseExperience } from "../src/memory/experience-lifecycle";
import { ExperienceRun } from "../src/memory/experience-run";
import { experiencePath, materializeExperiences } from "../src/memory/memory-experience";
import { MemoryStore } from "../src/memory/memory-store";
import { MemoryService } from "../src/memory/memory-service";
import { memoryAddition } from "../src/memory/memory-context";

const now = Date.now();
const entry = (changes: Partial<Entry> = {}): Entry => ({
  slug: "ledger-sync", workspaceId: "a", description: "同步账单 ledger sync", skill: "verify ledger sync", lesson: "ledger sync does not support partial updates",
  evidence: ["ledger sync failed", "ledger sync --full"], sourceIds: ["1", "2"], updatedAt: now, createdAt: now, ...changes,
});
const feedback = { offered: 4, read: 3, succeeded: 3, failed: 0, lastUsedAt: now };

test("migration is idempotent, folds aliases locally and does not count the same source twice", () => {
  const first = entry({ sourceIds: ["1", "1"] });
  const second = entry({ slug: "ledger-copy", sourceIds: ["1"], evidence: ["old receipt"] });
  const migrated = migrateExperiences([first, second, entry({ workspaceId: "b" })], now);
  expect(migrated).toHaveLength(2);
  expect(migrated[0]).toMatchObject({ stage: "candidate", sourceIds: ["1"], slug: "ledger-sync" });
  expect(migrated[0]?.evidence).toContain("old receipt");
  expect(migrated[1]?.stage).toBe("active");
  expect(migrateExperiences(migrated, now)).toBe(migrated);
  const revised = reviseExperience(migrated[0]!, entry({ sourceIds: ["3"], skill: "verify ledger sync then check result" }));
  expect(rankExperiences([revised], now)[0]?.stage).toBe("active");
  expect(revised.evidence).toContain("old receipt");
});

test("independent support and useful outcomes outrank recency; repeated failures retire a revision", () => {
  const older = entry({ slug: "older", updatedAt: now - 86400000, feedback });
  const archived = entry({ feedback: { ...feedback, succeeded: 0, failed: 2 } });
  const low = entry({ slug: "doubtful", confidence: "low" });
  const batch = Array.from({ length: 12 }, (_, i) => entry({ slug: `skill-${i}` }));
  const ranked = rankExperiences([older, archived, low, ...batch], now);
  expect(ranked).toHaveLength(15);
  expect(ranked.filter(item => item.stage === "active")).toHaveLength(12);
  expect(ranked.slice(0, 3).map(item => item.stage)).toEqual(["active", "archived", "candidate"]);
  expect(rankExperiences([{ ...archived, updatedAt: now + 1 }], now + 1)[0]?.stage).toBe("active");
});

test("tool errors and phase changes retrieve only matching skills, once; parallel work does not count as adoption", () => {
  const skill = entry({ stage: "active" });
  const run = new ExperienceRun([skill], os.tmpdir(), 1);
  expect(run.select("天气如何").size).toBe(0);
  expect(run.select("检查同步账单")).toContain(skill.slug);
  run.prepare("1", "powershell", { command: "build" });
  expect(run.finish("1", true, [{ text: "error: ledger sync failed" }])).toContain("ledger-sync");
  run.prepare("2", "read", { path: run.refs[skill.slug]!.skill });
  run.prepare("parallel", "powershell", { command: "ledger sync" });
  run.finish("2", false, []);
  expect(run.finish("parallel", false, [])).toBeUndefined();
  run.prepare("phase", ACTIVITY_TITLE_TOOL, { title: "同步账单" });
  expect(run.finish("phase", false, [])).toBeUndefined();
  run.prepare("other", "powershell", { command: "git status" });
  run.finish("other", true, []);
  run.prepare("3", "powershell", { command: "ledger sync --full" });
  run.finish("3", true, []);
  expect(run.apply([skill])[0]?.feedback).toMatchObject({ offered: 1, read: 1, succeeded: 0, failed: 1 });
  expect(run.apply([entry({ updatedAt: now + 1 })])[0]?.feedback).toBeUndefined();
  const phase = new ExperienceRun([skill], os.tmpdir(), 1);
  phase.prepare("4", ACTIVITY_TITLE_TOOL, { title: "同步账单" });
  expect(phase.finish("4", false, [])).toContain("ledger-sync");
});

test("a body-only update is delivered again; unrelated queries do not retire a live skill", () => {
  const old = new ExperienceRun([entry()], os.tmpdir(), 1);
  const delivery = { retained: [{ qoneMemoryExperiences: old.refs }], rules: [] };
  expect(memoryAddition(delivery, [], "a", undefined, old.refs, new Set())).toBeUndefined();
  const updated = new ExperienceRun([entry({ updatedAt: now + 1 })], os.tmpdir(), 1);
  expect(memoryAddition(delivery, [], "a", undefined, updated.refs, updated.select("ledger sync"))?.experiences).toEqual(updated.refs);
});

test("deleting a skill during a run revokes feedback and removes only its projection", () => {
  const root = mkdtempSync(path.join(os.tmpdir(), "qone-skill-delete-"));
  const db = openDb(":memory:");
  const store = new MemoryStore(new SettingsRepo(db));
  const service = new MemoryService({ store, source: { candidates: () => [], transcript: () => [] }, workspaceOf: () => "a",
    experience: { root, trajectory: () => [] }, searchConversations: () => [], onChange() {}, onError(error) { throw error; },
    complete: () => { throw new Error("unexpected model call"); } });
  try {
    const skill = entry({ stage: "active" });
    store.setEnabled(true); store.setExperiences([skill]); materializeExperiences(root, [skill]);
    const file = experiencePath(root, skill);
    const other = path.join(path.dirname(file), "notes.txt");
    writeFileSync(other, "preserve");
    service.context("s", "ledger sync");
    service.addition("s", "r", { retained: [], rules: [] });
    expect(service.experienceRun("r")).toBeDefined();
    service.deleteExperience("a", skill.slug);
    expect(service.experienceRun("r")).toBeUndefined();
    service.finishExperienceRun("r");
    expect(store.experiences()).toHaveLength(0);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(other)).toBe(true);
  } finally { service.close(); closeDb(db); rmSync(root, { recursive: true, force: true }); }
});
