import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { PersistedPiMessage } from "../pi-attachments.js";
import { extractTextContent } from "../pi-message-utils.js";

const HISTORY_MAX_MESSAGES = 40;
const HISTORY_MAX_CHARS = 48_000;
const COMPACTION_MAX_CHARS = 120_000;

export const COMPACTION_SYSTEM_PROMPT = [
  "Summarize the conversation history into a concise, high-signal continuation checkpoint.",
  "Preserve:",
  "- User goals, explicit constraints, and confirmed decisions",
  "- Exact file paths, commands, server names/hosts, error codes, and verified facts",
  "- Completed work vs remaining/open tasks",
  "Omit repetitive tool output and filler. Reply with the structured summary only.",
].join("\n");

function persistedMessageKey(msg: PersistedPiMessage): string {
  const withId = msg as PersistedPiMessage & { id?: unknown };
  if (typeof withId.id === "string" && withId.id) return withId.id;
  const body = msg.compaction?.summary || msg.content || "";
  return `${msg.role}:${msg.createdAt}:${body.slice(0, 64)}`;
}

function persistedMessageRunId(msg: PersistedPiMessage): string | undefined {
  const withRun = msg as PersistedPiMessage & { runId?: unknown };
  return typeof withRun.runId === "string" && withRun.runId ? withRun.runId : undefined;
}

export function persistedMessageText(msg: PersistedPiMessage): string {
  if (msg.compaction?.summary) return `[Compacted conversation summary]\n${msg.compaction.summary.trim()}`;
  const direct = typeof msg.content === "string" ? msg.content.trim() : "";
  if (direct) return direct;
  if (msg.rawMessage) return extractTextContent(msg.rawMessage).trim();
  return "";
}

function estimateRawPiMessageTokens(raw: unknown): number {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return 0;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.role !== "string") return 0;
  try {
    if (rec.role === "assistant") {
      const content = Array.isArray(rec.content)
        ? rec.content.map((block) => {
            if (!block || typeof block !== "object") return block;
            const item = block as Record<string, unknown>;
            if (item.type === "text" && typeof item.text !== "string") return { ...item, text: "" };
            if (item.type === "thinking" && typeof item.thinking !== "string") return { ...item, thinking: "" };
            if (item.type === "toolCall") {
              return {
                ...item,
                name: typeof item.name === "string" ? item.name : "tool",
                arguments: item.arguments && typeof item.arguments === "object" ? item.arguments : {},
              };
            }
            return item;
          })
        : typeof rec.content === "string"
          ? [{ type: "text", text: rec.content }]
          : [];
      return estimateTokens({ ...rec, content } as never);
    }
    if (rec.role === "toolResult" || rec.role === "user" || rec.role === "custom") {
      if (rec.content === undefined || rec.content === null) return 0;
      return estimateTokens(rec as never);
    }
    if (rec.role === "compactionSummary" || rec.role === "branchSummary") {
      return typeof rec.summary === "string" ? estimateTokens(rec as never) : 0;
    }
  } catch {
    return 0;
  }
  return 0;
}

/**
 * 估算已持久化历史消息的上下文 Token 占用（供尚未启动 ACP 进程的会话展示）：
 * 复用 Pi 的 `estimateTokens` 统计完整 `rawMessage`（含 thinking、toolCall 参数与 toolResult 输出），
 * 避免只看短回复正文 `msg.content` 导致上下文被严重低估。
 */
export function estimateHistoryTokens(history: readonly PersistedPiMessage[] | undefined): number {
  if (!history?.length) return 0;
  let total = 0;
  for (const msg of history) {
    if (msg.compaction?.summary) {
      total += Math.ceil(msg.compaction.summary.length / 4);
      continue;
    }
    if (msg.rawMessage !== undefined) {
      const list = Array.isArray(msg.rawMessage) ? msg.rawMessage : [msg.rawMessage];
      let rawTokens = 0;
      for (const item of list) rawTokens += estimateRawPiMessageTokens(item);
      if (rawTokens > 0) {
        total += rawTokens;
        continue;
      }
    }
    const text = persistedMessageText(msg);
    if (text) total += Math.ceil(text.length / 4);
  }
  return total;
}

/** 将尚未进入当前 ACP 会话的历史对话整理为紧凑上下文块（优先保留最新轮次）。 */
export function buildAntigravityHistoryContext(
  history: readonly PersistedPiMessage[] | undefined,
  ownRunIds: ReadonlySet<string>,
  syncedHistoryKeys: Set<string>,
  isNewSession: boolean,
): string {
  if (!history?.length) return "";
  const pendingEntries: Array<{ roleLabel: string; text: string }> = [];
  for (const msg of history) {
    const key = persistedMessageKey(msg);
    if (syncedHistoryKeys.has(key)) continue;
    syncedHistoryKeys.add(key);

    const runId = persistedMessageRunId(msg);
    if (!isNewSession && runId && ownRunIds.has(runId)) continue;

    if (msg.compaction?.summary) {
      pendingEntries.push({ roleLabel: "Summary", text: msg.compaction.summary.trim() });
      continue;
    }
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = persistedMessageText(msg);
    if (!text) continue;
    pendingEntries.push({
      roleLabel: msg.role === "user" ? "User" : "Assistant",
      text: text.length > 8_000 ? `${text.slice(0, 8_000)}\n...[truncated]` : text,
    });
  }
  if (!pendingEntries.length) return "";

  const selected: string[] = [];
  let totalChars = 0;
  for (let i = pendingEntries.length - 1; i >= 0 && selected.length < HISTORY_MAX_MESSAGES; i--) {
    const item = pendingEntries[i]!;
    const formatted = `${item.roleLabel}:\n${item.text}`;
    if (selected.length > 0 && totalChars + formatted.length > HISTORY_MAX_CHARS) break;
    selected.push(formatted);
    totalChars += formatted.length;
  }
  selected.reverse();
  const heading = isNewSession
    ? "The following is the prior conversation history from this thread. Continue directly from this context when answering the latest user message."
    : "Additional messages exchanged in this thread via another model since your last turn:";
  return `<conversation_history>\n${heading}\n\n${selected.join("\n\n---\n\n")}\n</conversation_history>`;
}

/** 将会话历史整理为压缩摘要输入文本（优先保留最新内容并保留已有压缩摘要）。 */
export function buildAntigravityCompactionTranscript(history: readonly PersistedPiMessage[] | undefined): string {
  if (!history?.length) return "";
  const entries: string[] = [];
  for (const msg of history) {
    if (msg.compaction?.summary) {
      entries.push(`Previous Summary:\n${msg.compaction.summary.trim()}`);
      continue;
    }
    if (msg.role !== "user" && msg.role !== "assistant") continue;
    const text = persistedMessageText(msg);
    if (!text) continue;
    const label = msg.role === "user" ? "User" : "Assistant";
    const capped = text.length > 10_000 ? `${text.slice(0, 10_000)}\n...[truncated]` : text;
    entries.push(`${label}:\n${capped}`);
  }
  if (!entries.length) return "";

  const selected: string[] = [];
  let totalChars = 0;
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i]!;
    if (selected.length > 0 && totalChars + entry.length > COMPACTION_MAX_CHARS) break;
    selected.push(entry);
    totalChars += entry.length;
  }
  selected.reverse();
  return selected.join("\n\n---\n\n");
}
