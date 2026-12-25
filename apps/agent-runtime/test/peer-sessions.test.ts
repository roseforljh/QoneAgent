import { expect, test } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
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
  expect(done.toA).toMatchObject([{ content: "全部通过", communication: { peerSessionId: "b", peerKind: "result" } }]);
  // 只回一次；结果本身不再要求回复，不会来回弹。
  done.peers.observe({ type: "agent.completed", sessionId: "b", runId: "later", payload: answer("别的事") });
  done.peers.observe({ type: "agent.completed", sessionId: "a", runId: "woken-2", payload: answer("知道了") });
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
