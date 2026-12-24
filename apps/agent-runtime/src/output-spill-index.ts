// The packaged runtime runs on Electron's Node, so only node:sqlite (also implemented by Bun) is available.
import { DatabaseSync, type StatementSync } from "node:sqlite";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { clampTokenBudget, estimateTokens, hybridSearch, takeWithinTokenBudget } from "./memory/memory-retrieval.js";

const MAX_SPILL_DOCS = 32;
const MAX_CHUNK_CHARS = 1_200;
const MAX_TOC_CHARS = 240;
const MAX_TOC_SECTIONS = 8;

export const SPILL_SEARCH_TOOL = "qone_spill_search";

export interface SpillChunk {
  index: number;
  heading: string;
  startLine: number;
  endLine: number;
  text: string;
}

export interface IndexedSpillSummary {
  spillId: string;
  filePath: string;
  sourceTool: string;
  chunkCount: number;
  totalLines: number;
  totalBytes: number;
  tocLine: string;
}

interface StoredSpill {
  spillId: string;
  filePath: string;
  sourceTool: string;
  totalLines: number;
  totalBytes: number;
  createdAt: number;
  chunks: SpillChunk[];
}

/**
 * 按 Markdown 标题、代码块围栏或段落边界语义切分超长工具输出，保留精确起止行号。
 */
export function chunkSpillContent(text: string, maxChunkChars = MAX_CHUNK_CHARS): SpillChunk[] {
  const lines = text.split(/\r?\n/);
  const chunks: SpillChunk[] = [];
  let heading = "Intro";
  let buf: string[] = [];
  let bufChars = 0;
  let startLine = 1;
  let inFence = false;

  const flush = (endLine: number) => {
    const body = buf.join("\n").trim();
    if (body) {
      chunks.push({
        index: chunks.length,
        heading,
        startLine,
        endLine: Math.max(startLine, endLine),
        text: body,
      });
    }
    buf = [];
    bufChars = 0;
  };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const lineNo = i + 1;
    const trimmed = line.trim();
    if (/^```/.test(trimmed)) inFence = !inFence;

    const headingMatch = !inFence ? /^(#{1,6})\s+(.+)$/.exec(trimmed) : null;
    if (headingMatch) {
      if (buf.length > 0) flush(lineNo - 1);
      heading = headingMatch[2]!.trim().slice(0, 64);
      startLine = lineNo;
      buf.push(line);
      bufChars = line.length + 1;
      continue;
    }

    if (buf.length === 0) startLine = lineNo;
    // 处理压缩单行 JSON/bundle 等超长单行：按语义边界或预算切片，确保 FTS5 仍能精细检索
    if (line.length > maxChunkChars) {
      if (buf.length > 0) flush(lineNo - 1);
      let cursor = 0;
      while (cursor < line.length) {
        let end = Math.min(line.length, cursor + maxChunkChars);
        if (end < line.length) {
          const searchStart = Math.max(cursor + Math.floor(maxChunkChars * 0.6), cursor);
          const slice = line.slice(searchStart, end);
          const boundary = Math.max(slice.lastIndexOf("},"), slice.lastIndexOf("]"), slice.lastIndexOf(" "));
          if (boundary > 0) end = searchStart + boundary + 1;
        }
        const piece = line.slice(cursor, end).trim();
        if (piece) {
          chunks.push({
            index: chunks.length,
            heading,
            startLine: lineNo,
            endLine: lineNo,
            text: piece,
          });
        }
        cursor = end;
      }
      startLine = lineNo + 1;
      continue;
    }
    // 在代码块外且超出块字符预算时，优先在空行或当前行切分
    if (!inFence && buf.length > 0 && bufChars + line.length + 1 > maxChunkChars) {
      flush(lineNo - 1);
      startLine = lineNo;
    }
    buf.push(line);
    bufChars += line.length + 1;
  }
  if (buf.length > 0) flush(lines.length);
  return chunks;
}

function buildTocLine(chunks: readonly SpillChunk[]): string {
  const seen = new Set<string>();
  const labels: string[] = [];
  for (const chunk of chunks) {
    const key = `${chunk.heading}@${chunk.startLine}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const label = `${chunk.heading} (L${chunk.startLine}-${chunk.endLine})`;
    const next = labels.length ? `${labels.join(", ")}, ${label}` : label;
    if (next.length > MAX_TOC_CHARS || labels.length >= MAX_TOC_SECTIONS) break;
    labels.push(label);
  }
  if (!labels.length) return "";
  const suffix = chunks.length > labels.length ? `, +${chunks.length - labels.length} more` : "";
  return `Sections (${chunks.length}): ${labels.join(", ")}${suffix}`;
}

function buildFtsQuery(query: string): string {
  const tokens = query
    .trim()
    .toLocaleLowerCase()
    .match(/[a-z0-9_]+|[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu);
  if (!tokens?.length) return "";
  const escaped = [...new Set(tokens.filter((t) => t.length > 0).slice(0, 12))]
    .map((t) => `"${t.replaceAll('"', '""')}"`);
  return escaped.join(" OR ");
}

/**
 * 进程内超长工具输出按块索引（SQLite FTS5 + 中英文混合 BM25/向量 RRF），
 * 使模型一次检索即可取回溢出文件中的高相关窗口，避免整段进上下文或多轮盲翻。
 */
export class OutputSpillIndex {
  private readonly db: DatabaseSync;
  private readonly docs = new Map<string, StoredSpill>();
  private readonly insertStmt: StatementSync;
  private readonly deleteStmt: StatementSync;
  private readonly ftsStmt: StatementSync;

  constructor() {
    this.db = new DatabaseSync(":memory:");
    this.db.exec(
      "CREATE VIRTUAL TABLE spill_chunks USING fts5(spill_id UNINDEXED, chunk_index UNINDEXED, heading, body, tokenize='unicode61')",
    );
    this.insertStmt = this.db.prepare("INSERT INTO spill_chunks(spill_id, chunk_index, heading, body) VALUES (?, ?, ?, ?)");
    this.deleteStmt = this.db.prepare("DELETE FROM spill_chunks WHERE spill_id = ?");
    this.ftsStmt = this.db.prepare(
      "SELECT spill_id AS spillId, CAST(chunk_index AS INTEGER) AS chunkIndex, bm25(spill_chunks) AS rank FROM spill_chunks WHERE spill_chunks MATCH ? ORDER BY rank LIMIT ?",
    );
  }

  index(spillId: string, filePath: string, sourceTool: string, text: string): IndexedSpillSummary {
    const chunks = chunkSpillContent(text);
    const totalLines = text.split(/\r?\n/).length;
    const totalBytes = Buffer.byteLength(text, "utf8");

    if (this.docs.has(spillId)) {
      this.deleteStmt.run(spillId);
      this.docs.delete(spillId);
    }
    this.db.exec("BEGIN");
    try {
      for (const chunk of chunks) {
        this.insertStmt.run(spillId, chunk.index, chunk.heading, chunk.text);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    this.docs.set(spillId, {
      spillId,
      filePath,
      sourceTool,
      totalLines,
      totalBytes,
      createdAt: Date.now(),
      chunks,
    });
    // LRU 淘汰超出上限的旧溢出文档
    while (this.docs.size > MAX_SPILL_DOCS) {
      const oldest = this.docs.keys().next().value;
      if (!oldest) break;
      this.deleteStmt.run(oldest);
      this.docs.delete(oldest);
    }

    const tocLine = chunks.length >= 2 ? buildTocLine(chunks) : "";
    return { spillId, filePath, sourceTool, chunkCount: chunks.length, totalLines, totalBytes, tocLine };
  }

  list(): Array<{ spill_id: string; source_tool: string; file_path: string; chunks: number; lines: number; bytes: number }> {
    return [...this.docs.values()].reverse().map((doc) => ({
      spill_id: doc.spillId,
      source_tool: doc.sourceTool,
      file_path: doc.filePath,
      chunks: doc.chunks.length,
      lines: doc.totalLines,
      bytes: doc.totalBytes,
    }));
  }

  search(
    query: string,
    options: { spillId?: string; maxTokens?: number; limit?: number } = {},
  ): {
    ok: true;
    query: string;
    results: Array<{ spill_id: string; source_tool: string; file_path: string; heading: string; start_line: number; end_line: number; content: string }>;
    token_budget: number;
    tokens_used: number;
    truncated: boolean;
  } {
    const trimmed = query.trim();
    const budget = clampTokenBudget(options.maxTokens ?? 1_500);
    const limit = Math.max(1, Math.min(12, options.limit ?? 5));
    const targetDocs = options.spillId
      ? (this.docs.get(options.spillId) ? [this.docs.get(options.spillId)!] : [])
      : [...this.docs.values()];
    if (!trimmed || !targetDocs.length) {
      return { ok: true, query: trimmed, results: [], token_budget: budget, tokens_used: 0, truncated: false };
    }

    // 1. SQLite FTS5 BM25 预筛高相关块（对英文与完整词元极快）
    const ftsBonus = new Map<string, number>();
    const ftsQuery = buildFtsQuery(trimmed);
    if (ftsQuery) {
      try {
        const rows = this.ftsStmt.all(ftsQuery, 48) as unknown as Array<{ spillId: string; chunkIndex: number; rank: number }>;
        for (let i = 0; i < rows.length; i++) {
          const row = rows[i]!;
          if (options.spillId && row.spillId !== options.spillId) continue;
          ftsBonus.set(`${row.spillId}:${row.chunkIndex}`, Math.max(0.5, 3 - i * 0.1));
        }
      } catch {
        // 特殊标点查询自动回退至 hybridSearch
      }
    }

    // 2. 结合中英文混合检索（BM25 + 稀疏向量 RRF），补足无空格中文分词
    const candidates = targetDocs.flatMap((doc) => doc.chunks.map((chunk) => {
      const key = `${doc.spillId}:${chunk.index}`;
      return {
        id: key,
        text: `${chunk.heading}\n${chunk.text}`,
        timestamp: doc.createdAt,
        priority: ftsBonus.get(key) ?? 0,
        doc,
        chunk,
      };
    }));
    const ranked = hybridSearch(candidates, trimmed, { now: Date.now() }).slice(0, limit);
    const formatted = ranked.map(({ doc: entry }) => ({
      spill_id: entry.doc.spillId,
      source_tool: entry.doc.sourceTool,
      file_path: entry.doc.filePath,
      heading: entry.chunk.heading,
      start_line: entry.chunk.startLine,
      end_line: entry.chunk.endLine,
      content: entry.chunk.text,
    }));
    const packed = takeWithinTokenBudget(formatted, budget, (item) => estimateTokens(`${item.heading}\n${item.content}`));
    return {
      ok: true,
      query: trimmed,
      results: packed.items,
      token_budget: budget,
      tokens_used: packed.tokensUsed,
      truncated: packed.truncated,
    };
  }

  close(): void {
    this.docs.clear();
    this.db.close();
  }
}

export const sharedOutputSpillIndex = new OutputSpillIndex();

/** 按需延迟加载的溢出输出检索工具，不占用主工具声明列表与提示缓存。 */
export function createSpillSearchTool(index: OutputSpillIndex = sharedOutputSpillIndex): ToolDefinition {
  return {
    name: SPILL_SEARCH_TOOL,
    label: "Search Spill Output",
    description: "Search indexed oversized tool outputs (spilled pages, logs, or search payloads) by keyword using local SQLite FTS5 + hybrid BM25 ranking. Pass query and optional spill_id to retrieve only the matching sections with exact line ranges instead of reading the whole file.",
    parameters: Type.Object({
      query: Type.String({ description: "Keywords or phrase to locate inside spilled tool outputs.", minLength: 1, maxLength: 200 }),
      spill_id: Type.Optional(Type.String({ description: "Optional spill_id printed in the truncation notice to scope search to one output." })),
      max_tokens: Type.Optional(Type.Integer({ minimum: 120, maximum: 6_000 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 12 })),
    }),
    execute: async (_callId, rawArgs) => {
      const args = rawArgs as { query: string; spill_id?: string; max_tokens?: number; limit?: number };
      const res = index.search(args.query, { spillId: args.spill_id, maxTokens: args.max_tokens, limit: args.limit });
      return { content: [{ type: "text" as const, text: JSON.stringify(res) }], details: {} };
    },
  };
}
