import { useSyncExternalStore } from "react";
import type { QuoteInfo } from "@assistant-ui/react";
import { sessionMembership } from "./store-indexes";

type SessionKey = string | undefined;

export interface ComposerQuoteEntry {
  id: string;
  text: string;
  messageId: string;
}

const EMPTY_QUOTES: readonly ComposerQuoteEntry[] = [];
const quotesBySession = new Map<SessionKey, ComposerQuoteEntry[]>();
const listeners = new Map<SessionKey, Set<() => void>>();

function notify(sessionId: SessionKey) {
  for (const listener of [...(listeners.get(sessionId) ?? [])]) listener();
}

/** 读取指定会话输入框顶部的所选文本引用列表。 */
export function getComposerQuotes(sessionId: SessionKey): readonly ComposerQuoteEntry[] {
  return quotesBySession.get(sessionId) ?? EMPTY_QUOTES;
}

/** 整体替换指定会话输入框顶部的所选文本引用列表。 */
export function setComposerQuotes(sessionId: SessionKey, items: readonly Pick<QuoteInfo, "text" | "messageId">[]) {
  const next: ComposerQuoteEntry[] = items
    .map((item) => ({ id: crypto.randomUUID(), text: item.text.trim(), messageId: item.messageId }))
    .filter((item) => item.text.length > 0);
  if (next.length === 0) {
    if (!quotesBySession.delete(sessionId)) return;
  } else {
    quotesBySession.set(sessionId, next);
  }
  notify(sessionId);
}

/** 向指定会话输入框顶部追加一条所选文本引用。 */
export function addComposerQuote(sessionId: SessionKey, quote: QuoteInfo) {
  const text = quote.text.trim();
  if (!text) return;
  const prev = quotesBySession.get(sessionId) ?? [];
  quotesBySession.set(sessionId, [...prev, { id: crypto.randomUUID(), text, messageId: quote.messageId }]);
  notify(sessionId);
}

/** 更新指定会话顶部某条所选文本引用的内容。 */
export function updateComposerQuote(sessionId: SessionKey, id: string, text: string) {
  const trimmed = text.trim();
  const prev = quotesBySession.get(sessionId);
  if (!prev || !trimmed) return;
  let changed = false;
  const next = prev.map((item) => {
    if (item.id !== id || item.text === trimmed) return item;
    changed = true;
    return { ...item, text: trimmed };
  });
  if (!changed) return;
  quotesBySession.set(sessionId, next);
  notify(sessionId);
}

/** 移除指定会话顶部的某条所选文本引用。 */
export function removeComposerQuote(sessionId: SessionKey, id: string) {
  const prev = quotesBySession.get(sessionId);
  if (!prev) return;
  const next = prev.filter((item) => item.id !== id);
  if (next.length === prev.length) return;
  if (next.length === 0) quotesBySession.delete(sessionId);
  else quotesBySession.set(sessionId, next);
  notify(sessionId);
}

/** 清空指定会话输入框顶部的全部所选文本引用。 */
export function clearComposerQuotes(sessionId: SessionKey) {
  if (!quotesBySession.delete(sessionId)) return;
  notify(sessionId);
}

/** 读取并消费指定会话顶部的全部所选文本引用（发送或入队后自动清空）。 */
export function consumeComposerQuotes(sessionId: SessionKey): readonly ComposerQuoteEntry[] {
  const prev = quotesBySession.get(sessionId);
  if (!prev || prev.length === 0) return EMPTY_QUOTES;
  quotesBySession.delete(sessionId);
  notify(sessionId);
  return prev;
}

/** 将一条或多条顶部所选文本引用合并为协议标准的 QuoteInfo。 */
export function mergeComposerQuotes(items: readonly Pick<QuoteInfo, "text" | "messageId">[]): QuoteInfo | undefined {
  const valid = items.map((item) => ({ text: item.text.trim(), messageId: item.messageId })).filter((item) => item.text.length > 0);
  if (valid.length === 0) return undefined;
  if (valid.length === 1) return valid[0]!;
  return {
    text: valid.map((item) => item.text).join("\n\n"),
    messageId: valid[0]!.messageId,
  };
}

/** 订阅指定会话输入框顶部的所选文本引用列表。 */
export function useComposerQuotes(sessionId: SessionKey): readonly ComposerQuoteEntry[] {
  return useSyncExternalStore(
    (callback) => {
      let set = listeners.get(sessionId);
      if (!set) listeners.set(sessionId, set = new Set());
      set.add(callback);
      return () => {
        set.delete(callback);
        if (set.size === 0) listeners.delete(sessionId);
      };
    },
    () => getComposerQuotes(sessionId),
    () => getComposerQuotes(sessionId),
  );
}

/** 清理已删除会话残留的引用条目。 */
export function pruneComposerQuotes(sessionIds: readonly string[] | ((id: string) => boolean)) {
  const isLive = sessionMembership(sessionIds);
  for (const id of [...quotesBySession.keys()]) {
    if (id !== undefined && !isLive(id)) {
      quotesBySession.delete(id);
      notify(id);
    }
  }
}
