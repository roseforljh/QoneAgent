import { describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { dirname } from "node:path";
import { snapshotDb } from "./db-snapshot";
import { decodeCommand, type AgentEvent } from "@qone/protocol";
import { closeDb, MessageRepo, openDb, RunRepo, SessionRepo, SettingsRepo } from "@qone/database";
import { buildSessionContext, findCutPoint, ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import type { TranscriptContext } from "@earendil-works/pi-ai";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { createPiSessionEntries, PiAdapter } from "../src/pi-adapter.js";
import { estimateHistoryTokens, projectAntigravityForPi } from "../src/antigravity/history.js";
import { automaticCompactionBoundary, restoreCompactedContext, type SessionCompactionCheckpoint } from "../src/session-compaction.js";

test("automatic checkpoints keep pending input and only trim the saved assistant segment prefix", () => {
  const old = { id: "old", role: "assistant", content: "old", createdAt: 1 };
  const user = { id: "user", role: "user", content: "new input", runId: "r", createdAt: 2 };
  const retained = { role: "assistant", timestamp: 3 };
  const summary = { role: "compactionSummary", summary: "earlier work", tokensBefore: 100, timestamp: 4 };
  const nextTool = { role: "toolResult", timestamp: 5 };
  const communication = { id: "notice", role: "user", content: "message from a child", runId: "r", communication: true, createdAt: 5, rawMessage: { role: "user", content: "message from a child", timestamp: 5 } };
  const assistant = { id: "answer", role: "assistant", content: "visible text", runId: "r", createdAt: 6, rawMessage: [retained, nextTool] };
  expect(automaticCompactionBoundary([old, user], "r", false, 0)).toEqual({ throughMessageId: old.id });
  const boundary = automaticCompactionBoundary([old, user], "r", true, 1)!;
  const restored = restoreCompactedContext([old, user, communication, assistant], { ...boundary, context: [summary, retained] });
  expect(restored.map((message) => message.rawMessage)).toEqual([retained, undefined, communication.rawMessage, [nextTool]]);
  const steer = { ...user, id: "steer", createdAt: 5 };
  expect(restoreCompactedContext([old, user, steer, assistant], { ...boundary, context: [summary, retained] }).at(-1)).toBe(assistant);
  const displayOnly = { ...communication, rawMessage: undefined };
  expect(restoreCompactedContext([old, displayOnly, user, assistant], { throughMessageId: displayOnly.id, context: [summary] }).at(1)).toBe(user);
  expect(restoreCompactedContext([old, user, displayOnly], { throughMessageId: old.id, context: [summary] }).slice(1)).toEqual([user]);
  expect(assistant.rawMessage).toEqual([retained, nextTool]);
  expect(restoreCompactedContext([old], { ...boundary, context: [summary, retained] })).toEqual([old]);
});

test("automatic Pi compaction survives disposal before a fresh prompt without trusting retained usage", async () => {
  const provider = "qone-auto-compaction";
  const faux = fauxProvider({ provider, models: [{ id: "test-model", contextWindow: 100_000, maxTokens: 4_096 }] });
  const model = faux.getModel();
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  let db = openDb(":memory:");
  let snapshot: string | undefined;
  const sessionId = new SessionRepo(db).create().id;
  const key = `compaction:${sessionId}`;
  const messages = new MessageRepo(db);
  messages.add(sessionId, "user", "old request must not return ".repeat(4_000));
  messages.addAssistant(sessionId, "old answer");
  messages.add(sessionId, "user", "middle request ".repeat(6_000));
  messages.add(sessionId, "user", "recent request must survive");
  const recent = messages.addAssistant(sessionId, "recent response must survive", undefined, undefined, undefined, undefined, {
    ...fauxAssistantMessage("recent response must survive"), api: model.api, provider, model: model.id,
    usage: { ...fauxAssistantMessage("").usage, input: 90_000, totalTokens: 90_000 },
  });
  const requests: TranscriptContext[] = [];
  const events: AgentEvent[] = [];
  const summary = "checkpoint: keep the project requirements";
  faux.setResponses([summary, "first reply", "second reply"].map((text) => (context) => {
    requests.push(context);
    return fauxAssistantMessage(text);
  }));
  const readHistory = () => new MessageRepo(db).listBySession(sessionId);
  const readCheckpoint = () => new SettingsRepo(db).get<SessionCompactionCheckpoint>(key);
  const options = { cwd: process.cwd(), model: `${provider}/${model.id}` };
  let abortOnCompaction = false;
  const adapter = new PiAdapter((event) => {
    events.push(event);
    if (event.type === "compaction_start" && event.runId && abortOnCompaction) adapter.stop(event.runId);
  }, {
    onAutomaticCompaction: (id, runId, context) => {
      expect(id).toBe(sessionId);
      const boundary = automaticCompactionBoundary(readHistory(), runId, false, 0);
      if (!boundary) throw new Error("Missing compaction boundary");
      new SettingsRepo(db).set(key, { ...boundary, context } satisfies SessionCompactionCheckpoint);
    },
  }, undefined, (_id, runId) => restoreCompactedContext(readHistory().filter(row => row.runId !== runId).map(row => ({
    ...row, attachments: undefined, rawMessage: row.rawMessage ? JSON.parse(row.rawMessage) : undefined,
  })), readCheckpoint()));
  Object.assign(adapter, { modelRuntime: runtime });
  const addPrompt = (prompt: string) => {
    const runId = new RunRepo(db).create(sessionId).id;
    new MessageRepo(db).add(sessionId, "user", prompt, runId);
    return { ...options, runId };
  };
  try {
    const first = addPrompt("first new prompt");
    await adapter.run(sessionId, "first new prompt", first, () => {});
    new MessageRepo(db).addAssistant(sessionId, "first reply", first.runId);
    expect(readCheckpoint()?.throughMessageId).toBe(recent.id);
    snapshot = snapshotDb(db);
    const reopened = openDb(snapshot);
    closeDb(db);
    db = reopened;
    expect((await adapter.getContextUsage(sessionId, options.cwd, options.model)).tokens).toBeLessThan(30_000);
    await adapter.run(sessionId, "second new prompt", addPrompt("second new prompt"), () => {});
    expect(events.filter((event) => event.type === "compaction_end")).toHaveLength(1);
    expect(requests).toHaveLength(3);
    const summaryPrompt = JSON.stringify(requests[0]!.messages);
    expect(summaryPrompt).toContain("old request must not return");
    expect(summaryPrompt).toContain("Keep the whole summary under about 2,000 tokens");
    for (const [index, prompt] of ["first new prompt", "second new prompt"].entries()) {
      const text = JSON.stringify(requests[index + 1]!.messages);
      expect(text).toContain(summary);
      expect(text).toContain("recent response must survive");
      expect(text).not.toContain("old request must not return");
      expect(text.split(prompt)).toHaveLength(2);
    }
    const continued = JSON.stringify(requests[2]!.messages);
    expect(continued.split("first new prompt")).toHaveLength(2);
    expect(continued.split("first reply")).toHaveLength(2);

    const saved = readCheckpoint();
    const newer = new MessageRepo(db);
    newer.add(sessionId, "user", "another long request ".repeat(6_000));
    newer.add(sessionId, "user", "latest request");
    newer.addAssistant(sessionId, "latest answer", undefined, undefined, undefined, undefined, {
      ...fauxAssistantMessage("latest answer", { timestamp: Date.now() + 1 }), api: model.api, provider, model: model.id,
      usage: { ...fauxAssistantMessage("").usage, input: 90_000, totalTokens: 90_000 },
    });
    abortOnCompaction = true;
    faux.appendResponses([fauxAssistantMessage("cancelled run")]);
    await adapter.run(sessionId, "cancel this compaction", addPrompt("cancel this compaction"), () => {});
    const compactionEnds = events.filter(event => event.type === "compaction_end");
    expect(compactionEnds).toHaveLength(2);
    expect(compactionEnds.at(-1)?.payload).toMatchObject({ aborted: true });
    expect(readCheckpoint()).toEqual(saved);

    abortOnCompaction = false;
    faux.setResponses([
      fauxAssistantMessage("new checkpoint"),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Invalid model input" }),
    ]);
    const runEvents: string[] = [];
    await expect(adapter.run(sessionId, "failing prompt", addPrompt("failing prompt"), (type) => runEvents.push(type)))
      .rejects.toThrow("Invalid model input");
    expect(events.filter(event => event.type === "compaction_end").at(-1)?.payload).toMatchObject({ aborted: false, result: { summary: "new checkpoint" } });
    expect(runEvents).not.toContain("agent.prompt_done");
  } finally {
    await adapter.disposeSession(sessionId);
    closeDb(db);
    if (snapshot) rmSync(dirname(snapshot), { recursive: true, force: true });
  }
});

test("switching from ACP bounds tool replay before both context preview and Pi's first prompt", async () => {
  const provider = "qone-acp-switch";
  const faux = fauxProvider({ provider, models: [{ id: "small", contextWindow: 100_000, maxTokens: 4096 }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const acp = (content: unknown[]) => ({ role: "assistant", api: "antigravity-acp", provider: "antigravity", content });
  const tool = (id: string, text: string) => [
    acp([{ type: "toolCall", id, name: "read", arguments: { path: id } }]),
    { role: "toolResult", toolName: "read", toolCallId: id, content: [fauxText(text)] },
  ];
  const history = [
    { role: "user", content: "original task", createdAt: 1 },
    { role: "assistant", content: "first finding", createdAt: 2, rawMessage: [
      ...tool("old", "OLD_LOG".repeat(40_000)), acp([fauxText("first finding")]),
    ] },
    { role: "user", content: "check the fix", createdAt: 3 },
    { role: "assistant", content: "checked", createdAt: 4, rawMessage: [
      ...tool("large", "LARGE_LOG".repeat(60_000)), ...tool("recent", "recent evidence"), acp([fauxText("checked")]),
    ] },
  ];
  const requests: TranscriptContext[] = [];
  faux.setResponses(["reply", "next"].map(text => context => {
    requests.push(context);
    return fauxAssistantMessage(text);
  }));
  const adapter = new PiAdapter(() => {}, {}, undefined, () => history);
  Object.assign(adapter, { modelRuntime: runtime });
  const options = { cwd: process.cwd(), model: `${provider}/small` };
  try {
    const usage = await adapter.getContextUsage("switch", options.cwd, options.model);
    expect(usage.tokens).toBeLessThan(usage.contextWindow);
    await adapter.run("switch", "continue", options, () => {});
    expect(requests).toHaveLength(1);
    const replay = (ctx: TranscriptContext) => ctx.messages.filter(m => m.role !== "system").slice(0, -1);
    const sent = JSON.stringify(replay(requests[0]!));
    for (const text of ["original task", "first finding", "check the fix", "checked", "recent evidence"]) expect(sent).toContain(text);
    expect(sent).not.toContain("OLD_LOG");
    expect(sent).not.toContain("LARGE_LOG");
    expect(sent).not.toContain('"toolCallId":"large"');
    expect(sent).toContain('"id":"recent"');
    expect(JSON.stringify(history)).toContain("OLD_LOG");
    await adapter.disposeSession("switch");
    await adapter.run("switch", "retry", options, () => {});
    expect(replay(requests[1]!)).toEqual(replay(requests[0]!));
  } finally {
    await adapter.disposeSession("switch");
  }
});

test("large Pi → ACP → smaller Pi budgets the whole handoff, not just the ACP segment", async () => {
  const provider = "qone-mixed-switch";
  const faux = fauxProvider({ provider, models: [{ id: "small", contextWindow: 272_000, maxTokens: 4096 }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const native = { ...fauxAssistantMessage("original conclusion"), provider: "other", model: "large",
    usage: { ...fauxAssistantMessage("").usage, cacheRead: 715_358, totalTokens: 716_437 } };
  const acp = { ...fauxAssistantMessage("latest finding"), provider: "antigravity", api: "antigravity-acp" };
  const history = [
    { role: "user", content: "original objective", createdAt: 1 },
    { role: "assistant", content: "original conclusion", createdAt: 2, rawMessage: [
      fauxAssistantMessage(fauxToolCall("edit", { path: "important.ts" }, { id: "old" })),
      { role: "toolResult", toolName: "edit", toolCallId: "old", content: [fauxText("OLD_LOG".repeat(200_000))] }, native,
    ] },
    { role: "user", content: "check again", createdAt: 3 },
    { role: "assistant", content: "latest finding", createdAt: 4, rawMessage: [
      { ...acp, content: [fauxToolCall("read", {}, { id: "recent" })] },
      { role: "toolResult", toolName: "read", toolCallId: "recent", content: [fauxText("recent evidence")] }, acp,
    ] },
  ];
  const requests: TranscriptContext[] = [];
  faux.setResponses([context => { requests.push(context); return fauxAssistantMessage("reply"); }]);
  const adapter = new PiAdapter(() => {}, {}, undefined, () => history);
  Object.assign(adapter, { modelRuntime: runtime });
  const options = { cwd: process.cwd(), model: `${provider}/small` };
  try {
    const usage = await adapter.getContextUsage("mixed", options.cwd, options.model);
    expect(usage.tokens).toBeLessThan(usage.contextWindow / 2);
    await adapter.run("mixed", "continue", options, () => {});
    expect(requests).toHaveLength(1);
    const sent = JSON.stringify(requests[0]!.messages);
    for (const text of ["original objective", "original conclusion", "important.ts", "check again", "recent evidence", "latest finding"]) expect(sent).toContain(text);
    expect(sent).not.toContain("OLD_LOG");
    expect(native.usage.totalTokens).toBe(716_437);
    const projected = projectAntigravityForPi(history, 20_000, 136_000);
    const reply = { ...native, provider, model: "small", usage: { ...native.usage, cacheRead: 0, totalTokens: 1234 } };
    const continued = projectAntigravityForPi([...history, { role: "assistant", content: "reply", createdAt: 5, rawMessage: [reply] }], 20_000, 136_000);
    expect(continued.slice(0, -1)).toEqual(projected);
    const entries = createPiSessionEntries(options.cwd, continued);
    expect(entries.at(-1)).toMatchObject({ message: { usage: { totalTokens: 1234 } } });
    // Even when the raw messages fit, Pi must not add ACP to the old model's usage.
    const small = [{ ...history[1]!, rawMessage: [native] }, history[3]!];
    const restored = createPiSessionEntries(options.cwd, projectAntigravityForPi(small, 20_000, 136_000));
    expect(restored[1]).toMatchObject({ message: { usage: { totalTokens: 0 } } });
  } finally {
    await adapter.disposeSession("mixed");
  }
});

test("mixed handoff preserves internal notices in order and keeps edit snapshots when folding twice", () => {
  const acp = (block: ReturnType<typeof fauxText> | ReturnType<typeof fauxToolCall>) => ({ ...fauxAssistantMessage(block), provider: "antigravity" });
  const result = (toolCallId: string, size: number) => ({ role: "toolResult", toolName: "read", toolCallId, content: [fauxText("x".repeat(size))] });
  const notice = { role: "user", content: "child finished", timestamp: 2 };
  const native = { role: "assistant", content: "done", createdAt: 1, rawMessage: [
    fauxAssistantMessage([fauxText("before notice"), fauxToolCall("read", {}, { id: "first" })]), result("first", 10_000),
    notice, fauxAssistantMessage("after notice"),
  ] };
  const last = { role: "assistant", content: "last", createdAt: 3, rawMessage: [acp(fauxText("last"))] };
  const projected = projectAntigravityForPi([native, last], 200, 1000);
  expect(estimateHistoryTokens(projected)).toBeLessThan(1000);
  const replay = createPiSessionEntries(process.cwd(), projected).flatMap(entry => entry.type === "message" ? [entry.message] : []);
  expect(replay).toMatchObject([{ content: [fauxText("before notice")] }, notice, { content: [fauxText("after notice")] }, { content: [fauxText("last")] }]);

  const large = { ...last, rawMessage: [acp(fauxToolCall("edit", { path: "old.ts" }, { id: "old" })),
    { ...result("old", 10_000), toolName: "edit" }, acp(fauxToolCall("read", {}, { id: "tail" })), result("tail", 600), ...last.rawMessage] };
  const twice = projectAntigravityForPi([{ role: "user", createdAt: 1, content: "a".repeat(3600) }, large], 200, 1000);
  expect(estimateHistoryTokens(twice)).toBeLessThan(1000);
  expect(JSON.stringify(twice)).toContain("old.ts");
});

test("ACP handoff keeps parallel calls paired, snapshots older edits and freezes prior Pi prefixes", () => {
  const call = (id: string) => ({ role: "assistant", provider: "antigravity", usage: { totalTokens: 999_999 },
    content: [{ type: "toolCall", name: "edit", id, arguments: { path: `${id}.ts` } }] });
  const result = (toolCallId: string) => ({ role: "toolResult", toolCallId, toolName: "edit", content: [fauxText("ok")] });
  const recent = { role: "assistant", content: "", createdAt: 1, rawMessage: [call("recent"), result("recent")] };
  const checkpoint = { role: "compactionSummary", content: "", createdAt: 2, compaction: { summary: "prior", tokensBefore: 5000 } };
  const native = { role: "assistant", content: "Pi reply", createdAt: 3, rawMessage: [fauxAssistantMessage("Pi reply")] };
  const parallel = { role: "assistant", content: "edited both", createdAt: 4, rawMessage: [
    { ...call("first"), content: [{ type: "thinking", thinking: "x".repeat(2000) }, ...call("first").content] },
    call("second"), result("first"), result("second"),
  ] };
  const history = [parallel, checkpoint, recent, native, parallel];
  expect(projectAntigravityForPi(history, 100, 1000)).toEqual(history);
  const projected = projectAntigravityForPi(history, 100, 200);
  expect(projected.slice(0, 4)).toEqual(history.slice(0, 4));
  const entries = createPiSessionEntries(process.cwd(), projected.slice(4)).slice(1);
  expect(entries).toHaveLength(1);
  const entry = entries[0]!;
  if (entry.type !== "message" || entry.message.role !== "assistant") throw new Error("Expected an assistant handoff");
  expect(entry.message.usage.totalTokens).toBe(0);
  const content = JSON.stringify(entry.message.content);
  for (const text of ["edited both", "first.ts", "second.ts"]) expect(content).toContain(text);
  expect(content).not.toContain("toolCall");
  const stopped = { ...recent, rawMessage: [
    { ...call("read"), content: [{ type: "toolCall", name: "read", id: "read", arguments: {} }] },
    { ...result("read"), toolName: "read", content: [fauxText("last output".repeat(2000))] },
  ] };
  const handoff = JSON.stringify(projectAntigravityForPi([stopped], 100, 200));
  expect(handoff).toContain("last output");
  expect(handoff.length).toBeLessThan(JSON.stringify(stopped).length);
});

test("parallel ACP results follow their own call in saved rows, checkpoints and reused ids", () => {
  const call = (...ids: string[]) => ({ role: "assistant", api: "antigravity-acp", provider: "antigravity", stopReason: "toolUse",
    content: ids.map((id) => ({ type: "toolCall", name: "read", id, arguments: {} })) });
  const result = (toolCallId: string, text = toolCallId) => ({ role: "toolResult", toolCallId, toolName: "read", content: [fauxText(text)] });
  const order = (messages: Parameters<typeof createPiSessionEntries>[1]) => {
    const entries = createPiSessionEntries(process.cwd(), messages).slice(1);
    entries.forEach((entry, index) => {
      if (entry.type !== "session") expect(entry.parentId).toBe(index ? (entries[index - 1] as { id: string }).id : null);
    });
    return buildSessionContext(entries as Parameters<typeof buildSessionContext>[0]).messages.map((message) => message.role === "assistant"
      ? message.content.map((block) => block.type === "toolCall" ? `call ${block.id}` : block.type).join("+")
      : message.role === "toolResult" ? `result ${(message.content[0] as { text: string }).text}` : message.role);
  };
  const raw = [call("a"), call("b"), result("b"), call("c"), result("a"), result("c"), call("a"), result("a", "a again")];
  const paired = ["call a", "result a", "call b", "result b", "call c", "result c", "call r2_a", "result a again"];
  expect(order([{ role: "assistant", content: "", createdAt: 1, rawMessage: raw }])).toEqual(paired);
  const history = [{ id: "old", role: "assistant", content: "", createdAt: 1 }];
  const summary = { role: "compactionSummary", summary: "earlier", tokensBefore: 1, timestamp: 1 };
  expect(order(restoreCompactedContext(history, { throughMessageId: "old", context: [summary, ...raw] }))).toEqual(["compactionSummary", ...paired]);
  // Pi's own parallel calls share one message and keep the order their results arrived in.
  expect(order([{ role: "assistant", content: "", createdAt: 1, rawMessage: [call("a", "b"), result("b"), result("a")] }]))
    .toEqual(["call a+call b", "result b", "result a"]);
});

describe("manual session compaction", () => {
  test("validates the command independently of auto-compaction settings", () => {
    expect(decodeCommand(JSON.stringify({ type: "session.compact", requestId: "request", sessionId: "session", model: "provider/model" }))?.type).toBe("session.compact");
    expect(decodeCommand(JSON.stringify({ type: "session.compact", requestId: "request", sessionId: "session" }))).toBeNull();
  });

  test("restores the compacted Pi context and only newer SQLite messages", () => {
    const history = [
      { id: "old-user", role: "user", content: "long old request", createdAt: 1 },
      { id: "old-assistant", role: "assistant", content: "long old answer", createdAt: 2 },
      { id: "new-user", role: "user", content: "follow up", createdAt: 3 },
    ];
    const summary = { role: "compactionSummary", summary: "old context", tokensBefore: 12, timestamp: 2 };
    const restored = restoreCompactedContext(history, { throughMessageId: "old-assistant", context: [summary] });
    expect(restored.map((message) => message.role)).toEqual(["compactionSummary", "user"]);
    const entries = createPiSessionEntries("C:/workspace", restored).slice(1);
    expect(entries.map((entry) => entry.type === "message" ? entry.message.role : entry.type)).toEqual(["compaction", "user"]);
    expect(buildSessionContext(entries).messages.map((message) => message.role)).toEqual(["compactionSummary", "user"]);
    expect(restoreCompactedContext(history, { throughMessageId: "deleted-message", context: [summary] })).toEqual(history);
  });

  test("zero retained tokens selects a cut point even in a short chat", () => {
    const entries = createPiSessionEntries("C:/workspace", [
      { role: "user", content: "short question", createdAt: 1 },
      { role: "assistant", content: "short answer", createdAt: 2 },
    ], { api: "openai-completions", provider: "demo", id: "model" });
    expect(findCutPoint(entries, 0, entries.length, 20_000).firstKeptEntryIndex).toBe(0);
    expect(findCutPoint(entries, 0, entries.length, 0).firstKeptEntryIndex).toBe(2);
  });

  test("calls Pi manual compaction with zero retained tokens even when auto-compaction is off", async () => {
    const adapter = new PiAdapter(() => {}, {}, undefined, undefined, { autoCompactionEnabled: false, compactionThreshold: 80 });
    const settings = SettingsManager.inMemory({ compaction: { enabled: false, keepRecentTokens: 20_000 } });
    (adapter as unknown as { sessionSettingsManagers: Map<string, SettingsManager> }).sessionSettingsManagers.set("session", settings);
    const summary = { role: "compactionSummary", summary: "short chat", tokensBefore: 10, timestamp: 2 };
    Object.assign(adapter, { getSession: async () => ({
      isIdle: true,
      model: { provider: "demo", id: "model" },
      compact: async () => {
        expect(settings.getCompactionSettings({ provider: "demo", id: "model" })).toMatchObject({ enabled: false, keepRecentTokens: 0 });
      },
      sessionManager: { getBranch: () => [] },
      messages: [summary],
    }) });
    expect(await adapter.compactSession("session", "C:/workspace", "demo/model")).toEqual([summary]);
    expect(settings.getCompactionKeepRecentTokens()).toBe(20_000);
  });

  test("real Pi compaction and checkpoint restore keep summaries and tool declarations in provider requests", async () => {
    const faux = fauxProvider({ provider: "qone-compaction", models: [{ id: "test-model" }] });
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerNativeProvider(faux.provider);
    const search = fauxToolCall("tool_search", { query: "weather" });
    const call = fauxToolCall("call_tool", { name: "mcp_weather", arguments: {} });
    const discovery = { role: "toolResult", toolName: search.name, toolCallId: search.id, isError: false,
      content: [{ type: "text", text: "REDUNDANT_SCHEMA" }], details: { matches: ["mcp_weather", "mcp_forecast"] } };
    const history = [
      { id: "old-user", role: "user", content: "Original request before compaction", createdAt: 1 },
      { id: "old-assistant", role: "assistant", content: "Original answer before compaction", createdAt: 2, rawMessage: [
        fauxAssistantMessage(search), discovery, fauxAssistantMessage(call),
        { role: "toolResult", toolName: call.name, toolCallId: call.id, isError: false, content: [{ type: "text", text: "ACTUAL_WEATHER_RESULT" }] },
        fauxAssistantMessage(fauxText("Original answer before compaction")),
      ] },
    ];
    let checkpoint: { throughMessageId: string; context: unknown[] } | undefined;
    const adapter = new PiAdapter(() => {}, {}, undefined,
      () => restoreCompactedContext(history, checkpoint),
      { autoCompactionEnabled: false, compactionThreshold: 80 });
    Object.assign(adapter, { modelRuntime: runtime });
    const summary = "Checkpoint summary: keep the project requirements.";
    const requests: TranscriptContext[] = [];
    faux.setResponses([
      (context) => {
        requests.push(context);
        return fauxAssistantMessage(fauxText(summary));
      },
      ...Array.from({ length: 2 }, () => (context: TranscriptContext) => {
        requests.push(context);
        return fauxAssistantMessage(fauxText("ok"));
      }),
    ]);
    const options = { cwd: process.cwd(), model: "qone-compaction/test-model" };
    try {
      const context = await adapter.compactSession("compaction", options.cwd, options.model);
      checkpoint = { throughMessageId: "old-assistant", context: JSON.parse(JSON.stringify(context)) };
      expect(context.some((message) => (message as { role: string }).role === "compactionSummary")).toBe(true);
      await adapter.run("compaction", "Continue after compaction", options, () => {});
      await adapter.disposeSession("compaction");
      await adapter.run("compaction", "Continue after restart", options, () => {});
      expect(requests).toHaveLength(3);
      const summaryInput = JSON.stringify(requests[0]!.messages);
      expect(summaryInput).toContain(history[0]!.content);
      expect(summaryInput).toContain("mcp_forecast");
      expect(summaryInput).toContain("ACTUAL_WEATHER_RESULT");
      expect(summaryInput).not.toContain("REDUNDANT_SCHEMA");
      expect(discovery.content[0]!.text).toBe("REDUNDANT_SCHEMA");
      for (const [index, prompt] of ["Continue after compaction", "Continue after restart"].entries()) {
        const request = JSON.stringify(requests[index + 1]!.messages);
        expect(request).toContain(summary);
        expect(request).toContain(prompt);
        expect(request).not.toContain(history[0]!.content);
        const tools = getCurrentTools(requests[index + 1]!.messages).map((tool) => tool.name);
        expect(tools).toContain("read");
        expect(tools).toContain("powershell");
        expect(tools).toContain("codemode");
        expect(tools).toContain("tool_search");
      }
      // Pi can retain the tail of a split turn. Reopening must preserve exactly
      // that compacted history, without reviving the summarized user request.
      const compactedHistory = (context: TranscriptContext) => context.messages
        .filter((message) => message.role !== "system").slice(0, -1);
      expect(compactedHistory(requests[2]!)).toEqual(compactedHistory(requests[1]!));
      expect(adapter.isRunning("compaction")).toBe(false);
    } finally {
      await adapter.disposeSession("compaction");
    }
  });
});
