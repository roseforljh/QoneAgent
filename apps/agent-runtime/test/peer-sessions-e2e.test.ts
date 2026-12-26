import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeDb, ConfigFile, MessageRepo, ModelConfigRepo, openDb, RunRepo, SessionRepo, WorkspaceRepo } from "@qone/database";
import type { RuntimeCommand, RuntimeEvent } from "@qone/protocol";

test("two conversations of one project negotiate over several rounds until both confirm, through live and idle messages", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "qone-peer-e2e-"));
  const marker = path.join(directory, "note.txt");
  await Bun.write(marker, "NOTE");
  let aStep = 0, bStep = 0;
  let pongSent!: () => void;
  const bReplied = new Promise<void>((resolve) => { pongSent = resolve; });
  const observations: string[] = [], errors: string[] = [];
  const sse = (delta: object, reason = "stop") => new Response([
    `data: ${JSON.stringify({ id: crypto.randomUUID(), object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    `data: ${JSON.stringify({ id: "finish", object: "chat.completion.chunk", created: 1, model: "model", choices: [{ index: 0, delta: {}, finish_reason: reason }] })}\n\n`,
    "data: [DONE]\n\n",
  ].join(""), { headers: { "Content-Type": "text/event-stream" } });
  const tool = (name: string, args: object) => sse({ role: "assistant", tool_calls: [{ index: 0, id: crypto.randomUUID(), type: "function", function: { name, arguments: JSON.stringify(args) } }] }, "tool_calls");
  const ids = { a: "", b: "" };
  const server = Bun.serve({ hostname: "127.0.0.1", port: 0, async fetch(request) {
    if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({ data: [] });
    try {
      const body = await request.json() as { model: string; messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
      const users = body.messages.filter((message) => message.role === "user").map((message) => JSON.stringify(message.content)).join("\n");
      const transcript = JSON.stringify(body.messages);
      if (users.includes("PEER_PING")) {
        // B last ran before this startup: it keeps its own model, not the sender's.
        expect(body.model).toBe("model-b");
        switch (bStep++) {
          case 0:
            expect(users).toContain(`sessionId=${ids.a}`);
            observations.push("idle-b-woken");
            return tool("message_session", { sessionId: ids.a, message: "PEER_PONG: I will revert auth.ts", kind: "result" });
          case 1:
            pongSent();
            return sse({ role: "assistant", content: "B_DONE" });
          case 2:
            expect(users).toContain("PEER_DISPUTE");
            observations.push("b-second-round");
            return tool("message_session", { sessionId: ids.a, message: "PEER_FIXED: fixture updated too", kind: "result" });
          case 3: return sse({ role: "assistant", content: "B_DONE_2" });
          default: throw new Error(`unexpected B step ${bStep}`);
        }
      }
      switch (aStep++) {
        case 0:
          expect(body.tools?.map((item) => item.function.name)).toEqual(expect.arrayContaining(["project_sessions", "message_session"]));
          return tool("project_sessions", {});
        case 1:
          expect(transcript).toContain(ids.b);
          expect(transcript).toContain("改测试");
          expect(transcript).not.toContain("别的项目");
          return tool("project_sessions", { sessionId: ids.b });
        case 2:
          expect(transcript).toContain("重构 auth.ts");
          observations.push("a-read-b");
          return tool("message_session", { sessionId: ids.b, message: "PEER_PING: your auth.ts change breaks login.test.ts", kind: "request" });
        case 3:
          await bReplied;
          return tool("read", { path: marker });
        case 4:
          expect(users).toContain("PEER_PONG");
          observations.push("running-a-received-reply");
          await turns(ids.b, 1);
          return tool("message_session", { sessionId: ids.b, message: "PEER_DISPUTE: login.test.ts still fails", kind: "request" });
        case 5: return sse({ role: "assistant", content: "A_WAITS" });
        case 6:
          expect(users).toContain("PEER_FIXED");
          await turns(ids.b, 2);
          return tool("message_session", { sessionId: ids.b, message: "PEER_AGREE: tests pass", kind: "agree" });
        case 7:
          expect(transcript).toContain("Both sides have confirmed");
          observations.push("both-confirmed");
          return sse({ role: "assistant", content: "A_DONE" });
        default: throw new Error(`unexpected A step ${aStep}: ${transcript.slice(-800)}`);
      }
    } catch (error) { errors.push(String(error)); pongSent(); return new Response(String(error), { status: 500 }); }
  } });
  const database = path.join(directory, "agent.db");
  const db = openDb(database);
  const workspace = new WorkspaceRepo(db).upsert("E2E", directory);
  const sessions = new SessionRepo(db);
  ids.a = sessions.create("修登录", workspace.id).id;
  ids.b = sessions.create("改测试", workspace.id).id;
  sessions.create("别的项目", new WorkspaceRepo(db).upsert("Other", os.tmpdir()).id);
  new MessageRepo(db).add(ids.b, "user", "重构 auth.ts");
  const runs = new RunRepo(db);
  const previous = runs.create(ids.b);
  runs.setModel(previous.id, "peer-e2e/model-b");
  runs.finish(previous.id, "completed");
  const models = new ModelConfigRepo(new ConfigFile(path.join(directory, "settings.json")));
  for (const model of ["model", "model-b"]) models.upsert({ provider: "peer-e2e", model, enabled: true, config: {
    apiType: "openai-compatible", baseUrl: `http://127.0.0.1:${server.port}/v1`, thinking: "none",
    contextWindow: 128000, maxTokens: 8192, input: ["text"], output: ["text"],
  } });
  closeDb(db);
  const child = Bun.spawn([Bun.which("bun")!, "run", "src/index.ts"], {
    cwd: path.resolve(import.meta.dir, ".."), stdin: "pipe", stdout: "pipe", stderr: "pipe",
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
      for (const line of lines) if (line.trim()) {
        const value = JSON.parse(line);
        events.push(...(Array.isArray(value) ? value : [value]) as RuntimeEvent[]);
      }
    }
  })();
  const stderr = new Response(child.stderr).text();
  const send = async (command: RuntimeCommand) => { child.stdin.write(`${JSON.stringify(command)}\n`); await child.stdin.flush(); };
  const completed = (sessionId: string) => events.filter((event) => event.type === "agent.event" && event.event.type === "agent.completed" && event.event.sessionId === sessionId).length;
  const turns = async (sessionId: string, count: number) => { while (completed(sessionId) < count) await Bun.sleep(5); };
  const wait = async (predicate: () => boolean) => {
    const deadline = Date.now() + 20000;
    while (!predicate()) {
      if (errors.length || Date.now() > deadline) throw new Error(JSON.stringify({ errors, observations, aStep, bStep }));
      await Bun.sleep(5);
    }
  };
  try {
    await send({ type: "secret.set", requestId: "key", key: "model.apiKey:peer-e2e", value: "local-test-only" });
    await wait(() => events.some((event) => event.type === "secret.saved"));
    await send({ type: "agent.run", requestId: "start", sessionId: ids.a, message: "PEER_E2E_A: tests fail, find out why", model: "peer-e2e/model", permissionMode: "full" });
    await wait(() => observations.includes("both-confirmed"));
    // Long enough for a further turn to show up: none may start once both confirmed.
    await Bun.sleep(1500);
    expect(errors).toEqual([]);
    expect(observations).toEqual(["a-read-b", "idle-b-woken", "running-a-received-reply", "b-second-round", "both-confirmed"]);
    expect([aStep, bStep]).toEqual([8, 4]);
    // Four turns ended, but the user gave one task, to A.
    const notices = events.flatMap((event) => event.type === "agent.event" && event.event.notice ? [[event.event.sessionId, event.event.notice]] : []);
    expect(notices).toEqual([[ids.a, "completed"]]);
    const check = openDb(database);
    const messages = new MessageRepo(check);
    const card = (sessionId: string, text: string) => messages.listForDisplay(sessionId).find((row) => row.content.startsWith(text));
    expect(JSON.parse(card(ids.b, "PEER_PING")!.communication!)).toMatchObject({ fromId: ids.a, toId: ids.b, peerSessionId: ids.a, fromTitle: "修登录" });
    const reply = card(ids.a, "PEER_PONG")!;
    expect(JSON.parse(reply.communication!)).toMatchObject({ fromId: ids.b, peerSessionId: ids.b });
    expect(typeof JSON.parse(reply.communication!).partIndex).toBe("number");
    expect(JSON.parse(card(ids.b, "PEER_AGREE")!.communication!)).toMatchObject({ fromId: ids.a, peerKind: "agree" });
    closeDb(check);
  } finally {
    pongSent(); child.kill(); await child.exited; await output; await stderr;
    server.stop(true);
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 60000);
