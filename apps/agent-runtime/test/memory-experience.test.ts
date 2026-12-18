import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SettingsRepo } from "@qone/database";
import { MemoryStore } from "../src/memory/memory-store";
import { MemoryConsolidator } from "../src/memory/memory-consolidator";
import { MemoryService } from "../src/memory/memory-service";
import { memoryAddition } from "../src/memory/memory-context";
import { contrastPairs, experiencePath, parseExperience, type TrajectoryCall } from "../src/memory/memory-experience";

const temp = mkdtempSync(path.join(os.tmpdir(), "qone-experience-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

function repo() {
  const values = new Map<string, unknown>();
  return { get: (key: string) => structuredClone(values.get(key)), set: (key: string, value: unknown) => values.set(key, value),
    transaction: <T>(write: () => T) => write() } as unknown as SettingsRepo;
}

const NOW = 100 * 24 * 60 * 60_000;
const result = (text: string, exitCode?: number) => JSON.stringify({ content: [{ type: "text", text }], ...(exitCode !== undefined && { structuredContent: { exit_code: exitCode } }) });
const call = (tool: string, status: string, command: string, output = "ok", exitCode?: number): TrajectoryCall =>
  ({ tool, status, args: JSON.stringify({ command }), result: result(output, exitCode) });

const trajectory: TrajectoryCall[] = [
  call("powershell", "failed", "systemctl restart shop", "Failed to restart shop.service: Unit shop.service not found.", 5),
  call("grep", "failed", "a(b", "regex parse error: unclosed group"),
  call("grep", "success", "a\\(b"),
  call("powershell", "success", "systemctl restart shop-web"),
  call("powershell", "failed", "ls /opt/shop/conf", "ls: cannot access '/opt/shop/conf': No such file or directory", 2),
  call("powershell", "failed", "ls /opt/shop/conf", "ls: cannot access '/opt/shop/conf': No such file or directory", 2),
  call("powershell", "success", "ls /etc/shop"),
  call("read", "failed", "x", "permission denied"),
  call("read", "success", "y"),
];

const reply = (overrides: Record<string, unknown> = {}) => JSON.stringify({
  action: "add", slug: "shop-service-ops", description: "When restarting or configuring the shop service in this workspace",
  skill: "In this workspace the systemd unit is `shop-web`, not `shop`: run `systemctl restart shop-web`. Configuration lives in /etc/shop, not /opt/shop/conf.",
  lesson: "The unit and config paths differ from the product name.",
  evidence: ["Unit shop.service not found", "systemctl restart shop-web"], confidence: "high", ...overrides,
});

describe("procedure learning from execution contrasts", () => {
  test("only procedural failures followed by a changed successful attempt count as contrasts", () => {
    const pairs = contrastPairs(trajectory);
    // grep regex (call mechanics) and read permission (not a mistake) are excluded; the same ls correction counts only once.
    expect(pairs.map((pair) => [pair.tool, pair.reason, pair.succeeded])).toEqual([
      ["powershell", "nonzero-exit", "command: systemctl restart shop-web"],
      ["powershell", "missing-path", "command: ls /etc/shop"],
    ]);
    expect(pairs[0]!.error).toContain("Unit shop.service not found");
    // A retry with the same input is not a contrast.
    expect(contrastPairs([call("bash", "failed", "make", "boom", 2), call("bash", "success", "make")])).toEqual([]);
    // Remote results are JSON text: the error is quoted decoded, so a model can cite it verbatim.
    const remote = JSON.stringify({ exit_code: 1, stdout: "", stderr: 'ERROR:  column "country" does not exist\nLINE 1: SELECT country' });
    const [pair] = contrastPairs([
      { tool: "server_exec", status: "failed", args: '{"command":"psql -c \\"SELECT country\\""}', result: JSON.stringify({ content: [{ type: "text", text: remote }] }) },
      { tool: "server_exec", status: "success", args: '{"command":"psql -c \\"SELECT p.country\\""}', result: result("ok") },
    ]);
    expect(pair!.error).toBe('ERROR:  column "country" does not exist\nLINE 1: SELECT country');
  });

  test("replies are validated as a whole: grounding, slugs and skill structure", () => {
    const material = "[ERROR]\nUnit shop.service not found\n[ACTION succeeded]\ncommand: systemctl restart shop-web";
    expect(parseExperience('{"action":"keep","reason":"ordinary"}', material, [])).toEqual({ action: "keep" });
    expect(parseExperience(reply(), material, [])).toMatchObject({ action: "add", slug: "shop-service-ops", confidence: "high" });
    const message = (() => { try { parseExperience(reply({ evidence: ["restart worked fine"], skill: `${"x".repeat(90)} run scripts/fix.py` }), material, ["shop-service-ops"]); } catch (error) { return (error as Error).message; } })();
    expect(message).toContain("already exists");
    expect(message).toContain("not copied verbatim");
    expect(message).toContain("does not ship that file");
    expect(() => parseExperience(reply({ action: "refine" }), material, [])).toThrow("no existing entry");
    expect(() => parseExperience("not json", material, [])).toThrow("not one JSON object");
  });

  test("a first conversation creates a candidate; independent verification promotes it", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const root = path.join(temp, "learn");
    const sessions = [{ id: "s1", title: "Shop", updatedAt: NOW - 1, workspaceId: "w1" }, { id: "s2", title: "Chat", updatedAt: NOW - 1, workspaceId: "w1" }];
    const calls: string[] = [];
    const replies = ["not json", reply()];
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => sessions,
      transcript: () => [{ role: "user", content: "restart the shop service" }, { role: "assistant", content: "done" }],
    }, () => NOW, undefined, 0, { root, trajectory: (id) => id === "s1" ? trajectory : [call("bash", "success", "ls")] });
    const complete = async (system: string, user: string) => {
      if (system.includes("CONTRAST")) { calls.push(user.includes("REJECTED") ? "experience-retry" : "experience"); return { text: replies.shift()!, tokens: 1 }; }
      if (system.includes("Consolidate")) { calls.push("overview"); return { text: JSON.stringify({ overview: "## What's in memory\n- x", preferences: [] }), tokens: 1 }; }
      calls.push("summary");
      return { text: JSON.stringify({ title: "Shop", summary: "Restarted the shop service." }), tokens: 1 };
    };
    await consolidator.runOnce(complete, store.settings().version);
    // s2 has no contrast, so it costs only its summary; s1's invalid first reply gets exactly one retry.
    expect(calls).toEqual(["summary", "experience", "experience-retry", "summary", "overview"]);
    const [entry] = store.experiences();
    expect(entry).toMatchObject({ slug: "shop-service-ops", workspaceId: "w1", sourceIds: ["s1"] });
    const file = experiencePath(root, entry!);
    expect(entry?.stage).toBe("candidate");
    expect(existsSync(file)).toBe(false);
    expect(store.experienceCursor()).toEqual({ s1: { legacy: 0, reviewed: 2 }, s2: { legacy: 0, reviewed: 0 } });

    sessions[0]!.updatedAt = NOW - 0.5;
    calls.length = 0;
    await consolidator.runOnce(complete, store.settings().version);
    expect(calls).not.toContain("experience");

    const second = new MemoryConsolidator(store, { candidates: () => sessions,
      transcript: () => [{ role: "user", content: "restart shop" }, { role: "assistant", content: "done" }],
    }, () => NOW, undefined, 0, { root, trajectory: () => trajectory });
    sessions.push({ id: "s3", title: "Shop", updatedAt: NOW, workspaceId: "w1" });
    replies.push(reply({ action: "refine" }));
    await second.runOnce(complete, store.settings().version);
    expect(store.experiences()).toMatchObject([{ stage: "active", sourceIds: ["s1", "s3"] }]);
    expect(readFileSync(file, "utf8")).toContain("name: shop-service-ops");
    store.forgetSummary("s3");
    await second.runOnce(complete, store.settings().version);
    expect(store.experiences()[0]?.stage).toBe("candidate");
    expect(existsSync(file)).toBe(false);
    // Removing the last source also removes the candidate.
    store.forgetSummary("s1");
    await consolidator.runOnce(complete, store.settings().version);
    expect(store.experiences()).toEqual([]);
    expect(existsSync(file)).toBe(false);
  });

  test("conversations summarized before learning existed are backfilled once, oldest first, without re-summarizing", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    // Already summarized and unchanged since: phase 1 has nothing to do for either.
    const sessions = [
      { id: "new", title: "New", updatedAt: NOW - 10, workspaceId: "w1" },
      { id: "old", title: "Old", updatedAt: NOW - 20, workspaceId: "w1" },
      { id: "plain", title: "Plain", updatedAt: NOW - 30, workspaceId: "w1" },
    ];
    store.putSummaries(Object.fromEntries(sessions.map((item) => [item.id, { id: item.id, title: item.title, content: `${item.title} work.`, sourceUpdatedAt: item.updatedAt, generatedAt: NOW - 5 }])));
    const reflected: string[] = [];
    const consolidator = new MemoryConsolidator(store, {
      candidates: () => sessions,
      transcript: () => [{ role: "user", content: "restart the shop service" }],
    }, () => NOW, undefined, 0, { root: path.join(temp, "backfill"), trajectory: (id) => id === "plain" ? [] : trajectory });
    const complete = async (system: string, user: string) => {
      if (system.includes("CONTRAST")) {
        reflected.push(/Conversation: conv:(\w+)/.exec(user)![1]!);
        return { text: reflected.length === 1 ? reply() : '{"action":"keep"}', tokens: 1 };
      }
      if (system.includes("Consolidate")) return { text: JSON.stringify({ overview: "## What's in memory\n- x", preferences: [] }), tokens: 1 };
      throw new Error("an unchanged conversation must not be summarized again");
    };
    await consolidator.runOnce(complete, store.settings().version);
    expect(reflected).toEqual(["old", "new"]);
    expect(store.experiences().map((entry) => entry.sourceIds)).toEqual([["old"]]);
    expect(store.experienceCursor()).toEqual({ plain: { legacy: 0, reviewed: 0 }, old: { legacy: 0, reviewed: 2 }, new: { legacy: 0, reviewed: 2 } });
    await consolidator.runOnce(complete, store.settings().version);
    expect(reflected).toHaveLength(2);
  });

  test("deleting a learned skill removes its file and stops an in-flight reflection from writing it back", async () => {
    const store = new MemoryStore(repo());
    store.setEnabled(true);
    const root = path.join(temp, "delete");
    const sessions = [{ id: "s1", title: "Shop", updatedAt: NOW - 1, workspaceId: "w1" }];
    store.putSummaries({ s1: { id: "s1", title: "Shop", content: "Shop work.", sourceUpdatedAt: NOW - 1, generatedAt: NOW - 1 } });
    const service = new MemoryService({
      store, now: () => NOW, source: { candidates: () => sessions, transcript: () => [] },
      searchConversations: () => [], onChange: () => {}, onError: (error) => { throw error; },
      complete: () => async (system) => ({ text: system.includes("Consolidate") ? JSON.stringify({ overview: "## What's in memory\n- x", preferences: [] }) : reply(), tokens: 1 }),
      experience: { root, trajectory: () => trajectory },
    });
    await service.refresh();
    const [entry] = store.experiences();
    const file = experiencePath(root, entry!);
    expect(existsSync(file)).toBe(false);
    expect(service.state().experiences).toMatchObject([{ stage: "candidate" }]);

    service.deleteExperience("w1", "shop-service-ops");
    expect(store.experiences()).toEqual([]);
    expect(existsSync(file)).toBe(false);
    expect(() => service.deleteExperience("w1", "shop-service-ops")).toThrow();

    // A reflection that started before the deletion holds the old version and must not write.
    const stale = store.settings().version - 1;
    const consolidator = new MemoryConsolidator(store, { candidates: () => sessions, transcript: () => [] }, () => NOW, undefined, 0, { root, trajectory: () => trajectory });
    store.setExperienceCursor({});
    await consolidator.runOnce(async () => ({ text: reply(), tokens: 1 }), stale);
    expect(store.experiences()).toEqual([]);
    service.close();
  });

  test("learned skills reach the model once, in the user message, and retire with null", () => {
    const refs = { "shop-service-ops": { when: "When restarting the shop service", skill: "C:/q/shop/SKILL.md" } };
    const first = memoryAddition({ retained: [], rules: [] }, [], "w1", undefined, refs)!;
    expect(first.text).toContain('experience: {"shop-service-ops"');
    expect(first.text).toContain("read that SKILL.md before acting");
    const retained = [{ role: "user", qoneMemoryExperiences: first.experiences }];
    expect(memoryAddition({ retained, rules: [] }, [], "w1", undefined, refs)).toBeUndefined();
    expect(memoryAddition({ retained, rules: [] }, [], "w1", undefined, {})!.experiences).toEqual({ "shop-service-ops": null });
  });
});
