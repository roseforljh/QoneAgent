import { getLatestCompactionEntry, type AgentSession, type CompactionEntry } from "@earendil-works/pi-coding-agent";
import type { PersistedPiMessage } from "./pi-attachments.js";
import { redactMemory } from "./memory/memory-store.js";

const COMPACTION_STATE_TAG = "<qone-compaction-state>";
const MAX_SNAPSHOT_BYTES = 2_048;

export interface CompactionToolCallRecord {
  toolName: string;
  status: string;
  arguments: string | Record<string, unknown> | null;
  resultSummary: string | Record<string, unknown> | null;
}

export interface CompactionMessageRecord {
  role: string;
  content: string;
  communication?: unknown;
}

function safeJson(raw: string | Record<string, unknown> | null): Record<string, unknown> | undefined {
  if (!raw) return undefined;
  if (typeof raw === "object") return raw;
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
  } catch {
    return undefined;
  }
}

function firstErrorLine(result: Record<string, unknown> | undefined): string {
  if (!result) return "";
  const content = result.content;
  let text = "";
  if (Array.isArray(content)) {
    const part = content.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).type === "text" && typeof (item as Record<string, unknown>).text === "string") as { text?: string } | undefined;
    text = part?.text ?? "";
  } else if (typeof result.error === "string") {
    text = result.error;
  }
  const line = redactMemory(text).split(/\r?\n/).map((s) => s.trim()).find(Boolean) ?? "";
  return line.slice(0, 140);
}

function extractModifiedPaths(call: CompactionToolCallRecord, args?: Record<string, unknown>, result?: Record<string, unknown>): string[] {
  const paths: string[] = [];
  const details = result?.details && typeof result.details === "object" ? result.details as Record<string, unknown> : undefined;
  if (Array.isArray(details?.fileChanges)) {
    for (const change of details.fileChanges) {
      if (change && typeof change === "object" && typeof (change as Record<string, unknown>).path === "string") {
        paths.push((change as { path: string }).path);
      }
    }
  }
  if (!paths.length && call.status === "success" && /(?:^|_)(?:edit|write|apply_edits|patch|replace)(?:$|_)/i.test(call.toolName) && args) {
    for (const key of ["path", "filePath", "file_path", "Path", "TargetFile", "AbsolutePath"]) {
      const val = args[key];
      if (typeof val === "string" && val.trim()) paths.push(val.trim());
    }
  }
  return paths;
}

function trimToUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const chars = Array.from(text);
  let lo = 0;
  let hi = chars.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (Buffer.byteLength(chars.slice(0, mid).join(""), "utf8") <= maxBytes) lo = mid;
    else hi = mid - 1;
  }
  return chars.slice(0, lo).join("");
}

/**
 * 确定性提取会话压缩状态快照（零 LLM 成本，严格控制在 2KB 内）：
 * 保留已修改文件精确路径、近期失败报错、已通过验证命令与最新用户目标，避免压缩后丢失关键执行上下文。
 */
export function buildDeterministicCompactionSnapshot(input: {
  toolCalls: readonly CompactionToolCallRecord[];
  messages: readonly CompactionMessageRecord[];
  maxBytes?: number;
}): string {
  const maxBytes = Math.max(256, input.maxBytes ?? MAX_SNAPSHOT_BYTES);
  const modifiedFiles: string[] = [];
  const modifiedSeen = new Set<string>();
  const failures: string[] = [];
  const verifiedCommands: string[] = [];
  const verifiedSeen = new Set<string>();

  for (const call of input.toolCalls) {
    const args = safeJson(call.arguments);
    const result = safeJson(call.resultSummary);
    for (const filePath of extractModifiedPaths(call, args, result)) {
      const cleanPath = redactMemory(filePath).slice(0, 180);
      if (cleanPath && !modifiedSeen.has(cleanPath)) {
        modifiedSeen.add(cleanPath);
        modifiedFiles.push(cleanPath);
      }
    }
    if (call.status === "failed") {
      const err = firstErrorLine(result);
      const target = typeof args?.command === "string"
        ? redactMemory(args.command).slice(0, 80)
        : typeof args?.path === "string"
          ? redactMemory(args.path).slice(0, 80)
          : Array.isArray(args?.urls) && typeof args.urls[0] === "string"
            ? redactMemory(args.urls[0]).slice(0, 80)
            : "";
      failures.push(`${call.toolName}${target ? ` (${target})` : ""}${err ? `: ${err}` : ""}`);
    } else if (call.status === "success" && typeof args?.command === "string") {
      const cmd = redactMemory(args.command).replace(/\s+/g, " ").trim();
      if (/\b(?:test|typecheck|lint|build|check:guards|vitest|pytest|jest|cargo\s+test|go\s+test)\b/i.test(cmd) && !verifiedSeen.has(cmd)) {
        verifiedSeen.add(cmd);
        verifiedCommands.push(cmd.slice(0, 120));
      }
    }
  }

  const userObjectives = input.messages
    .filter((msg) => msg.role === "user" && !msg.communication && msg.content.trim())
    .slice(-2)
    .map((msg) => redactMemory(msg.content).replace(/\s+/g, " ").trim().slice(0, 180))
    .filter(Boolean);

  const sections: string[] = [];
  if (userObjectives.length) {
    sections.push(`Recent user requests:\n${userObjectives.map((item) => `- ${item}`).join("\n")}`);
  }
  if (modifiedFiles.length) {
    sections.push(`Modified files (${modifiedFiles.length}):\n${modifiedFiles.slice(-12).map((item) => `- ${item}`).join("\n")}`);
  }
  if (failures.length) {
    sections.push(`Recent failures:\n${failures.slice(-4).map((item) => `- ${item}`).join("\n")}`);
  }
  if (verifiedCommands.length) {
    sections.push(`Passed verifications:\n${verifiedCommands.slice(-3).map((item) => `- ${item}`).join("\n")}`);
  }
  if (!sections.length) return "";

  const header = `${COMPACTION_STATE_TAG}\n`;
  const footer = "\n</qone-compaction-state>";
  const bodyBudget = Math.max(64, maxBytes - Buffer.byteLength(header + footer, "utf8"));
  const body = trimToUtf8Bytes(sections.join("\n"), bodyBudget);
  return `${header}${body}${footer}`;
}

/** 幂等将确定性状态快照附加到 compactionSummary.summary，固化在压缩前缀内而不破坏后续提示缓存。 */
export function attachDeterministicCompactionSnapshot(context: readonly unknown[], snapshot: string): unknown[] {
  if (!snapshot) return [...context];
  return context.map((rawMessage) => {
    if (!rawMessage || typeof rawMessage !== "object") return rawMessage;
    const msg = rawMessage as { role?: unknown; summary?: unknown };
    if (msg.role !== "compactionSummary" || typeof msg.summary !== "string") return rawMessage;
    if (msg.summary.includes(COMPACTION_STATE_TAG)) return rawMessage;
    return { ...msg, summary: `${msg.summary.trimEnd()}\n\n${snapshot}` };
  });
}

export function withDeterministicCompactionSnapshot(
  context: readonly unknown[],
  input: { toolCalls: readonly CompactionToolCallRecord[]; messages: readonly CompactionMessageRecord[]; maxBytes?: number },
): unknown[] {
  return attachDeterministicCompactionSnapshot(context, buildDeterministicCompactionSnapshot(input));
}

export interface SessionCompactionCheckpoint {
  throughMessageId: string;
  context: unknown[];
  assistantPrefix?: { runId: string; count: number };
}

export function captureCompactedContext(session: AgentSession): unknown[] {
  const entry = getLatestCompactionEntry(session.sessionManager.getBranch());
  return session.messages.map((message) => message.role === "compactionSummary"
    ? { ...message, details: entry?.details } : message);
}

/** The DB already has the new user row when Pi compacts before accepting its prompt. */
export function automaticCompactionBoundary(
  history: readonly { id: string; role: string; runId?: string | null; communication?: unknown; rawMessage?: unknown }[],
  runId: string,
  initialUserSeen: boolean,
  pendingAssistantCount: number,
): Omit<SessionCompactionCheckpoint, "context"> | undefined {
  // A runtime-started turn's prompt is a communication row that carries its native message.
  const pendingUser = initialUserSeen ? -1 : history.findIndex((row) => row.runId === runId && row.role === "user" && (!row.communication || Boolean(row.rawMessage)));
  const anchor = history[pendingUser < 0 ? history.length - 1 : pendingUser - 1];
  return anchor && {
    throughMessageId: anchor.id,
    ...(pendingAssistantCount > 0 && { assistantPrefix: { runId, count: pendingAssistantCount } }),
  };
}

/** Keep visible SQLite history intact while restoring only Pi's compacted context. */
export function restoreCompactedContext<T extends PersistedPiMessage & { id: string; runId?: string | null; communication?: unknown }>(
  history: T[],
  checkpoint?: SessionCompactionCheckpoint,
): PersistedPiMessage[] {
  // Communication rows without a native message are UI-only. They may still
  // anchor a checkpoint, including one saved by an older manual compaction.
  const replayable = (message: T) => !message.communication || Boolean(message.rawMessage);
  if (!checkpoint || !Array.isArray(checkpoint.context)) return history.filter(replayable);
  const boundary = history.findIndex((message) => message.id === checkpoint.throughMessageId);
  if (boundary < 0) return history.filter(replayable);
  const compacted: PersistedPiMessage[] = [];
  let summary: (Pick<CompactionEntry, "summary" | "tokensBefore" | "details"> & { timestamp?: number }) | undefined;
  let systemMessage: CompactionEntry["systemMessage"];
  for (const rawMessage of checkpoint.context) {
    if (!rawMessage || typeof rawMessage !== "object" || !("role" in rawMessage) || typeof rawMessage.role !== "string") continue;
    const message = rawMessage as { role: string; timestamp?: number };
    if (message.role === "compactionSummary") {
      const value = rawMessage as typeof message & NonNullable<typeof summary>;
      if (typeof value.summary === "string" && typeof value.tokensBefore === "number") summary = value;
    } else if (message.role === "system" && !summary) {
      systemMessage = rawMessage as CompactionEntry["systemMessage"];
    } else {
      compacted.push({ role: message.role, content: "", createdAt: message.timestamp ?? Date.now(), rawMessage });
    }
  }
  if (!summary) return history.filter(replayable);
  // Pi's native boundary belongs *after* the retained tail. Pi projects the
  // summary before it, but won't reuse pre-compaction provider usage from it.
  compacted.push({ role: "compactionSummary", content: "", createdAt: summary.timestamp ?? Date.now(),
    compaction: { summary: summary.summary, tokensBefore: summary.tokensBefore, details: summary.details, systemMessage } });
  const newer = history.slice(boundary + 1).filter(replayable);
  const prefix = checkpoint.assistantPrefix;
  if (prefix) {
    // The active assistant segment is saved later as one SQLite row. A steer
    // ends that segment; never trim a reply belonging to the next segment.
    const index = newer.findIndex((message) => message.runId === prefix.runId && !message.communication);
    const row = newer[index];
    if (row?.role === "assistant" && Array.isArray(row.rawMessage) && row.rawMessage.length >= prefix.count) {
      const rawMessage = row.rawMessage.slice(prefix.count);
      newer.splice(index, 1, ...(rawMessage.length ? [{ ...row, rawMessage }] : []));
    }
  }
  return [...compacted, ...newer];
}
