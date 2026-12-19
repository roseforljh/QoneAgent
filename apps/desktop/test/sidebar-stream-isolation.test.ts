import { expect, test } from "bun:test";
import type { SessionInfo, SubagentRunInfo } from "@qone/protocol";
import { createSidebarSessionsSelector, isSidebarSessionRunning, recentSidebarSessions } from "../src/lib/sidebar-sessions";
import { createSubagentImagesSelector } from "../src/lib/subagent-images";
import { useSidebarRows, resetSidebarActivity, setSidebarGoalRunning } from "../src/lib/sidebar-rows";
import { useStore } from "../src/store";
import { conversationSession, conversationWorkspace } from "../src/lib/session-execution-state";
import { createSubagentMediaSelector, subagentImageGenerations } from "../src/lib/subagent-image-generations";

test("recent section lists the ten latest chats across projects, newest first", () => {
  const sessions: SessionInfo[] = Array.from({ length: 12 }, (_, i) => ({ id: `s${i}`, title: `s${i}`, workspaceId: i % 2 ? "a" : undefined, createdAt: 1, updatedAt: 100 + i }));
  sessions[0] = { ...sessions[0]!, lastUserMessageAt: 999 };
  expect(recentSidebarSessions(sessions, 10).map((item) => item.id)).toEqual(["s0", "s11", "s10", "s9", "s8", "s7", "s6", "s5", "s4", "s3"]);
});

test("recent preview matches a stable sort across equal dates, manual activity, and empty limits", () => {
  const sessions = Array.from({ length: 10000 }, (_, i) => ({ id: i, title: String(i), createdAt: i % 3,
    updatedAt: (i * 7919) % 123, lastUserMessageAt: i % 2 ? i % 127 : undefined }));
  const sorted = [...sessions].sort((a, b) => (b.lastUserMessageAt ?? b.updatedAt) - (a.lastUserMessageAt ?? a.updatedAt) || b.createdAt - a.createdAt);
  for (const limit of [0, 1, 5, 10]) expect(recentSidebarSessions(sessions, limit)).toEqual(sorted.slice(0, limit));
});

test("streaming does not wake sidebar rows, but switching, running and completion do", () => {
  const previous = useStore.getState();
  let notifications = 0;
  const unsubscribe = useSidebarRows.subscribe(() => notifications++);
  try {
    for (let i = 0; i < 100; i++) useStore.setState({ streaming: String(i), toolCalls: [] });
    expect(notifications).toBe(0);
    useStore.setState({ currentSessionId: "other-chat" });
    useStore.setState({ runningSessionIds: ["other-chat"] });
    useStore.setState({ runningSessionIds: [], completedSessionIds: ["other-chat"] });
    expect(notifications).toBe(3);
    expect(useSidebarRows.getState().completedSessionIds).toEqual(["other-chat"]);
  } finally { unsubscribe(); useStore.setState(previous, true); }
});

test("repeated session and workspace lookups reuse indexes until their source changes", () => {
  let reads = 0;
  const sessions = Array.from({ length: 10000 }, (_, i) => ({ get id() { reads++; return `s${i}`; }, title: String(i), workspaceId: "w", createdAt: i, updatedAt: i }));
  const workspaces = [{ get id() { reads++; return "w"; }, path: "/w", name: "w", createdAt: 1, updatedAt: 1 }];
  const state = { ...useStore.getState(), sessions, workspaces, currentSessionId: "s9999" };
  for (let i = 0; i < 100; i++) expect(conversationWorkspace(state)).toBe(workspaces[0]);
  expect(reads).toBe(sessions.length + workspaces.length);
  expect(conversationWorkspace({ ...state, workspaces: [] })).toBeUndefined();
  expect(conversationSession({ ...state, sessions: [] })).toBeUndefined();
  expect(conversationSession({ ...state, sessions: [], sideChats: { s9999: sessions[0]! } })).toBe(sessions[0]);
});

test("sidebar spins while a chat compacts its context after the run ended", () => {
  const idle = { runningSessionIds: [], subagentRunningSessionIds: [], compactionStatuses: {}, autoCompactionStatuses: {} };
  expect(isSidebarSessionRunning(idle, "a")).toBe(false);
  expect(isSidebarSessionRunning({ ...idle, compactionStatuses: { a: { requestId: "r", throughMessageId: "m", startedAt: 1 } } }, "a")).toBe(true);
  expect(isSidebarSessionRunning({ ...idle, autoCompactionStatuses: { a: { id: "c", runId: "run", throughMessageId: "m", startedAt: 1 } } }, "a")).toBe(true);
  expect(isSidebarSessionRunning({ ...idle, autoCompactionStatuses: { a: { id: "c", runId: "run", throughMessageId: "m", startedAt: 1 } } }, "b")).toBe(false);
});

test("sidebar spins while background shell jobs or active goals are running in any session", () => {
  const previous = useStore.getState();
  try {
    resetSidebarActivity();
    useStore.setState({
      backgroundJobs: [{
        id: "job-1",
        sessionId: "bg-chat",
        command: "bun run build",
        status: "running",
        startedAt: 1,
        output: "",
      }],
    });
    expect(isSidebarSessionRunning(useSidebarRows.getState(), "bg-chat")).toBe(true);
    expect(isSidebarSessionRunning(useSidebarRows.getState(), "idle-chat")).toBe(false);

    useStore.setState({
      backgroundJobs: [{
        id: "job-1",
        sessionId: "bg-chat",
        command: "bun run build",
        status: "exited",
        exitCode: 0,
        startedAt: 1,
        endedAt: 2,
        output: "",
      }],
    });
    expect(isSidebarSessionRunning(useSidebarRows.getState(), "bg-chat")).toBe(false);

    setSidebarGoalRunning("goal-chat", true);
    expect(isSidebarSessionRunning(useSidebarRows.getState(), "goal-chat")).toBe(true);
    setSidebarGoalRunning("goal-chat", false);
    expect(isSidebarSessionRunning(useSidebarRows.getState(), "goal-chat")).toBe(false);
  } finally {
    resetSidebarActivity();
    useStore.setState(previous, true);
  }
});

test("assistant activity leaves sidebar summaries stable, while user activity and title/project changes update only their row", () => {
  const sessions: SessionInfo[] = ["a", "b"].map((id) => ({ id, title: id, workspaceId: "project", createdAt: 1, updatedAt: 2, lastUserMessageAt: 2 }));
  const select = createSidebarSessionsSelector();
  const original = select(sessions);
  for (let index = 0; index < 200; index++) expect(select([{ ...sessions[0]!, updatedAt: 3 + index }, sessions[1]!])).toBe(original);
  const changed = select([{ ...sessions[0]!, title: "renamed", workspaceId: "other", lastUserMessageAt: 300 }, sessions[1]!]);
  expect(changed[0]!.title).toBe("renamed"); expect(changed[0]!.workspaceId).toBe("other"); expect(changed[0]!.updatedAt).toBe(300);
  expect(changed[1]).toBe(original[1]);
  expect(select([sessions[1]!, sessions[0]!]).map((item) => item.id)).toEqual(["b", "a"]);
  expect(select([sessions[0]!])).toHaveLength(1);
});

test("image selectors from separate conversations keep their own references across interleaved child output", () => {
  const child = { id: "a", parentRunId: "parent", startedAt: 1, parts: [{ type: "image", image: "data:image/png;base64,AA", messageSequence: 1 }] } as SubagentRunInfo;
  const a = createSubagentImagesSelector(), b = createSubagentImagesSelector();
  const firstA = a({ subagents: [child] }), firstB = b({ subagents: [{ ...child, id: "b", parentRunId: "other" }] });
  for (let index = 0; index < 200; index++) {
    expect(a({ subagents: [{ ...child, streaming: `${index}` }] })).toBe(firstA);
    expect(b({ subagents: [{ ...child, id: "b", parentRunId: "other", streaming: `${index}` }] })).toBe(firstB);
  }
  expect(a({ subagents: [{ ...child, parts: [{ type: "image", image: "data:image/png;base64,BB", messageSequence: 1 }] }] })).not.toBe(firstA);
  expect(a({ subagents: [] }).size).toBe(0);
});

test("child media projections ignore text/reasoning and retain terminal errors and generated images", () => {
  const select = createSubagentMediaSelector();
  const child = { id: "a", parentRunId: "parent", title: "image", task: "draw", profileId: "builtin:imageGeneration", status: "running", parts: [] } as unknown as SubagentRunInfo;
  const first = select(subagentImageGenerations([child], "parent", []), ["a"]);
  expect(first.generations).toEqual([{ id: "a", prompt: "draw", generating: true, error: undefined, missingImage: false }]);
  for (let index = 0; index < 200; index++) expect(select(subagentImageGenerations([{ ...child, streaming: `${index}`, parts: [{ type: "reasoning", text: `${index}`, messageSequence: 1 }] }], "parent", []), ["a"])).toBe(first);
  const failed = select(subagentImageGenerations([{ ...child, status: "failed", error: "failed" }], "parent", []), ["a"]);
  expect(failed.generations[0]).toEqual({ id: "a", prompt: "draw", generating: false, error: "failed", missingImage: false });
  const completed = select(subagentImageGenerations([{ ...child, status: "completed", parts: [{ type: "image", image: "image", messageSequence: 1 }] }], "parent", []), ["a"]);
  expect(completed.generations).toEqual([]); expect(completed.childRunIds).toEqual(["a"]);
});
