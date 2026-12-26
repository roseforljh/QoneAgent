import { estimateTokens } from "@earendil-works/pi-coding-agent";
import type { AssistantMessage, ToolResultMessage } from "@earendil-works/pi-ai";
import { ANTIGRAVITY_PROVIDER_ID } from "@qone/protocol";
import { buildDeterministicCompactionSnapshot } from "../session-compaction.js";
import type { PersistedPiMessage } from "../pi-attachments.js";
import { extractTextContent } from "../pi-message-utils.js";

const HISTORY_MAX_MESSAGES = 40;
const HISTORY_MAX_CHARS = 48_000;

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

type AcpStep = AssistantMessage | ToolResultMessage;

export function isAntigravitySource(message: { api?: unknown; provider?: unknown }): boolean {
  return message.api === "antigravity-acp" || message.provider === ANTIGRAVITY_PROVIDER_ID;
}

function assistantTurn(raw: unknown): raw is [AssistantMessage, ...AcpStep[]] {
  return Array.isArray(raw) && raw[0]?.role === "assistant" && raw.every(step =>
    step?.role === "toolResult" || (step?.role === "assistant" && Array.isArray(step.content)));
}

function acpTurn(raw: unknown): raw is [AssistantMessage, ...AcpStep[]] {
  return assistantTurn(raw) && raw.every(step => step.role === "toolResult" || isAntigravitySource(step));
}

function historyExcerpt(text: string): string {
  return text.length > 8_000 ? `${text.slice(0, 8_000)}\n...[truncated]` : text;
}

function acpState(steps: AcpStep[]): string {
  const args = new Map<string, Record<string, unknown>>();
  const toolCalls = [];
  for (const step of steps) {
    if (step.role === "assistant") {
      for (const block of step.content) if (block?.type === "toolCall") args.set(block.id, block.arguments);
    } else {
      toolCalls.push({ toolName: step.toolName, status: step.isError ? "failed" : "success",
        arguments: args.get(step.toolCallId) ?? null, resultSummary: step });
    }
  }
  return buildDeterministicCompactionSnapshot({ toolCalls, messages: [] });
}

function foldTurn(row: PersistedPiMessage, steps: [AssistantMessage, ...AcpStep[]], cut: number) {
  const prefix = steps.slice(0, cut);
  const snapshot = acpState(prefix);
  const answer = cut === steps.length && row.content ? row.content
    : prefix.filter(step => step.role === "assistant").map(extractTextContent).join("");
  const tail = steps.slice(cut);
  let text = [answer, snapshot].filter(Boolean).join("\n\n");
  // A stopped turn can end on a tool without an answer. Don't replace it with an empty assistant.
  if (!text && !tail.length) {
    const last = prefix.reverse().find(step => step.role === "toolResult");
    if (!last) return;
    text = `[${last.toolName}] ${historyExcerpt(extractTextContent(last))}`;
  }
  if (text) tail.unshift({ ...steps[0], content: [{ type: "text", text }], stopReason: "stop" });
  return { ...row, rawMessage: tail };
}

/** A single saved turn can contain real user-role notifications between tool exchanges. */
function foldOlderTurn(row: PersistedPiMessage) {
  const raw = Array.isArray(row.rawMessage) ? row.rawMessage : [row.rawMessage];
  const messages: unknown[] = [];
  let start = 0;
  for (let i = 0; i <= raw.length; i++) {
    if (i < raw.length && raw[i]?.role !== "user") continue;
    const steps = raw.slice(start, i);
    if (assistantTurn(steps)) {
      const source = steps.length === raw.length ? row : { ...row, content: "" };
      const folded = foldTurn(source, steps, steps.length);
      messages.push(...(folded?.rawMessage ?? steps));
    } else messages.push(...steps);
    if (i < raw.length) messages.push(raw[i]);
    start = i + 1;
  }
  return { ...row, rawMessage: messages };
}

/** agy compacts privately. SQLite still holds every intermediate tool observation from every turn.
 * Retain recent complete exchanges, and hand off older work as visible answers + local state.
 * Each Pi reply freezes the preceding ACP segment so later switches leave its cached prefix intact. */
export function projectAntigravityForPi(history: PersistedPiMessage[], recentTokens: number, budget: number): PersistedPiMessage[] {
  const projected: (PersistedPiMessage | undefined)[] = history.slice();
  let segmentStart = history.length;
  let remaining = 0;
  let checkpoint = -1;
  let end = -1;
  for (let i = history.length - 1; i >= 0; i--) {
    const row = history[i]!;
    if (row.compaction) { checkpoint = i; break; } // Pi already selected the checkpoint's retained tail.
    if (row.role !== "assistant") continue;
    const steps = Array.isArray(row.rawMessage) ? row.rawMessage : [row.rawMessage];
    if (end < 0 && steps.some(step => step?.role === "assistant" && isAntigravitySource(step))) end = i;
    if (!acpTurn(steps)) continue;
    if (i < segmentStart) {
      // Keep a normal-sized ACP session verbatim, even if it exceeds Pi's post-compaction tail.
      segmentStart = i;
      while (segmentStart > 0) {
        const prev = history[segmentStart - 1]!;
        if (prev.compaction || (prev.role === "assistant" && !acpTurn(prev.rawMessage))) break;
        segmentStart--;
      }
      if (estimateHistoryTokens(history.slice(segmentStart, i + 1)) <= budget) {
        i = segmentStart;
        continue;
      }
      remaining = Math.min(recentTokens, budget);
    }
    // Only split before an assistant when all retained results have their call, including parallel calls.
    let cut = steps.length;
    const pending = new Set<string>();
    for (let j = steps.length - 1; j >= 0; j--) {
      const step = steps[j]!;
      remaining -= estimateRawPiMessageTokens(step);
      if (remaining < 0) break;
      if (step.role === "toolResult") pending.add(step.toolCallId);
      else {
        for (const block of step.content) if (block?.type === "toolCall") pending.delete(block.id);
        if (!pending.size) cut = j;
      }
    }
    if (cut) projected[i] = foldTurn(row, steps, cut);
  }

  // A large-window Pi model may have filled the window before agy even started.
  // Budget the whole handoff, but never move its boundary as new Pi replies arrive.
  if (end < 0) return history;
  const retained = (row: PersistedPiMessage | undefined) => row !== undefined;
  let excess = estimateHistoryTokens(projected.slice(checkpoint + 1, end + 1).filter(retained)) - budget;
  for (let i = checkpoint + 1; excess > 0 && i <= end; i++) {
    const row = projected[i];
    if (row?.role !== "assistant" || !row.rawMessage) continue;
    // Always rebuild from the original tools, not a snapshot from the first pass.
    const folded = foldOlderTurn(history[i]!);
    const saved = estimateHistoryTokens([row]) - estimateHistoryTokens([folded]);
    if (saved <= 0) continue;
    projected[i] = folded;
    excess -= saved;
  }
  return projected.filter(retained);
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
      text: historyExcerpt(text),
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
