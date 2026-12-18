import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { subagentContextHandoff } from "../src/subagents";
import { anonymize, createSelectTool, parseChoice, selectResult, SELECT_TOOL } from "../src/subagent-select";
import { applyToolExposure } from "../src/tool-exposure";

const temp = mkdtempSync(path.join(os.tmpdir(), "qone-handoff-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));
const signal = new AbortController().signal;

describe("subagent context handoff", () => {
  test("short parent context is inlined byte-for-byte and writes nothing", () => {
    const file = path.join(temp, "short.md");
    const context = "user: fix the build\n\nassistant: on it";
    expect(subagentContextHandoff(context, file, 100)).toBe(context);
    expect(existsSync(file)).toBe(false);
  });

  test("long context keeps the newest whole messages inline and the complete text on disk", () => {
    const file = path.join(temp, "s", "run.md");
    const messages = Array.from({ length: 6 }, (_, index) => `${index % 2 ? "assistant" : "user"}: message ${index} ${"x".repeat(40)}`);
    const handoff = subagentContextHandoff(messages.join("\n\n"), file, 120);
    expect(readFileSync(file, "utf8")).toBe(`${messages.join("\n\n")}\n`);
    expect(handoff).toContain(file.replaceAll("\\", "/"));
    expect(handoff).toContain("6 messages");
    expect(handoff).toContain("message 5");
    expect(handoff).not.toContain("message 0");
    expect(handoff.endsWith(messages.at(-1)!)).toBe(true);
  });

  test("a single newest message longer than the limit keeps its end", () => {
    const handoff = subagentContextHandoff(`user: start ${"a".repeat(300)} END`, path.join(temp, "one.md"), 50);
    expect(handoff).toContain("END");
    expect(handoff).not.toContain("start");
  });
});

describe("anonymous best-of-N selection", () => {
  test("ids are a deterministic shuffle independent of input order", () => {
    const a = anonymize(["run-1", "run-2", "baseline"], "task");
    expect(anonymize(["baseline", "run-2", "run-1"], "task")).toEqual(a);
    expect(Object.keys(a)).toEqual(["A", "B", "C"]);
    expect(new Set(Object.values(a))).toEqual(new Set(["run-1", "run-2", "baseline"]));
  });

  test("the last choice block decides, and must name a candidate", () => {
    expect(parseChoice("<why>B is complete</why>\n```choice\nB\n```", ["A", "B"])).toEqual({ id: "B", why: "B is complete" });
    expect(() => parseChoice("```choice\nZ\n```", ["A", "B"])).toThrow("not one of");
    expect(() => parseChoice("I pick A", ["A", "B"])).toThrow("no ```choice");
  });

  test("the choice maps back to its run; candidates are shown without their origin", async () => {
    let seen = "";
    const result = await selectResult({
      task: "summarize", signal,
      candidates: [{ label: "run-1", text: "first answer" }, { label: "baseline", text: "my draft" }],
      complete: async (_system, user) => {
        seen = user;
        const id = /# CANDIDATE (\w)\n\nfirst answer/.exec(user)![1];
        return { text: `<why>complete</why>\n\`\`\`choice\n${id}\n\`\`\`` };
      },
    });
    expect(result).toMatchObject({ ok: true, chosen: "run-1", why: "complete" });
    expect(seen).not.toContain("run-1");
    expect(seen).not.toContain("baseline");
  });

  test("a failed selector falls back to the baseline, or reports the error without one", async () => {
    const complete = async () => ({ text: "no decision" });
    expect(await selectResult({ task: "t", signal, complete, candidates: [{ label: "run-1", text: "a" }, { label: "baseline", text: "b" }] }))
      .toMatchObject({ ok: true, chosen: "baseline", fellBack: true });
    expect(await selectResult({ task: "t", signal, complete, candidates: [{ label: "run-1", text: "a" }, { label: "run-2", text: "b" }] }))
      .toMatchObject({ ok: false });
    expect(await selectResult({ task: "t", signal, complete, candidates: [{ label: "run-1", text: "a" }] })).toMatchObject({ ok: false });
  });

  test("the tool refuses unfinished children and stays deferred so the declared tool list is unchanged", async () => {
    const infos: Record<string, { status: string; content: string }> = { a: { status: "completed", content: "A" }, b: { status: "running", content: "" } };
    const tool = createSelectTool({ query: (id) => infos[id] as never, check: () => {}, complete: async () => ({ text: "```choice\nA\n```" }) });
    await expect(tool.execute("t", { task: "x", runIds: ["a", "b"] }, signal, undefined, undefined as never)).rejects.toThrow("wait for it to complete");
    const [exposed] = applyToolExposure([tool as ToolDefinition]).tools as (ToolDefinition & { exposure?: string; namespace?: { name: string } })[];
    expect(exposed).toMatchObject({ name: SELECT_TOOL, exposure: "deferred", namespace: { name: "subagent_select" } });
  });
});
