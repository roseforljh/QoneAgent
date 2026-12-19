import { unstable_defaultDirectiveFormatter } from "@assistant-ui/core";
import { composerRuntimePrompt } from "@qone/protocol";
import type { AppendMessage, QuoteInfo } from "@assistant-ui/react";
import { expandComposerCommand } from "./composer-command";
import { messageQuote, withMessageQuote } from "./message-quote";

export function extractComposerPrompt(message: AppendMessage, options?: { goalMode?: boolean; quote?: QuoteInfo }): { text: string; goal: boolean; quote?: ReturnType<typeof messageQuote> } {
  const raw = message.content.filter((part): part is { type: "text"; text: string } => part.type === "text").map((part) => part.text).join("").trim();
  const directive = /^:qone-tool\[[^\]\n]*\]\{name=qone-goal\}\s*/giu;
  const legacy = /^\s*@goal\b\s*/iu;
  const goal = Boolean(options?.goalMode) || composerRuntimePrompt(raw).goal || legacy.test(raw);
  const text = expandComposerCommand(raw.replace(directive, "").replace(legacy, "").trim());
  const quote = messageQuote(message) ?? options?.quote;
  return { text: withMessageQuote(text, quote), goal, quote };
}

/** 将底部目标模式冻结到排队消息文本前缀，复用现有队列持久化与展示链路。 */
export function withGoalDirective(message: AppendMessage, label: string): AppendMessage {
  const raw = message.content.filter((part): part is { type: "text"; text: string } => part.type === "text").map((part) => part.text).join("");
  if (!raw.trim() || composerRuntimePrompt(raw).goal) return message;
  const prefix = `${unstable_defaultDirectiveFormatter.serialize({ id: "qone-goal", type: "qone-tool", label })} `;
  let prepended = false;
  const content = message.content.map((part) => {
    if (!prepended && part.type === "text") {
      prepended = true;
      return { ...part, text: `${prefix}${part.text}` };
    }
    return part;
  });
  return { ...message, content: content as AppendMessage["content"] };
}
