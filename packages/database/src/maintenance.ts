import * as sqlite from "node:sqlite";
import type { Db } from "./index.js";
import { PACK_MIN_BYTES, packText, unpackText } from "./packed-text.js";

/** Settings stored per conversation as `<name>:<session id>`, including its subagents' `<session id>::subagent::<run id>`. */
const SESSION_SETTINGS = ["compaction", "codemode.entries", "web-access-memory", "antigravity.acp", "run.options", "queue", "side-chat"];
const UUID_GLOB = `${"?".repeat(8)}-${"?".repeat(4)}-${"?".repeat(4)}-${"?".repeat(4)}-${"?".repeat(12)}`;
const FREE_PAGE_BYTES_WORTH_RELEASING = 64 * 1024 * 1024;
const RELEASE_STEP_PAGES = 512;
const PACKED_COLUMNS = [["messages", "parts"], ["messages", "raw_message"], ["tool_calls", "result_summary"],
  ["subagent_messages", "parts"], ["subagent_messages", "raw_message"], ["subagent_runs", "parts"]] as const;
const PACK_STEP_CHARS = 1_000_000;
const HISTORY_PACKED = "db.migration.history_packed_v1";

/**
 * Events and per-conversation settings have no foreign key, so deleting a
 * conversation does not cascade to them.
 */
export function deleteSessionRecords(db: Db, sessionId: string): void {
  // `;` follows `:`, so this range is the id itself plus its `::subagent::` ids, read from the index.
  db.$client.prepare("DELETE FROM events WHERE session_id >= ? AND session_id < ?").run(sessionId, `${sessionId};`);
  const removeSettings = db.$client.prepare("DELETE FROM settings WHERE key >= ? AND key < ?");
  for (const name of SESSION_SETTINGS) removeSettings.run(`${name}:${sessionId}`, `${name}:${sessionId};`);
}

/** Removes what earlier versions left behind. Ids that are not conversation UUIDs (team steps, queue transfers) are left alone. */
export function purgeDeletedSessions(db: Db): number {
  const sessionKey = "substr(key, instr(key, ':') + 1)";
  const removedEvents = db.$client.prepare(`DELETE FROM events
    WHERE session_id GLOB '${UUID_GLOB}*' AND substr(session_id, 1, 36) NOT IN (SELECT id FROM sessions)`).run();
  const removedSettings = db.$client.prepare(`DELETE FROM settings
    WHERE substr(key, 1, instr(key, ':') - 1) IN (${SESSION_SETTINGS.map((name) => `'${name}'`).join(", ")})
      AND ${sessionKey} GLOB '${UUID_GLOB}*' AND substr(${sessionKey}, 1, 36) NOT IN (SELECT id FROM sessions)`).run();
  return Number(removedEvents.changes) + Number(removedSettings.changes);
}

export const databaseFile = (db: Db) => (db.$client.prepare("PRAGMA database_list").get() as { file: string }).file;

/** A consistent copy, made in steps while the conversation history stays in use. */
export const backupDatabase = (db: Db, file: string) => sqlite.backup(db.$client.database, file, { rate: 1_000 });

export const isHistoryPacked = (db: Db) => Boolean(db.$client.prepare("SELECT 1 FROM settings WHERE key = ?").get(HISTORY_PACKED));

/**
 * Compresses history written before long text was stored compressed. Each value
 * is unpacked and compared before it replaces the original. Interrupted work
 * continues at the next call, because converted values are no longer TEXT.
 */
export async function packHistory(db: Db, pause: () => Promise<void>): Promise<{ values: number; before: number; after: number }> {
  const total = { values: 0, before: 0, after: 0 };
  for (const [table, column] of PACKED_COLUMNS) {
    const next = db.$client.prepare(`SELECT rowid AS id, octet_length(${column}) AS size FROM ${table}
      WHERE rowid > ? AND typeof(${column}) = 'text' AND octet_length(${column}) >= ${PACK_MIN_BYTES} ORDER BY rowid LIMIT 200`);
    const read = db.$client.prepare(`SELECT ${column} AS value FROM ${table} WHERE rowid = ?`);
    // A run may have rewritten the value since it was read.
    const write = db.$client.prepare(`UPDATE ${table} SET ${column} = ? WHERE rowid = ? AND ${column} = ?`);
    let last = -1;
    for (;;) {
      const rows = next.all(last) as { id: number; size: number }[];
      if (!rows.length) break;
      let index = 0;
      while (index < rows.length) {
        db.$client.transaction(() => {
          for (let chars = 0; index < rows.length && chars < PACK_STEP_CHARS; index++) {
            const { id, size } = rows[index]!;
            last = id;
            chars += size;
            const value = (read.get(id) as { value: unknown } | undefined)?.value;
            if (typeof value !== "string") continue;
            const packed = packText(value);
            if (typeof packed === "string" || unpackText(packed) !== value) continue;
            if (!Number(write.run(packed, id, value).changes)) continue;
            total.values++;
            total.before += size;
            total.after += packed.length;
          }
        })();
        await pause();
      }
    }
  }
  db.$client.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, '1', ?)").run(HISTORY_PACKED, Date.now());
  return total;
}

/** Returns the space of deleted rows to the disk in small steps, so other work runs in between. */
export async function releaseFreePages(db: Db, minimumBytes = FREE_PAGE_BYTES_WORTH_RELEASING): Promise<number> {
  const pragma = (name: string) => Number(Object.values(db.$client.prepare(`PRAGMA ${name}`).get() as object)[0]);
  const pageSize = pragma("page_size");
  const before = pragma("freelist_count");
  if (before * pageSize < minimumBytes) return 0;
  let free = before;
  while (free > 0) {
    db.$client.exec(`PRAGMA incremental_vacuum(${RELEASE_STEP_PAGES})`);
    const left = pragma("freelist_count");
    // Databases without incremental auto-vacuum keep their free pages for reuse.
    if (left >= free) break;
    free = left;
    await new Promise((resolve) => setImmediate(resolve));
  }
  return (before - free) * pageSize;
}

/** Bytes each conversation takes in the database, including its subagents. One conversation per step, so other work runs in between. */
export async function sessionStorageBytes(db: Db): Promise<Record<string, number>> {
  // octet_length reads the size from the record header, not the content.
  const bytes = (table: string, ...columns: string[]) => `coalesce(SUM(${columns.map((column) => `coalesce(octet_length(${table}.${column}), 0)`).join(" + ")}), 0)`;
  const measure = db.$client.prepare(`
    WITH children AS (SELECT run_id FROM subagent_runs WHERE parent_session_id = ?1)
    SELECT (SELECT ${bytes("m", "content", "parts", "raw_message", "attachments")} FROM messages m WHERE m.session_id = ?1)
      + (SELECT ${bytes("t", "arguments", "result_summary")} FROM tool_calls t
          WHERE t.run_id IN (SELECT id FROM runs WHERE session_id = ?1 UNION SELECT run_id FROM children))
      + (SELECT ${bytes("s", "content", "parts", "task")} FROM subagent_runs s WHERE s.parent_session_id = ?1)
      + (SELECT ${bytes("m", "content", "parts", "raw_message")} FROM subagent_messages m WHERE m.subagent_run_id IN (SELECT run_id FROM children)) AS bytes`);
  const sizes: Record<string, number> = {};
  for (const { id } of db.$client.prepare("SELECT id FROM sessions").all() as { id: string }[]) {
    sizes[id] = Number((measure.get(id) as { bytes: number }).bytes);
    await new Promise((resolve) => setImmediate(resolve));
  }
  return sizes;
}
