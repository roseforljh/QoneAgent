import type { Db } from "./index.js";

/** Normalized execution failures per provider/model; no command text or output is stored. */
export class ExecutionIncidentRepo {
  constructor(private db: Db) {}

  add(row: { id: string; sessionId: string; runId: string; tool: string | null; provider: string; model: string; outcome: "failed" | "interrupted"; reason: string; at: number }) {
    this.db.$client.prepare(`INSERT OR IGNORE INTO execution_incidents
      (id, session_id, run_id, tool, provider, model, outcome, reason, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(row.id, row.sessionId, row.runId, row.tool, row.provider, row.model, row.outcome, row.reason, row.at);
  }

  backgroundOwner(id: string) {
    return this.db.$client.prepare("SELECT provider, model FROM execution_incidents WHERE id = ?").get(id) as { provider: string; model: string } | undefined;
  }

  finishBackground(id: string, at: number, reason?: string) {
    if (reason) this.db.$client.prepare("UPDATE execution_incidents SET outcome = 'failed', reason = ?, at = ? WHERE id = ?").run(reason, at, id);
    else this.db.$client.prepare("DELETE FROM execution_incidents WHERE id = ?").run(id);
  }

  /** Only still-running calls are marked, and only while global recording is enabled. */
  recover(at: number) {
    const rows = this.db.$client.prepare(`SELECT t.id, t.run_id, t.tool_name, r.session_id,
        r.model
      FROM tool_calls t JOIN runs r ON r.id=t.run_id WHERE t.status = 'running'
        AND t.run_id IN (SELECT id FROM runs WHERE status IN ('created', 'running', 'waiting_approval', 'paused'))`).all() as unknown as
      { id: string; run_id: string; tool_name: string; session_id: string; model: string | null }[];
    const insert = this.db.$client.prepare(`INSERT OR IGNORE INTO execution_incidents
      (id, session_id, run_id, tool, provider, model, outcome, reason, at) VALUES (?, ?, ?, ?, ?, ?, 'interrupted', 'outcome-unknown', ?)`);
    for (const row of rows) {
      const slash = (row.model ?? "").indexOf("/");
      if (slash <= 0 || !row.model) continue;
      const provider = row.model.slice(0, slash), model = row.model.slice(slash + 1);
      insert.run(`interrupted-tool:${row.id}`, row.session_id, row.run_id, null, provider, model, at);
    }
    const runs = this.db.$client.prepare(`SELECT id, session_id, model FROM runs WHERE status IN ('created', 'running', 'waiting_approval', 'paused')`).all() as unknown as
      { id: string; session_id: string; model: string | null }[];
    for (const run of runs) {
      const slash = run.model?.indexOf("/") ?? -1;
      if (slash <= 0 || !run.model) continue;
      insert.run(`interrupted-run:${run.id}`, run.session_id, run.id, null, run.model.slice(0, slash), run.model.slice(slash + 1), at);
    }
  }

  counts(since: number) {
    return this.db.$client.prepare(`SELECT provider, model, count(*) AS count, max(at) AS lastAt FROM execution_incidents
      WHERE at >= ? AND outcome = 'failed' GROUP BY provider, model ORDER BY count DESC, lastAt DESC`)
      .all(since) as unknown as { provider: string; model: string; count: number; lastAt: number }[];
  }

  hasFailure(tool: string, reason: string, since: number) {
    return !!this.db.$client.prepare(`SELECT 1 FROM execution_incidents
      WHERE tool = ? AND reason = ? AND outcome = 'failed' AND at > ? LIMIT 1`).get(tool, reason, since);
  }
}

// One row per provider/model/tool/reason; search fingerprints reuse the same key shape.
const lessonId = (provider: string, model: string, tool: string, reason: string) => `${provider}/${model}:${tool}:${reason}`;

export class ExecutionLessonRepo {
  constructor(private db: Db) {}

  put(row: { provider: string; model: string; tool: string; reason: string; advice: string; at: number }) {
    this.db.$client.prepare(`INSERT INTO execution_lessons (id, provider, model, tool, reason, advice, at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET advice = excluded.advice, at = excluded.at
      WHERE provider = excluded.provider AND model = excluded.model AND tool = excluded.tool AND reason = excluded.reason`)
      .run(lessonId(row.provider, row.model, row.tool, row.reason), row.provider, row.model, row.tool, row.reason, row.advice, row.at);
  }

  /** Advice from an earlier grant is not reused after access is revoked and granted again.
   * Rows are matched on their own columns, so an id written by any writer stays readable. */
  find(provider: string, model: string, tool: string, reason: string, since: number) {
    const row = this.db.$client.prepare(`SELECT advice FROM execution_lessons
      WHERE provider = ? AND model = ? AND tool = ? AND reason = ? AND at > ?`)
      .get(provider, model, tool, reason, since) as { advice: string } | undefined;
    return row?.advice;
  }

  /** Newest learned corrections for a tool, from every model under the current grant. */
  fixes(tool: string, since: number, limit = 200) {
    return this.db.$client.prepare(`SELECT reason, advice FROM execution_lessons
      WHERE tool = ? AND reason LIKE 'fix:%' AND at > ? ORDER BY at DESC LIMIT ?`)
      .all(tool, since, limit) as { reason: string; advice: string }[];
  }

  /** Newest row for this tool and key from any model. */
  latest(tool: string, reason: string, since: number) {
    const row = this.db.$client.prepare(`SELECT advice FROM execution_lessons
      WHERE tool = ? AND reason = ? AND at > ? ORDER BY at DESC LIMIT 1`).get(tool, reason, since) as { advice: string } | undefined;
    return row?.advice;
  }
}
