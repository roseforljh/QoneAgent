import os from "node:os";
import { afterEach, expect, test } from "bun:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AntigravityAcpRuntime } from "../src/antigravity/acp-runtime.js";
import { buildBridgeDisplayNameMap, computeBridgeToolsSignature, QoneAcpMcpBridge } from "../src/antigravity/mcp-bridge.js";
import { formatDeferredToolCatalog } from "../src/antigravity/deferred-tools.js";
import { applyToolExposure } from "../src/tool-exposure.js";
import { supportsMemorySummary } from "@qone/protocol";
import { ExperienceRun } from "../src/memory/experience-run.js";
import { memoryStore, mockAgy as createMockAgy, promptText } from "./antigravity-mock.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const mockAgy = async () => { const mock = await createMockAgy(); cleanups.push(mock.cleanup); return mock; };

const tool = (name: string, description: string, extra: Record<string, unknown> = {}, run?: (args: unknown) => string) => ({
  name, label: name, description,
  parameters: Type.Object({ city: Type.Optional(Type.String({ description: "City name" })) }),
  execute: async (_id: string, args: unknown) => ({ content: [{ type: "text", text: run ? run(args) : name }], details: undefined }),
  ...extra,
}) as unknown as ToolDefinition;

const mcpTool = (server: string, name: string, description: string, run?: (args: unknown) => string) =>
  tool(`mcp_${server}_${name}`, description, { qoneToolName: `mcp:${server}:${name}`, qoneMcpServerName: server }, run);

async function rpc(spec: { url?: string; headers?: Array<{ name: string; value: string }> }, method: string, params: unknown) {
  const response = await fetch(spec.url!, {
    method: "POST",
    headers: { "content-type": "application/json", ...Object.fromEntries((spec.headers ?? []).map((h) => [h.name, h.value])) },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return (await response.json()) as { result?: { tools?: Array<{ name: string }>; content?: Array<{ text: string }>; isError?: boolean } };
}

test("the bridge lists declared tools plus tool_search/call_tool and serves deferred tools on demand", async () => {
  const contexts: string[] = [];
  const weather = mcpTool("weather", "city_forecast", "Get the weather forecast for a city.", (args) => `forecast:${JSON.stringify(args)}`);
  const { tools } = applyToolExposure([
    tool("server_exec", "Run a command on an SSH server."),
    weather,
    mcpTool("notes", "list_pages", "List pages in the notes workspace."),
    mcpTool("claude-dc4", "firecrawl_map", "Map site URLs.", (args) => `map:${JSON.stringify(args)}`),
  ]);
  const bridge = new QoneAcpMcpBridge();
  try {
    const spec = await bridge.registerSession("s", tools, (name) => { contexts.push(name); return { toolCallId: `call-${name}` }; });
    const listed = (await rpc(spec, "tools/list", {})).result?.tools?.map((item) => item.name);
    expect(listed).toEqual(["server_exec", "tool_search", "call_tool"]);

    const found = (await rpc(spec, "tools/call", { name: "tool_search", arguments: { query: "weather forecast city", limit: 1 } })).result?.content?.[0]?.text ?? "";
    expect(found).toContain("## mcp_weather_city_forecast");
    expect(found).toContain("\"city\"");
    expect(found).not.toContain("list_pages");

    const browsed = (await rpc(spec, "tools/call", { name: "tool_search", arguments: { namespace: "weather" } })).result?.content?.[0]?.text ?? "";
    expect(browsed).toContain("Namespace mcp_weather (1 tool)");
    expect(browsed).toContain("- mcp_weather_city_forecast:");
    expect(browsed).not.toContain("list_pages");

    const called = await rpc(spec, "tools/call", { name: "call_tool", arguments: { name: "mcp_weather_city_forecast", arguments: { city: "Paris" } } });
    expect(called.result?.content?.[0]?.text).toBe("forecast:{\"city\":\"Paris\"}");
    expect(contexts).toEqual(["mcp_weather_city_forecast"]);

    const unknown = await rpc(spec, "tools/call", { name: "call_tool", arguments: { name: "nope" } });
    expect(unknown.result?.isError).toBe(true);

    // 模型按命名空间名拼出下划线写法，并经 agy call_mcp_tool 直接点名延迟工具。
    const direct = await rpc(spec, "tools/call", { name: "mcp_claude_dc4_firecrawl_map", arguments: { city: "x" } });
    expect(direct.result?.content?.[0]?.text).toBe("map:{\"city\":\"x\"}");
    const viaCall = await rpc(spec, "tools/call", { name: "call_tool", arguments: { name: "mcp_claude_dc4_firecrawl_map", arguments: { city: "y" } } });
    expect(viaCall.result?.content?.[0]?.text).toBe("map:{\"city\":\"y\"}");
    expect(contexts.slice(-2)).toEqual(["mcp_claude-dc4_firecrawl_map", "mcp_claude-dc4_firecrawl_map"]);
    expect(buildBridgeDisplayNameMap(tools).get("mcp_claude_dc4_firecrawl_map")).toBe("mcp:claude-dc4:firecrawl_map");
  } finally { await bridge.close(); }
});

test("bridge appends one relevant skill on failure and tracks subsequent reads without replacing tool output", async () => {
  const item = { slug: "invoice-sync", workspaceId: "w", skill: "verify invoice sync", description: "invoice sync",
    lesson: "verify invoice sync", sourceIds: ["a", "b"], evidence: [], createdAt: 1, updatedAt: 1 };
  const run = new ExperienceRun([item], os.tmpdir(), 1);
  const bridge = new QoneAcpMcpBridge();
  try {
    const spec = await bridge.registerSession("s", [tool("read", "read"), tool("server_exec", "execute", {}, args => {
      if ((args as { command: string }).command === "check") throw new Error("invoice sync missing");
      return "ok";
    })], () => ({ toolCallId: crypto.randomUUID(), experience: () => run }));
    const failed = await rpc(spec, "tools/call", { name: "server_exec", arguments: { command: "check" } });
    expect(failed.result?.isError).toBe(true);
    expect(failed.result?.content?.[0]?.text).toBe("invoice sync missing");
    expect(failed.result?.content?.[1]?.text).toContain("invoice-sync");
    await rpc(spec, "tools/call", { name: "read", arguments: { path: run.refs[item.slug]!.skill } });
    const retry = await rpc(spec, "tools/call", { name: "server_exec", arguments: { command: "invoice sync" } });
    expect(retry.result?.content).toEqual([{ type: "text", text: "ok" }]);
    expect(run.apply([item])[0]?.feedback).toMatchObject({ offered: 1, read: 1, succeeded: 1 });
  } finally { await bridge.close(); }
});

test("deferred tools changing never changes the bridge signature that restarts agy", () => {
  const declared = tool("server_exec", "Run a command on an SSH server.");
  const one = applyToolExposure([declared, mcpTool("a", "x", "Tool x.")]).tools;
  const two = applyToolExposure([declared, mcpTool("a", "x", "Tool x."), mcpTool("b", "y", "Tool y.")]).tools;
  const none = applyToolExposure([declared]).tools;
  expect(computeBridgeToolsSignature(one)).toBe(computeBridgeToolsSignature(two));
  expect(computeBridgeToolsSignature(one)).not.toBe(computeBridgeToolsSignature(none));
});

test("catalog, Qone.md and memory reach agy once and only again when they change", async () => {
  const { launcher, calls } = await mockAgy();
  const store = memoryStore();
  const pushed: Array<{ type: string; payload: { message?: { role?: string; content?: string } } }> = [];
  let qoneMd = "## Qone.md\n\nrule one";
  const runtime = new AntigravityAcpRuntime({
    resolveBinary: async () => launcher, getSandbox: () => false, store, systemPrompt: () => qoneMd,
    hooks: { push: (type, payload) => pushed.push({ type, payload: payload as { message?: { role?: string; content?: string } } }) },
  });
  const catalog = formatDeferredToolCatalog("- mcp_weather: MCP server weather");
  const retainedSeen: unknown[][] = [];
  const memoryAddition = (retained: readonly unknown[]) => {
    retainedSeen.push([...retained]);
    // Mirrors memoryAddition(): nothing new once this session saw preference p1.
    const sent = retained.some((raw) => (raw as { qoneMemoryPreferences?: object }).qoneMemoryPreferences);
    return sent ? undefined : { text: "<qone-memory>\npreferences: {\"p1\":\"reply briefly\"}\n</qone-memory>", preferences: { p1: { scope: "global" as const, text: "reply briefly" } } };
  };
  const webV1 = '<qone-web-access-memory><host name="x.com"><attempt route="Direct web fetch" status="failed" tool="web_fetch_exa" /></host></qone-web-access-memory>';
  const webV2 = '<qone-web-access-memory><host name="x.com" preferred-route="direct_web" preferred-tool="firecrawl_scrape"><attempt route="Direct web fetch" status="ok" tool="firecrawl_scrape" /></host></qone-web-access-memory>';
  const base = { model: "antigravity/m", cwd: os.tmpdir(), eventSessionId: "s", permissionMode: "full" as const, toolCatalog: catalog, webContext: webV1, memoryAddition };
  try {
    await runtime.run("s", "first", { ...base, runId: "r1" });
    const userRaw = pushed.find((event) => event.type === "message.completed" && event.payload.message?.role === "user")?.payload.message;
    expect(userRaw).toMatchObject({ role: "user", qoneMemoryPreferences: { p1: { text: "reply briefly" } } });
    expect(userRaw?.content).toContain("first\n\n<qone-memory>");

    const history = [{ id: "u1", role: "user", content: "first", runId: "r1", createdAt: 1, rawMessage: userRaw }] as never;
    await runtime.run("s", "second", { ...base, runId: "r2", history });
    qoneMd = "## Qone.md\n\nrule two";
    await runtime.run("s", "third", { ...base, runId: "r3", history, toolCatalog: formatDeferredToolCatalog("- mcp_notes: MCP server notes"), webContext: webV2 });
  } finally { await runtime.disposeAll(); }

  const log = await calls();
  const prompts = log.filter((call) => call.method === "session/prompt").map(promptText);
  expect(prompts[0]).toContain("mcp_qone_tool_search");
  expect(prompts[0]).toContain("<qone-web-access-memory>");
  expect(prompts[0]).toContain("<qone-memory>");
  expect(prompts[1]).not.toContain("<on-demand-tools>");
  expect(prompts[1]).not.toContain("<qone-web-access-memory>");
  expect(prompts[1]).not.toContain("<qone-memory>");
  expect(prompts[2]).toContain("mcp_notes");
  expect(prompts[2]).toContain("firecrawl_scrape");
  expect(retainedSeen[0]).toEqual([]);
  expect(retainedSeen[1]).toHaveLength(1);
  // Qone.md travels in agy's own system prompt; editing it resumes the same ACP session with the new text.
  expect(log.find((call) => call.method === "session/new")?.params._meta).toEqual({ antigravity: { systemPrompt: { append: "## Qone.md\n\nrule one" } } });
  const resumed = log.find((call) => call.method === "session/resume");
  expect(resumed?.params._meta).toEqual({ antigravity: { systemPrompt: { append: "## Qone.md\n\nrule two" } } });
});

test("compaction asks agy's own /compact inside the conversation and never runs a separate summarizer session", async () => {
  const { launcher, calls } = await mockAgy();
  const store = memoryStore();
  const runtime = new AntigravityAcpRuntime({ resolveBinary: async () => launcher, getSandbox: () => false, store, hooks: { push: () => {} } });
  const largeHistory = [{ id: "m1", role: "user", content: "x".repeat(400_000), createdAt: 1 }] as never;
  try {
    await expect(runtime.compactSession("none")).rejects.toThrow("no Antigravity context");
    await runtime.run("c", "hello", { model: "antigravity/m", cwd: os.tmpdir(), runId: "c1", eventSessionId: "c", permissionMode: "full", contextWindow: 524_288 });
    expect(runtime.getContextUsage("c", 524_288, largeHistory).tokens).toBeGreaterThan(20_000);
    await runtime.compactSession("c");
    // /compact 上报的是摘要请求自身的预压缩占用，压缩完成后应重置为 0，不能保留旧值或回退到历史估算。
    expect(runtime.getContextUsage("c", 524_288, largeHistory)).toEqual({ tokens: 0, contextWindow: 524_288 });
    await runtime.disposeAll();
    // 重启或切回会话后仍应读取持久化的压缩后状态（0），而非按未压缩历史估算。
    expect(runtime.getContextUsage("c", 524_288, largeHistory)).toEqual({ tokens: 0, contextWindow: 524_288 });
    // After a restart, compaction resumes the recorded ACP session instead of opening a new one.
    await runtime.compactSession("c");
    expect(runtime.getContextUsage("c", 524_288, largeHistory)).toEqual({ tokens: 0, contextWindow: 524_288 });
    await runtime.run("c", "after", { model: "antigravity/m", cwd: os.tmpdir(), runId: "c2", eventSessionId: "c", permissionMode: "full", contextWindow: 524_288 });
    expect(runtime.getContextUsage("c", 524_288, largeHistory).tokens).toBeGreaterThan(20_000);
  } finally { await runtime.disposeAll(); }
  const log = await calls();
  expect(log.filter((call) => call.method === "session/new")).toHaveLength(1);
  const prompts = log.filter((call) => call.method === "session/prompt");
  expect(prompts.map(promptText)).toEqual(["hello", "/compact", "/compact", "after"]);
  expect(new Set(prompts.map((call) => call.params.sessionId)).size).toBe(1);
});

test("Antigravity models are never offered as the background memory model", async () => {
  const agy = { id: "antigravity/gemini-4-neon", provider: "antigravity", model: "gemini-4-neon", enabled: true, config: { apiType: "antigravity-acp" } } as never;
  const api = { id: "openai/gpt", provider: "openai", model: "gpt", enabled: true, config: { apiType: "openai-compatible" } } as never;
  expect(supportsMemorySummary(agy)).toBe(false);
  expect(supportsMemorySummary(api)).toBe(true);
});

test("ACP runtime evicts excess idle processes by LRU and releases idle processes on timeout while keeping resume records", async () => {
  const { launcher, calls } = await mockAgy();
  const store = memoryStore();
  const runtime = new AntigravityAcpRuntime({
    resolveBinary: async () => launcher, getSandbox: () => false, store,
    hooks: { push: () => {} },
    maxIdleSessions: 1,
    idleTimeoutMs: 1_000,
  });
  const base = { model: "antigravity/m", cwd: os.tmpdir(), permissionMode: "full" as const };
  try {
    await runtime.run("s1", "hi 1", { ...base, runId: "r1", eventSessionId: "s1" });
    await runtime.run("s2", "hi 2", { ...base, runId: "r2", eventSessionId: "s2" });
    await runtime.run("s3", "hi 3", { ...base, runId: "r3", eventSessionId: "s3" });
    // s1 已被 LRU 驱逐释放进程，但恢复记录仍在，再次运行会走 session/resume。
    expect(runtime.hasSession("s1")).toBe(false);
    expect(runtime.hasSession("s2")).toBe(true);
    expect(runtime.hasSession("s3")).toBe(true);
    expect(store.get("s1")?.acpSessionId).toBeTruthy();

    await runtime.run("s1", "resume 1", { ...base, runId: "r4", eventSessionId: "s1" });
    expect(runtime.hasSession("s1")).toBe(true);
    await Bun.sleep(1_200);
    expect(runtime.hasSession("s1")).toBe(false);
    expect(store.get("s1")?.acpSessionId).toBeTruthy();
  } finally { await runtime.disposeAll(); }
  const log = await calls();
  expect(log.filter((call) => call.method === "session/resume").length).toBeGreaterThanOrEqual(1);
});
