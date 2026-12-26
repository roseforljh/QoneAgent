import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeDb, ConfigFile, ModelConfigRepo, openDb, SessionRepo, WorkspaceRepo } from "@qone/database";
import type { RuntimeCommand, RuntimeEvent } from "@qone/protocol";

type Body = { messages: { role: string; content: unknown }[]; tools?: unknown[]; reasoning_effort?: string };

test("a conversation woken by a peer after a restart keeps its cached prefix, and its answer reaches the requester", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "qone-peer-cache-"));
  const ids = { a: "", b: "" };
  const requests: Body[] = [];
  let sent = false, forwarded = "";
  const sse = (delta: object, reason = "stop") => new Response([
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "1", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join(""), { headers: { "Content-Type": "text/event-stream" } });
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({ data: [] });
    const body = await request.json() as Body;
    const transcript = JSON.stringify(body.messages);
    // Title requests carry no tools.
    if (body.tools?.length && transcript.includes("USER_B_FIRST")) requests.push(body);
    else if (body.tools?.length && transcript.includes("USER_A") && !sent) {
      sent = true;
      return sse({ role: "assistant", tool_calls: [{ index: 0, id: "call", type: "function", function: { name: "message_session", arguments: JSON.stringify({ sessionId: ids.b, message: "PEER_PING", kind: "request" }) } }] }, "tool_calls");
    }
    else if (body.tools?.length && transcript.includes("Message (answer)")) forwarded = transcript;
    return sse({ role: "assistant", content: transcript.includes("USER_B_FIRST") && transcript.includes("PEER_PING") ? "B_FINAL_ANSWER" : "DONE" });
  } });
  const database = path.join(directory, "agent.db");
  const db = openDb(database);
  const workspace = new WorkspaceRepo(db).upsert("E2E", directory);
  ids.a = new SessionRepo(db).create("A", workspace.id).id;
  ids.b = new SessionRepo(db).create("B", workspace.id).id;
  closeDb(db);
  const settings = new ConfigFile(path.join(directory, "settings.json"));
  new ModelConfigRepo(settings).upsert({ provider: "peer-cache", model: "model", enabled: true, config: {
    apiType: "openai-compatible", baseUrl: `http://127.0.0.1:${server.port}/v1`, thinking: "none",
    contextWindow: 128000, maxTokens: 8192, input: ["text"], output: ["text"],
  } });
  settings.update<Record<string, unknown>>("preferences", (value = {}) => ({ ...value, "servers.list": [
    { id: "srv", name: "prod", host: "203.0.113.10", port: 22, username: "root", auth: { kind: "agent" }, status: "ready", createdAt: 0 },
  ] }));

  /** Runs one turn in a fresh runtime process, like an app restart between calls. */
  const turn = async (command: Extract<RuntimeCommand, { type: "agent.run" }>, done: string[], settled = () => true) => {
    const child = Bun.spawn([Bun.which("bun")!, "run", "src/index.ts"], {
      cwd: path.resolve(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "ignore",
      env: { ...Bun.env, QONE_DATA_DIR: directory, QONE_DB: database, APPDATA: directory,
        QONE_LOG_DIR: path.join(directory, "logs"), QONE_PLUGINS_DIR: path.join(directory, "plugins") },
    });
    const events: RuntimeEvent[] = [];
    const output = (async () => {
      let buffer = "";
      const decoder = new TextDecoder();
      for await (const bytes of child.stdout) {
        buffer += decoder.decode(bytes, { stream: true });
        const lines = buffer.split("\n"); buffer = lines.pop()!;
        for (const line of lines) if (line.trim()) events.push(...[JSON.parse(line)].flat() as RuntimeEvent[]);
      }
    })();
    const send = async (value: RuntimeCommand) => { child.stdin.write(`${JSON.stringify(value)}\n`); await child.stdin.flush(); };
    const wait = async (predicate: () => boolean) => {
      const deadline = Date.now() + 20_000;
      while (!predicate()) {
        if (Date.now() > deadline) throw new Error(JSON.stringify(events.filter((event) => event.type === "error")));
        await Bun.sleep(5);
      }
    };
    try {
      await send({ type: "secret.set", requestId: "key", key: "model.apiKey:peer-cache", value: "local-test-only" });
      await wait(() => events.some((event) => event.type === "secret.saved"));
      await send(command);
      await wait(() => done.every((id) => events.some((event) => event.type === "agent.event" && event.event.type === "agent.completed" && event.event.sessionId === id)) && settled());
    } finally { child.kill(); await child.exited; await output; }
  };

  try {
    await turn({ type: "agent.run", requestId: "b", sessionId: ids.b, message: "USER_B_FIRST", model: "peer-cache/model", permissionMode: "full", serverIds: ["srv"] }, [ids.b]);
    await turn({ type: "agent.run", requestId: "a", sessionId: ids.a, message: "USER_A", model: "peer-cache/model", permissionMode: "full", serverIds: [] }, [ids.a, ids.b], () => Boolean(forwarded));
    // B only wrote its answer and never called message_session; the runtime forwards it.
    expect(forwarded).toContain("B_FINAL_ANSWER");
    expect(requests).toHaveLength(2);
    const [before, woken] = requests as [Body, Body];
    expect(JSON.stringify(before.messages)).toContain("203.0.113.10");
    expect(JSON.stringify(woken.messages.at(-1))).toContain("PEER_PING");
    expect(woken.messages.slice(0, before.messages.length)).toEqual(before.messages);
    expect(JSON.stringify(woken.tools)).toBe(JSON.stringify(before.tools));
    expect(woken.reasoning_effort).toBe(before.reasoning_effort);
  } finally {
    server.stop(true);
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 60_000);
