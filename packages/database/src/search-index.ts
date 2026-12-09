import type { SqliteClient } from "./sqlite-client.js";

/**
 * 基于 UTF-16 码元（经 toLocaleLowerCase 折叠）的会话级 1-gram/2-gram 紧凑倒排索引。
 * 使用有序 number[] 替代海量 Set 对象以大幅降低堆内存；命中候选按序回表精确验证，零漏报零误报。
 */
const MAX_POSTING_ENTRIES = 250_000;

interface SearchIndexState {
  messagesGeneration: number;
  overflowed: boolean;
  postingEntries: number;
  sessionToSlot: Map<string, number>;
  unigramsAll: Map<number, number[]>;
  bigramsAll: Map<number, number[]>;
  unigramsScoped: Map<number, number[]>;
  bigramsScoped: Map<number, number[]>;
}

const indexByClient = new WeakMap<SqliteClient, SearchIndexState>();

function createEmptyIndex(messagesGeneration: number): SearchIndexState {
  return {
    messagesGeneration,
    overflowed: false,
    postingEntries: 0,
    sessionToSlot: new Map(),
    unigramsAll: new Map(),
    bigramsAll: new Map(),
    unigramsScoped: new Map(),
    bigramsScoped: new Map(),
  };
}

function hasSorted(arr: readonly number[], target: number): boolean {
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = arr[mid]!;
    if (val === target) return true;
    if (val < target) lo = mid + 1;
    else hi = mid - 1;
  }
  return false;
}

function addPosting(
  map: Map<number, number[]>,
  key: number,
  slot: number,
  state: SearchIndexState,
): void {
  const arr = map.get(key);
  if (!arr) {
    map.set(key, [slot]);
    state.postingEntries++;
    return;
  }
  const last = arr[arr.length - 1]!;
  if (last === slot) return;
  if (slot > last) {
    arr.push(slot);
    state.postingEntries++;
    return;
  }
  // 仅增量更新老会话时进入二分插入，维持有序去重。
  let lo = 0;
  let hi = arr.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = arr[mid]!;
    if (val === slot) return;
    if (val < slot) lo = mid + 1;
    else hi = mid - 1;
  }
  arr.splice(lo, 0, slot);
  state.postingEntries++;
}

function indexMessageIntoState(
  state: SearchIndexState,
  sessionId: string,
  role: string,
  content: string,
  hasCommunication: boolean,
): void {
  if (state.overflowed || !content) return;
  let slot = state.sessionToSlot.get(sessionId);
  if (slot === undefined) {
    slot = state.sessionToSlot.size;
    state.sessionToSlot.set(sessionId, slot);
  }
  const folded = content.toLocaleLowerCase();
  const len = folded.length;
  if (len === 0) return;

  const isScoped = !hasCommunication && (role === "user" || role === "assistant");
  let prev = folded.charCodeAt(0);
  addPosting(state.unigramsAll, prev, slot, state);
  if (isScoped) addPosting(state.unigramsScoped, prev, slot, state);

  for (let i = 1; i < len; i++) {
    const code = folded.charCodeAt(i);
    addPosting(state.unigramsAll, code, slot, state);
    const bigram = ((prev << 16) | code) >>> 0;
    addPosting(state.bigramsAll, bigram, slot, state);
    if (isScoped) {
      addPosting(state.unigramsScoped, code, slot, state);
      addPosting(state.bigramsScoped, bigram, slot, state);
    }
    prev = code;
    if (state.postingEntries > MAX_POSTING_ENTRIES) {
      state.overflowed = true;
      state.unigramsAll.clear();
      state.bigramsAll.clear();
      state.unigramsScoped.clear();
      state.bigramsScoped.clear();
      return;
    }
  }
}

/** 新增单条消息时增量更新已构建的搜索索引，避免下次搜索整表重建。 */
export function notifyMessageInserted(
  client: SqliteClient,
  sessionId: string,
  role: string,
  content: string,
  hasCommunication: boolean,
  generationBeforeInsert: number,
): void {
  const state = indexByClient.get(client);
  if (!state || state.overflowed) return;
  if (state.messagesGeneration !== generationBeforeInsert) return;
  indexMessageIntoState(state, sessionId, role, content, hasCommunication);
  state.messagesGeneration = client.messagesGeneration;
}

function ensureSearchIndex(client: SqliteClient): SearchIndexState {
  const existing = indexByClient.get(client);
  if (existing && existing.messagesGeneration === client.messagesGeneration) {
    return existing;
  }
  const state = createEmptyIndex(client.messagesGeneration);
  const stmt = client.prepare(
    "SELECT session_id AS sessionId, role, content, communication IS NOT NULL AS hasComm FROM messages",
  );
  for (const row of stmt.iterate() as Iterable<{
    sessionId: string;
    role: string;
    content: string;
    hasComm: number;
  }>) {
    indexMessageIntoState(state, row.sessionId, row.role, row.content, row.hasComm === 1);
    if (state.overflowed) break;
  }
  indexByClient.set(client, state);
  return state;
}

/** 根据折叠后的 token 列表求候选会话 slot 集合；返回 null 表示索引溢出需回退全表扫描。 */
export function findCandidateSessionSlots(
  client: SqliteClient,
  tokens: readonly string[],
  scoped: boolean,
): { slots: Set<number>; sessionToSlot: Map<string, number> } | null {
  const state = ensureSearchIndex(client);
  if (state.overflowed) return null;

  const unigrams = scoped ? state.unigramsScoped : state.unigramsAll;
  const bigrams = scoped ? state.bigramsScoped : state.bigramsAll;

  const lists: number[][] = [];
  for (const token of tokens) {
    const len = token.length;
    if (len === 0) continue;
    if (len === 1) {
      const list = unigrams.get(token.charCodeAt(0));
      if (!list || list.length === 0) return { slots: new Set(), sessionToSlot: state.sessionToSlot };
      lists.push(list);
      continue;
    }
    for (let i = 0; i + 1 < len; i++) {
      const key = ((token.charCodeAt(i) << 16) | token.charCodeAt(i + 1)) >>> 0;
      const list = bigrams.get(key);
      if (!list || list.length === 0) return { slots: new Set(), sessionToSlot: state.sessionToSlot };
      lists.push(list);
    }
  }

  if (lists.length === 0) return { slots: new Set(), sessionToSlot: state.sessionToSlot };
  lists.sort((a, b) => a.length - b.length);

  const result = new Set<number>();
  const smallest = lists[0]!;
  outer: for (let s = 0; s < smallest.length; s++) {
    const slot = smallest[s]!;
    for (let i = 1; i < lists.length; i++) {
      if (!hasSorted(lists[i]!, slot)) continue outer;
    }
    result.add(slot);
  }
  return { slots: result, sessionToSlot: state.sessionToSlot };
}

export interface SearchableSessionRow {
  id: string;
  title: string;
  workspaceId: string | null;
  createdAt: number;
  updatedAt: number;
  lastUserMessageAt: number;
}

interface OrderedSessionsCache {
  sessionsGeneration: number;
  rows: SearchableSessionRow[];
  foldedTitles: string[];
  ranks: Map<string, number>;
}

const orderedSessionsByClient = new WeakMap<SqliteClient, OrderedSessionsCache>();

const BASE_SESSIONS_SQL = `SELECT s.id, s.title, s.workspace_id AS workspaceId, s.created_at AS createdAt, s.updated_at AS updatedAt, s.last_user_message_at AS lastUserMessageAt FROM sessions s WHERE s.workspace_id IS NOT NULL AND EXISTS (SELECT 1 FROM workspaces w WHERE w.id = s.workspace_id)`;

export function loadSearchableSessions(
  client: SqliteClient,
  scope?: { workspaceId: string; excludeId: string; since?: number; until?: number },
): { rows: SearchableSessionRow[]; foldedTitles: string[]; ranks: Map<string, number> } {
  if (!scope) {
    const cached = orderedSessionsByClient.get(client);
    if (cached && cached.sessionsGeneration === client.sessionsGeneration) {
      return cached;
    }
    const rows = client.prepare(`${BASE_SESSIONS_SQL} ORDER BY s.updated_at DESC, s.rowid DESC`).all() as unknown as SearchableSessionRow[];
    const foldedTitles = new Array<string>(rows.length);
    const ranks = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      foldedTitles[i] = row.title.toLocaleLowerCase();
      ranks.set(row.id, i);
    }
    const next: OrderedSessionsCache = { sessionsGeneration: client.sessionsGeneration, rows, foldedTitles, ranks };
    orderedSessionsByClient.set(client, next);
    return next;
  }

  const clauses: string[] = ["s.workspace_id = ?", "s.id != ?"];
  const params: (string | number)[] = [scope.workspaceId, scope.excludeId];
  if (scope.since !== undefined) { clauses.push("s.updated_at >= ?"); params.push(scope.since); }
  if (scope.until !== undefined) { clauses.push("s.updated_at <= ?"); params.push(scope.until); }
  const rows = client.prepare(`${BASE_SESSIONS_SQL} AND ${clauses.join(" AND ")} ORDER BY s.updated_at DESC, s.rowid DESC`).all(...params) as unknown as SearchableSessionRow[];
  const foldedTitles = new Array<string>(rows.length);
  const ranks = new Map<string, number>();
  for (let i = 0; i < rows.length; i++) {
    const row = rows[i]!;
    foldedTitles[i] = row.title.toLocaleLowerCase();
    ranks.set(row.id, i);
  }
  return { rows, foldedTitles, ranks };
}

export function searchSessionMessages<T extends SearchableSessionRow>(
  client: SqliteClient,
  rows: readonly T[],
  ranks: ReadonlyMap<string, number>,
  results: { session: T; match: "title" | "content"; content?: string; score?: number }[],
  matched: Set<string>,
  tokens: readonly string[],
  matchesText: (raw: string) => number,
  limit: number,
  scope?: { workspaceId: string; excludeId: string; since?: number; until?: number },
): void {
  let lastRank = results.length >= limit ? ranks.get(results.at(-1)!.session.id)! : rows.length;
  const insertHit = (rank: number, session: T, content: string, score: number) => {
    const position = results.findIndex((result) => ranks.get(result.session.id)! > rank);
    results.splice(position < 0 ? results.length : position, 0, { session, match: "content", content, score });
    matched.add(session.id);
    if (results.length > limit) matched.delete(results.pop()!.session.id);
    if (results.length >= limit) lastRank = ranks.get(results.at(-1)!.session.id)!;
  };
  const candidates = findCandidateSessionSlots(client, tokens, Boolean(scope));
  if (candidates) {
    if (candidates.slots.size === 0) return;
    const msgStmt = client.prepare(scope
      ? "SELECT content FROM messages WHERE session_id = ? AND communication IS NULL AND role IN ('user', 'assistant') ORDER BY created_at ASC, rowid ASC"
      : "SELECT content FROM messages WHERE session_id = ? ORDER BY created_at ASC, rowid ASC");
    for (let rank = 0; rank < rows.length && rank <= lastRank; rank++) {
      const session = rows[rank]!;
      if (matched.has(session.id)) continue;
      const slot = candidates.sessionToSlot.get(session.id);
      if (slot === undefined || !candidates.slots.has(slot)) continue;
      for (const row of msgStmt.iterate(session.id) as Iterable<{ content: string }>) {
        const score = matchesText(row.content);
        if (!score) continue;
        insertHit(rank, session, row.content, score);
        break;
      }
    }
    return;
  }
  const clauses: string[] = [];
  const params: (string | number)[] = [];
  if (scope) {
    clauses.push("s.workspace_id = ?", "s.id != ?", "m.communication IS NULL", "m.role IN ('user', 'assistant')");
    params.push(scope.workspaceId, scope.excludeId);
  }
  if (scope?.since !== undefined) { clauses.push("s.updated_at >= ?"); params.push(scope.since); }
  if (scope?.until !== undefined) { clauses.push("s.updated_at <= ?"); params.push(scope.until); }
  const cursor = client.prepare(
    `SELECT s.id AS sessionId, m.content FROM sessions s CROSS JOIN workspaces w ON w.id = s.workspace_id CROSS JOIN messages m ON m.session_id = s.id ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""} ORDER BY s.updated_at DESC, s.rowid DESC, m.created_at ASC, m.rowid ASC`,
  );
  for (const row of cursor.iterate(...params) as Iterable<{ sessionId: string; content: string }>) {
    const rank = ranks.get(row.sessionId);
    if (rank === undefined || rank > lastRank) break;
    if (matched.has(row.sessionId)) continue;
    const score = matchesText(row.content);
    if (score) insertHit(rank, rows[rank]!, row.content, score);
  }
}
