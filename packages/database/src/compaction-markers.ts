import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import type { AssistantMessagePart, CompactionMarkerInfo } from "@qone/protocol";
import type { Db } from "./index.js";
import { events, messages } from "./schema.js";

export function listCompactions(db: Db, sessionId: string, anchors?: ReadonlySet<string>): CompactionMarkerInfo[] {
  // Older markers only stored a user-message anchor. Recover their position
  // from persisted parts' event sequences, without rewriting chat history.
  const partsByRun = new Map<string, AssistantMessagePart[]>();
  const legacyPartsForRun = (runId: string) => {
    if (!partsByRun.has(runId)) {
      const rows = db.select({ parts: messages.parts }).from(messages)
        .where(and(eq(messages.sessionId, sessionId), eq(messages.runId, runId), eq(messages.role, "assistant"), isNotNull(messages.parts)))
        .orderBy(messages.createdAt, sql`rowid`).all();
      for (const row of rows) {
        try {
          const parts = JSON.parse(row.parts!);
          if (Array.isArray(parts)) partsByRun.set(runId, parts);
        } catch { /* Legacy messages can lack structured content. */ }
      }
    }
    return partsByRun.get(runId);
  };
  // Older positioned markers always named the run's first prompt. The
  // journal records which steers were actually delivered before compaction.
  const latestSteer = new Map<string, string>();
  const steerAtStart = new Map<string, string | undefined>();
  // SQL ORDER BY sequence makes SQLite walk every event in this conversation.
  // Fetch the sparse marker types via (session_id, type, sequence) before ordering.
  return db.select().from(events)
    .where(and(eq(events.sessionId, sessionId), inArray(events.type, ["context.compacted", "context.compaction.interrupted", "context.compaction.started", "agent.steer.delivered"])))
    .all().sort((a, b) => a.sequence - b.sequence).flatMap((row) => {
      try {
        const payload: unknown = JSON.parse(row.payload);
        if (!payload || typeof payload !== "object") return [];
        const { id, throughMessageId, createdAt, source, partIndex, queueItemId } = payload as { id?: unknown; throughMessageId?: unknown; createdAt?: unknown; source?: unknown; partIndex?: unknown; queueItemId?: unknown };
        const steer = row.runId ? latestSteer.get(row.runId) : undefined;
        if (row.type === "agent.steer.delivered") {
          if (row.runId && typeof queueItemId === "string") latestSteer.set(row.runId, queueItemId);
          return [];
        }
        if (row.type === "context.compaction.started") {
          if (typeof id === "string") steerAtStart.set(id, steer);
          return [];
        }
        const anchor = source === "automatic" && typeof id === "string" ?
          (steerAtStart.has(id) ? steerAtStart.get(id) : steer) ?? throughMessageId : throughMessageId;
        if (typeof id === "string") steerAtStart.delete(id);
        if (anchors && (typeof anchor !== "string" || !anchors.has(anchor))) return [];
        const position = typeof partIndex === "number" && Number.isInteger(partIndex) && partIndex >= 0
          ? partIndex
          : row.runId && source === "automatic"
            ? legacyPartsForRun(row.runId)?.filter((part) => part.type !== "reasoning" && part.messageSequence < row.sequence).length : undefined;
        return typeof id === "string" && typeof anchor === "string"
          ? [{ id, throughMessageId: anchor, ...(row.runId ? { runId: row.runId } : {}), ...(position !== undefined ? { partIndex: position } : {}), createdAt: typeof createdAt === "number" ? createdAt : row.timestamp, status: row.type === "context.compacted" ? "completed" as const : "interrupted" as const, source: source === "automatic" ? "automatic" as const : "manual" as const }]
          : [];
      } catch { return []; }
    });
}
