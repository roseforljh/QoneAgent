import { afterEach, beforeEach, expect, test } from "bun:test";
import { commands, emit, resetHarness, useStore } from "./helpers/chat-store-harness";
import { composerDrafts } from "../src/lib/composer-drafts";
import { getThreadScrollState } from "../src/lib/thread-scroll-state";
import { HISTORY_PAGE_SIZE, loadEarlier } from "../src/store/message-pages";
import { cancelDeferredHandshakeCommands } from "../src/lib/session-prefetch";
import { switchSessionState } from "../src/lib/session-execution-state";

const initial = useStore.getState();
const chat = (id: string, at = 1) => ({ id, workspaceId: `ws-${id}`, title: id, createdAt: at, updatedAt: at });
const page = { hasMore: true, runs: [], toolCalls: [], subagents: [] };
const message = (id: string) => ({ id, sessionId: "a", content: id, role: "user", createdAt: 1 });
const latest = (type: string) => commands.findLast(cmd => cmd.type === type)!;
beforeEach(() => {
  resetHarness();
  useStore.setState({ connected: true, sessions: [], currentSessionId: undefined, sessionsLoaded: false,
    runtimeCapabilities: ["session.snapshot", "session.pages"], backgroundSessions: {} });
});
afterEach(() => { cancelDeferredHandshakeCommands(); useStore.setState(initial, true); });

test("startup refreshes a shared workspace once and restores child tool results without changing idle sidebar rows", () => {
  useStore.setState({ currentWorkspaceId: undefined, runningSessionIds: [] });
  emit({ type: "workspace.list", workspaces: [{ id: "ws-a", name: "A", path: "a", createdAt: 1, updatedAt: 1 }] });
  emit({ type: "session.list", sessions: [chat("a")] });
  for (const type of ["workspace.files", "workspace.git"]) expect(commands.filter(cmd => cmd.type === type)).toHaveLength(1);
  const idle = useStore.getState().runningSessionIds;
  const tool = { type: "tool-call" as const, toolName: "read", toolCallId: "t", args: {}, messageSequence: 1 };
  const child = { id: "child", parentSessionId: "a", parentRunId: "run", toolCallId: "dispatch", depth: 1, title: "child", task: "task",
    status: "completed" as const, startedAt: 1, content: "", parts: [{ ...tool, result: "restored" }], turnCount: 1, retryCount: 0,
    messages: [{ id: "answer", sequence: 1, role: "assistant" as const, content: "", parts: [tool], createdAt: 2 }] };
  emit({ type: "session.messages", requestId: latest("session.snapshot").requestId, sessionId: "a", messages: [message("1")], page: { ...page, subagents: [child] } });
  expect(useStore.getState().subagents[0]?.messages?.[0]?.parts).toEqual(child.parts);
  expect(useStore.getState().runningSessionIds).toBe(idle);
});

test("first page unlocks the sidebar; search can open unseen sessions, and only completion prunes", async () => {
  await useStore.getState().send({ type: "ping", requestId: "start" });
  expect(latest("ping")).toMatchObject({ historyPageSize: HISTORY_PAGE_SIZE });
  emit({ type: "pong", requestId: "start", capabilities: ["session.snapshot", "session.pages"] });
  cancelDeferredHandshakeCommands();
  const first = latest("session.list");
  expect(first).toHaveProperty("pageSize");
  const anchor = getThreadScrollState("old");
  composerDrafts.set("old", { text: "keep", attachments: [] });
  composerDrafts.set("absent", { text: "obsolete", attachments: [] });
  const next = { updatedAt: 5, rowid: 3 };
  emit({ type: "session.list", sessions: [chat("a", 6), chat("remove", 5)], page: { requestId: first.requestId, next } });
  expect(useStore.getState()).toMatchObject({ sessionsLoaded: true, currentSessionId: "a" });
  expect(latest("session.snapshot")).toMatchObject({ sessionId: "a", pageSize: HISTORY_PAGE_SIZE });
  expect(composerDrafts.get("absent")?.text).toBe("obsolete");
  useStore.setState({ activeSearchQuery: "old" });
  emit({ type: "session.search", requestId: "search", query: "old", results: [{ session: chat("old"), match: "title" }] });
  useStore.getState().selectSession("old");
  expect(useStore.getState().currentWorkspaceId).toBe("ws-old");
  emit({ type: "session.deleted", sessionId: "remove" });
  emit({ type: "session.renamed", session: { ...chat("moved", 9), title: "changed" } });
  await Bun.sleep(5);
  const second = latest("session.list");
  expect(second).toMatchObject({ before: next });
  emit({ type: "session.list", sessions: [chat("wrong")], page: { requestId: first.requestId } });
  expect(useStore.getState().currentSessionId).toBe("old");
  emit({ type: "session.list", sessions: [chat("old"), chat("moved"), chat("remove")],
    sideChats: [{ ...chat("side"), sideChat: { parentSessionId: "old", boundaryMessageId: "edge" } }], page: { requestId: second.requestId } });
  expect(useStore.getState().sessions.map(item => item.title)).toEqual(["changed", "a", "old"]);
  expect(useStore.getState().sideChats.side?.sideChat?.parentSessionId).toBe("old");
  expect(useStore.getState().currentSessionId).toBe("old");
  expect(commands.filter(cmd => cmd.type === "session.snapshot")).toHaveLength(2);
  expect(composerDrafts.get("old")?.text).toBe("keep");
  expect(composerDrafts.get("absent")).toBeUndefined();
  expect(getThreadScrollState("old")).toBe(anchor);
});

test("scrolling prepends once, keeps live state and markers, and a moving tail cannot drop prior pages", () => {
  useStore.setState({ currentSessionId: "a" });
  const tail = { type: "session.messages" as const, sessionId: "a", messages: [message("3"), message("4")], page };
  emit(tail);
  useStore.setState({ running: true, activeRunId: "live", streaming: "writing", queueLoadedSessionId: "a" });
  loadEarlier(useStore); loadEarlier(useStore);
  expect(commands).toHaveLength(1);
  const requestId = latest("session.messages").requestId;
  expect(commands[0]).toMatchObject({ beforeMessageId: "3", pageSize: HISTORY_PAGE_SIZE });
  const older = { ...tail, requestId, messages: [message("1"), message("2"), message("3")],
    page: { ...page, beforeMessageId: "3", hasMore: false, runs: [{ id: "old", sessionId: "a", status: "completed" as const }] },
    compactions: [{ id: "manual", throughMessageId: "2", status: "completed" as const, source: "manual" as const, createdAt: 1 }] };
  emit({ ...older, requestId: "stale" });
  expect(useStore.getState().messages).toHaveLength(2);
  emit(older); emit(older);
  expect(useStore.getState()).toMatchObject({ streaming: "writing", running: true, activeRunId: "live", queueLoadedSessionId: "a" });
  expect(useStore.getState().runs[0]?.id).toBe("old");
  expect(useStore.getState().messages.map(m => m.id)).toEqual(["1", "2", "3", "4"]);
  expect(useStore.getState().historyBefore).toBeUndefined();
  emit({ ...tail, messages: [message("4"), message("5")] });
  expect(useStore.getState().messages.map(m => m.id)).toEqual(["1", "2", "3", "4", "5"]);
  expect(useStore.getState().compactions.map(m => m.id)).toEqual(["manual"]);
  expect(useStore.getState().historyBefore).toBeUndefined();
  emit({ ...tail, page: { ...page, reset: true } });
  expect(useStore.getState().messages.map(m => m.id)).toEqual(["3", "4"]);
  expect(useStore.getState().compactions).toHaveLength(0);
});

test("a split run waits for its complete parts before aligning legacy tool names, without duplicating calls on refresh", () => {
  useStore.setState({ currentSessionId: "a" });
  const runId = "run";
  const reply = (id: string) => ({ ...message(id), role: "assistant", runId,
    parts: [{ type: "tool-call" as const, toolName: "read", toolCallId: `part-${id}`, args: {}, messageSequence: Number(id) }] });
  const toolCalls = [1, 2].map(n => ({ id: `db-${n}`, runId, toolName: "read", status: "success", startedAt: n }));
  const tail = { type: "session.messages" as const, sessionId: "a", messages: [reply("2")], page: { ...page, toolCalls } };
  emit(tail);
  expect(useStore.getState().toolCalls.map(call => call.toolCallId)).toEqual(["db-1", "db-2"]);
  loadEarlier(useStore);
  emit({ ...tail, requestId: latest("session.messages").requestId, messages: [reply("1")], page: { ...tail.page, beforeMessageId: "2", hasMore: false } });
  expect(useStore.getState().toolCalls.map(call => call.toolCallId)).toEqual(["part-1", "part-2"]);
  emit(tail);
  expect(useStore.getState().toolCalls.map(call => call.toolCallId)).toEqual(["part-1", "part-2"]);
  emit({ type: "session.updated", added: true, session: chat("schedule") });
  emit({ type: "session.updated", added: true, session: chat("schedule") });
  expect(useStore.getState().sessions.map(session => session.id)).toEqual(["schedule"]);
  expect(useStore.getState().currentSessionId).toBe("a");
});

test("older requests stay with their owner, recover on error and cannot resurrect a reset range", () => {
  useStore.setState({ currentSessionId: "a" });
  const tail = { type: "session.messages" as const, sessionId: "a", messages: [message("3")], page };
  emit(tail); loadEarlier(useStore);
  const first = latest("session.messages").requestId;
  emit({ type: "error", requestId: first, message: "history unavailable" });
  expect(useStore.getState().historyRequestId).toBeUndefined();
  loadEarlier(useStore);
  const older = { ...tail, requestId: latest("session.messages").requestId, messages: [message("2")], page: { ...page, beforeMessageId: "3" } };
  useStore.setState({ ...switchSessionState(useStore.getState(), "b"), currentSessionId: "b" });
  emit(older);
  expect(useStore.getState().messages).toHaveLength(0);
  expect(useStore.getState().backgroundSessions.a?.messages.map(m => m.id)).toEqual(["2", "3"]);
  useStore.setState({ ...switchSessionState(useStore.getState(), "a"), currentSessionId: "a" });
  loadEarlier(useStore);
  const requestId = latest("session.messages").requestId;
  emit({ ...tail, page: { ...page, reset: true } });
  emit({ ...older, requestId, page: { ...page, beforeMessageId: "2" } });
  expect(useStore.getState().messages.map(m => m.id)).toEqual(["3"]);
});
