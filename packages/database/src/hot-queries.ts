import { sameUserInput, type MessageAttachmentInfo } from "@qone/protocol";
import type { Db } from "./index.js";

/** 单条索引查询判断会话是否存在未结束的主回合，替代拉取全部 runs + N+1 查 subagent_runs。 */
export function hasActiveMainRun(db: Db, sessionId: string): boolean {
  const row = db.$client.prepare(`
    SELECT 1 AS hit FROM runs r
    WHERE r.session_id = ?
      AND r.status IN ('created', 'running', 'waiting_approval', 'paused')
      AND NOT EXISTS (SELECT 1 FROM subagent_runs sr WHERE sr.run_id = r.id)
    LIMIT 1
  `).get(sessionId);
  return Boolean(row);
}

/** 单条索引查询读取会话最近一次主回合模型，替代拉取全部 runs + N+1 子代理过滤。 */
export function latestMainModel(db: Db, sessionId: string): string | undefined {
  const row = db.$client.prepare(`
    SELECT r.model FROM runs r
    WHERE r.session_id = ?
      AND r.model IS NOT NULL AND r.model != ''
      AND NOT EXISTS (SELECT 1 FROM subagent_runs sr WHERE sr.run_id = r.id)
    ORDER BY r.started_at DESC, r.rowid DESC
    LIMIT 1
  `).get(sessionId) as { model?: string } | undefined;
  return row?.model;
}

/** 通过 (session_id, run_id, role) 索引 O(log N) 定位某回合最新非通信用户消息 ID。 */
export function latestUserMessageIdForRun(db: Db, sessionId: string, runId: string): string | undefined {
  const row = db.$client.prepare(`
    SELECT id FROM messages
    WHERE session_id = ? AND run_id = ? AND role = 'user' AND communication IS NULL
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `).get(sessionId, runId) as { id?: string } | undefined;
  return row?.id;
}

/** 通过 (session_id, created_at) 索引 O(log N) 定位会话最后一条消息 ID。 */
export function latestMessageId(db: Db, sessionId: string): string | undefined {
  const row = db.$client.prepare(`
    SELECT id FROM messages
    WHERE session_id = ?
    ORDER BY created_at DESC, rowid DESC
    LIMIT 1
  `).get(sessionId) as { id?: string } | undefined;
  return row?.id;
}

/** 反向流式游标检测末尾连续重复用户消息，常规回合仅读 1 行即终止，避免每轮全表加载与 JSON 解析。 */
export function findRepeatedTailUserMessageId(
  db: Db,
  sessionId: string,
  input: { content: string; attachments?: readonly MessageAttachmentInfo[] },
): string | undefined {
  const stmt = db.$client.prepare(
    "SELECT id, role, content, attachments, communication FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC",
  );
  let matchedId: string | undefined;
  for (const row of stmt.iterate(sessionId) as Iterable<{
    id: string;
    role: string;
    content: string;
    attachments: string | null;
    communication: string | null;
  }>) {
    if (row.communication || row.role !== "user" || row.content !== input.content) break;
    const attachments = row.attachments ? JSON.parse(row.attachments) as MessageAttachmentInfo[] : undefined;
    if (!sameUserInput({ content: row.content, attachments }, input)) break;
    matchedId = row.id;
  }
  return matchedId;
}

/** 仅按 LIMIT 读取会话最近 N 条消息角色与正文，避免子代理上下文快照拉取整段历史。 */
export function listRecentText(db: Db, sessionId: string, limit: number): { role: string; content: string }[] {
  if (limit <= 0) return [];
  const rows = db.$client.prepare(
    "SELECT role, content FROM messages WHERE session_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?",
  ).all(sessionId, limit) as unknown as { role: string; content: string }[];
  return rows.reverse();
}

/** 仅读取指定回合用户消息附件，走 (session_id, run_id, role) 复合索引。 */
export function listRunUserAttachments(db: Db, sessionId: string, runId: string): MessageAttachmentInfo[] {
  const rows = db.$client.prepare(
    "SELECT attachments FROM messages WHERE session_id = ? AND run_id = ? AND role = 'user' AND attachments IS NOT NULL ORDER BY created_at ASC, rowid ASC",
  ).all(sessionId, runId) as unknown as { attachments: string }[];
  const result: MessageAttachmentInfo[] = [];
  for (let i = 0; i < rows.length; i++) {
    const parsed = JSON.parse(rows[i]!.attachments) as MessageAttachmentInfo[];
    for (let j = 0; j < parsed.length; j++) result.push(parsed[j]!);
  }
  return result;
}

/** 仅按 LIMIT 读取子代理最近 N 条消息，替代全量 listMessages 后切片。 */
export function listRecentSubagentMessages(db: Db, runId: string, limit: number): { role: string; content: string }[] {
  if (limit <= 0) return [];
  const rows = db.$client.prepare(
    "SELECT role, content FROM subagent_messages WHERE subagent_run_id = ? ORDER BY sequence DESC LIMIT ?",
  ).all(runId, limit) as unknown as { role: string; content: string }[];
  return rows.reverse();
}
