import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  closeDb, isHistoryPacked, MessageRepo, openDb, packHistory, PeerHistoryRepo, RunRepo, SessionRepo, sessionStorageBytes, SubagentRunRepo, ToolCallRepo, unpackText, type Db,
} from "../src/index";
import { packText } from "../src/packed-text";

const dir = mkdtempSync(path.join(os.tmpdir(), "packed-text-"));
let db: Db | undefined;
afterEach(() => { if (db) closeDb(db); db = undefined; });
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));

const file = "const 名称 = 'value';\n".repeat(2_000);
const parts = [{ type: "tool-call" as const, toolCallId: "c1", toolName: "edit", args: { path: "a.ts" },
  result: { details: { fileChanges: [{ path: "a.ts", oldContent: file, newContent: `${file}// Needle_100%` }] } } }];
const stored = (table: string, column: string) => db!.$client.prepare(`SELECT typeof(${column}) AS type, octet_length(${column}) AS bytes FROM ${table} WHERE ${column} IS NOT NULL`)
  .all() as { type: string; bytes: number }[];

test("text comes back unchanged, and short or incompressible text is left as it is", () => {
  for (const text of ["", "short", "\0".repeat(5_000), file, JSON.stringify(parts), "😀中文\r\n".repeat(900)]) expect(unpackText(packText(text))).toBe(text);
  expect(packText("a".repeat(1_000))).toBeString();
  expect(typeof packText(file)).toBe("object");
  // The file's second copy costs next to nothing.
  expect((packText(file + file) as Uint8Array).length).toBeLessThan((packText(file) as Uint8Array).length * 1.5);
});

function seed() {
  db = openDb(path.join(dir, `${crypto.randomUUID()}.db`));
  const session = new SessionRepo(db).create("chat"), run = new RunRepo(db).create(session.id), child = new RunRepo(db).create(session.id);
  const messages = new MessageRepo(db), calls = new ToolCallRepo(db), subagents = new SubagentRunRepo(db);
  messages.add(session.id, "user", "question");
  messages.addAssistant(session.id, "answer", run.id, undefined, parts as never, undefined, [{ role: "assistant", content: file }]);
  const call = calls.start(run.id, "edit", { path: "a.ts" }, "c1");
  calls.finish(call.id, "success", parts[0]!.result);
  subagents.create({ runId: child.id, parentSessionId: session.id, parentRunId: run.id, toolCallId: "c2", title: "t", task: "t" });
  subagents.save(child.id, "done", parts as never);
  subagents.appendMessage(child.id, "assistant", "done", parts as never, [{ role: "assistant", content: file }]);
  return { session, run, child, messages, calls, subagents };
}

function expectIntact({ session, run, child, messages, calls, subagents }: ReturnType<typeof seed>) {
  const [, answer] = messages.listBySession(session.id);
  expect(answer!.parts).toBe(JSON.stringify(parts));
  expect(answer!.rawMessage).toBe(JSON.stringify([{ role: "assistant", content: file }]));
  expect(messages.listForContextRestore(session.id).rows[1]!.rawMessage).toBe(answer!.rawMessage!);
  expect(messages.displayPage(session.id, 10, undefined, 10_000).rows.at(-1)!.parts).toBe(answer!.parts!);
  for (const list of [calls.listBySession(session.id), calls.listByRun(run.id), calls.listBySession(session.id, [run.id], { childIds: [], coveredIds: ["other"] })]) {
    expect(JSON.parse(list[0]!.resultSummary!)).toEqual(parts[0]!.result);
  }
  expect(calls.listBySession(session.id, [run.id], { childIds: [], coveredIds: [`${run.id}:c1`] })[0]!.resultSummary).toBeNull();
  expect(subagents.get(child.id)!.parts).toBe(answer!.parts!);
  expect(subagents.listMessages(child.id)[0]!.rawMessage).toBe(answer!.rawMessage!);
  const peers = new PeerHistoryRepo(db!);
  expect(peers.mentioning(session.id, "needle_100%").map((row) => row.content)).toEqual(["answer"]);
  expect(peers.mentioning(session.id, "needleX100%")).toEqual([]);
}

test("every reader sees the original text of compressed history", () => {
  const history = seed();
  for (const [table, column] of [["messages", "parts"], ["messages", "raw_message"], ["tool_calls", "result_summary"], ["subagent_runs", "parts"], ["subagent_messages", "raw_message"]]) {
    for (const value of stored(table!, column!)) expect(value.type === "blob" && value.bytes < 3_000).toBe(true);
  }
  expectIntact(history);
});

test("a page's size budget counts what the window receives, not the compressed size", () => {
  const { session, messages, run } = seed();
  for (let i = 0; i < 4; i++) { messages.add(session.id, "user", `q${i}`, `r${i}`); messages.addAssistant(session.id, "a", `r${i}`, undefined, parts as never); }
  expect(run.id).toBeString();
  const size = Buffer.byteLength(JSON.stringify(parts));
  expect(messages.displayPage(session.id, 40, undefined, size * 2.5).rows.length).toBe(4);
});

test("converts earlier history once, continues after an interruption, and keeps a value a run rewrote", async () => {
  const history = seed();
  const raw = db!.$client;
  const plain: [string, string, string][] = [["messages", "parts", JSON.stringify(parts)], ["messages", "raw_message", JSON.stringify([{ role: "assistant", content: file }])],
    ["tool_calls", "result_summary", JSON.stringify(parts[0]!.result)], ["subagent_runs", "parts", JSON.stringify(parts)],
    ["subagent_messages", "parts", JSON.stringify(parts)], ["subagent_messages", "raw_message", JSON.stringify([{ role: "assistant", content: file }])]];
  for (const [table, column, value] of plain) raw.prepare(`UPDATE ${table} SET ${column} = ? WHERE ${column} IS NOT NULL`).run(value);
  const before = (await sessionStorageBytes(db!))[history.session.id]!;
  let pauses = 0;
  await expect(packHistory(db!, async () => { if (++pauses === 2) throw new Error("stopped"); })).rejects.toThrow("stopped");
  expect(isHistoryPacked(db!)).toBe(false);
  expect(stored("messages", "parts")[0]!.type).toBe("blob");
  expect(stored("subagent_runs", "parts")[0]!.type).toBe("text");
  expect((await packHistory(db!, async () => {})).values).toBeGreaterThan(0);
  expect(isHistoryPacked(db!)).toBe(true);
  expectIntact(history);
  expect((await sessionStorageBytes(db!))[history.session.id]!).toBeLessThan(before / 20);
});
