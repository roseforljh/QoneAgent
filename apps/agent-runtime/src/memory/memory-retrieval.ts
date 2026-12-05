import { runtimeError } from "../runtime-localization.js";

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const VECTOR_DIM = 512;
const RRF_K = 60;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const SEMANTIC_THRESHOLD = 0.3;

export const DEFAULT_SEARCH_TOKEN_BUDGET = 1_800;
export const MAX_SEARCH_TOKEN_BUDGET = 6_000;
export const MIN_SEARCH_TOKEN_BUDGET = 120;

export interface TimeRange {
  since?: number;
  until?: number;
}

export interface RetrievalDocument {
  id: string;
  text: string;
  timestamp: number;
  priority?: number;
}

export interface RetrievalMatch<T extends RetrievalDocument> {
  doc: T;
  score: number;
  bm25: number;
  semantic: number;
  exact: boolean;
}

/** 估算文本 token 数（CJK 字符按 1.5，其余按 0.28，宁可略高避免超预算）。 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  let cjk = 0;
  let other = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if ((code >= 0x4e00 && code <= 0x9fff) || (code >= 0x3400 && code <= 0x4dbf)
      || (code >= 0x3040 && code <= 0x30ff) || (code >= 0xac00 && code <= 0xd7af)) {
      cjk += 1;
    } else {
      other += 1;
    }
  }
  return Math.max(1, Math.ceil(cjk * 1.5 + other * 0.28));
}

/** 将检索 token 预算规范到合法区间内。 */
export function clampTokenBudget(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SEARCH_TOKEN_BUDGET;
  return Math.max(MIN_SEARCH_TOKEN_BUDGET, Math.min(MAX_SEARCH_TOKEN_BUDGET, Math.floor(value)));
}

/**
 * 中英文混合分词：
 * - 拉丁/数字词元做小写化并拆分 camelCase 与路径片段；
 * - CJK 连续段（长度 >= 2）生成双字 bigram，避免单字共现（如“参数”误匹配“数据库”）产生噪声；孤立单字原样保留。
 */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const normalized = text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLocaleLowerCase();
  const segments = normalized.match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9]+/gu);
  if (!segments) return tokens;
  for (const seg of segments) {
    if (/^[a-z0-9]+$/u.test(seg)) {
      tokens.push(seg);
      continue;
    }
    const chars = Array.from(seg);
    if (chars.length === 1) {
      tokens.push(chars[0]!);
      continue;
    }
    for (let i = 0; i + 1 < chars.length; i++) {
      tokens.push(chars[i]! + chars[i + 1]!);
    }
  }
  return tokens;
}

/** 提取字符 3-gram 与词元特征并映射到 256 维归一化特征向量（无外部模型依赖）。 */
function embedText(text: string): Float32Array {
  const vec = new Float32Array(VECTOR_DIM);
  const tokens = tokenize(text);
  const addFeature = (feature: string, weight: number) => {
    // FNV-1a 32-bit 哈希，同时用符号哈希降低碰撞偏差
    let h = 2166136261;
    for (let i = 0; i < feature.length; i++) {
      h ^= feature.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    const idx = (h >>> 0) % VECTOR_DIM;
    const sign = (h & 0x80000000) === 0 ? 1 : -1;
    vec[idx] = vec[idx]! + sign * weight;
  };

  for (const token of tokens) {
    addFeature(`t:${token}`, 1.0);
    if (token.length >= 4 && /^[a-z0-9]+$/u.test(token)) {
      for (let i = 0; i <= token.length - 3; i++) {
        addFeature(`g:${token.slice(i, i + 3)}`, 0.45);
      }
    }
  }

  let norm = 0;
  for (let i = 0; i < VECTOR_DIM; i++) norm += vec[i]! * vec[i]!;
  if (norm > 0) {
    const inv = 1 / Math.sqrt(norm);
    for (let i = 0; i < VECTOR_DIM; i++) vec[i] = vec[i]! * inv;
  }
  return vec;
}

function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  let dot = 0;
  for (let i = 0; i < VECTOR_DIM; i++) dot += a[i]! * b[i]!;
  return dot;
}

function parseSingleTime(raw: string, bound: "start" | "end", now: number): number {
  const trimmed = raw.trim();
  if (!trimmed) throw runtimeError("memory.invalid_time_range");

  // 纯数字毫秒/秒时间戳
  if (/^\d{10,13}$/.test(trimmed)) {
    const num = Number(trimmed);
    return trimmed.length === 10 ? num * 1_000 : num;
  }

  const lower = trimmed.toLocaleLowerCase();

  // 相对时间：7d / 24h / 2w / 3m
  const rel = /^(\d+)\s*(h|hr|hours?|d|days?|w|weeks?|m|mo|months?)$/i.exec(lower);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2]!.toLowerCase();
    const factor = unit.startsWith("h") ? HOUR_MS
      : unit.startsWith("w") ? 7 * DAY_MS
      : unit.startsWith("m") ? 30 * DAY_MS
      : DAY_MS;
    return now - amount * factor;
  }

  // 常见中英文相对日期表达
  const startOfToday = new Date(now);
  startOfToday.setHours(0, 0, 0, 0);
  const todayStart = startOfToday.getTime();
  const todayEnd = todayStart + DAY_MS - 1;

  if (lower === "today" || lower === "今天" || lower === "今日") {
    return bound === "start" ? todayStart : todayEnd;
  }
  if (lower === "yesterday" || lower === "昨天" || lower === "昨日") {
    return bound === "start" ? todayStart - DAY_MS : todayStart - 1;
  }
  if (/^(?:last\s+week|past\s+week|近一周|最近一周|过去一周|上周)$/u.test(lower)) {
    return bound === "start" ? now - 7 * DAY_MS : now;
  }
  if (/^(?:last\s+month|past\s+month|近一月|近一个月|最近一个月|上个月|上月)$/u.test(lower)) {
    return bound === "start" ? now - 30 * DAY_MS : now;
  }

  // 纯日期 YYYY-MM-DD（按本地日界限展开）
  const dateOnly = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnly) {
    const y = Number(dateOnly[1]);
    const m = Number(dateOnly[2]) - 1;
    const d = Number(dateOnly[3]);
    const dt = bound === "start" ? new Date(y, m, d, 0, 0, 0, 0) : new Date(y, m, d, 23, 59, 59, 999);
    if (dt.getFullYear() === y && dt.getMonth() === m && dt.getDate() === d) return dt.getTime();
    throw runtimeError("memory.invalid_time_range");
  }

  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) throw runtimeError("memory.invalid_time_range");
  return parsed;
}

/** 解析时间范围参数，校验 since <= until。 */
export function parseTimeRange(input: { since?: string; until?: string }, now = Date.now()): TimeRange {
  const since = input.since?.trim() ? parseSingleTime(input.since, "start", now) : undefined;
  const until = input.until?.trim() ? parseSingleTime(input.until, "end", now) : undefined;
  if (since !== undefined && until !== undefined && since > until) {
    throw runtimeError("memory.invalid_time_range");
  }
  return { since, until };
}

export function inTimeRange(timestamp: number, range: TimeRange): boolean {
  if (range.since !== undefined && timestamp < range.since) return false;
  if (range.until !== undefined && timestamp > range.until) return false;
  return true;
}

/**
 * 混合检索（BM25 + 轻量特征向量余弦相似度 + RRF 融合 + 时间过滤）。
 * 当 query 为空时按时间倒序返回时间窗口内文档。
 */
export function hybridSearch<T extends RetrievalDocument>(
  docs: readonly T[],
  query: string,
  options: { range?: TimeRange; now?: number } = {},
): RetrievalMatch<T>[] {
  const now = options.now ?? Date.now();
  const range = options.range ?? {};
  const filtered = docs.filter((doc) => inTimeRange(doc.timestamp, range));
  if (!filtered.length) return [];

  const trimmed = query.trim();
  if (!trimmed) {
    return filtered
      .map((doc) => ({ doc, score: (doc.priority ?? 0) + doc.timestamp / 1e15, bm25: 0, semantic: 0, exact: false }))
      .sort((a, b) => b.doc.timestamp - a.doc.timestamp || (b.doc.priority ?? 0) - (a.doc.priority ?? 0));
  }

  const needle = trimmed.toLocaleLowerCase();
  const queryTokens = tokenize(trimmed);
  const uniqueQueryTokens = [...new Set(queryTokens)];
  const queryVec = embedText(trimmed);

  // 统计文档词频与平均长度
  const docTokens = filtered.map((doc) => tokenize(doc.text));
  const avgLen = Math.max(1, docTokens.reduce((sum, list) => sum + list.length, 0) / filtered.length);
  const df = new Map<string, number>();
  const tfMaps = docTokens.map((list) => {
    const tf = new Map<string, number>();
    for (const token of list) tf.set(token, (tf.get(token) ?? 0) + 1);
    for (const token of tf.keys()) df.set(token, (df.get(token) ?? 0) + 1);
    return tf;
  });

  const N = filtered.length;
  const rawScores = filtered.map((doc, i) => {
    const tf = tfMaps[i]!;
    const dl = docTokens[i]!.length || 1;
    let bm25 = 0;
    for (const token of uniqueQueryTokens) {
      const freq = tf.get(token) ?? 0;
      if (!freq) continue;
      const docFreq = df.get(token) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      bm25 += idf * ((freq * (BM25_K1 + 1)) / (freq + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgLen))));
    }
    const exact = doc.text.toLocaleLowerCase().includes(needle);
    const semantic = Math.max(0, cosineSimilarity(queryVec, embedText(doc.text)));
    return { doc, bm25, semantic, exact };
  });

  // 过滤完全无关的条目：需命中精确子串、BM25 > 0 或语义相似度跨过阈值
  const candidates = rawScores.filter((item) => item.exact || item.bm25 > 0 || item.semantic >= SEMANTIC_THRESHOLD);
  if (!candidates.length) return [];

  // RRF 排名融合
  const bm25Order = [...candidates].filter((item) => item.bm25 > 0).sort((a, b) => b.bm25 - a.bm25);
  const semOrder = [...candidates].filter((item) => item.semantic > 0).sort((a, b) => b.semantic - a.semantic);
  const bm25Rank = new Map(bm25Order.map((item, idx) => [item.doc.id, idx + 1]));
  const semRank = new Map(semOrder.map((item, idx) => [item.doc.id, idx + 1]));

  return candidates
    .map((item) => {
      const r1 = bm25Rank.get(item.doc.id);
      const r2 = semRank.get(item.doc.id);
      const rrf = (r1 ? 1 / (RRF_K + r1) : 0) + (r2 ? 1 / (RRF_K + r2) : 0);
      // 精确子串命中、轻微时间新近度与来源优先级加权
      const ageDays = Math.max(0, (now - item.doc.timestamp) / DAY_MS);
      const recency = 0.002 / (1 + ageDays / 30);
      const exactBoost = item.exact ? 0.015 : 0;
      const priorityBoost = (item.doc.priority ?? 0) * 0.001;
      const score = rrf + exactBoost + recency + priorityBoost;
      return { ...item, score };
    })
    .sort((a, b) => b.score - a.score || b.doc.timestamp - a.doc.timestamp);
}

/** 按 token 预算截断候选列表，至少尝试装入最高分条目（除非连首条都超预算时按比例截断外层处理）。 */
export function takeWithinTokenBudget<T>(
  items: readonly T[],
  budget: number,
  measure: (item: T) => number,
): { items: T[]; tokensUsed: number; truncated: boolean } {
  const chosen: T[] = [];
  let used = 0;
  let truncated = false;
  for (const item of items) {
    const cost = Math.max(1, measure(item));
    if (used + cost > budget) {
      truncated = true;
      break;
    }
    chosen.push(item);
    used += cost;
  }
  return { items: chosen, tokensUsed: used, truncated };
}
