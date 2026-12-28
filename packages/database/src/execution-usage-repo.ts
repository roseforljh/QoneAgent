import type { Db } from "./index.js";

export type ExecutionUsageRow = {
  requestKey: string; sessionId?: string; at: number; source: string; provider: string; model: string; cache: string;
  input: number; output: number; cacheRead: number; cacheWrite: number;
  /** Generation time from the first streamed chunk; 0 or absent when not measured. */
  durationMs?: number;
};

/** Raw provider usage; one row per request, never aggregated in place, so time ranges stay exact. */
export class ExecutionUsageRepo {
  constructor(private db: Db) {}
  version(): number { return this.db.$client.usageGeneration; }

  /** requestKey is unique per recorded request; identical usage in the same millisecond stays distinct. */
  add(row: ExecutionUsageRow) {
    this.db.$client.prepare(`INSERT OR IGNORE INTO execution_usage
      (request_key, session_id, at, source, provider, model, cache, input, output, cache_read, cache_write, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.requestKey, row.sessionId ?? null, row.at, row.source, row.provider, row.model, row.cache, row.input, row.output, row.cacheRead, row.cacheWrite, row.durationMs ?? 0);
  }

  /** 单事务批量写入请求用量，减少高频写入时的 WAL 提交次数。 */
  addMany(rows: readonly ExecutionUsageRow[]) {
    if (rows.length === 0) return;
    if (rows.length === 1) { this.add(rows[0]!); return; }
    const insert = this.db.$client.prepare(`INSERT OR IGNORE INTO execution_usage
      (request_key, session_id, at, source, provider, model, cache, input, output, cache_read, cache_write, duration_ms)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
    this.db.$client.transaction(() => {
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i]!;
        insert.run(row.requestKey, row.sessionId ?? null, row.at, row.source, row.provider, row.model, row.cache, row.input, row.output, row.cacheRead, row.cacheWrite, row.durationMs ?? 0);
      }
    })();
  }

  /** Deleted chats drop their usage, like every other record derived from them. */
  forgetSession(sessionId: string) { this.db.$client.prepare("DELETE FROM execution_usage WHERE session_id = ?").run(sessionId); }

  list(since: number, until: number) {
    return this.db.$client.prepare(`SELECT at, source, provider, model, cache, input, output,
      cache_read AS cacheRead, cache_write AS cacheWrite, duration_ms AS durationMs FROM execution_usage
      WHERE at >= ? AND at < ? ORDER BY at`).all(since, until) as unknown as {
        at: number; source: string; provider: string; model: string;
        cache: string; input: number; output: number; cacheRead: number; cacheWrite: number; durationMs: number;
      }[];
  }

  /** 在 SQLite 内按维度预聚合用量，避免统计页拉取数万条原始请求到 JS 内存。 */
  summarize(since: number, until: number) {
    return this.db.$client.prepare(`SELECT source, provider, model, cache,
      COUNT(*) AS requests, SUM(input) AS input, SUM(output) AS output,
      SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite,
      SUM(CASE WHEN duration_ms > 0 THEN output ELSE 0 END) AS timedOutput,
      SUM(CASE WHEN duration_ms > 0 THEN duration_ms ELSE 0 END) AS durationMs
      FROM execution_usage WHERE at >= ? AND at < ?
      GROUP BY source, provider, model, cache`).all(since, until) as unknown as {
        source: string; provider: string; model: string; cache: string;
        requests: number; input: number; output: number; cacheRead: number; cacheWrite: number;
        timedOutput: number; durationMs: number;
      }[];
  }

  /** Output tokens and generation time of a conversation's own chat requests that were timed. */
  sessionSpeed(sessionId: string) {
    const row = this.db.$client.prepare(`SELECT COALESCE(SUM(output), 0) AS outputTokens, COALESCE(SUM(duration_ms), 0) AS durationMs
      FROM execution_usage WHERE session_id = ? AND source = 'chat' AND duration_ms > 0`).get(sessionId) as { outputTokens: number; durationMs: number } | undefined;
    return { outputTokens: row?.outputTokens ?? 0, durationMs: row?.durationMs ?? 0 };
  }
}
