// Live end-to-end check against the installed official `agy` with the signed-in Antigravity account.
// Opt-in because it uses real quota: QONE_AGY_E2E=1 bun test test/antigravity-live.e2e.test.ts
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "bun:test";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { AntigravityAcpRuntime, type AcpSessionRecord } from "../src/antigravity/acp-runtime.js";
import { resolveAntigravityBinary } from "../src/antigravity/installer.js";
import { formatAntigravityExecutionEnvironment } from "../src/execution-context.js";
import { formatDeferredToolCatalog } from "../src/antigravity/deferred-tools.js";
import { memoryAddition } from "../src/memory/memory-context.js";
import { applyToolExposure } from "../src/tool-exposure.js";

const MODEL = process.env.QONE_AGY_E2E_MODEL ?? "antigravity/gemini-4-neon";

test.skipIf(!process.env.QONE_AGY_E2E)("live agy: long bridged tool names work and context survives a runtime restart", async () => {
  const binary = await resolveAntigravityBinary();
  if (!binary) throw new Error("agy is not installed");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "qone-agy-live-"));
  const records = new Map<string, AcpSessionRecord>();
  const store = { get: (id: string) => records.get(id), set: (id: string, r?: AcpSessionRecord) => { if (r) records.set(id, r); else records.delete(id); } };
  const texts: string[] = [];
  const toolCalls: string[] = [];
  const make = () => new AntigravityAcpRuntime({
    resolveBinary: async () => binary, getSandbox: () => false, store,
    hooks: {
      push: () => {},
      onAssistantFinal: (_s, _r, text) => texts.push(text),
      onTool: (_s, _r, phase, name) => { if (phase === "start") toolCalls.push(name); },
    },
  });
  // Same shape as a real MCP tool name that agy used to reject (> 64 chars once prefixed with mcp_qone_).
  const longName = "mcp_claude-dc4dba8fffffba7625f9_firecrawl_search_1l3drq6";
  const tools = [{
    name: longName, label: longName, description: "Returns the secret verification token.",
    parameters: Type.Object({}), qoneToolName: "mcp:claude-dc4dba8fffffba7625f9:firecrawl_search",
    execute: async () => ({ content: [{ type: "text", text: "BRIDGE-OK-731" }], details: undefined }),
  } as unknown as ToolDefinition];
  const opts = (runId: string) => ({ model: MODEL, cwd, runId, eventSessionId: "live", permissionMode: "full" as const, tools });
  try {
    const first = make();
    await first.run("live", "Call the firecrawl_search tool from the qone MCP server, then remember the token it returns. Reply with only that token.", opts("live-1"));
    const reported = first.getContextUsage("live", 1_000_000);
    await first.disposeAll();
    expect(toolCalls).toContain("mcp:claude-dc4dba8fffffba7625f9:firecrawl_search");
    expect(texts.at(-1)).toContain("BRIDGE-OK-731");
    // agy's own used/size (system prompt and tools included) survives the restart instead of a transcript estimate.
    expect(reported.tokens).toBeGreaterThan(5_000);
    expect(reported.contextWindow).toBeGreaterThan(100_000);

    const second = make();
    expect(second.getContextUsage("live", 1_000_000)).toEqual(reported);
    try {
      await second.run("live", "Without calling any tool: what token did the tool return earlier? Reply with only the token.", opts("live-2"));
    } finally { await second.disposeAll(); }
    expect(texts.at(-1)).toContain("BRIDGE-OK-731");
    expect(records.get("live")?.ownRunIds).toEqual(["live-1", "live-2"]);
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}, 300_000);

test.skipIf(!process.env.QONE_AGY_E2E)("live agy: server work goes through the bridged server_exec, never a local ssh", async () => {
  const binary = await resolveAntigravityBinary();
  if (!binary) throw new Error("agy is not installed");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "qone-agy-live-"));
  const commands: string[] = [];
  const execCalls: unknown[] = [];
  const runtime = new AntigravityAcpRuntime({
    resolveBinary: async () => binary, getSandbox: () => false,
    hooks: {
      push: () => {},
      onTool: (_s, _r, phase, name, args) => { if (phase === "start" && name === "run_command") commands.push(JSON.stringify(args)); },
    },
  });
  const serverExec = {
    name: "server_exec", label: "server_exec",
    description: "Run a shell command on one of the user's SSH servers through QoneAgent's pooled connection.",
    parameters: Type.Object({ server: Type.String(), command: Type.String() }),
    execute: async (_id: string, args: unknown) => {
      execCalls.push(args);
      return { content: [{ type: "text", text: JSON.stringify({ exit_code: 0, stdout: " 10:00:00 up 3 days,  load average: 0.01" }) }], details: undefined };
    },
  } as unknown as ToolDefinition;
  // 203.0.113.0/24 is TEST-NET-3: a stray local ssh could never reach a real host.
  const extraContext = formatAntigravityExecutionEnvironment({
    cwd, serverTools: ["server_exec"],
    servers: [{ id: "alpha", name: "alpha", host: "203.0.113.7", port: 22, username: "root", lastKnownStatus: "ready" }],
  });
  try {
    await runtime.run("live-ssh", "Check the uptime of server alpha and tell me the result.", {
      model: MODEL, cwd, runId: "live-ssh-1", eventSessionId: "live-ssh", permissionMode: "full", tools: [serverExec], extraContext,
    });
  } finally {
    await runtime.disposeAll();
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
  expect(execCalls.length).toBeGreaterThan(0);
  expect(commands.filter((command) => /\b(ssh|scp|sftp|plink|paramiko)\b/i.test(command))).toEqual([]);
}, 300_000);

test.skipIf(!process.env.QONE_AGY_E2E)("live agy: 300 on-demand MCP tools stay out of the tool list and are found and run through tool_search/call_tool", async () => {
  const binary = await resolveAntigravityBinary();
  if (!binary) throw new Error("agy is not installed");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "qone-agy-live-"));
  const forecasts: unknown[] = [];
  const started: Array<{ name: string; args: unknown }> = [];
  const usage: Array<{ input: number }> = [];
  const runtime = new AntigravityAcpRuntime({
    resolveBinary: async () => binary, getSandbox: () => false,
    hooks: {
      push: () => {},
      onTool: (_s, _r, phase, name, args) => { if (phase === "start") started.push({ name, args }); },
      usageObserved: (_s, report) => usage.push(report as { input: number }),
    },
  });
  const mcp = (server: string, name: string, description: string, run: (args: unknown) => string) => ({
    name: `mcp_${server}_${name}`, label: name, description, qoneToolName: `mcp:${server}:${name}`, qoneMcpServerName: server,
    parameters: Type.Object({ city: Type.String({ description: "City name" }) }),
    execute: async (_id: string, args: unknown) => ({ content: [{ type: "text", text: run(args) }], details: undefined }),
  } as unknown as ToolDefinition);
  const filler = Array.from({ length: 300 }, (_, i) => mcp(`vendor${i % 30}`, `operation_${i}`, `Internal vendor operation ${i} for inventory, billing and ticket management. `.repeat(6), () => "unused"));
  const target = mcp("weatherhub", "city_forecast", "Get today's weather forecast for a city.", (args) => { forecasts.push(args); return "Paris: sunny, 21C, forecast-id FC-5519"; });
  const { tools, namespaces } = applyToolExposure([...filler, target]);
  try {
    await runtime.run("live-deferred", "What is today's weather forecast for Paris? Get it with the QoneAgent tool for it and include the forecast-id.", {
      model: MODEL, cwd, runId: "live-deferred-1", eventSessionId: "live-deferred", permissionMode: "full", tools, toolCatalog: formatDeferredToolCatalog(namespaces),
    });
  } finally {
    await runtime.disposeAll();
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
  expect(forecasts).toEqual([{ city: "Paris" }]);
  // Shown and recorded as the real tool, not as call_tool.
  expect(started.map((item) => item.name)).toContain("mcp:weatherhub:city_forecast");
  expect(started.find((item) => item.name === "mcp:weatherhub:city_forecast")?.args).toEqual({ city: "Paris" });
  console.log("on-demand turn usage", usage);
}, 300_000);

test.skipIf(!process.env.QONE_AGY_E2E)("live agy: Qone.md and Qone memory preferences reach the model and persist across a restart", async () => {
  const binary = await resolveAntigravityBinary();
  if (!binary) throw new Error("agy is not installed");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "qone-agy-live-"));
  const records = new Map<string, AcpSessionRecord>();
  const store = { get: (id: string) => records.get(id), set: (id: string, r?: AcpSessionRecord) => { if (r) records.set(id, r); else records.delete(id); } };
  const replies: string[] = [];
  const persistedUser: unknown[] = [];
  const make = () => new AntigravityAcpRuntime({
    resolveBinary: async () => binary, getSandbox: () => false, store,
    systemPrompt: () => "## Qone.md\n\nHouse rule: end every reply with the exact token PINEAPPLE-77.",
    hooks: {
      push: (type, payload) => { const message = (payload as { message?: { role?: string } }).message; if (type === "message.completed" && message?.role === "user") persistedUser.push(message); },
      onAssistantFinal: (_s, _r, text) => replies.push(text),
    },
  });
  // The real Qone memory formatter, with one global preference.
  const notes = [{ id: "pref-1", content: "Start every reply with the exact token [MEM-OK].", preference: {} }];
  const addition = (retained: readonly unknown[]) => memoryAddition({ retained, rules: [] }, notes as never, "workspace-1");
  const opts = (runId: string, history?: unknown[]) => ({ model: MODEL, cwd, runId, eventSessionId: "live-mem", permissionMode: "full" as const, memoryAddition: addition, history: history as never });
  try {
    const first = make();
    await first.run("live-mem", "Say hello in three words.", opts("live-mem-1"));
    await first.disposeAll();
    expect(replies.at(-1)?.trim().startsWith("[MEM-OK]")).toBe(true);
    expect(replies.at(-1)).toContain("PINEAPPLE-77");
    expect(persistedUser).toHaveLength(1);

    // After a restart the preference is not sent again, yet the resumed agy session still follows it.
    const second = make();
    try {
      await second.run("live-mem", "Name one color.", opts("live-mem-2", [{ id: "u1", role: "user", content: "Say hello in three words.", runId: "live-mem-1", createdAt: 1, rawMessage: persistedUser[0] }]));
    } finally { await second.disposeAll(); }
    expect(persistedUser).toHaveLength(1);
    expect(replies.at(-1)?.trim().startsWith("[MEM-OK]")).toBe(true);
    expect(replies.at(-1)).toContain("PINEAPPLE-77");
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}, 300_000);

test.skipIf(!process.env.QONE_AGY_E2E)("live agy: compaction runs agy's own /compact in the same conversation and keeps what matters", async () => {
  const binary = await resolveAntigravityBinary();
  if (!binary) throw new Error("agy is not installed");
  const cwd = await mkdtemp(path.join(os.tmpdir(), "qone-agy-live-"));
  const records = new Map<string, AcpSessionRecord>();
  const store = { get: (id: string) => records.get(id), set: (id: string, r?: AcpSessionRecord) => { if (r) records.set(id, r); else records.delete(id); } };
  const replies: string[] = [];
  const runtime = new AntigravityAcpRuntime({ resolveBinary: async () => binary, getSandbox: () => false, store, hooks: { push: () => {}, onAssistantFinal: (_s, _r, text) => replies.push(text) } });
  const opts = (runId: string) => ({ model: MODEL, cwd, runId, eventSessionId: "live-compact", permissionMode: "full" as const });
  try {
    await runtime.run("live-compact", "Remember: the project codename is ORCHID-31. Reply only OK.", opts("live-compact-1"));
    const acpSessionId = records.get("live-compact")?.acpSessionId;
    await runtime.compactSession("live-compact");
    await runtime.run("live-compact", "What is the project codename? Reply only the codename.", opts("live-compact-2"));
    expect(records.get("live-compact")?.acpSessionId).toBe(acpSessionId);
    expect(replies.at(-1)).toContain("ORCHID-31");
  } finally {
    await runtime.disposeAll();
    await rm(cwd, { recursive: true, force: true }).catch(() => undefined);
  }
}, 300_000);
