import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import type { SettingsRepo } from "@qone/database";
import type { SubagentRunInfo } from "@qone/protocol";
import { contextBlockPatterns, contextDedupeExtension, dedupeContextText } from "../src/context-dedupe";
import { mcpOutputLimitExtension } from "../src/mcp-output-limit";
import { MemoryConsolidator } from "../src/memory/memory-consolidator";
import { MemoryStore } from "../src/memory/memory-store";
import { MEMORY_GUIDANCE } from "../src/memory/memory-service";
import { subagentResultForModel } from "../src/subagent-result";
import { WebAccessMemory } from "../src/web-access-memory";
import { createResourceLoader, qoneConfigurationGuide } from "../src/skills";

test("subagents list one ECC index skill that names every reference skill and its file", async () => {
  const original = process.env.QONE_DATA_DIR;
  const root = mkdtempSync(path.join(tmpdir(), "qone-ecc-index-"));
  process.env.QONE_DATA_DIR = root;
  try {
    const { loader } = await createResourceLoader(root, undefined, false, true);
    const ecc = loader.getSkills().skills.filter((skill) => skill.filePath.includes("ecc-reference"));
    expect(ecc.map((skill) => skill.name)).toEqual(["ecc-reference-index"]);
    expect(ecc[0]!.description.length).toBeLessThanOrEqual(1024);
    expect(ecc[0]!.description).toContain("django-patterns");
    const index = readFileSync(ecc[0]!.filePath, "utf8");
    const listed = path.join(path.dirname(path.dirname(ecc[0]!.filePath)), "skills", "django-patterns", "SKILL.md");
    expect(index).toContain(listed);
    expect(existsSync(listed)).toBe(true);
    const guide = qoneConfigurationGuide();
    const file = /Read (.+qone-configuration\.md) first/.exec(guide)![1]!;
    expect(readFileSync(file, "utf8")).toContain("mcpServers");
  } finally {
    if (original === undefined) delete process.env.QONE_DATA_DIR; else process.env.QONE_DATA_DIR = original;
    rmSync(root, { recursive: true, force: true });
  }
});

const CAPS = `<qone-model-capabilities input="text,image" output="text" />`;
const WEB = `<qone-web-access-memory><host name="a.example.com" preferred-route="opencli"></host></qone-web-access-memory>`;
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] });

test("unchanged runtime context blocks are dropped; changed blocks are kept whole", () => {
  const patterns = contextBlockPatterns([MEMORY_GUIDANCE]);
  const prompt = [WEB, CAPS, "继续", MEMORY_GUIDANCE].join("\n");
  const retained = [user(prompt)];
  expect(dedupeContextText(prompt, [], patterns)).toBe(prompt);
  expect(dedupeContextText(prompt, retained, patterns)).toBe("继续");
  const switched = CAPS.replace("text,image", "text");
  expect(dedupeContextText([switched, "下一步"].join("\n"), retained, patterns)).toBe([switched, "下一步"].join("\n"));
  // Only the newest retained copy counts: switching back to the first model re-sends its tag.
  expect(dedupeContextText([CAPS, "再换回"].join("\n"), [...retained, user(`${switched}\n下一步`)], patterns)).toBe([CAPS, "再换回"].join("\n"));
});

test("the dedupe extension compares only with earlier retained messages, not the message itself", () => {
  let handler: ((event: { message: unknown }) => { message: { content: { text: string }[] } } | undefined) | undefined;
  const pi = { on: (_event: string, fn: typeof handler) => { handler = fn; } };
  const current = user(`${CAPS}\n第二轮`);
  let retained: unknown[] = [current];
  contextDedupeExtension(() => retained)(pi as never);
  expect(handler!({ message: current })).toBeUndefined();
  retained = [user(`${CAPS}\n第一轮`), current];
  expect(handler!({ message: current })!.message.content[0]!.text).toBe("第二轮");
  // An earlier handler may pass a replacement object; the state's last entry is still this message.
  expect(handler!({ message: { ...current } })!.message.content[0]!.text).toBe("第二轮");
});

test("web access memory repeats default-route hosts only when the task names them", () => {
  const memory = new WebAccessMemory({ get: () => undefined, set: () => {} });
  memory.recordToolResult("s", "mcp:exa:web_fetch_exa", { url: "https://ok.example.com/a" }, { content: [{ type: "text", text: "page" }] });
  memory.recordToolResult("s", "qone_opencli_run", { site: "x", args: ["get", "https://blocked.example.com"] }, { isError: true, content: [{ type: "text", text: "HTTP 403" }] });
  const unrelated = memory.context("s", "总结一下");
  expect(unrelated).toContain("blocked.example.com");
  expect(unrelated).not.toContain("ok.example.com");
  expect(memory.context("s", "再读 https://ok.example.com/a")).toContain("ok.example.com");
});

test("summaries update every turn while overview rebuilds are batched per interval", async () => {
  const values = new Map<string, unknown>();
  const store = new MemoryStore({ get: (key: string) => structuredClone(values.get(key)), set: (key: string, value: unknown) => values.set(key, value),
    transaction: <T>(write: () => T) => write() } as unknown as SettingsRepo);
  store.setEnabled(true);
  let now = 100 * 24 * 60 * 60_000;
  let updatedAt = now - 1;
  const consolidator = new MemoryConsolidator(store, {
    candidates: () => [{ id: "a", title: "A", updatedAt }],
    transcript: () => [{ role: "user", content: `hi ${updatedAt}` }, { role: "assistant", content: "hello" }],
  }, () => now, undefined, 60_000);
  const calls: string[] = [];
  const complete = async (system: string) => {
    const overview = system.includes("Consolidate");
    calls.push(overview ? "overview" : "summary");
    return { text: overview ? JSON.stringify({ overview: "## User profile\nNone\n## User preferences\nNone\n## General tips\nNone\n## What's in memory\nNone", preferences: [] })
      : JSON.stringify({ title: "A", summary: `said hi ${updatedAt}` }), tokens: 1 };
  };
  expect((await consolidator.runOnce(complete, store.settings().version)).retryAt).toBeUndefined();
  expect(calls).toEqual(["summary", "overview"]);
  const first = now;
  now += 1_000; updatedAt = now - 1;
  const deferred = await consolidator.runOnce(complete, store.settings().version);
  expect(calls).toEqual(["summary", "overview", "summary"]);
  expect(deferred.retryAt).toBe(first + 60_000);
  now = first + 60_000;
  await consolidator.runOnce(complete, store.settings().version);
  expect(calls).toEqual(["summary", "overview", "summary", "overview"]);
  // A restarted process keeps the saved rebuild time instead of rebuilding at launch.
  const restarted = new MemoryConsolidator(store, {
    candidates: () => [{ id: "a", title: "A", updatedAt }],
    transcript: () => [{ role: "user", content: `hi ${updatedAt}` }, { role: "assistant", content: "hello" }],
  }, () => now, undefined, 60_000);
  now += 1_000; updatedAt = now - 1;
  expect((await restarted.runOnce(complete, store.settings().version)).retryAt).toBe(first + 120_000);
  expect(calls).toEqual(["summary", "overview", "summary", "overview", "summary"]);
});

test("oversized top-level MCP results are capped with the full text saved; script calls stay whole", () => {
  const directory = mkdtempSync(path.join(tmpdir(), "qone-mcp-output-"));
  try {
    let handler: ((event: Record<string, unknown>) => { content: { type: string; text: string }[] } | undefined) | undefined;
    mcpOutputLimitExtension(1_000, directory)({ on: (_event: string, fn: typeof handler) => { handler = fn; } } as never);
    const big = "x".repeat(5_000);
    const event = (extra: Record<string, unknown>) => ({ toolName: "mcp_fc_firecrawl_scrape", toolCallId: "call-1", content: [{ type: "text", text: big }], ...extra });
    expect(handler!(event({ parentToolCallId: "outer" }))).toBeUndefined();
    expect(handler!({ ...event({}), toolName: "read" })).toBeUndefined();
    const result = handler!(event({}))!;
    const file = path.join(directory, "call-1.txt");
    expect(result.content[0]!.text.length).toBeLessThan(1_300);
    expect(result.content[0]!.text).toContain(file);
    expect(existsSync(file) && readFileSync(file, "utf8")).toBe(big);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a running child's streaming text is sent to the parent once", () => {
  const info = { id: "r", title: "T", status: "running", streaming: "partial answer", parts: [], children: [] } as unknown as SubagentRunInfo;
  const result = subagentResultForModel(info);
  const text = (result.content[0] as { text: string }).text;
  expect(text.split("partial answer")).toHaveLength(2);
  expect(result.details.streaming).toBe("partial answer");
});
