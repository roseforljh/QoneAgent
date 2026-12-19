import { expect, test } from "bun:test";
import { validateToolArguments } from "@earendil-works/pi-ai";
import type { AgentCommunicationInfo, AssistantMessagePart } from "@qone/protocol";
import { PeerSessions, type PeerSessionHost } from "../src/peer-sessions";
import { isSubagentUpdatePrompt } from "../src/subagent-notifications";

type Row = { id: string; role: string; content: string; runId?: string; communication: string | null; parts: string | null };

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
  const state = { running: new Map<string, string>(), streaming: true, busy: new Set<string>(), wakeError: undefined as string | undefined,
    queued: [] as { sessionId: string; prompt: string }[], woke: [] as { sessionId: string; content: string; communication: AgentCommunicationInfo }[] };
  const host: PeerSessionHost = {
    sessions: {
      get: (id: string) => sessions.find((session) => session.id === id) as never,
      listNonExecution: (workspaceId?: string) => sessions.filter((session) => session.workspaceId === workspaceId) as never,
    },
    messages: {
      add: ((sessionId: string, role: string, content: string, runId?: string, ..._rest: unknown[]) => {
        const communication = _rest[7] as AgentCommunicationInfo | undefined;
        const row = { id: crypto.randomUUID(), role, content, runId, communication: communication ? JSON.stringify(communication) : null, parts: null };
        rows.set(sessionId, [...rows.get(sessionId) ?? [], row]);
        return row;
      }) as never,
      displayPage: ((sessionId: string, limit: number) => ({ rows: (rows.get(sessionId) ?? []).slice(-limit), hasMore: false })) as never,
    },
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
      return undefined;
    },
    publish: () => {},
  };
  return { peers: new PeerSessions(host), rows, state };
}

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

test("a conversation that cannot start reports the failure to the sender", async () => {
  const { peers, state } = fixture();
  state.wakeError = "model missing";
  await expect(peers.send("a", "b", "hi")).rejects.toThrow("model missing");
});
