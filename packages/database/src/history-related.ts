import { and, eq, getTableColumns, sql } from "drizzle-orm";
import type { Db } from "./index.js";
import { runs, subagentMessages, subagentRuns } from "./schema.js";

/** Include active children whose parent is off-page. UNION visits overlapping trees only once. */
export function historySubagents(db: Db, sessionId: string, runIds: string[]) {
  const family = sql`(
    WITH RECURSIVE family(id) AS (
      SELECT value FROM json_each(${JSON.stringify(runIds)})
      UNION
      SELECT child.run_id FROM family CROSS JOIN subagent_runs child
      WHERE child.parent_session_id = ${sessionId} AND child.parent_run_id = family.id
    ) SELECT id FROM family
  ) AS page`;
  // Keep the page as the outer loop: a regular join can scan all children of the session.
  const rows = db.select({ row: subagentRuns, run: runs }).from(family)
    .crossJoin(subagentRuns).crossJoin(runs)
    .where(and(eq(subagentRuns.runId, sql`page.id`), eq(subagentRuns.parentSessionId, sessionId),
      eq(runs.id, subagentRuns.runId), eq(runs.sessionId, sessionId)))
    .orderBy(subagentRuns.parentRunId, sql`subagent_runs.rowid`).all();
  const entries = new Map(rows.map(({ row, run }) => [row.runId, {
    row, run, children: [] as string[], messages: [] as (typeof subagentMessages.$inferSelect)[],
  }]));
  if (!entries.size) return entries;
  for (const { row } of rows) {
    if (row.parentSubagentId) entries.get(row.parentSubagentId)?.children.push(row.runId);
  }
  const messages = db.select({
    ...getTableColumns(subagentMessages),
    // Display only needs presence, not the raw provider transcript (which may include images).
    rawMessage: sql<string | null>`CASE WHEN octet_length(${subagentMessages.rawMessage}) > 0 THEN '1' END`,
  }).from(subagentMessages)
    .where(sql`${subagentMessages.subagentRunId} IN (SELECT value FROM json_each(${JSON.stringify([...entries.keys()])}))`)
    .orderBy(subagentMessages.subagentRunId, subagentMessages.sequence).all();
  for (const message of messages) entries.get(message.subagentRunId)!.messages.push(message);
  return entries;
}
