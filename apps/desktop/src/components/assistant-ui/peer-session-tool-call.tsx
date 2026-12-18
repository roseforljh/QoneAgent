import { useState } from "react";
import { TextMessagePartProvider, type PartState } from "@assistant-ui/react";
import { useConversationStore } from "../../lib/conversation-context";
import { sessionById, toolCallById } from "../../lib/store-indexes";
import { useLocale } from "../../localization";
import { useStore } from "../../store";
import { ToolCall } from "./elements/tool-call";
import { CodexChatBubblesIcon } from "./execution-icons";
import { MarkdownText } from "./markdown-text";
import { toolActivity } from "./tool-call-display";

const PEER_SESSION_TOOLS = new Set(["project_sessions", "message_session"]);

export function isPeerSessionTool(toolName: string): boolean {
  return PEER_SESSION_TOOLS.has(toolName);
}

function details(result: unknown): Record<string, unknown> | undefined {
  const value = result && typeof result === "object" ? (result as { details?: unknown }).details : undefined;
  return value && typeof value === "object" ? value as Record<string, unknown> : undefined;
}

/** A message to, or a look at, another conversation of the project; its title opens that conversation. */
export function PeerSessionToolCall({ part, prepared = false, showIcon = false, messageRunning, shimmer = false }: {
  part: Extract<PartState, { type: "tool-call" }>;
  prepared?: boolean;
  showIcon?: boolean;
  messageRunning: boolean;
  shimmer?: boolean;
}) {
  const { t } = useLocale();
  const call = useConversationStore((state) => toolCallById(state.toolCalls, part.toolCallId));
  const args = (call?.args ?? part.args) as { sessionId?: string; message?: string } | undefined;
  const targetId = typeof args?.sessionId === "string" ? args.sessionId : undefined;
  const listedTitle = useStore((state) => sessionById(state.sessions, targetId)?.title);
  const resultTitle = details(call?.result ?? part.result)?.title;
  const title = listedTitle ?? (typeof resultTitle === "string" ? resultTitle : undefined);
  const message = part.toolName === "message_session" && typeof args?.message === "string" ? args.message : undefined;
  const [open, setOpen] = useState(true);
  const status = toolActivity(part, call, prepared, messageRunning);
  const failed = status === "failed";
  const sending = part.toolName === "message_session";
  const label = sending ? t(failed ? "peer.messageFailed" : "peer.messageTo") : t(targetId ? "peer.read" : "peer.listed");
  const activeLabel = sending ? t("peer.messaging") : t(targetId ? "peer.reading" : "peer.listing");
  return <ToolCall icon={showIcon ? CodexChatBubblesIcon : undefined} label={label} activeLabel={activeLabel} query=""
    targetAction={targetId && title ? { label: title, ariaLabel: t("peer.open", { title }), onClick: () => useStore.getState().selectSession(targetId) } : undefined}
    result={message ? <div className="q-agent-communication-content"><TextMessagePartProvider text={message}><MarkdownText /></TextMessagePartProvider></div> : null}
    canExpand={Boolean(message)} open={open} onOpenChange={setOpen}
    running={status === "running" || status === "generating"} shimmer={shimmer} pending={status === "queued" || status === "generating"}
    waiting={status === "waiting"} failed={failed} className="min-w-0 max-w-none flex-1" />;
}
