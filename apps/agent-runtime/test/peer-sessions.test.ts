import { expect, test } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import { closeDb, MessageRepo, openDb, PeerHistoryRepo, SessionRepo, WorkspaceRepo } from "@qone/database";
import type { AgentCommunicationInfo, AssistantMessagePart } from "@qone/protocol";
import { PeerSessions, type PeerSessionHost } from "../src/peer-sessions";
import { isSubagentUpdatePrompt } from "../src/subagent-notifications";

type Row = { id: string; role: string; content: string; runId?: string; communication: string | null; parts: string | null; createdAt?: number };

function fixture() {
  const sessions = [
    { id: "a", title: "修登录", workspaceId: "w", updatedAt: Date.now() },
    { id: "b", title: "改测试", workspaceId: "w", updatedAt: Date.now() - 5 * 60_000 },
    { id: "side", title: "旁聊", workspaceId: "w", updatedAt: Date.now() },
    { id: "other", title: "别的项目", workspaceId: "x", updatedAt: Date.now() },
  ];
  const rows = new Map<string, Row[]>([["b", [
    { id: "1", role: "user", content: "重构 auth.ts", communication: null, parts: null },
    { id: "2", role: "assistant", content: "", runId: "r0", communication: null,
      parts: JSON.stringify([{ type: "tool-call", toolCallId: "t", toolName: "edit", args: { path: "src/auth.ts" }, messageSequence: 0, result: "ok" }] satisfies AssistantMessagePart[]) },
  ]]]);
  const state = { running: new Map<string, string>(), streaming: true, busy: new Set<string>(), wakeError: undefined as string | undefined, confirms: true, unfinished: false,
    queued: [] as { sessionId: string; prompt: string }[], woke: [] as { sessionId: string; content: string; communication: AgentCommunicationInfo }[] };
  const host: PeerSessionHost = {
    sessions: {
      get: (id: string) => sessions.find((session) => session.id === id) as never,
      listNonExecution: (workspaceId?: string) => sessions.filter((session) => session.workspaceId === workspaceId) as never,
    },
    messages: {
      add: ((sessionId: string, role: string, content: string, runId?: string, ..._rest: unknown[]) => {
        const communication = _rest[7] as AgentCommunicationInfo | undefined;
        const row = { id: crypto.randomUUID(), role, content, runId, communication: communication ? JSON.stringify(communication) : null, parts: null, createdAt: Date.now() };
        rows.set(sessionId, [...rows.get(sessionId) ?? [], row]);
        return row;
      }) as never,
      displayPage: ((sessionId: string, limit: number) => ({ rows: (rows.get(sessionId) ?? []).slice(-limit), hasMore: false })) as never,
      listMetaBySession: ((sessionId: string) => rows.get(sessionId) ?? []) as never,
    },
    history: {
      lastRequest: (sessionId) => rows.get(sessionId)?.filter((row) => row.role === "user" && !row.communication).at(-1)?.content,
      peerIds: () => [],
      mentioning: () => [],
    },
    confirmsLive: () => state.confirms,
    unfinished: () => state.unfinished,
    isSideConversation: (id) => id === "side",
    activeRunId: (id) => state.running.get(id),
    busy: (id) => state.running.has(id) || state.busy.has(id),
    liveParts: () => [{ type: "tool-call", toolCallId: "live", toolName: "powershell", args: { command: "bun test" }, messageSequence: 1 }],
    queueLive: (sessionId, prompt, runId) => {
      if (!state.streaming || state.running.get(sessionId) !== runId) return false;
      state.queued.push({ sessionId, prompt });
      return true;
    },
    wake: async (sessionId, _from, _prompt, content, communication) => {
      if (state.wakeError) return state.wakeError;
      state.woke.push({ sessionId, content, communication });
      host.messages.add(sessionId, "user", content, `woken-${state.woke.length}`, undefined, undefined, undefined, undefined, undefined, undefined, undefined, communication);
      return undefined;
    },
    publish: () => {},
  };
  return { peers: new PeerSessions(host), rows, state };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 5));
const answer = (text: string) => ({ message: { content: text, parts: [{ type: "text", text }] } });

test("lists and reads only other conversations of the same project", () => {
  const { peers, state } = fixture();
  state.running.set("b", "run-b");
  expect(peers.list("a").map((item) => [item.sessionId, item.status, item.lastRequest])).toEqual([["b", "running", "重构 auth.ts"]]);
  const read = peers.read("a", "b");
  expect(read.activity).toContain("user: 重构 auth.ts");
  expect(read.activity).toContain("edit path=src/auth.ts");
  expect(read.activity).toContain("now:\n  - powershell command=bun test (running)");
  expect(() => peers.read("a", "other")).toThrow();
  expect(() => peers.read("a", "side")).toThrow();
  expect(peers.tools("side")).toEqual([]);
  expect(peers.tools("a").map((tool) => tool.name)).toEqual(["project_sessions", "message_session"]);
});

test("project_sessions accepts empty list arguments even when a provider requires a string", async () => {
  const { peers } = fixture();
  const tool = peers.tools("a")[0]!;
  const call = async (args: { sessionId?: string }) => {
    const params = validateToolArguments(tool, { type: "toolCall", id: "list", name: tool.name, arguments: args });
    return (await tool.execute("list", params, undefined, undefined, {} as never)).details;
  };
  for (const args of [{}, { sessionId: "" }, { sessionId: " " }]) {
    expect(await call(args)).toEqual({ sessions: peers.list("a") });
  }
  expect(await call({ sessionId: "b" })).toMatchObject({ sessionId: "b", title: "改测试" });
  await expect(call({ sessionId: ":" })).rejects.toThrow('project_sessions({"sessionId":""})');
});

test("the conversations that drafted a file are found by it, not by a title that sounds related", async () => {
  const db = openDb(":memory:");
  try {
    const [sessions, messages] = [new SessionRepo(db), new MessageRepo(db)];
    const workspace = new WorkspaceRepo(db).upsert("SimpleNet", "C:/SimpleNet");
    const add = (title: string) => sessions.create(title, workspace.id).id;
    const [me, author, reviewer, related, namesake] = [add("方案讨论"), add("第三点直连配合测试"), add("五协议性能排名"), add("IP 检测代理"), add("别的总方案")];
    const call = (toolName: string, args: unknown, result: unknown = "ok"): AssistantMessagePart => ({ type: "tool-call", toolCallId: crypto.randomUUID(), toolName, args, messageSequence: 0, result });
    const reply = (id: string, ...parts: AssistantMessagePart[]) => messages.add(id, "assistant", "", undefined, undefined, undefined, undefined, parts);
    messages.add(author, "user", "将方案发给另一个会话讨论");
    reply(author, call("write", { path: "C:/Users/me/SimpleNet/docs/入口_总方案.md" }), call("edit", { path: "docs/入口_总方案.md" }));
    messages.add(reviewer, "user", "迁移代理");
    reply(reviewer, call("read", { Path: "C:\\Users\\me\\SimpleNet\\docs\\入口_总方案.MD" }));
    // 目录列表里出现文件名、别的目录里的同名文件，都不算做过这个文件。
    reply(related, call("ls", { path: "src" }, "docs/入口_总方案.md"));
    reply(namesake, call("edit", { path: "archive/入口_总方案.md" }));
    for (let i = 0; i < 8; i++) for (const [to, from] of [[author, reviewer], [reviewer, author]] as const)
      messages.add(to, "user", "同意", undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, { fromId: from, fromTitle: "", toId: to, toTitle: "", peerSessionId: from, peerKind: "result" });

    const peers = new PeerSessions({ sessions, messages, history: new PeerHistoryRepo(db), isSideConversation: () => false, activeRunId: () => undefined, busy: () => false, liveParts: () => undefined,
      queueLive: () => false, confirmsLive: () => false, unfinished: () => false, wake: async () => undefined, publish: () => {} });
    const find = async (about: string) => (await peers.tools(me)[0]!.execute("find", { sessionId: "", about }, undefined, undefined, {} as never)).details as { note?: string; sessions: { sessionId: string }[] };
    expect((await find('"D:\\Desktop\\SimpleNet\\docs\\入口_总方案.md"')).sessions).toMatchObject([
      { sessionId: author, lastRequest: "将方案发给另一个会话讨论", discussedWith: ["五协议性能排名"], uses: { write: 1, edit: 1 } },
      { sessionId: reviewer, lastRequest: "迁移代理", discussedWith: ["第三点直连配合测试"], uses: { read: 1 } },
    ]);
    expect((await find("入口_总方案.md")).sessions.map((item) => item.sessionId).sort()).toEqual([author, reviewer, namesake].sort());
    // 通配符按字面匹配；找不到时给出完整列表。
    expect(await find("入口%方案")).toMatchObject({ note: expect.any(String), sessions: { length: 4 } });
    // 会话间的消息再多，也不会把用户自己的最后一句挤掉。
    expect(peers.list(me).find((item) => item.sessionId === author)).toMatchObject({ lastRequest: "将方案发给另一个会话讨论", discussedWith: ["五协议性能排名"] });
  } finally { closeDb(db); }
});

test("a running conversation receives the message at its next step as a positioned card", async () => {
  const { peers, rows, state } = fixture();
  state.running.set("b", "run-b");
  expect((await peers.send("a", "b", "你的改动让 login.test.ts 挂了")).delivery).toBe("live");
  expect(state.queued[0]!.prompt).toContain("sessionId=a");
  expect(isSubagentUpdatePrompt({ role: "user", content: [{ type: "text", text: state.queued[0]!.prompt }], qoneInternal: true })).toBe(true);
  expect(rows.get("b")).toHaveLength(2);
  peers.observe({ type: "message.completed", sessionId: "b", runId: "run-b", payload: { message: { role: "user", content: [{ type: "text", text: state.queued[0]!.prompt }] } } });
  const card = rows.get("b")!.at(-1)!;
  expect(card.runId).toBe("run-b");
  expect(JSON.parse(card.communication!)).toMatchObject({ fromId: "a", toId: "b", peerSessionId: "a", partIndex: 1 });
});

test("an idle conversation starts a turn; one that is starting gets the message once it can", async () => {
  const { peers, state } = fixture();
  expect((await peers.send("a", "b", "请回退 auth.ts")).delivery).toBe("woke");
  expect(state.woke[0]).toMatchObject({ sessionId: "b", content: "请回退 auth.ts", communication: { peerSessionId: "a" } });

  state.running.set("b", "run-b");
  state.streaming = false;
  expect((await peers.send("a", "b", "第二条")).delivery).toBe("pending");
  state.streaming = true;
  await new Promise((resolve) => setTimeout(resolve, 1100));
  expect(state.queued.map((item) => item.prompt.includes("第二条"))).toEqual([true]);
});

test("a request always comes back: the final answer, a failure or a stop is forwarded unless a result was sent", async () => {
  const ended = async (type: string, payload: unknown, prepare?: (f: ReturnType<typeof fixture>) => Promise<unknown> | void) => {
    const f = fixture();
    await f.peers.send("a", "b", "请跑真机验证", "request");
    await prepare?.(f);
    f.peers.observe({ type, sessionId: "b", runId: "woken-1", payload });
    await tick();
    return { ...f, toA: f.state.woke.filter((item) => item.sessionId === "a") };
  };
  const done = await ended("agent.completed", answer("全部通过"));
  expect(done.toA).toMatchObject([{ content: "全部通过", communication: { peerSessionId: "b", peerKind: "answer" } }]);
  // 转发方自己也留一条记录，看得到发给了谁；只用于显示，不算收到的消息。
  const copy = done.rows.get("b")!.at(-1)!;
  expect(copy).toMatchObject({ content: "全部通过", runId: undefined });
  expect(JSON.parse(copy.communication!)).toEqual({ fromId: "b", fromTitle: "改测试", toId: "a", toTitle: "修登录", peerKind: "answer", peerSent: true });
  expect(done.peers.read("a", "b").activity).toContain("message to 修登录: 全部通过");
  // 同一个请求只回一次。
  done.peers.observe({ type: "agent.completed", sessionId: "b", runId: "later", payload: answer("别的事") });
  await tick();
  expect(done.state.woke).toHaveLength(2);

  expect((await ended("agent.failed", { message: "429 usage limit" })).toA[0]!.content).toContain("429 usage limit");
  expect((await ended("agent.cancelled", {})).toA).toHaveLength(1);
  // “收到”不算结果，明确发过结果则不重复。
  expect((await ended("agent.completed", answer("做完了"), (f) => f.peers.send("b", "a", "收到", "info"))).toA.map((item) => item.content)).toEqual(["收到", "做完了"]);
  expect((await ended("agent.completed", answer("做完了"), (f) => f.peers.send("b", "a", "结果如下", "result"))).toA.map((item) => item.content)).toEqual(["结果如下"]);
  // 反问发起方、或后台命令还在跑时，这一轮的话还不是结果。
  expect((await ended("agent.completed", answer("等你回答"), (f) => f.peers.send("b", "a", "用哪台手机？", "request"))).toA).toHaveLength(1);
  const working = await ended("agent.completed", answer("等后台命令"), (f) => { f.state.unfinished = true; });
  expect(working.toA).toEqual([]);
  working.state.unfinished = false;
  working.peers.observe({ type: "agent.completed", sessionId: "b", runId: "woken-by-command", payload: answer("最终结论") });
  await tick();
  expect(working.state.woke.at(-1)).toMatchObject({ sessionId: "a", content: "最终结论" });
});

test("a discussion runs for as many rounds as needed and closes only when both sides confirmed", async () => {
  const { peers, rows, state } = fixture();
  const end = async (sessionId: string, type = "agent.completed") => { peers.observe({ type, sessionId, runId: crypto.randomUUID(), payload: answer("说完了") }); await tick(); };
  await peers.send("a", "b", "请回退 auth.ts", "request");
  await peers.send("b", "a", "已回退", "result");
  await end("b");
  await peers.send("a", "b", "测试还是挂", "request");
  await end("a");
  await peers.send("b", "a", "补了夹具", "result");
  await end("b");
  expect(state.woke.map((item) => item.content)).toEqual(["请回退 auth.ts", "已回退", "测试还是挂", "补了夹具"]);
  // 双方都确认后关闭：空闲的对方只多一张卡片，不再跑一轮，下一轮带上这条消息。
  expect(await peers.send("a", "b", "没问题了", "agree")).toMatchObject({ delivery: "noted", settled: true });
  expect(rows.get("b")!.at(-1)!.content).toBe("没问题了");
  expect(peers.takeHeld("b")).toContain("this discussion is closed");
  await end("a");
  await end("b");
  expect(state.woke).toHaveLength(4);

  // 关闭后再提问题会重新打开。
  await peers.send("b", "a", "又发现一处", "request");
  await end("a");
  expect(state.woke.at(-1)).toMatchObject({ sessionId: "b", communication: { peerKind: "answer" } });
  // 运行时代转的回答不算对方已确认，先同意的一方要等它表态。
  expect(await peers.send("b", "a", "可以", "agree")).toMatchObject({ delivery: "woke", settled: false });
  expect(await peers.send("a", "b", "我也没问题", "agree")).toMatchObject({ delivery: "noted", settled: true });
});

test("a side that ends without a verdict is asked once; a stopped or failed side closes the discussion", async () => {
  const start = async () => {
    const f = fixture();
    await f.peers.send("a", "b", "请回退 auth.ts", "request");
    await f.peers.send("b", "a", "已回退", "result");
    const end = async (type = "agent.completed") => { f.peers.observe({ type, sessionId: "a", runId: crypto.randomUUID(), payload: answer("知道了") }); await tick(); };
    return { ...f, end, reminders: () => f.state.woke.filter((item) => item.communication.fromId === "qone") };
  };
  const silent = await start();
  await silent.end();
  expect(silent.reminders()).toMatchObject([{ sessionId: "a" }]);
  await silent.end();
  expect(silent.reminders()).toHaveLength(1);
  // 新的结果要重新表态。
  await silent.peers.send("a", "b", "还差一处", "request");
  await silent.peers.send("b", "a", "补上了", "result");
  await silent.end();
  expect(silent.reminders()).toHaveLength(2);

  const stopped = await start();
  await stopped.end("agent.cancelled");
  await stopped.end();
  expect(stopped.reminders()).toEqual([]);

  const working = await start();
  working.state.unfinished = true;
  await working.end();
  expect(working.reminders()).toEqual([]);

  const failed = fixture();
  await failed.peers.send("a", "b", "请回退 auth.ts", "request");
  failed.peers.observe({ type: "agent.failed", sessionId: "b", runId: "woken-1", payload: { message: "429" } });
  await tick();
  expect(failed.state.woke.at(-1)).toMatchObject({ sessionId: "a", communication: { peerKind: "aborted" } });
  failed.peers.observe({ type: "agent.completed", sessionId: "a", runId: "woken-2", payload: answer("对方没做完") });
  await tick();
  expect(failed.state.woke).toHaveLength(2);
});

test("agreement sent before reading the other side's latest message does not close the discussion", async () => {
  const { peers, state } = fixture();
  await peers.send("a", "b", "请回退 auth.ts", "request");
  await peers.send("b", "a", "已回退", "result");
  state.running.set("a", "run-a");
  await peers.send("b", "a", "更正：还有一处没回退", "result");
  expect(await peers.send("a", "b", "没问题", "agree")).toMatchObject({ delivery: "woke", settled: false });
});

test("a conversation expects another turn while an answer is worked on or a verdict is due, and not after both confirmed", async () => {
  const { peers, state } = fixture();
  await peers.send("a", "b", "请回退 auth.ts", "request");
  state.busy.add("b");
  expect(peers.expectsTurn("a")).toBe(true);
  // 对方已经停了也没有后续，就不再空等。
  state.busy.delete("b");
  expect(peers.expectsTurn("a")).toBe(false);
  await peers.send("b", "a", "已回退", "result");
  expect(peers.expectsTurn("a")).toBe(true);
  await peers.send("a", "b", "没问题了", "agree");
  expect(peers.expectsTurn("a")).toBe(false);
});

test("a message the running turn never read is delivered again, or opens the next turn after a stop", async () => {
  const race = fixture();
  race.state.running.set("b", "run-b");
  await race.peers.send("a", "b", "验证完成", "result");
  race.state.running.delete("b");
  race.peers.observe({ type: "agent.completed", sessionId: "b", runId: "run-b", payload: answer("等待回传") });
  await tick();
  expect(race.state.woke).toMatchObject([{ sessionId: "b", content: "验证完成" }]);
  expect(race.rows.get("b")!.filter((row) => row.content === "验证完成")).toHaveLength(1);

  const stopped = fixture();
  stopped.state.running.set("b", "run-b");
  await stopped.peers.send("a", "b", "验证完成", "result");
  stopped.state.running.delete("b");
  stopped.peers.observe({ type: "agent.cancelled", sessionId: "b", runId: "run-b", payload: {} });
  await tick();
  expect(stopped.state.woke).toEqual([]);
  expect(stopped.peers.takeHeld("b")).toContain("验证完成");
  expect(stopped.peers.takeHeld("b")).toBeUndefined();
});

test("a conversation that cannot start reports the failure to the sender", async () => {
  const { peers, state } = fixture();
  state.wakeError = "model missing";
  await expect(peers.send("a", "b", "hi")).rejects.toThrow("model missing");
});
