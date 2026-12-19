import { unstable_defaultDirectiveFormatter } from "@assistant-ui/core";
import type { BaseComposerRuntimeCore } from "@assistant-ui/core/internal";
import { composerRuntimePrompt, type RuntimeEvent } from "@qone/protocol";
import { translateCurrent as t } from "../localization";
import { useStore, type ChatMessage } from "../store";
import { composerDrafts, type ComposerDraft } from "./composer-drafts";
import { getComposerGoalMode, setComposerGoalMode } from "./composer-goal-mode";
import { clearComposerQuotes, getComposerQuotes, setComposerQuotes } from "./composer-quotes";
import { localizeError } from "./error-localization";
import { extractLeadingInlineQuotes } from "./inline-quote";
import { attachmentsFromMessageInfo } from "./message-attachments";
import { withoutMessageQuote } from "./message-quote";
import { sessionStore } from "./session-execution-state";
import { subagentActivity } from "./subagent-state";

type PendingTruncate = {
  sessionId: string;
  messageId: string;
  resolve: (truncated: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
};

const TRUNCATE_TIMEOUT_MS = 15_000;
const pendingTruncates = new Map<string, PendingTruncate>();
const pendingTruncatePromises = new Map<string, Promise<boolean>>();

/** 查询会话是否有正在进行的后端截断请求，供发送新消息等写操作串行等待。 */
export function getPendingTruncate(sessionId: string): Promise<boolean> | undefined {
  return pendingTruncatePromises.get(sessionId);
}

/** 会话是否处于截断确认中。 */
export function isTruncatingSession(sessionId: string): boolean {
  return pendingTruncatePromises.has(sessionId);
}

function finishTruncate(requestId: string, truncated: boolean) {
  const pending = pendingTruncates.get(requestId);
  if (!pending) return;
  clearTimeout(pending.timer);
  pendingTruncates.delete(requestId);
  pendingTruncatePromises.delete(pending.sessionId);
  if (truncated) {
    // 若该回合曾伴随 chatRunError，session.messages 合并时会短暂保留它；在同批次 pong 中同步清掉。
    sessionStore(useStore, pending.sessionId).setState((st) => {
      const leftoverIndex = st.messages.findIndex((item) => item.id === pending.messageId);
      const messages = leftoverIndex >= 0 ? st.messages.slice(0, leftoverIndex) : st.messages;
      return {
        ...(leftoverIndex >= 0 ? { messages } : {}),
        chatRunError: undefined,
        contextUsage: undefined,
        contextUsageRequestId: undefined,
        ...(messages.length === 0 ? { titleGeneratingSessionIds: st.titleGeneratingSessionIds.filter((id) => id !== pending.sessionId) } : {}),
      };
    });
  }
  pending.resolve(truncated);
}

/** 处理 session.truncate 的响应事件，命中则返回 true。 */
export function handleTruncateEvent(event: RuntimeEvent): boolean {
  if ((event.type !== "pong" && event.type !== "error") || !event.requestId || !pendingTruncates.has(event.requestId)) {
    return false;
  }
  if (event.type === "error") {
    useStore.setState({ lastError: localizeError(event) });
    finishTruncate(event.requestId, false);
    return true;
  }
  finishTruncate(event.requestId, true);
  return true;
}

/** 运行时意外退出时清理所有未完成的截断请求。 */
export function resetTruncateRequests() {
  for (const requestId of [...pendingTruncates.keys()]) finishTruncate(requestId, false);
}

/** 将已发送的用户消息还原为发送前的输入框草稿（文本、指令标签、底部目标模式、顶部引用与附件）。 */
export function userMessageDraft(
  message: Pick<ChatMessage, "content" | "attachments" | "quote" | "goalId">,
  options?: { goalKickoff?: boolean; goalLabel?: string },
): ComposerDraft & { goal: boolean } {
  let text = withoutMessageQuote(message.content, message.quote);
  const command = /^\/((?:skill|mcp):[^\]\s]+)(?=\s|$)/u.exec(text);
  if (command) {
    const id = command[1]!;
    const chip = unstable_defaultDirectiveFormatter.serialize({ id, type: "qone-command", label: id });
    text = `${chip}${text.slice(command[0].length)}`;
  }
  const hasInlineGoal = composerRuntimePrompt(text).goal;
  const goal = Boolean(options?.goalKickoff && message.goalId) && !hasInlineGoal;
  let quote = message.quote?.text.trim() ? message.quote : undefined;
  if (!quote) {
    const leading = extractLeadingInlineQuotes(text);
    if (leading.quotes.length > 0) {
      text = leading.rest;
      quote = { text: leading.quotes.join("\n\n"), messageId: "" };
    }
  }
  return { text, attachments: attachmentsFromMessageInfo(message.attachments), quote, goal };
}

export function requestSessionTruncate(sessionId: string, messageId: string): Promise<boolean> {
  if (pendingTruncatePromises.has(sessionId)) return Promise.resolve(false);
  const requestId = crypto.randomUUID();
  const promise = new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      useStore.setState({ lastError: t("error.runtimeUnavailable") });
      finishTruncate(requestId, false);
    }, TRUNCATE_TIMEOUT_MS);
    pendingTruncates.set(requestId, { sessionId, messageId, resolve, timer });
    void useStore.getState().send({ type: "session.truncate", requestId, sessionId, messageId }).then((sent) => {
      if (!sent) finishTruncate(requestId, false);
    });
  });
  pendingTruncatePromises.set(sessionId, promise);
  return promise;
}

function sameDraft(current: ComposerDraft | undefined, expected: ComposerDraft): boolean {
  return Boolean(current)
    && current!.text === expected.text
    && current!.quote === expected.quote
    && current!.attachments.length === expected.attachments.length
    && current!.attachments.every((item, idx) => item.id === expected.attachments[idx]?.id);
}

/** 真实撤回该用户消息及其后续回合，并将原始草稿与附件立即放回底部输入框。 */
export async function returnUserMessageToComposer(input: {
  sessionId: string;
  messageId: string;
  composer: BaseComposerRuntimeCore;
  isActive: () => boolean;
  focusComposer?: () => void;
  goalLabel?: string;
}): Promise<boolean> {
  const owner = sessionStore(useStore, input.sessionId);
  const state = owner.getState();
  if (state.running || useStore.getState().compactionStatuses[input.sessionId] || pendingTruncatePromises.has(input.sessionId)) return false;
  const hasDraft = Boolean(input.composer.text.trim() || input.composer.attachments.length > 0 || input.composer.quote !== undefined || getComposerGoalMode(input.sessionId) || getComposerQuotes(input.sessionId).length > 0);
  if (hasDraft || state.editingQueueItem) {
    useStore.setState({ lastError: t("chat.editMessageDraftBlocked") });
    return false;
  }
  const index = state.messages.findIndex((item) => item.id === input.messageId && item.role === "user" && !item.communication);
  if (index < 0) return false;
  const source = state.messages[index]!;
  if (source.persisted !== false && !useStore.getState().connected) {
    useStore.setState({ lastError: t("error.runtimeDisconnected") });
    return false;
  }
  const goalKickoff = Boolean(source.goalId && !state.messages.slice(0, index).some((item) => item.goalId === source.goalId));
  const draft = userMessageDraft(source, { goalKickoff, goalLabel: input.goalLabel });
  const composerDraft: ComposerDraft = { text: draft.text, attachments: draft.attachments, quote: undefined };

  // 立即恢复草稿、乐观裁剪本地回合状态并聚焦输入框，避免等待后端截断往返造成点击卡顿。
  if (!input.composer.restoreDraft(composerDraft)) return false;
  if (draft.goal) setComposerGoalMode(input.sessionId, true);
  if (draft.quote) setComposerQuotes(input.sessionId, [draft.quote]);

  const kept = state.messages.slice(0, index);
  const removed = state.messages.slice(index);
  const keptRunIds = new Set(kept.flatMap((item) => item.runId ? [item.runId] : []));
  const clearedGoal = Boolean(
    state.goal
    && removed.some((message) => message.goalId === state.goal?.id)
    && !kept.some((message) => message.goalId === state.goal?.id),
  );
  const snapshot = {
    messages: state.messages,
    compactions: state.compactions,
    toolCalls: state.toolCalls,
    runs: state.runs,
    subagents: state.subagents,
    subagentRunningSessionIds: state.subagentRunningSessionIds,
    goal: state.goal,
    chatRunError: state.chatRunError,
    contextUsage: state.contextUsage,
    contextUsageRequestId: state.contextUsageRequestId,
    titleGeneratingSessionIds: state.titleGeneratingSessionIds,
  };
  owner.setState((st) => {
    const subagents = st.subagents.filter((item) => keptRunIds.has(item.parentRunId));
    return {
      messages: kept,
      compactions: st.compactions.filter((marker) => kept.some((item) => item.id === marker.throughMessageId)),
      toolCalls: st.toolCalls.filter((call) => keptRunIds.has(call.runId)),
      runs: st.runs.filter((run) => keptRunIds.has(run.id)),
      subagents,
      ...subagentActivity(st, subagents),
      ...(clearedGoal ? { goal: undefined } : {}),
      chatRunError: undefined,
      contextUsage: undefined,
      contextUsageRequestId: undefined,
      ...(kept.length === 0 ? { titleGeneratingSessionIds: st.titleGeneratingSessionIds.filter((id) => id !== input.sessionId) } : {}),
    };
  });
  input.focusComposer?.();

  if (source.persisted === false) return true;

  const truncated = await requestSessionTruncate(input.sessionId, input.messageId);
  if (!truncated) {
    // 后端截断失败时回滚乐观状态；若用户期间已修改草稿则保留新输入，仅撤回未改动的草稿。
    owner.setState((st) => st.messages === kept ? snapshot : st);
    const active = input.isActive();
    const currentDraft: ComposerDraft | undefined = active
      ? { text: input.composer.text, attachments: input.composer.attachments, quote: input.composer.quote }
      : composerDrafts.get(input.sessionId);
    if (sameDraft(currentDraft, composerDraft)) {
      if (active) input.composer.retractDraft(composerDraft);
      else composerDrafts.set(input.sessionId, { text: "", attachments: [], quote: undefined });
      if (draft.goal) setComposerGoalMode(input.sessionId, false);
      if (draft.quote) clearComposerQuotes(input.sessionId);
    }
    return false;
  }
  return true;
}
