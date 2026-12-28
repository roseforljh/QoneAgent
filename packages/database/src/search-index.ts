import type { SqliteClient } from "./sqlite-client.js";

/**
 * 基于 UTF-16 码元（经 toLocaleLowerCase 折叠）的会话级 1-gram/2-gram 紧凑倒排索引。
 * 单会话命中直接内联存储为 number，仅多会话共享时升级为有序 number[]；
 * 同时拆分 scoped 与 extra 表消除 2x 重复存储，显著降低常驻堆内存。
 */
const MAX_POSTING_ENTRIES = 1_000_000;
const MAX_QUERY_TERMS = 24;
const MAX_SESSION_EXCERPT_MESSAGES = 2;
const MAX_SESSION_EXCERPT_CHARS = 1_600;

type Posting = number | number[];

interface SearchIndexState {
  messagesGeneration: number;
  overflowed: boolean;
  postingEntries: number;
  sessionToSlot: Map<string, number>;
  unigramsScoped: Map<number, Posting>;
  bigramsScoped: Map<number, Posting>;
  unigramsExtra: Map<number, Posting>;
  bigramsExtra: Map<number, Posting>;
}

const indexByClient = new WeakMap<SqliteClient, SearchIndexState>();

function createEmptyIndex(messagesGeneration: number): SearchIndexState {
  return {
    messagesGeneration,
    overflowed: false,
    postingEntries: 0,
    sessionToSlot: new Map(),
    unigramsScoped: new Map(),
    bigramsScoped: new Map(),
    unigramsExtra: new Map(),
    bigramsExtra: new Map(),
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

function postingLength(posting: Posting): number {
  return typeof posting === "number" ? 1 : posting.length;
}

function postingHas(posting: Posting, target: number): boolean {
  return typeof posting === "number" ? posting === target : hasSorted(posting, target);
}

/** 合并 scoped 与 extra 有序 posting；绝大多数会话库无 extra 记录时直接零分配返回 scoped。 */
function mergePostings(scoped: Posting | undefined, extra: Posting | undefined): Posting | undefined {
  if (extra === undefined) return scoped;
  if (scoped === undefined) return extra;
  if (typeof scoped === "number" && typeof extra === "number") {
    if (scoped === extra) return scoped;
    return scoped < extra ? [scoped, extra] : [extra, scoped];
  }
  const a = typeof scoped === "number" ? [scoped] : scoped;
  const b = typeof extra === "number" ? [extra] : extra;
  const out: number[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    const va = a[i]!;
    const vb = b[j]!;
    if (va === vb) { out.push(va); i++; j++; }
    else if (va < vb) { out.push(va); i++; }
    else { out.push(vb); j++; }
  }
  while (i < a.length) out.push(a[i++]!);
  while (j < b.length) out.push(b[j++]!);
  return out;
}

function lookupPosting(
  scopedMap: Map<number, Posting>,
  extraMap: Map<number, Posting>,
  key: number,
  scoped: boolean,
): Posting | undefined {
  const base = scopedMap.get(key);
  if (scoped || extraMap.size === 0) return base;
  return mergePostings(base, extraMap.get(key));
}

function intersectPostings(lists: Posting[]): number[] {
  if (lists.length === 0) return [];
  if (lists.length === 1) {
    const only = lists[0]!;
    return typeof only === "number" ? [only] : only;
  }
  lists.sort((a, b) => postingLength(a) - postingLength(b));
  const smallest = lists[0]!;
  if (typeof smallest === "number") {
    for (let i = 1; i < lists.length; i++) {
      if (!postingHas(lists[i]!, smallest)) return [];
    }
    return [smallest];
  }
  const result: number[] = [];
  outer: for (let s = 0; s < smallest.length; s++) {
    const slot = smallest[s]!;
    for (let i = 1; i < lists.length; i++) {
      if (!postingHas(lists[i]!, slot)) continue outer;
    }
    result.push(slot);
  }
  return result;
}

function addPosting(
  map: Map<number, Posting>,
  key: number,
  slot: number,
  state: SearchIndexState,
): void {
  const existing = map.get(key);
  if (existing === undefined) {
    map.set(key, slot);
    state.postingEntries++;
    return;
  }
  if (typeof existing === "number") {
    if (existing === slot) return;
    map.set(key, existing < slot ? [existing, slot] : [slot, existing]);
    state.postingEntries++;
    return;
  }
  const last = existing[existing.length - 1]!;
  if (last === slot) return;
  if (slot > last) {
    existing.push(slot);
    state.postingEntries++;
    return;
  }
  // 仅增量更新老会话时进入二分插入，维持有序去重。
  let lo = 0;
  let hi = existing.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const val = existing[mid]!;
    if (val === slot) return;
    if (val < slot) lo = mid + 1;
    else hi = mid - 1;
  }
  existing.splice(lo, 0, slot);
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
  const unigrams = isScoped ? state.unigramsScoped : state.unigramsExtra;
  const bigrams = isScoped ? state.bigramsScoped : state.bigramsExtra;
  let prev = folded.charCodeAt(0);
  addPosting(unigrams, prev, slot, state);

  for (let i = 1; i < len; i++) {
    const code = folded.charCodeAt(i);
    addPosting(unigrams, code, slot, state);
    const bigram = ((prev << 16) | code) >>> 0;
    addPosting(bigrams, bigram, slot, state);
    prev = code;
    if (state.postingEntries > MAX_POSTING_ENTRIES) {
      state.overflowed = true;
      state.unigramsScoped.clear();
      state.bigramsScoped.clear();
      state.unigramsExtra.clear();
      state.bigramsExtra.clear();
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

  const lists: Posting[] = [];
  for (const token of tokens) {
    const len = token.length;
    if (len === 0) continue;
    if (len === 1) {
      const posting = lookupPosting(state.unigramsScoped, state.unigramsExtra, token.charCodeAt(0), scoped);
      if (posting === undefined) return { slots: new Set(), sessionToSlot: state.sessionToSlot };
      lists.push(posting);
      continue;
    }
    for (let i = 0; i + 1 < len; i++) {
      const key = ((token.charCodeAt(i) << 16) | token.charCodeAt(i + 1)) >>> 0;
      const posting = lookupPosting(state.bigramsScoped, state.bigramsExtra, key, scoped);
      if (posting === undefined) return { slots: new Set(), sessionToSlot: state.sessionToSlot };
      lists.push(posting);
    }
  }

  return { slots: new Set(intersectPostings(lists)), sessionToSlot: state.sessionToSlot };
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
  scope?: { workspaceId?: string; excludeId: string; since?: number; until?: number },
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

  const clauses: string[] = ["s.id != ?"];
  const params: (string | number)[] = [scope.excludeId];
  if (scope.workspaceId) { clauses.push("s.workspace_id = ?"); params.push(scope.workspaceId); }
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

const QUERY_SEGMENT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9]+/gu;
const ASCII_WORD_RE = /^[a-z0-9]+$/;

/** 中英文混合查询词元提取：拆分驼峰、标点与数字字母边界，并对连续 CJK 生成双字 bigram。 */
export function extractSearchTerms(query: string): { needle: string; phrases: string[]; terms: string[] } {
  const trimmed = query.trim();
  const needle = trimmed.toLocaleLowerCase();
  if (!needle) return { needle: "", phrases: [], terms: [] };
  const phrases = [...new Set(needle.split(/\s+/u).filter(Boolean))];
  const normalized = trimmed.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLocaleLowerCase();
  const segments = normalized.match(QUERY_SEGMENT_RE) ?? [];
  const terms: string[] = [];
  const seen = new Set<string>();
  const push = (term: string) => {
    if (!term || seen.has(term) || terms.length >= MAX_QUERY_TERMS) return;
    seen.add(term);
    terms.push(term);
  };
  for (const seg of segments) {
    if (ASCII_WORD_RE.test(seg)) {
      push(seg);
      // 拆出类似 "16kb" 中的纯数字与纯字母段（长度 >= 2），避免 "16KB" 与 "16 KB" 互相漏召回。
      if (/[a-z]/.test(seg) && /\d/.test(seg)) {
        for (const part of seg.match(/[a-z]+|\d+/g) ?? []) {
          if (part.length >= 2) push(part);
        }
      }
      continue;
    }
    const chars = Array.from(seg);
    if (chars.length === 1) {
      push(chars[0]!);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) {
      push(chars[i]! + chars[i + 1]!);
    }
  }
  if (!terms.length) push(needle);
  return { needle, phrases, terms };
}

function postingsForTerm(state: SearchIndexState, term: string, scoped: boolean): number[] {
  const len = term.length;
  if (len === 0) return [];
  if (len === 1) {
    const posting = lookupPosting(state.unigramsScoped, state.unigramsExtra, term.charCodeAt(0), scoped);
    return posting === undefined ? [] : typeof posting === "number" ? [posting] : posting;
  }
  const lists: Posting[] = [];
  for (let i = 0; i + 1 < len; i++) {
    const posting = lookupPosting(state.bigramsScoped, state.bigramsExtra, ((term.charCodeAt(i) << 16) | term.charCodeAt(i + 1)) >>> 0, scoped);
    if (posting === undefined) return [];
    lists.push(posting);
  }
  return intersectPostings(lists);
}

function scoreMessageForTerms(
  folded: string,
  needle: string,
  phrases: readonly string[],
  terms: readonly string[],
): { score: number; matched: number[] } {
  const matched: number[] = [];
  let score = 0;
  if (needle && folded.includes(needle)) score += 6;
  for (let i = 0; i < phrases.length; i++) {
    if (phrases[i]!.length >= 2 && folded.includes(phrases[i]!)) score += 2;
  }
  for (let i = 0; i < terms.length; i++) {
    if (folded.includes(terms[i]!)) {
      matched.push(i);
      score += 1.5;
    }
  }
  return { score, matched };
}

function pickBestMessages(
  messages: Iterable<{ content: string }>,
  needle: string,
  phrases: readonly string[],
  terms: readonly string[],
): { content: string; score: number; coveredTerms: Set<number> } {
  const scored: { content: string; score: number; matched: number[]; order: number }[] = [];
  const coveredTerms = new Set<number>();
  let order = 0;
  for (const row of messages) {
    order++;
    if (!row.content) continue;
    const { score, matched } = scoreMessageForTerms(row.content.toLocaleLowerCase(), needle, phrases, terms);
    if (score <= 0) continue;
    for (const idx of matched) coveredTerms.add(idx);
    // 同分时轻微偏好更靠后的消息（结论与最终方案通常出现在后半段）。
    scored.push({ content: row.content, score: score + Math.min(0.4, order * 0.002), matched, order });
  }
  if (!scored.length) return { content: "", score: 0, coveredTerms };
  scored.sort((a, b) => b.score - a.score || b.order - a.order);
  const picked = [scored[0]!];
  const covered = new Set<number>(scored[0]!.matched);
  // 若有第二条消息能补充覆盖更多未命中的查询词元，合并返回，解决关键词分散在不同轮次的问题。
  if (scored.length > 1 && MAX_SESSION_EXCERPT_MESSAGES > 1) {
    let bestSecond: typeof scored[number] | undefined;
    let bestGain = -1;
    for (let i = 1; i < scored.length; i++) {
      const candidate = scored[i]!;
      let newlyCovered = 0;
      for (const idx of candidate.matched) if (!covered.has(idx)) newlyCovered++;
      const gain = newlyCovered * 4 + candidate.score * 0.25;
      if (gain > bestGain) {
        bestGain = gain;
        bestSecond = candidate;
      }
    }
    if (bestSecond) picked.push(bestSecond);
  }
  picked.sort((a, b) => a.order - b.order);
  const combined = picked.map((item) => item.content.trim()).filter(Boolean).join("\n\n");
  const trimmed = combined.length > MAX_SESSION_EXCERPT_CHARS ? combined.slice(0, MAX_SESSION_EXCERPT_CHARS) : combined;
  return { content: trimmed, score: scored[0]!.score, coveredTerms };
}

export interface MemoryConversationSearchOptions {
  excludeId: string;
  workspaceId?: string;
  preferredWorkspaceId?: string;
  since?: number;
  until?: number;
  limit?: number;
}

export interface MemoryConversationHit {
  session: SearchableSessionRow;
  content: string;
  score: number;
}

/**
 * 面向 AI 记忆的跨项目历史会话关键词检索：
 * - 基于中英文分词与会话级词元覆盖度（OR + IDF）全量打分，不因单个多余词或跨消息分布而漏召回；
 * - 按相关性选出 Top-K 候选会话（而非按 updated_at 盲截），并抽取会话内最相关的多段正文。
 */
export function searchConversationsRanked(
  client: SqliteClient,
  query: string,
  options: MemoryConversationSearchOptions,
): MemoryConversationHit[] {
  const limit = Math.max(1, options.limit ?? 30);
  const { needle, phrases, terms } = extractSearchTerms(query);
  if (!needle || !terms.length) return [];

  const { rows, foldedTitles } = loadSearchableSessions(client, {
    workspaceId: options.workspaceId,
    excludeId: options.excludeId,
    since: options.since,
    until: options.until,
  });
  if (!rows.length) return [];

  const state = ensureSearchIndex(client);
  const rowBySlot = new Map<number, number>();
  for (let i = 0; i < rows.length; i++) {
    const slot = state.sessionToSlot.get(rows[i]!.id);
    if (slot !== undefined) rowBySlot.set(slot, i);
  }

  const N = rows.length;
  const termCount = terms.length;
  const minTermsRequired = termCount >= 3 ? 2 : 1;
  const msgStmt = client.prepare(
    "SELECT content FROM messages WHERE session_id = ? AND communication IS NULL AND role IN ('user', 'assistant') ORDER BY created_at ASC, rowid ASC",
  );

  // 1. 倒排索引可用时：毫秒级计算全部会话的词元覆盖度 + IDF 相关性，只对 Top-K 回表抽正文。
  if (!state.overflowed) {
    const idfScore = new Float64Array(N);
    const hitTerms = new Uint16Array(N);
    const titleScore = new Float64Array(N);
    const touched: number[] = [];
    const seen = new Uint8Array(N);
    const mark = (idx: number) => {
      if (!seen[idx]) { seen[idx] = 1; touched.push(idx); }
    };

    for (let i = 0; i < N; i++) {
      const title = foldedTitles[i]!;
      if (title.includes(needle)) {
        mark(i);
        titleScore[i] = titleScore[i]! + 8;
      }
    }

    for (let t = 0; t < termCount; t++) {
      const term = terms[t]!;
      const msgPostings = postingsForTerm(state, term, true);
      const matchedIndices = new Set<number>();
      for (let p = 0; p < msgPostings.length; p++) {
        const idx = rowBySlot.get(msgPostings[p]!);
        if (idx !== undefined) matchedIndices.add(idx);
      }
      for (let i = 0; i < N; i++) {
        if (foldedTitles[i]!.includes(term)) {
          matchedIndices.add(i);
          titleScore[i] = titleScore[i]! + 1.5;
        }
      }
      const df = matchedIndices.size;
      if (df === 0) continue;
      const idf = Math.log(1 + (N - df + 0.5) / (df + 0.5));
      for (const idx of matchedIndices) {
        mark(idx);
        hitTerms[idx] = hitTerms[idx]! + 1;
        idfScore[idx] = idfScore[idx]! + idf;
      }
    }

    if (!touched.length) return [];

    const hasStrong = touched.some((idx) => hitTerms[idx]! >= minTermsRequired || titleScore[idx]! >= 8);
    const threshold = hasStrong ? minTermsRequired : 1;
    const shortlist = touched
      .filter((idx) => hitTerms[idx]! >= threshold || titleScore[idx]! >= 8)
      .map((idx) => {
        const session = rows[idx]!;
        const sameWorkspaceBonus = options.preferredWorkspaceId && session.workspaceId === options.preferredWorkspaceId ? 0.6 : 0;
        const recencyBonus = Math.max(0, 0.25 * (1 - idx / Math.max(1, N)));
        const rough = idfScore[idx]! + hitTerms[idx]! * 1.2 + titleScore[idx]! + sameWorkspaceBonus + recencyBonus;
        return { idx, rough };
      })
      .sort((a, b) => b.rough - a.rough || a.idx - b.idx)
      .slice(0, Math.max(limit * 2, 48));

    const hits: MemoryConversationHit[] = [];
    for (const candidate of shortlist) {
      const session = rows[candidate.idx]!;
      const title = foldedTitles[candidate.idx]!;
      const titleEval = scoreMessageForTerms(title, needle, phrases, terms);
      const picked = pickBestMessages(
        msgStmt.iterate(session.id) as Iterable<{ content: string }>,
        needle,
        phrases,
        terms,
      );
      const totalCovered = new Set<number>([...titleEval.matched, ...picked.coveredTerms]);
      const exactTitle = title.includes(needle);
      if (!exactTitle && totalCovered.size < threshold && picked.score <= 0) continue;
      const sameWorkspaceBonus = options.preferredWorkspaceId && session.workspaceId === options.preferredWorkspaceId ? 1.2 : 0;
      const finalScore = candidate.rough + picked.score + titleEval.score * 0.5 + totalCovered.size * 2 + sameWorkspaceBonus;
      const content = picked.content || session.title;
      hits.push({ session, content, score: finalScore });
    }
    return hits.sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt).slice(0, limit);
  }

  // 2. 索引溢出回退：扫描符合时间与范围条件的会话消息，保持与索引路径一致的跨消息覆盖度与最佳摘录。
  const hits: MemoryConversationHit[] = [];
  for (let i = 0; i < N; i++) {
    const session = rows[i]!;
    const titleEval = scoreMessageForTerms(foldedTitles[i]!, needle, phrases, terms);
    const picked = pickBestMessages(
      msgStmt.iterate(session.id) as Iterable<{ content: string }>,
      needle,
      phrases,
      terms,
    );
    const totalCovered = new Set<number>([...titleEval.matched, ...picked.coveredTerms]);
    if (!totalCovered.size && titleEval.score <= 0 && picked.score <= 0) continue;
    const sameWorkspaceBonus = options.preferredWorkspaceId && session.workspaceId === options.preferredWorkspaceId ? 1.2 : 0;
    const finalScore = picked.score + titleEval.score + totalCovered.size * 2 + sameWorkspaceBonus;
    hits.push({ session, content: picked.content || session.title, score: finalScore });
  }
  const hasStrong = hits.some((item) => item.score >= minTermsRequired * 3);
  const filtered = hasStrong && minTermsRequired > 1 ? hits.filter((item) => item.score >= minTermsRequired * 2) : hits;
  return (filtered.length ? filtered : hits)
    .sort((a, b) => b.score - a.score || b.session.updatedAt - a.session.updatedAt)
    .slice(0, limit);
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
  scope?: { workspaceId?: string; excludeId: string; since?: number; until?: number },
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
    if (scope.workspaceId) { clauses.push("s.workspace_id = ?"); params.push(scope.workspaceId); }
    clauses.push("s.id != ?", "m.communication IS NULL", "m.role IN ('user', 'assistant')");
    params.push(scope.excludeId);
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
