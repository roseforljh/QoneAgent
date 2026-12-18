import { createHash } from "node:crypto";
import { chars, redactMemory, takeChars } from "./memory-store.js";

const DEFAULT_CHUNK_MAX_CHARS = 6_000;
const LINE_LIMIT = 2_000;
const MAX_FROZEN_DIGEST = 600;
const FULL_TRANSCRIPT_HEAD = 6_000;
const FULL_TRANSCRIPT_TAIL = 10_000;

export interface TranscriptLine {
  role: string;
  content: string;
  /** Absent for sources that cannot rule out tool activity or other task context. */
  hasWork?: boolean;
}

export interface StoredTranscriptChunk {
  index: number;
  startLine: number;
  endLine: number;
  hash: string;
  summary: string;
  createdAt: number;
}

export interface StoredSessionChunks {
  chunks: StoredTranscriptChunk[];
  lineCount: number;
  sourceUpdatedAt: number;
}

export interface ChunkSlice {
  startLine: number;
  endLine: number;
  text: string;
  hash: string;
}

export interface FrozenAppendPlan {
  frozen: StoredTranscriptChunk[];
  changed: ChunkSlice[];
  lineCount: number;
  incremental: boolean;
}

const hashText = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 24);

const visibleLine = (line: TranscriptLine) => (line.role === "user" || line.role === "assistant") && Boolean(line.content.trim());

/** 规范化单条可见对话行，与既有 renderTranscript 口径一致。 */
export function normalizeTranscriptLines(lines: readonly TranscriptLine[]): string[] {
  return lines
    .filter(visibleLine)
    .map((line) => `${line.role === "user" ? "User" : "AI"}: ${takeChars(redactMemory(line.content.trim()), LINE_LIMIT)}`);
}

/** 从指定起始行切分后续分块，保证边界在完整对话轮次上。 */
export function sliceTranscript(
  formattedLines: readonly string[],
  fromLine = 0,
  maxChars = DEFAULT_CHUNK_MAX_CHARS,
): ChunkSlice[] {
  const slices: ChunkSlice[] = [];
  let start = fromLine;
  let buffer: string[] = [];
  let length = 0;

  const flush = (endLine: number) => {
    if (!buffer.length) return;
    const text = buffer.join("\n\n");
    slices.push({ startLine: start, endLine, text, hash: hashText(text) });
    buffer = [];
    length = 0;
  };

  for (let i = fromLine; i < formattedLines.length; i++) {
    const line = formattedLines[i]!;
    const lineLen = chars(line);
    const sep = buffer.length ? 2 : 0;
    if (buffer.length > 0 && length + sep + lineLen > maxChars) {
      flush(i);
      start = i;
    }
    buffer.push(line);
    length += (buffer.length > 1 ? 2 : 0) + lineLen;
  }
  flush(formattedLines.length);
  return slices;
}

/**
 * Frozen Append 规划：
 * 1. 当已有历史分块且消息只做末尾追加时，校验前面已完成分块（0..n-2）的行范围与哈希是否完全一致；
 * 2. 若前缀完全可信，则冻结前 n-1 块，仅从最后一块的起点重新切分（包含最后一块 + 新追加消息）；
 * 3. 若发生历史消息编辑、删除、截断或哈希不匹配，自动回退为全量切分。
 */
export function planFrozenAppend(
  lines: readonly TranscriptLine[],
  previous?: StoredSessionChunks,
  maxChars = DEFAULT_CHUNK_MAX_CHARS,
): FrozenAppendPlan {
  const formatted = normalizeTranscriptLines(lines);
  if (!formatted.length) {
    return { frozen: [], changed: [], lineCount: 0, incremental: false };
  }

  if (previous && previous.chunks.length > 0 && formatted.length >= previous.lineCount) {
    // 若已有 >=2 块，则前 n-1 块已封口可直接候选冻结；若仅 1 块且已足够充实且后面有新增行，也冻结该块仅处理新增尾部
    const singleChunkFreeze = previous.chunks.length === 1 && formatted.length > previous.lineCount;
    // 行数未变时也校验末块；只有全量匹配才能将更新时间变化视为纯元数据变更。
    const sameLength = formatted.length === previous.lineCount;
    const candidateFrozen = singleChunkFreeze || sameLength ? previous.chunks : previous.chunks.slice(0, -1);
    let prefixTrusted = candidateFrozen.length > 0;
    let cursor = 0;

    for (const chunk of candidateFrozen) {
      if (chunk.startLine !== cursor || chunk.endLine <= chunk.startLine || chunk.endLine > formatted.length) {
        prefixTrusted = false;
        break;
      }
      const actualText = formatted.slice(chunk.startLine, chunk.endLine).join("\n\n");
      if (hashText(actualText) !== chunk.hash) {
        prefixTrusted = false;
        break;
      }
      if (singleChunkFreeze && chars(actualText) < Math.floor(maxChars * 0.7)) {
        prefixTrusted = false;
        break;
      }
      cursor = chunk.endLine;
    }

    if (prefixTrusted && (!sameLength || cursor === formatted.length)) {
      const changed = sliceTranscript(formatted, cursor, maxChars);
      return {
        frozen: candidateFrozen,
        changed,
        lineCount: formatted.length,
        incremental: true,
      };
    }
  }

  return {
    frozen: [],
    changed: sliceTranscript(formatted, 0, maxChars),
    lineCount: formatted.length,
    incremental: false,
  };
}

/** Only defer standalone questions. Mixed requests, decisions and uncertain wording go to the normal summarizer. */
function standaloneQuestion(text: string): boolean {
  const body = text.trim().replace(/[?？]+$/u, "");
  if (!body || /[\r\n\p{Sentence_Terminal},，;；:：]/u.test(body)) return false;
  // A question mark alone isn't evidence: requests and preferences can be questions too.
  const request = /(?:你|请|帮我|能否|能不能|可以|以后|今后|下次|默认|记住)|\b(?:you|please|always|remember)\b/iu;
  if (request.test(body)) return false;
  return body !== text.trim() || /[吗呢]$|^(?:什么|为什么|怎么|如何|为啥)|(?:是|有)(?:什么|啥|多少)|^(?:what|why|how|where|when|who|which)\b/iu.test(body);
}

/** A frozen-append plan can re-send old tail text. Test only the genuinely new turns, after verifying the old prefix. */
export function questionOnlyAppend(lines: readonly TranscriptLine[], previous?: StoredSessionChunks): boolean {
  let start = 0;
  if (previous) {
    let count = 0;
    while (start < lines.length && count < previous.lineCount) {
      if (visibleLine(lines[start]!)) count++;
      start++;
    }
  }
  const delta = lines.slice(start);
  if (!delta.some(line => line.role === "user" && visibleLine(line)) || !delta.some(line => line.role === "assistant" && visibleLine(line))) return false;
  if (delta.some(line => line.hasWork !== false || (line.role === "user" && !standaloneQuestion(line.content)))) return false;
  if (!previous) return true;
  const prefix = planFrozenAppend(lines.slice(0, start), previous);
  return prefix.incremental && !prefix.changed.length;
}

/** 构造提交给摘要模型的上下文：增量场景仅发送冻结块摘要 + 末尾变更块原文，大幅减少重复 token。 */
export function buildChunkSummaryPrompt(
  conversationId: string,
  title: string,
  plan: FrozenAppendPlan,
  previousSummary?: string,
): string {
  const header = `Conversation id: ${conversationId}\nTitle: ${redactMemory(title)}`;
  if (!plan.incremental) {
    // 非增量场景保留首尾窗口，防止超长首轮会话撑爆摘要模型上下文
    const combined = plan.changed.map((slice) => slice.text).join("\n\n");
    const total = chars(combined);
    const bounded = total <= FULL_TRANSCRIPT_HEAD + FULL_TRANSCRIPT_TAIL
      ? combined
      : takeChars(combined, FULL_TRANSCRIPT_HEAD)
        + "\n\n[… middle of the conversation omitted …]\n\n"
        + Array.from(combined).slice(total - FULL_TRANSCRIPT_TAIL).join("");
    return `${header}\n\n${bounded}`;
  }

  const previous = takeChars(redactMemory(previousSummary ?? ""), 1_600);
  const seen = new Set(["", takeChars(previous, MAX_FROZEN_DIGEST).trimEnd()]);
  const frozenDigest = plan.frozen.flatMap((chunk) => {
    const digest = takeChars(redactMemory(chunk.summary), MAX_FROZEN_DIGEST);
    if (seen.has(digest)) return [];
    seen.add(digest);
    return [`[Chunk ${chunk.index + 1}, lines ${chunk.startLine + 1}-${chunk.endLine}]: ${digest}`];
  }).join("\n");
  const deltaText = plan.changed.map((slice) => slice.text).join("\n\n");

  return [
    header,
    "",
    "Earlier frozen summary (already processed, preserve key unfinished work and decisions):",
    previous || frozenDigest,
    ...(previous && frozenDigest ? ["", "Frozen chunk notes:", frozenDigest] : []),
    "",
    "New / updated tail messages to merge:",
    deltaText,
  ].join("\n");
}

/** 摘要完成后组装新的持久化分块状态，供下次续聊时继续冻结复用。 */
export function commitFrozenChunks(
  plan: FrozenAppendPlan,
  summaryText: string,
  sourceUpdatedAt: number,
  now: number,
): StoredSessionChunks {
  const digest = takeChars(redactMemory(summaryText), MAX_FROZEN_DIGEST);
  const appended: StoredTranscriptChunk[] = plan.changed.map((slice, offset) => ({
    index: plan.frozen.length + offset,
    startLine: slice.startLine,
    endLine: slice.endLine,
    hash: slice.hash,
    summary: digest,
    createdAt: now,
  }));
  return {
    chunks: [...plan.frozen, ...appended],
    lineCount: plan.lineCount,
    sourceUpdatedAt,
  };
}
