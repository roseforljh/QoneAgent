import { runtimeError } from "../runtime-localization.js";

const DAY_MS = 24 * 60 * 60_000;
const HOUR_MS = 60 * 60_000;
const VECTOR_DIM = 512;
const RRF_K = 60;
const BM25_K1 = 1.5;
const BM25_B = 0.75;
const SEMANTIC_THRESHOLD = 0.3;
const MAX_ANALYZED_CACHE = 512;
const MAX_ANALYZED_CACHE_CHARS = 1_500_000;
const MAX_SINGLE_ANALYZED_CHARS = 32_768;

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

// 预计算 FNV-1a 前缀哈希（"t:" 与 "g:"），与原字符串拼接哈希逐位一致且零临时字符串分配。
const FNV_OFFSET = 2166136261;
const FNV_PRIME = 16777619;
const fnvStep = (h: number, code: number) => Math.imul(h ^ code, FNV_PRIME);
const FNV_T_PREFIX = fnvStep(fnvStep(FNV_OFFSET, 116), 58); // "t:"
const FNV_G_PREFIX = fnvStep(fnvStep(FNV_OFFSET, 103), 58); // "g:"

const isCjkCode = (code: number) =>
  (code >= 0x4e00 && code <= 0x9fff)
  || (code >= 0x3400 && code <= 0x4dbf)
  || (code >= 0x3040 && code <= 0x30ff)
  || (code >= 0xac00 && code <= 0xd7af);

const isAsciiAlnum = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 97 && code <= 122);

const isAsciiLowerOrDigit = (code: number) =>
  (code >= 48 && code <= 57) || (code >= 97 && code <= 122);

const isAsciiUpper = (code: number) => code >= 65 && code <= 90;

const TOKEN_SEGMENT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9]+/gu;
const ASCII_TOKEN_RE = /^[a-z0-9]+$/;

/** 估算文本 token 数（CJK 字符按 1.5，其余按 0.28，宁可略高避免超预算）。 */
export function estimateTokens(text: string): number {
  const len = text.length;
  if (len === 0) return 0;
  let cjk = 0;
  let other = 0;
  for (let i = 0; i < len; i++) {
    const code = text.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < len) {
      const low = text.charCodeAt(i + 1);
      if (low >= 0xdc00 && low <= 0xdfff) {
        i++;
        other++;
        continue;
      }
    }
    if (isCjkCode(code)) cjk++;
    else other++;
  }
  return Math.max(1, Math.ceil(cjk * 1.5 + other * 0.28));
}

/** 将检索 token 预算规范到合法区间内。 */
export function clampTokenBudget(value?: number): number {
  if (value === undefined || !Number.isFinite(value)) return DEFAULT_SEARCH_TOKEN_BUDGET;
  return Math.max(MIN_SEARCH_TOKEN_BUDGET, Math.min(MAX_SEARCH_TOKEN_BUDGET, Math.floor(value)));
}

function pushAsciiToken(tokens: string[], token: string): void {
  tokens.push(token);
  // 拆分字母与数字粘连词（如 "16kb" -> 补出 "16"、"kb"），避免中英混写与空格写法互搜不到。
  if (token.length >= 4 && /[a-z]/.test(token) && /\d/.test(token)) {
    for (const part of token.match(/[a-z]+|\d+/g) ?? []) {
      if (part.length >= 2) tokens.push(part);
    }
  }
}

function tokenizeFallback(text: string): string[] {
  const tokens: string[] = [];
  const normalized = text.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLocaleLowerCase();
  const segments = normalized.match(TOKEN_SEGMENT_RE);
  if (!segments) return tokens;
  for (const seg of segments) {
    if (ASCII_TOKEN_RE.test(seg)) {
      pushAsciiToken(tokens, seg);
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

/**
 * 中英文混合分词：
 * - 拉丁/数字词元做小写化并拆分 camelCase 与路径片段；
 * - CJK 连续段（长度 >= 2）生成双字 bigram，避免单字共现产生噪声；孤立单字原样保留。
 */
export function tokenize(text: string): string[] {
  const len = text.length;
  if (len === 0) return [];
  const tokens: string[] = [];
  let i = 0;
  while (i < len) {
    const c = text.charCodeAt(i);
    // 遇到代理对或非常规非 ASCII 字母（如 K / İ / CJK 扩展区）回退至 Unicode 正则以保 100% 语义一致。
    if (c >= 0xd800 && c <= 0xdfff) return tokenizeFallback(text);
    if (c >= 0x80 && !isCjkCode(c) && !(c >= 0x2000 && c <= 0x206f) && !(c >= 0x3000 && c <= 0x303f) && !(c >= 0xff00 && c <= 0xffef)) {
      return tokenizeFallback(text);
    }
    if (isAsciiLowerOrDigit(c) || isAsciiUpper(c)) {
      const start = i;
      let hasUpper = isAsciiUpper(c);
      let prevLowerOrDigit = isAsciiLowerOrDigit(c);
      i++;
      while (i < len) {
        const next = text.charCodeAt(i);
        if (isAsciiUpper(next)) {
          if (prevLowerOrDigit) break; // camelCase 边界
          hasUpper = true;
          prevLowerOrDigit = false;
          i++;
        } else if (isAsciiLowerOrDigit(next)) {
          prevLowerOrDigit = true;
          i++;
        } else {
          break;
        }
      }
      const raw = text.slice(start, i);
      pushAsciiToken(tokens, hasUpper ? raw.toLowerCase() : raw);
      continue;
    }
    if (isCjkCode(c)) {
      const start = i;
      i++;
      while (i < len && isCjkCode(text.charCodeAt(i))) i++;
      const segLen = i - start;
      if (segLen === 1) {
        tokens.push(text.charAt(start));
      } else {
        for (let j = start; j + 1 < i; j++) {
          tokens.push(text.slice(j, j + 2));
        }
      }
      continue;
    }
    i++;
  }
  return tokens;
}

interface SparseVector {
  indices: Uint16Array;
  values: Float32Array;
}

const SCRATCH_VEC = new Float32Array(VECTOR_DIM);
const SCRATCH_TOUCHED = new Uint16Array(VECTOR_DIM);

function buildSparseVector(tokens: readonly string[]): SparseVector {
  let touchedCount = 0;
  const addIdx = (h: number, weight: number) => {
    const idx = (h >>> 0) & (VECTOR_DIM - 1);
    if (SCRATCH_VEC[idx] === 0) SCRATCH_TOUCHED[touchedCount++] = idx;
    SCRATCH_VEC[idx] = SCRATCH_VEC[idx]! + ((h & 0x80000000) === 0 ? weight : -weight);
  };

  for (let t = 0; t < tokens.length; t++) {
    const token = tokens[t]!;
    const tlen = token.length;
    let h = FNV_T_PREFIX;
    let asciiAlnum = true;
    for (let i = 0; i < tlen; i++) {
      const code = token.charCodeAt(i);
      if (asciiAlnum && !isAsciiAlnum(code)) asciiAlnum = false;
      h = fnvStep(h, code);
    }
    addIdx(h, 1.0);
    if (tlen >= 4 && asciiAlnum) {
      for (let i = 0; i <= tlen - 3; i++) {
        let gh = FNV_G_PREFIX;
        gh = fnvStep(gh, token.charCodeAt(i));
        gh = fnvStep(gh, token.charCodeAt(i + 1));
        gh = fnvStep(gh, token.charCodeAt(i + 2));
        addIdx(gh, 0.45);
      }
    }
  }

  let norm = 0;
  let nonZero = 0;
  for (let i = 0; i < touchedCount; i++) {
    const idx = SCRATCH_TOUCHED[i]!;
    const v = SCRATCH_VEC[idx]!;
    if (v !== 0) {
      norm += v * v;
      nonZero++;
    }
  }
  const indices = new Uint16Array(nonZero);
  const values = new Float32Array(nonZero);
  if (norm > 0) {
    const inv = 1 / Math.sqrt(norm);
    let pos = 0;
    for (let i = 0; i < touchedCount; i++) {
      const idx = SCRATCH_TOUCHED[i]!;
      const v = SCRATCH_VEC[idx]!;
      SCRATCH_VEC[idx] = 0;
      if (v !== 0) {
        indices[pos] = idx;
        values[pos] = v * inv;
        pos++;
      }
    }
  } else {
    for (let i = 0; i < touchedCount; i++) SCRATCH_VEC[SCRATCH_TOUCHED[i]!] = 0;
  }
  return { indices, values };
}

interface AnalyzedDoc {
  lower: string;
  tokenCount: number;
  tf: Map<string, number>;
  vec: SparseVector;
}

const analyzedCache = new Map<string, AnalyzedDoc>();
let analyzedCacheChars = 0;

function analyzeText(text: string): AnalyzedDoc {
  const cached = analyzedCache.get(text);
  if (cached) {
    analyzedCache.delete(text);
    analyzedCache.set(text, cached);
    return cached;
  }
  const tokens = tokenize(text);
  const tf = new Map<string, number>();
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    tf.set(tok, (tf.get(tok) ?? 0) + 1);
  }
  const doc: AnalyzedDoc = {
    lower: text.toLocaleLowerCase(),
    tokenCount: tokens.length,
    tf,
    vec: buildSparseVector(tokens),
  };
  if (text.length <= MAX_SINGLE_ANALYZED_CHARS) {
    analyzedCache.set(text, doc);
    analyzedCacheChars += text.length;
    while (analyzedCache.size > MAX_ANALYZED_CACHE || analyzedCacheChars > MAX_ANALYZED_CACHE_CHARS) {
      const oldest = analyzedCache.keys().next().value;
      if (oldest === undefined) break;
      analyzedCache.delete(oldest);
      analyzedCacheChars -= oldest.length;
    }
  }
  return doc;
}

interface CorpusIndex {
  analyzed: AnalyzedDoc[];
  avgLen: number;
  df: Map<string, number>;
  tokenPostings: Map<string, { docIdx: number; freq: number }[]>;
  dimPostings: Array<{ docIdx: number; val: number }[] | undefined>;
  unigrams: Map<number, number[]>;
  bigrams: Map<number, number[]>;
  // 复用扁平数值缓冲避免查询热路径频繁创建 Map 桶。
  bm25Buf: Float64Array;
  semBuf: Float64Array;
  seenStamp: Uint32Array;
  stamp: number;
}

const corpusCache = new WeakMap<readonly RetrievalDocument[], CorpusIndex>();

function getCorpusIndex(docs: readonly RetrievalDocument[]): CorpusIndex {
  let index = corpusCache.get(docs);
  if (index) return index;

  const N = docs.length;
  const analyzed = new Array<AnalyzedDoc>(N);
  const df = new Map<string, number>();
  const tokenPostings = new Map<string, { docIdx: number; freq: number }[]>();
  const dimPostings = new Array<{ docIdx: number; val: number }[] | undefined>(VECTOR_DIM);
  const unigrams = new Map<number, number[]>();
  const bigrams = new Map<number, number[]>();
  let totalTokens = 0;

  for (let i = 0; i < N; i++) {
    const info = analyzeText(docs[i]!.text);
    analyzed[i] = info;
    totalTokens += info.tokenCount;

    for (const [token, freq] of info.tf) {
      df.set(token, (df.get(token) ?? 0) + 1);
      let list = tokenPostings.get(token);
      if (!list) { list = []; tokenPostings.set(token, list); }
      list.push({ docIdx: i, freq });
    }

    const { indices, values } = info.vec;
    for (let k = 0; k < indices.length; k++) {
      const dim = indices[k]!;
      let list = dimPostings[dim];
      if (!list) { list = []; dimPostings[dim] = list; }
      list.push({ docIdx: i, val: values[k]! });
    }

    // 记录文档的去重 1-gram / 2-gram，用于快速定位精确子串候选而无需扫全库。
    const lower = info.lower;
    const len = lower.length;
    if (len > 0) {
      const seenU = new Set<number>();
      const seenB = new Set<number>();
      let prev = lower.charCodeAt(0);
      seenU.add(prev);
      for (let j = 1; j < len; j++) {
        const cur = lower.charCodeAt(j);
        seenU.add(cur);
        seenB.add(((prev << 16) | cur) >>> 0);
        prev = cur;
      }
      for (const u of seenU) {
        let list = unigrams.get(u);
        if (!list) { list = []; unigrams.set(u, list); }
        list.push(i);
      }
      for (const b of seenB) {
        let list = bigrams.get(b);
        if (!list) { list = []; bigrams.set(b, list); }
        list.push(i);
      }
    }
  }

  index = {
    analyzed,
    avgLen: Math.max(1, totalTokens / Math.max(1, N)),
    df,
    tokenPostings,
    dimPostings,
    unigrams,
    bigrams,
    bm25Buf: new Float64Array(N),
    semBuf: new Float64Array(N),
    seenStamp: new Uint32Array(N),
    stamp: 0,
  };
  corpusCache.set(docs, index);
  return index;
}

function findExactCandidates(index: CorpusIndex, needle: string): number[] {
  const len = needle.length;
  if (len === 0) return [];
  if (len === 1) return index.unigrams.get(needle.charCodeAt(0)) ?? [];
  let smallest: number[] | undefined;
  for (let i = 0; i + 1 < len; i++) {
    const list = index.bigrams.get(((needle.charCodeAt(i) << 16) | needle.charCodeAt(i + 1)) >>> 0);
    if (!list || list.length === 0) return [];
    if (!smallest || list.length < smallest.length) smallest = list;
  }
  return smallest ?? [];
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
  const hasRange = range.since !== undefined || range.until !== undefined;
  const trimmed = query.trim();

  if (!trimmed) {
    const filtered = hasRange ? docs.filter((doc) => inTimeRange(doc.timestamp, range)) : docs;
    if (!filtered.length) return [];
    return filtered
      .map((doc) => ({ doc, score: (doc.priority ?? 0) + doc.timestamp / 1e15, bm25: 0, semantic: 0, exact: false }))
      .sort((a, b) => b.doc.timestamp - a.doc.timestamp || (b.doc.priority ?? 0) - (a.doc.priority ?? 0));
  }

  const needle = trimmed.toLocaleLowerCase();
  const queryTokens = tokenize(trimmed);
  const uniqueQueryTokens = [...new Set(queryTokens)];
  const queryVec = buildSparseVector(queryTokens);

  type RawCandidate = { doc: T; bm25: number; semantic: number; exact: boolean };
  const candidates: RawCandidate[] = [];

  if (!hasRange) {
    if (docs.length === 0) return [];
    const index = getCorpusIndex(docs);
    const N = docs.length;
    const avgLen = index.avgLen;

    // 仅对倒排表命中文档累积 BM25 与稀疏余弦点积，使用扁平数值缓冲实现零 Map 分配。
    const bm25Buf = index.bm25Buf;
    const semBuf = index.semBuf;
    const seenStamp = index.seenStamp;
    if (++index.stamp === 0xffffffff) {
      seenStamp.fill(0);
      index.stamp = 1;
    }
    const stamp = index.stamp;
    const touched: number[] = [];
    const touch = (docIdx: number) => {
      if (seenStamp[docIdx] !== stamp) {
        seenStamp[docIdx] = stamp;
        bm25Buf[docIdx] = 0;
        semBuf[docIdx] = 0;
        touched.push(docIdx);
      }
    };

    for (const token of uniqueQueryTokens) {
      const postings = index.tokenPostings.get(token);
      if (!postings) continue;
      const docFreq = index.df.get(token) ?? 0;
      const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
      for (let i = 0; i < postings.length; i++) {
        const { docIdx, freq } = postings[i]!;
        touch(docIdx);
        const dl = index.analyzed[docIdx]!.tokenCount || 1;
        bm25Buf[docIdx] = bm25Buf[docIdx]! + idf * ((freq * (BM25_K1 + 1)) / (freq + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgLen))));
      }
    }

    const { indices: qIndices, values: qValues } = queryVec;
    for (let k = 0; k < qIndices.length; k++) {
      const postings = index.dimPostings[qIndices[k]!];
      if (!postings) continue;
      const qv = qValues[k]!;
      for (let i = 0; i < postings.length; i++) {
        const { docIdx, val } = postings[i]!;
        touch(docIdx);
        semBuf[docIdx] = semBuf[docIdx]! + qv * val;
      }
    }

    const exactList = findExactCandidates(index, needle);
    for (let i = 0; i < exactList.length; i++) touch(exactList[i]!);

    for (let i = 0; i < touched.length; i++) {
      const docIdx = touched[i]!;
      const bm25 = bm25Buf[docIdx]!;
      const semantic = Math.max(0, semBuf[docIdx]!);
      const exact = index.analyzed[docIdx]!.lower.includes(needle);
      if (exact || bm25 > 0 || semantic >= SEMANTIC_THRESHOLD) {
        candidates.push({ doc: docs[docIdx]!, bm25, semantic, exact });
      }
    }
  } else {
    const filtered = docs.filter((doc) => inTimeRange(doc.timestamp, range));
    const N = filtered.length;
    if (N === 0) return [];
    const analyzed = new Array<AnalyzedDoc>(N);
    let totalTokens = 0;
    const df = new Map<string, number>();
    for (let i = 0; i < N; i++) {
      const info = analyzeText(filtered[i]!.text);
      analyzed[i] = info;
      totalTokens += info.tokenCount;
      for (const token of uniqueQueryTokens) {
        if (info.tf.has(token)) df.set(token, (df.get(token) ?? 0) + 1);
      }
    }
    const avgLen = Math.max(1, totalTokens / N);
    // 将稀疏查询向量展开到临时表以便 O(docNonZero) 查表点积
    const qDense = new Float32Array(VECTOR_DIM);
    for (let k = 0; k < queryVec.indices.length; k++) qDense[queryVec.indices[k]!] = queryVec.values[k]!;

    for (let i = 0; i < N; i++) {
      const info = analyzed[i]!;
      const dl = info.tokenCount || 1;
      let bm25 = 0;
      for (const token of uniqueQueryTokens) {
        const freq = info.tf.get(token) ?? 0;
        if (!freq) continue;
        const docFreq = df.get(token) ?? 0;
        const idf = Math.log(1 + (N - docFreq + 0.5) / (docFreq + 0.5));
        bm25 += idf * ((freq * (BM25_K1 + 1)) / (freq + BM25_K1 * (1 - BM25_B + BM25_B * (dl / avgLen))));
      }
      let dot = 0;
      const { indices, values } = info.vec;
      for (let k = 0; k < indices.length; k++) dot += values[k]! * qDense[indices[k]!]!;
      const semantic = Math.max(0, dot);
      const exact = info.lower.includes(needle);
      if (exact || bm25 > 0 || semantic >= SEMANTIC_THRESHOLD) {
        candidates.push({ doc: filtered[i]!, bm25, semantic, exact });
      }
    }
  }

  if (!candidates.length) return [];

  // RRF 排名融合
  const bm25Order = candidates.filter((item) => item.bm25 > 0).sort((a, b) => b.bm25 - a.bm25);
  const semOrder = candidates.filter((item) => item.semantic > 0).sort((a, b) => b.semantic - a.semantic);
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
