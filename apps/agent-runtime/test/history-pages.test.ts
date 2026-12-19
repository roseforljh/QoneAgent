import { expect, test } from "bun:test";
import { closeDb, MessageRepo, openDb, SessionRepo, WorkspaceRepo } from "@qone/database";
import { decodeCommand, type RuntimeEvent } from "@qone/protocol";
import { handleSessionCommand } from "../src/session-commands";

test("session pages include valid projects and side chats once, with stable ties and deleted cursors", async () => {
  const db = openDb(":memory:");
  try {
    const workspaceRepo = new WorkspaceRepo(db), sessionRepo = new SessionRepo(db);
    const workspace = workspaceRepo.upsert("Demo", process.cwd());
    const rows = Array.from({ length: 7 }, (_, i) => sessionRepo.create(`chat-${i}`, workspace.id));
    sessionRepo.create("invalid", "deleted"); sessionRepo.create("unassigned");
    db.$client.exec("UPDATE sessions SET updated_at = 12");
    const pages: Extract<RuntimeEvent, { type: "session.list" }>[] = [];
    const services = { workspaceRepo, sessionRepo, send: (event: typeof pages[number]) => pages.push(event),
      toInfo: (row: typeof rows[number]) => row.id === rows[5]!.id ? { ...row, sideChat: { parentSessionId: rows[0]!.id, boundaryMessageId: "boundary" } } : row };
    do {
      const cmd = decodeCommand(JSON.stringify({ type: "session.list", requestId: `page-${pages.length}`, pageSize: 2, before: pages.at(-1)?.page?.next }));
      await handleSessionCommand(cmd!, services as never);
      expect(pages.at(-1)?.page?.requestId).toBe(cmd!.requestId);
      if (pages.length === 1) sessionRepo.delete(rows[5]!.id);
    } while (pages.at(-1)?.page?.next && pages.length < 6);
    expect(pages).toHaveLength(4);
    expect(pages.flatMap(p => p.sessions.map(s => s.title))).toEqual(["chat-6", "chat-4", "chat-3", "chat-2", "chat-1", "chat-0"]);
    expect(pages.flatMap(p => p.sideChats?.map(s => s.title))).toEqual(["chat-5"]);
    expect(pages.at(-1)?.page?.next).toBeUndefined();
  } finally { closeDb(db); }
});

test("byte-limited display pages keep the latest turn, advance over oversized results and preserve every record", () => {
  const db = openDb(":memory:");
  try {
    const id = new SessionRepo(db).create("history").id, messages = new MessageRepo(db);
    for (const run of ["a", "b", "c"]) {
      messages.add(id, "user", `ask-${run}`, run);
      messages.addAssistant(id, `answer-${run}`, run, undefined, [{ type: "text", text: "字".repeat(4096), messageSequence: 0 }]);
    }
    messages.add(id, "user", "pending", "d");
    db.$client.exec("UPDATE messages SET created_at = 1");
    const all = messages.listForDisplay(id);
    const tail = messages.displayPage(id, 30, undefined, 1024);
    expect(tail.rows).toEqual(all.slice(-3));
    expect(tail.hasMore).toBe(true);
    const middle = messages.displayPage(id, 30, tail.rows[0]!.id, 1024);
    const start = messages.displayPage(id, 30, middle.rows[0]!.id, 1024);
    expect(start.hasMore).toBe(false);
    expect([...start.rows, ...middle.rows, ...tail.rows]).toEqual(all);
    expect(messages.displayPage(id, 30).rows).toEqual(all);
  } finally { closeDb(db); }
});

test("display pagination preserves raw context and matches the entire ordered history across timestamp ties", () => {
  const db = openDb(":memory:");
  try {
    const sessions = new SessionRepo(db), messages = new MessageRepo(db);
    const a = sessions.create("a"), b = sessions.create("b");
    const other = messages.add(b.id, "user", "outside");
    for (let i = 0; i < 201; i++) messages.add(a.id, "user", String(i), undefined, undefined, `m${i}`,
      undefined, undefined, undefined, undefined, { role: "user", content: `raw-${i}` });
    db.$client.exec("UPDATE messages SET created_at = rowid % 3");
    const all = messages.listForDisplay(a.id), context = messages.listForContextRestore(a.id);
    let cursor: string | undefined;
    const ids: string[] = [];
    do {
      const page = messages.displayPage(a.id, 17, cursor);
      expect(page.rows.length).toBeLessThanOrEqual(17);
      expect(page.rows[0]).not.toHaveProperty("rawMessage");
      ids.unshift(...page.rows.map(r => r.id));
      cursor = page.hasMore ? page.rows[0]!.id : undefined;
    } while (cursor && ids.length <= all.length);
    expect(ids).toEqual(all.map(m => m.id));
    expect(messages.listForContextRestore(a.id)).toEqual(context);
    expect(context.rows).toHaveLength(201);
    expect(context.rows[0]?.rawMessage).toContain("raw-");
    expect(() => messages.displayPage(a.id, 3, other.id)).toThrow();
    expect(() => messages.displayPage(a.id, 3, "deleted")).toThrow();
    for (const pageSize of [0, -1, 0.5, 1e9]) expect(decodeCommand(JSON.stringify({ type: "session.messages", sessionId: a.id, requestId: "invalid", pageSize }))).toBeNull();
  } finally { closeDb(db); }
});
