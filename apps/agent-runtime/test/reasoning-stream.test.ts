import { expect, test } from "bun:test";
import { PiAdapter } from "../src/pi-adapter";
import { ModelResponseTiming } from "../src/model-response-timing";
import { applyReasoningDelta, assistantPartsFromPiMessage, type AgentEvent, type AssistantMessagePart } from "@qone/protocol";
import { DatabaseSync as Database } from "node:sqlite";
import { openDb, closeDb, SessionRepo, RunRepo, MessageRepo } from "@qone/database";
import { snapshotDb } from "./db-snapshot";

test("reasoning stays separate and survives interruption and persistence", () => {
  let parts: AssistantMessagePart[] = [];
  parts = applyReasoningDelta(parts, { delta: "检查", contentIndex: 0 }, 10);
  parts = applyReasoningDelta(parts, { delta: "视频", contentIndex: 0 }, 10);
  expect(parts).toEqual([{ type: "reasoning", text: "检查视频", messageSequence: 10, contentIndex: 0 }]);
  const completed = assistantPartsFromPiMessage({ message: { role: "assistant", content: [
    { type: "thinking", thinking: "检查视频", thinkingSignature: "private-signature" },
    { type: "text", text: "结果" },
  ] } }, 10);
  expect(completed.map(p => p.type)).toEqual(["reasoning", "text"]);
  expect(JSON.stringify(completed)).not.toContain("private-signature");
  const db = openDb(":memory:");
  const session = new SessionRepo(db).create();
  const run = new RunRepo(db).create(session.id);
  new MessageRepo(db).addAssistant(session.id, "", run.id, undefined, parts);
  const snapshot = snapshotDb(db); closeDb(db);
  const reopened = openDb(snapshot);
  expect(JSON.parse(new MessageRepo(reopened).listBySession(session.id)[0]!.parts!)).toEqual(parts);
  closeDb(reopened);
});

test("timings reset per model turn and distinguish reasoning from answer deltas", () => {
  const timing = new ModelResponseTiming();
  timing.record("model.request.started", {}, 100);
  timing.record("message.started", { message: { role: "assistant" } }, 200);
  timing.record("message.reasoning.delta", { delta: "thought" }, 220);
  timing.record("message.delta", { delta: "answer" }, 300);
  expect(timing.record("message.completed", { message: { role: "assistant" } }, 350)).toEqual({ startedAt: 100, firstResponseAt: 200, firstTextAt: 300, completedAt: 350, textDeltas: 1, reasoningDeltas: 1 });
  timing.record("model.request.started", {}, 400);
  expect(timing.record("message.completed", { message: { role: "assistant" } }, 450)?.textDeltas).toBe(0);
});

for (const mode of ["streamed", "batched", "reasoning-only", "cancelled"]) test(`Google adapter reasoning: ${mode}`, async () => {
  const events: AgentEvent[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({ port: 0, async fetch(request) {
    if (!new URL(request.url).pathname.includes(":streamGenerateContent")) return Response.json({ models: [] });
    if (mode === "batched") expect(await request.json()).toMatchObject({ generationConfig: { thinkingConfig: { thinkingLevel: "XHIGH" } } });
    return new Response(new ReadableStream({ async start(controller) {
      const send = (parts: unknown[], finish = false) => controller.enqueue(encoder.encode(`data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts }, ...(finish ? { finishReason: "STOP" } : {}) }] })}\n\n`));
      if (mode === "reasoning-only") send([{ text: "检查视频", thought: true }], true);
      else if (mode === "cancelled") {
        send([{ text: "检查视频", thought: true }]);
        return; // Stay open until the client aborts.
      }
      else if (mode === "batched") send([{ text: "检查视频", thought: true }, { text: "结果" }], true);
      else {
        send([{ text: "检查", thought: true }]);
        await Bun.sleep(60);
        send([{ text: "视频", thought: true }]);
        await Bun.sleep(60);
        expect(events.some(e => e.type === "message.reasoning.delta")).toBe(true);
        expect(events.some(e => e.type === "message.delta")).toBe(false);
        send([{ text: "结果" }], true);
      }
      controller.close();
    } }), { headers: { "Content-Type": "text/event-stream" } });
  } });
  const adapter = new PiAdapter((event) => {
    events.push(event);
    if (mode === "cancelled" && event.type === "message.reasoning.delta") queueMicrotask(() => adapter.stop("reason-run"));
  });
  try {
    await adapter.setSecret("model.apiKey:reason-test", "test-key");
    const model = mode === "batched" ? "gemini-4-hydrogen" : "gemini-test";
    const id = `reason-test/${model}`;
    await adapter.configureModels([{ id, provider: "reason-test", model, enabled: true, updatedAt: 0,
      config: { apiType: "google", baseUrl: `http://127.0.0.1:${server.port}/v1beta`, autoMetadata: false, input: ["text"], output: ["text"], reasoning: true, contextWindow: 32000, maxTokens: 2048 } }]);
    const pending = adapter.run("reason-session", "测试", { model: id, runId: "reason-run", thinking: mode === "batched" ? "xhigh" : "high" }, () => {});
    await pending;
    expect(events.filter(e => e.type === "message.reasoning.delta").map(e => (e.payload as { delta: string }).delta).join("")).toBe("检查视频");
    expect(events.some(e => e.type === "model.request.started")).toBe(true);
    expect(events.some(e => e.type === "model.response.timing")).toBe(true);
    const final = events.findLast(e => e.type === "message.completed" && (e.payload as any).message?.role === "assistant");
    expect(assistantPartsFromPiMessage(final?.payload, 1).map(p => p.type)).toEqual(mode === "reasoning-only" || mode === "cancelled" ? ["reasoning"] : ["reasoning", "text"]);
  } finally { await adapter.disposeSession("reason-session"); server.stop(true); }
});

test("a rate-limited model request reports its HTTP status and clears it after provider recovery", async () => {
  const events: AgentEvent[] = [];
  let calls = 0;
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({ data: [] });
    if (++calls === 1) return Response.json({ error: { message: "rate limit exceeded" } }, {
      status: 429, headers: { "retry-after-ms": "1", "x-private": "not-for-the-ui" },
    });
    return new Response(`data: ${JSON.stringify({ id: "answer", choices: [{ index: 0, delta: { content: "recovered" }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`, {
      headers: { "Content-Type": "text/event-stream" },
    });
  } });
  const adapter = new PiAdapter((event) => events.push(event));
  try {
    await adapter.setSecret("model.apiKey:retry-test", "test-key");
    await adapter.configureModels([{ id: "retry-test/local", provider: "retry-test", model: "local", enabled: true, updatedAt: 0,
      config: { apiType: "openai-compatible", baseUrl: `http://127.0.0.1:${server.port}/v1`, input: ["text"], output: ["text"] } }]);
    await adapter.run("retry-session", "test", { model: "retry-test/local", runId: "retry-run" }, () => {});
    expect(calls).toBe(2);
    expect(events.filter((event) => event.type === "model.request.response").map((event) => [event.runId, event.payload]))
      .toEqual([["retry-run", { status: 429 }]]);
    const firstRetry = events.findIndex((event) => event.type === "model.request.retry" && (event.payload as { attempt?: number }).attempt === 1);
    expect(firstRetry).toBeGreaterThan(events.findIndex((event) => event.type === "model.request.response"));
    expect(events.findLastIndex((event) => event.type === "model.request.started")).toBeGreaterThan(firstRetry);
    expect(events.some((event) => event.type === "message.delta" && (event.payload as { delta?: string }).delta === "recovered")).toBe(true);
  } finally { await adapter.disposeSession("retry-session"); server.stop(true); }
});

test("Google adapter retries a reasoning-only truncated stream with minimal thinking", async () => {
  const requests: unknown[] = [];
  const encoder = new TextEncoder();
  const server = Bun.serve({ port: 0, async fetch(request) {
    if (!new URL(request.url).pathname.includes(":streamGenerateContent")) return Response.json({ models: [] });
    requests.push(await request.text());
    const retry = requests.length > 1;
    const body = `data: ${JSON.stringify({ candidates: [{ content: { role: "model", parts: retry ? [{ text: "恢复成功" }] : [{ text: "只思考", thought: true }] }, ...(retry ? { finishReason: "STOP" } : {}) }] })}\n\n`;
    return new Response(new ReadableStream({ start(controller) {
      controller.enqueue(encoder.encode(body));
      controller.close();
    } }), { headers: { "Content-Type": "text/event-stream" } });
  } });
  const events: AgentEvent[] = [];
  const adapter = new PiAdapter((event) => events.push(event));
  try {
    await adapter.setSecret("model.apiKey:recovery-test", "test-key");
    await adapter.configureModels([{ id: "recovery-test/gemini-test", provider: "recovery-test", model: "gemini-test", enabled: true, updatedAt: 0,
      config: { apiType: "google", baseUrl: `http://127.0.0.1:${server.port}/v1beta`, autoMetadata: false, input: ["text"], output: ["text"], reasoning: true, contextWindow: 32000, maxTokens: 2048 } }]);
    await adapter.run("recovery-session", "测试", { model: "recovery-test/gemini-test", runId: "recovery-run", thinking: "high" }, () => {});
    expect(requests).toHaveLength(2);
    expect(events.filter((event) => event.type === "message.delta").map((event) => (event.payload as { delta: string }).delta).join(""))
      .toBe("恢复成功");
  } finally { await adapter.disposeSession("recovery-session"); server.stop(true); }
});
