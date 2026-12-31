import { and, desc, eq, isNull, or, sql } from "drizzle-orm";
import type { Db } from "./index.js";
import { messages } from "./schema.js";

/** What one conversation needs to know about another of its project, without loading the transcript. */
export class PeerHistoryRepo {
  constructor(private db: Db) {}

  /** The user's own last words, however many messages from other conversations or commands followed. */
  lastRequest(sessionId: string): string | undefined {
    return this.db.select({ content: messages.content }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), eq(messages.role, "user"), isNull(messages.communication)))
      .orderBy(desc(messages.createdAt), sql`rowid DESC`).limit(1).get()?.content;
  }

  /** Conversations that sent this one a message. */
  peerIds(sessionId: string): string[] {
    const peerId = sql<string | null>`json_extract(${messages.communication}, '$.peerSessionId')`;
    return this.db.selectDistinct({ id: peerId }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), sql`${peerId} IS NOT NULL`)).all().map((row) => row.id!);
  }

  /** Messages whose text or tool calls contain `text`, oldest first. */
  mentioning(sessionId: string, text: string) {
    const like = (value: string) => `%${value.replace(/[\\%_]/g, "\\$&")}%`;
    const inParts = JSON.stringify(text).slice(1, -1);
    const contains = (value: string | null, part: string) => Boolean(value?.toLowerCase().includes(part.toLowerCase()));
    return this.db.select({ content: messages.content, parts: messages.parts }).from(messages)
      .where(and(eq(messages.sessionId, sessionId), or(
        sql`${messages.content} LIKE ${like(text)} ESCAPE '\\'`,
        // SQL cannot look inside compressed parts; those rows are checked below.
        sql`typeof(${messages.parts}) = 'blob'`,
        sql`${messages.parts} LIKE ${like(inParts)} ESCAPE '\\'`,
      ))).orderBy(messages.createdAt, sql`rowid`).all()
      .filter((row) => contains(row.content, text) || contains(row.parts, inParts));
  }
}
