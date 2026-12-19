import type { BaseComposerRuntimeCore } from "@assistant-ui/core/internal";
import type { AppendMessage } from "@assistant-ui/react";
import type { ComposerDraft } from "./composer-drafts";
import type { QueueBundle } from "./qone-message-queue";
import { messageQuote } from "./message-quote";
import { appendInlineQuote } from "./inline-quote";
import { getComposerGoalMode, setComposerGoalMode, stripLeadingGoalDirective } from "./composer-goal-mode";
import { getComposerQuotes, setComposerQuotes } from "./composer-quotes";

/** Items queued before quotes went inline carry quote metadata; edit them as an inline chip. */
export function queueMessageDraft(message: AppendMessage): ComposerDraft {
  const quote = messageQuote(message);
  const raw = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  const stripped = stripLeadingGoalDirective(raw);
  return { text: quote ? appendInlineQuote(stripped.text, quote.text) : stripped.text, attachments: message.attachments ?? [], quote: undefined };
}

/** 提取排队消息的纯净正文草稿（将引用还原到顶部引用附件区而不插入正文）。 */
export function queueMessageComposerDraft(message: AppendMessage): { draft: ComposerDraft; goal: boolean; quote: ReturnType<typeof messageQuote> } {
  const quote = messageQuote(message);
  const raw = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  const stripped = stripLeadingGoalDirective(raw);
  return { draft: { text: stripped.text, attachments: message.attachments ?? [], quote: undefined }, goal: stripped.goal, quote };
}

/** 判断排队消息是否冻结了前导目标模式标记。 */
export function queueMessageGoal(message: AppendMessage): boolean {
  const raw = message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
  return stripLeadingGoalDirective(raw).goal;
}

/** Restore actual chips atomically. addAttachment rebuilds them asynchronously
 * and drops File metadata when given CreateAttachment inputs. */
export function beginQueueComposerEdit(queue: QueueBundle, localId: string, composer: BaseComposerRuntimeCore, sessionId?: string) {
  const persistentId = queue.getPersistentId(localId);
  const item = persistentId ? queue.getItem(persistentId) : undefined;
  const message = queue.getMessage(localId);
  if (!item || !message || composer.text !== "" || composer.attachments.length || composer.quote || getComposerGoalMode(sessionId) || getComposerQuotes(sessionId).length > 0) return undefined;
  if (!queue.beginEdit(localId)) return undefined;
  const restored = queueMessageComposerDraft(message);
  if (!composer.restoreDraft(restored.draft)) {
    queue.cancelEdit();
    return undefined;
  }
  setComposerGoalMode(sessionId, restored.goal);
  if (restored.quote) setComposerQuotes(sessionId, [restored.quote]);
  return item;
}
