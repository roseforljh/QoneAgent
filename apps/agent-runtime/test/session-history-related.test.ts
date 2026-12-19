import { expect, spyOn, test } from "bun:test";
import { closeDb, openDb, RunRepo, SessionRepo, SubagentRunRepo, ToolCallRepo } from "@qone/database";
import type { AssistantMessagePart } from "@qone/protocol";
import { historyRelated } from "../src/session-history-related";
import { createSubagentPublisher } from "../src/subagent-publisher";
import { subagentInfo } from "../src/subagent-runner";

function fixture() {
  const db = openDb(":memory:");
  const sessionId = new SessionRepo(db).create("history").id;
  const runRepo = new RunRepo(db), subagentRunRepo = new SubagentRunRepo(db), toolCallRepo = new ToolCallRepo(db);
  const subagentStreams = new Map<string, string[]>(), assistantPartsByRun = new Map<string, AssistantMessagePart[]>();
  const subagentPublisher = createSubagentPublisher({ load: () => undefined, send: () => {}, intervalMs: 1, epoch: "test" });
  const services = { db, runRepo, subagentRunRepo, toolCallRepo, subagentStreams, assistantPartsByRun, subagentPublisher };
  const page = (...ids: string[]) => historyRelated(services as Parameters<typeof historyRelated>[0], sessionId, ids.map(id => runRepo.get(id)!));
  function child(parentRunId: string, title: string) {
    const { id } = runRepo.create(sessionId);
    const parent = subagentRunRepo.get(parentRunId);
    subagentRunRepo.create({ runId: id, parentSessionId: sessionId, parentRunId, parentSubagentId: parent?.runId,
      depth: (parent?.depth ?? 0) + 1, title, task: title, toolCallId: title });
    return id;
  }
  return { ...services, sessionId, page, child };
}

test("history projects only page runs and their descendants, preserving live parts, revisions and server tools", () => {
  const { db, runRepo, sessionId, subagentRunRepo, toolCallRepo, assistantPartsByRun, subagentStreams, page, child } = fixture();
  try {
    const old = runRepo.create(sessionId).id, current = runRepo.create(sessionId).id;
    const ignored = child(old, "ignored"), a = child(current, "a"), b = child(current, "b"), nested = child(a, "nested");
    toolCallRepo.start(old, "read");
    toolCallRepo.start(ignored, "server_exec");
    const direct = toolCallRepo.start(current, "read", { path: "a" });
    toolCallRepo.start(a, "read");
    const server = toolCallRepo.start(nested, "server_exec", {}, "call", "parent");
    const operation = { serverId: "s", serverName: "host" };
    toolCallRepo.setServerOperation(server.id, operation);
    toolCallRepo.finish(server.id, "success", "ok", 0);
    db.$client.prepare("UPDATE tool_calls SET started_at = 1 WHERE id = ?").run(direct.id);
    const part = { type: "tool-call", toolName: "read", toolCallId: "read", args: {}, messageSequence: 1 } as const;
    subagentRunRepo.appendMessage(a, "user", "task");
    subagentRunRepo.appendMessage(a, "assistant", "part", [part]);
    subagentRunRepo.appendMessage(a, "user", "internal", undefined, { role: "user" });
    assistantPartsByRun.set(a, [{ ...part, result: "done" }]);
    subagentStreams.set(a, ["live", "!"]);
    runRepo.finish(b, "failed", "oops");
    const result = page(current, a);
    expect(result.runs.map(r => r.id)).toEqual([current]);
    expect(result.toolCalls.map(t => t.id)).toEqual([direct.id, server.id]);
    expect(result.toolCalls[1]).toMatchObject({ parentToolCallId: "parent", serverOperation: operation, sourceSubagentId: nested, durationMs: 0 });
    const expected = subagentRunRepo.listBySession(sessionId).filter(row => row.runId !== ignored).map(({ runId }) => ({
      ...subagentInfo(runId, subagentRunRepo, runRepo, subagentStreams, assistantPartsByRun.get(runId)), revisionEpoch: "test", revision: 1,
    }));
    expect(result.subagents).toEqual(expected);
    const activeOnly = page(a);
    expect(activeOnly.runs).toEqual([]);
    expect(activeOnly.subagents.map(s => s.id).sort()).toEqual([a, nested].sort());
    expect(activeOnly.subagents.find(s => s.id === a)).toMatchObject({ revision: 2, streaming: "live!", children: [nested] });
    expect(activeOnly.toolCalls.map(t => t.id)).toEqual([server.id]);
  } finally { closeDb(db); }
});

test("paged snapshots send tool results once, keeping uncovered, nested and server records intact", () => {
  const services = fixture();
  const { db, runRepo, sessionId, child, toolCallRepo, subagentRunRepo } = services;
  try {
    const root = runRepo.create(sessionId), worker = child(root.id, "child");
    const part = { type: "tool-call", toolName: "read", toolCallId: "read", args: {}, messageSequence: 1 } as const;
    subagentRunRepo.appendMessage(worker, "assistant", "part", [part]);
    subagentRunRepo.save(worker, "part", [{ ...part, result: "only-once" }]);
    const covered = toolCallRepo.start(root.id, "read", {}, "read");
    const nested = toolCallRepo.start(root.id, "read", {}, "nested", "parent");
    const server = toolCallRepo.start(root.id, "server_exec", {}, "host");
    toolCallRepo.setServerOperation(server.id, { serverId: "id", serverName: "server" });
    const other = toolCallRepo.start(root.id, "read", {}, "other");
    for (const call of [covered, nested, server, other]) toolCallRepo.finish(call.id, "success", "output");
    const page = historyRelated(services as Parameters<typeof historyRelated>[0], sessionId, [root], [covered.id, nested.id, server.id]);
    expect(JSON.stringify(page).split("only-once")).toHaveLength(2);
    expect(page.toolCalls.find(t => t.id === covered.id)).toMatchObject({ arguments: undefined, resultSummary: undefined });
    for (const call of [nested, server, other]) expect(page.toolCalls.find(t => t.id === call.id)?.resultSummary).toContain("output");
    expect(toolCallRepo.listBySession(sessionId).find(t => t.id === covered.id)?.resultSummary).toContain("output");
  } finally { closeDb(db); }
});

test("single subagent updates read direct children without reloading the session", () => {
  const { db, runRepo, subagentRunRepo, subagentStreams, sessionId, child } = fixture();
  try {
    const root = runRepo.create(sessionId).id, parent = child(root, "parent"), nested = child(parent, "nested");
    child(root, "sibling");
    const scan = spyOn(subagentRunRepo, "listBySession");
    expect(subagentInfo(parent, subagentRunRepo, runRepo, subagentStreams)?.children).toEqual([nested]);
    expect(scan).not.toHaveBeenCalled();
  } finally { closeDb(db); }
});

test("history skips empty pages and reads a wide delegation tree in three batched queries", () => {
  const { db, runRepo, sessionId, child, page } = fixture();
  try {
    const root = runRepo.create(sessionId).id;
    for (let i = 0; i < 64; i++) child(root, String(i));
    const prepare = spyOn(db.$client, "prepare");
    expect(page()).toEqual({ runs: [], toolCalls: [], subagents: [] });
    expect(prepare).not.toHaveBeenCalled();
    expect(page(root).subagents).toHaveLength(64);
    // The test helper also fetches the one input run.
    expect(prepare).toHaveBeenCalledTimes(4);
  } finally { closeDb(db); }
});
