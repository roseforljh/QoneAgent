import { expect, test } from "bun:test";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { decodeCommand, type McpElicitationInfo, type RuntimeEvent } from "@qone/protocol";
import { McpElicitations } from "../src/mcp-elicitation";
import { PiAdapter } from "../src/pi-adapter";
import { handleRuntimeCommand } from "../src/runtime-commands";
import { SECRET_INPUT_TOOL, SecretInputs } from "../src/secret-input";

const sessionId = "secret-feedback";
const runId = "active";
const message = "先不用这个服务，换个方案";
function feedback(declineSecretId: string) {
  return decodeCommand(JSON.stringify({ type: "agent.steer", requestId: "feedback", queueItemId: "q", sessionId, runId, message, declineSecretId }))!;
}
function fixture() {
  const events: RuntimeEvent[] = [];
  const opened = Promise.withResolvers<McpElicitationInfo>();
  const send = (event: RuntimeEvent) => {
    events.push(event);
    if (event.type === "mcp.elicitations" && event.requests[0]) opened.resolve(event.requests[0]);
  };
  const elicitations = new McpElicitations(send, (id) => id === "child" ? sessionId : id);
  const services = {
    elicitations, send, pendingSteers: new Map(), sessionRepo: { get: () => ({ id: sessionId }) },
    messageRepo: { hasUserMessage: () => false }, goalRepo: { getBySession: () => undefined },
    runRepo: { listBySession: () => [{ id: runId, status: "running" }] },
    adapter: { isRunning: () => true, confirmsQueuedInput: () => true, sendToSession: async () => false },
  } as unknown as Parameters<typeof handleRuntimeCommand>[1];
  return { services, events, elicitations, prompt: opened.promise };
}

test("a chat reply releases the waiting secret tool and reaches the very next model request as user text", async () => {
  const { services, events, elicitations, prompt } = fixture();
  const secrets = new SecretInputs(elicitations);
  const adapter = new PiAdapter(() => {}, { secrets });
  services.adapter = adapter;
  const faux = fauxProvider({ provider: sessionId, models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  (adapter as unknown as { modelRuntime: ModelRuntime }).modelRuntime = runtime;
  let received: unknown[] = [];
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall(SECRET_INPUT_TOOL, { name: "API_KEY", message: "Enter key", env: true })),
    async (context) => { received = context.messages.slice(-2); return fauxAssistantMessage(fauxText("好")); },
  ]);
  const running = adapter.run(sessionId, "开始", { runId, cwd: process.cwd(), model: `${sessionId}/model`, permissionMode: "full" }, () => {});
  try {
    const opened = await Promise.race([running, prompt]);
    if (!opened) throw new Error("the secret prompt never opened");
    await handleRuntimeCommand(feedback(opened.id), services);
    expect(events.slice(1)).toEqual([{ type: "mcp.elicitations", requests: [] }, { type: "pong", requestId: "feedback" }]);
    await running;
    expect(received).toMatchObject([{ role: "toolResult" }, { role: "user", content: [{ type: "text", text: message }] }]);
    expect(JSON.stringify(received[0])).toContain("declined");
    expect(JSON.stringify(received[0])).not.toContain(message);
    expect(secrets.env(sessionId)).toEqual({});
  } finally {
    if (adapter.isRunning(sessionId)) adapter.stop(runId);
    await adapter.disposeSession(sessionId);
  }
});

test.each(["parallel", "sequential"] as const)("one chat reply skips every secret of a %s tool batch", async (mode) => {
  const { services, events, elicitations, prompt } = fixture();
  const secrets = new SecretInputs(elicitations, undefined, (id) => Boolean(services.pendingSteers.get(id)?.some((steer) => steer.declineSecretId)));
  const adapter = new PiAdapter(() => {}, { secrets: {
    env: (id) => secrets.env(id), wrap: (tool) => secrets.wrap(tool),
    tool: (...args) => ({ ...secrets.tool(...args), executionMode: mode }),
  } });
  services.adapter = adapter;
  const faux = fauxProvider({ provider: sessionId, models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  (adapter as unknown as { modelRuntime: ModelRuntime }).modelRuntime = runtime;
  let received: unknown[] = [];
  faux.setResponses([
    fauxAssistantMessage(["API_ID", "API_HASH"].map((name) => fauxToolCall(SECRET_INPUT_TOOL, { name, message: "Enter key", env: true }))),
    async (context) => { received = context.messages.slice(-3); return fauxAssistantMessage(fauxText("好")); },
  ]);
  const running = adapter.run(sessionId, "开始", { runId, cwd: process.cwd(), model: `${sessionId}/model`, permissionMode: "full" }, () => {});
  try {
    const opened = await Promise.race([running, prompt]);
    if (!opened) throw new Error("the secret prompt never opened");
    await Bun.sleep(20);
    const open = events.at(-1) as Extract<RuntimeEvent, { type: "mcp.elicitations" }>;
    expect(open.requests).toHaveLength(mode === "parallel" ? 2 : 1);
    await handleRuntimeCommand(feedback(opened.id), services);
    await running;
    expect(events.findLast((event) => event.type === "mcp.elicitations")).toEqual({ type: "mcp.elicitations", requests: [] });
    expect(received).toMatchObject([{ role: "toolResult" }, { role: "toolResult" }, { role: "user", content: [{ type: "text", text: message }] }]);
    for (const result of received.slice(0, 2)) expect(JSON.stringify(result)).toContain("declined");
  } finally {
    if (adapter.isRunning(sessionId)) adapter.stop(runId);
    await adapter.disposeSession(sessionId);
  }
});

test("a rejected or duplicate steer cannot dismiss a secret, another session, or an ordinary MCP form", async () => {
  const { services, events, elicitations } = fixture();
  const abort = new AbortController();
  const base = { serverId: "qone", serverName: "Qone", mode: "form" as const, sessionId, message: "question" };
  const secret = { ...base, secretTarget: { env: "KEY" } };
  const child = elicitations.request({ ...secret, sessionId: "child" }, abort.signal);
  const other = elicitations.request({ ...secret, sessionId: "other" }, abort.signal);
  const form = elicitations.request(base, abort.signal);
  const open = events.at(-1) as Extract<RuntimeEvent, { type: "mcp.elicitations" }>;
  const [first, second, third] = open.requests;
  elicitations.declineSecret(sessionId, second!.id);
  elicitations.declineSecret(sessionId, third!.id);
  await handleRuntimeCommand(feedback(first!.id), services);
  expect(events.at(-1)?.type).toBe("error");
  expect(events).toHaveLength(4);
  services.adapter.sendToSession = async () => true;
  await handleRuntimeCommand(feedback(first!.id), services);
  expect(await child).toEqual({ action: "decline" });
  expect(events.at(-2)).toEqual({ type: "mcp.elicitations", requests: [second, third] });
  const next = elicitations.request(secret, abort.signal);
  const latest = events.at(-1) as typeof open;
  await handleRuntimeCommand(feedback(latest.requests.at(-1)!.id), services);
  expect(events.at(-2)).toBe(latest);
  abort.abort();
  expect(await Promise.all([other, form, next])).toEqual(Array(3).fill({ action: "cancel" }));
});

test("unconfirmed runtime steers deliver once and dismiss the secret so feedback is never re-sent", async () => {
  const { services, events, elicitations } = fixture();
  const abort = new AbortController();
  const delivered: Array<{ sessionId: string; runId: string; queueItemId?: string }> = [];
  services.adapter.confirmsQueuedInput = () => false;
  services.adapter.sendToSession = async () => true;
  services.deliverSteer = (sid: string, rid: string) => {
    const item = services.pendingSteers.get(sid)?.shift();
    if (!services.pendingSteers.get(sid)?.length) services.pendingSteers.delete(sid);
    delivered.push({ sessionId: sid, runId: rid, queueItemId: item?.queueItemId });
  };
  const waiting = elicitations.request({ serverId: "qone", serverName: "Qone", mode: "form", sessionId, message: "token", secretTarget: { env: "TOKEN" } }, abort.signal);
  const opened = (events.at(-1) as Extract<RuntimeEvent, { type: "mcp.elicitations" }>).requests[0]!;
  await handleRuntimeCommand(feedback(opened.id), services);
  expect(await waiting).toEqual({ action: "decline" });
  expect(delivered).toEqual([{ sessionId, runId, queueItemId: "q" }]);
  expect(services.pendingSteers.size).toBe(0);
  expect(events.slice(-2)).toEqual([{ type: "mcp.elicitations", requests: [] }, { type: "pong", requestId: "feedback" }]);
});
