import os from "node:os";
import { afterEach, expect, test } from "bun:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AntigravityAcpRuntime, type AcpSessionStore } from "../src/antigravity/acp-runtime.js";
import { fitBridgeToolNames } from "../src/antigravity/mcp-bridge.js";
import { blockedAddress } from "../src/web-fetch-security.js";
import { memoryStore, mockAgy as createMockAgy, promptText } from "./antigravity-mock.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });
const mockAgy = async () => { const mock = await createMockAgy(); cleanups.push(mock.cleanup); return mock; };

const runtimeFor = (launcher: string, store: AcpSessionStore) => new AntigravityAcpRuntime({
  resolveBinary: async () => launcher, getSandbox: () => false, store, hooks: { push: () => {} },
});

const message = (role: "user" | "assistant", content: string, runId: string, createdAt: number) =>
  ({ id: `${runId}-${role}`, role, content, runId, createdAt }) as never;

test("a restarted runtime resumes the agy session and only sends messages it has not seen", async () => {
  const { launcher, calls } = await mockAgy();
  const store = memoryStore();
  const cwd = os.tmpdir();
  const first = runtimeFor(launcher, store);
  await first.run("s1", "turn one", { model: "antigravity/m", cwd, runId: "run-1", eventSessionId: "s1", permissionMode: "full" });
  await first.disposeAll();
  const record = store.records.get("s1");
  expect(record?.ownRunIds).toEqual(["run-1"]);

  const history = [
    message("user", "turn one", "run-1", 1),
    message("assistant", "agy answer one", "run-1", 2),
    message("user", "asked another model", "run-pi", 3),
    message("assistant", "other model answer", "run-pi", 4),
  ];
  const second = runtimeFor(launcher, store);
  try {
    await second.run("s1", "turn two", { model: "antigravity/m", cwd, runId: "run-2", eventSessionId: "s1", permissionMode: "full", history });
  } finally { await second.disposeAll(); }

  const log = await calls();
  expect(log.filter((call) => call.method === "session/new")).toHaveLength(1);
  const resumed = log.find((call) => call.method === "session/resume");
  expect(resumed?.params.sessionId).toBe(record!.acpSessionId);
  const prompt = promptText(log.filter((call) => call.method === "session/prompt").at(-1));
  expect(prompt).toContain("other model answer");
  expect(prompt).not.toContain("agy answer one");
  expect(prompt).not.toContain("prior conversation history");
  expect(store.records.get("s1")?.ownRunIds).toEqual(["run-1", "run-2"]);
});

test("disposing a session forgets its resume record so the next turn starts a new agy session", async () => {
  const { launcher, calls } = await mockAgy();
  const store = memoryStore();
  const runtime = runtimeFor(launcher, store);
  try {
    await runtime.run("s2", "hello", { model: "antigravity/m", cwd: os.tmpdir(), runId: "r1", eventSessionId: "s2", permissionMode: "full" });
    await runtime.disposeSession("s2");
    expect(store.records.has("s2")).toBe(false);
    await runtime.run("s2", "again", { model: "antigravity/m", cwd: os.tmpdir(), runId: "r2", eventSessionId: "s2", permissionMode: "full" });
  } finally { await runtime.disposeAll(); }
  const log = await calls();
  expect(log.filter((call) => call.method === "session/new")).toHaveLength(2);
  expect(log.some((call) => call.method === "session/resume")).toBe(false);
});

test("a turn withdrawn while agy starts is never sent, and the next turn still reaches the bridged tools", async () => {
  const { launcher, calls } = await mockAgy();
  const store = memoryStore();
  let spawning = () => {};
  const runtime = new AntigravityAcpRuntime({
    resolveBinary: async () => { spawning(); return launcher; }, getSandbox: () => false, store, hooks: { push: () => {} },
  });
  const tools = [{ name: "message_session", label: "m", description: "m", parameters: Type.Object({}), execute: async () => ({ content: [] }) }] as unknown as ToolDefinition[];
  const base = { model: "antigravity/m", cwd: os.tmpdir(), eventSessionId: "s4", permissionMode: "full" as const, tools };
  // The process is spawned right after its path resolves and needs far longer than this to answer.
  const midStart = () => new Promise<void>((resolve) => { spawning = () => { spawning = () => {}; setTimeout(resolve, 10); }; });
  try {
    // Editing a just-sent message aborts its run and disposes the session before agy finished starting.
    const stop = new AbortController();
    const firstStart = midStart();
    const withdrawn = runtime.run("s4", "withdrawn", { ...base, runId: "r1", signal: stop.signal }).then(() => "sent", () => "stopped");
    await firstStart;
    stop.abort();
    await runtime.disposeSession("s4");
    await runtime.run("s4", "edited", { ...base, runId: "r2" });
    expect(await withdrawn).toBe("stopped");

    // A plain stop during startup keeps the process but must not send the stopped message either.
    await runtime.releaseIdle();
    const plain = new AbortController();
    const secondStart = midStart();
    const stopped = runtime.run("s4", "stopped", { ...base, runId: "r3", signal: plain.signal }).then(() => "sent", () => "stopped");
    await secondStart;
    plain.abort();
    expect(await stopped).toBe("stopped");
    await runtime.run("s4", "after", { ...base, runId: "r4" });

    const log = await calls();
    expect(log.filter((call) => call.method === "session/prompt").map(promptText)).toEqual(["edited", "after"]);
    const server = log.findLast((call) => call.method === "session/new" || call.method === "session/resume")?.params.mcpServers?.[0] as { url: string; headers: Array<{ name: string; value: string }> };
    const listed = await fetch(server.url, {
      method: "POST", headers: Object.fromEntries(server.headers.map((header) => [header.name, header.value])),
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(listed.status).toBe(200);
    expect(await listed.text()).toContain("message_session");
    expect(store.records.get("s4")?.ownRunIds).toEqual(["r2", "r4"]);
  } finally { await runtime.disposeAll(); }
});

test("after a restart the context meter shows agy's last reported usage, not a transcript estimate", async () => {
  const { launcher } = await mockAgy();
  const store = memoryStore();
  const first = runtimeFor(launcher, store);
  await first.run("s3", "hello", { model: "antigravity/m", cwd: os.tmpdir(), runId: "r1", eventSessionId: "s3", permissionMode: "full" });
  const live = first.getContextUsage("s3", 1_048_576);
  await first.disposeAll();
  expect(live.contextWindow).toBe(1048576);
  expect(live.tokens).toBeGreaterThan(20000);

  const history = [message("user", "x".repeat(400_000), "r1", 1)];
  const second = runtimeFor(launcher, store);
  expect(second.getContextUsage("s3", 1_048_576, history)).toEqual(live);
  await second.disposeSession("s3");
  expect(second.getContextUsage("s3", 1_048_576, history).tokens).toBe(100_000);
});

test("bridged tool names fit agy's 64-character limit after the mcp_qone_ prefix", () => {
  const tool = (name: string, qoneToolName?: string) => ({ name, label: name, description: name, parameters: Type.Object({}), execute: async () => ({ content: [] }), ...(qoneToolName ? { qoneToolName } : {}) }) as unknown as ToolDefinition;
  const long = "mcp_claude-dc4dba8fffffba7625f9_firecrawl_search_1l3drq6";
  const fitted = fitBridgeToolNames([tool("server_exec"), tool(long, "mcp:claude-dc4dba8fffffba7625f9:firecrawl_search"), tool(`${long}x`)]);
  expect(fitted[0]!.name).toBe("server_exec");
  for (const item of fitted) expect(`mcp_qone_${item.name}`.length).toBeLessThanOrEqual(64);
  expect(new Set(fitted.map((item) => item.name)).size).toBe(3);
  expect((fitted[1] as ToolDefinition & { qoneToolName?: string }).qoneToolName).toBe("mcp:claude-dc4dba8fffffba7625f9:firecrawl_search");
  expect(fitBridgeToolNames([tool(long)])[0]!.name).toBe(fitted[1]!.name);
});

test("public web tools accept TUN fake-IP answers but still block private ranges", () => {
  expect(blockedAddress("198.18.0.12")).toBe(false);
  expect(blockedAddress("198.19.255.1")).toBe(false);
  for (const address of ["10.0.0.1", "127.0.0.1", "192.168.1.1", "172.16.0.1", "169.254.1.1", "100.64.0.1"]) {
    expect(blockedAddress(address)).toBe(true);
  }
});
