import type { MouseEvent } from "react";
import { useEffect } from "react";
import { ActionBarPrimitive, useAui, useAuiState } from "@assistant-ui/react";
import { outputSpeed } from "@qone/protocol";
import { useConversationStore } from "../../lib/conversation-context";
import { sendStatsCommand, useExecutionStatsStore } from "../../lib/execution-stats-state";
import { getDraftComposer } from "../../lib/composer-draft-runtime";
import { returnUserMessageToComposer } from "../../lib/user-message-edit";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { CodexIcon } from "../ui/CodexIcon";
import { TooltipIconButton } from "./tooltip-icon-button";
import copyIcon from "../../assets/codex-icons/square-on-square-light-16.svg";
import copiedIcon from "../../assets/codex-icons/checkmark-md-light-16.svg";
import retryIcon from "../../assets/codex-icons/arrow-rotate-counterclockwise-light-16.svg";
import editIcon from "../../assets/codex-icons/pencil-light-16.svg";
import "./message-actions.css";

function MessageCopyAction() {
  const { t } = useLocale();
  const copied = useAuiState((state) => state.message.isCopied);
  return (
    <ActionBarPrimitive.Copy asChild copiedDuration={1500} disabled={copied}>
      <TooltipIconButton
        tooltip={t(copied ? "chat.messageCopied" : "chat.copyMessage")}
        side="top"
        className="q-message-action-button"
      >
        <CodexIcon src={copied ? copiedIcon : copyIcon} className="q-message-action-icon" />
      </TooltipIconButton>
    </ActionBarPrimitive.Copy>
  );
}

export function UserMessageActions() {
  const aui = useAui();
  const { t } = useLocale();
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const compacting = useConversationStore((state) => Boolean(state.currentSessionId && state.compactionStatuses[state.currentSessionId]));
  const messageId = useAuiState((state) => state.message.id);
  // An agent-to-agent message is stored as a user turn but is not the person's
  // prompt: it must not receive edit/retry, and it must not shadow the real
  // last user turn that those actions target.
  const agentCommunication = useAuiState((state) => Boolean(state.message.metadata?.custom?.qoneAgentCommunication));
  const isLastUserMessage = useAuiState((state) => {
    for (let index = state.thread.messages.length - 1; index >= 0; index--) {
      const message = state.thread.messages[index]!;
      if (message.role !== "user" || message.metadata?.custom?.qoneAgentCommunication) continue;
      return message.id === messageId;
    }
    return false;
  });
  const running = useAuiState((state) => state.thread.isRunning);
  const editCapability = useAuiState((state) => state.thread.capabilities.edit);
  const hasText = useAuiState((state) => state.message.parts.some(
    (part) => part.type === "text" && part.text.trim().length > 0,
  ));
  const hasAttachments = useAuiState((state) => state.message.parts.some(
    (part) => part.type === "file" || part.type === "image",
  ));
  const canEdit = !running && !compacting && isLastUserMessage && editCapability && (hasText || hasAttachments);
  if ((!hasText && !canEdit) || agentCommunication) return null;

  const handleEdit = (event: MouseEvent<HTMLButtonElement>) => {
    if (!sessionId) return;
    const thread = aui.thread().__internal_getRuntime?.();
    if (!thread) return;
    const threadEl = event.currentTarget.closest<HTMLElement>(".aui-thread-root");
    void returnUserMessageToComposer({
      sessionId,
      messageId,
      composer: getDraftComposer({ thread }),
      isActive: () => useStore.getState().currentSessionId === sessionId || Boolean(useStore.getState().sideChats[sessionId]),
      focusComposer: () => {
        const input = threadEl?.querySelector<HTMLElement>(".aui-lexical-input");
        if (input?.isConnected) {
          input.focus({ preventScroll: true });
          return;
        }
        requestAnimationFrame(() => {
          if (!threadEl?.isConnected) return;
          threadEl.querySelector<HTMLElement>(".aui-lexical-input")?.focus({ preventScroll: true });
        });
      },
      goalLabel: t("composer.toolGoal"),
    });
  };

  return (
    <ActionBarPrimitive.Root autohide="never" className="q-message-actions q-user-message-actions">
      {hasText && <MessageCopyAction />}
      {canEdit && (
        <TooltipIconButton
          tooltip={t("chat.editMessage")}
          side="top"
          className="q-message-action-button"
          onClick={handleEdit}
        >
          <CodexIcon src={editIcon} className="q-message-action-icon" />
        </TooltipIconButton>
      )}
    </ActionBarPrimitive.Root>
  );
}

export function AssistantMessageActions() {
  const { t } = useLocale();
  // Earlier answers keep copy while another turn runs; retry needs an idle thread.
  const running = useAuiState((state) => state.thread.isRunning);
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const isLastAnswer = useAuiState((state) => {
    for (let index = state.thread.messages.length - 1; index >= 0; index--) {
      const message = state.thread.messages[index]!;
      if (message.role === "assistant") return message.id === state.message.id;
    }
    return false;
  });
  return (
    <ActionBarPrimitive.Root autohide="never" className="q-message-actions">
      <MessageCopyAction />
      {!running && <ActionBarPrimitive.Reload asChild>
        <TooltipIconButton tooltip={t("chat.retryMessage")} side="top" className="q-message-action-button">
          <CodexIcon src={retryIcon} className="q-message-action-icon" />
        </TooltipIconButton>
      </ActionBarPrimitive.Reload>}
      {!running && isLastAnswer && sessionId && <SessionSpeed sessionId={sessionId} />}
    </ActionBarPrimitive.Root>
  );
}

/** Average output speed of this conversation's timed requests, measured by the runtime per provider stream. */
function SessionSpeed({ sessionId }: { sessionId: string }) {
  const { t, locale } = useLocale();
  const send = useStore((state) => state.send);
  const connected = useStore((state) => state.connected);
  const revision = useExecutionStatsStore((state) => state.revision);
  const speed = useExecutionStatsStore((state) => state.sessionSpeeds[sessionId]);
  useEffect(() => {
    if (!connected) return;
    // Re-read when usage was recorded; a burst of requests costs one read.
    const timer = setTimeout(() => void sendStatsCommand({ type: "stats.session.get", sessionId }, send, true), revision ? 300 : 0);
    return () => clearTimeout(timer);
  }, [connected, sessionId, revision, send]);
  const value = speed ? outputSpeed(speed.outputTokens, speed.durationMs) : undefined;
  if (value === undefined) return null;
  return (
    <span className="q-message-speed" title={t("chat.sessionSpeedHint")}>
      {t("chat.sessionSpeed", { value: value.toLocaleString(locale, { maximumFractionDigits: 1 }) })}
    </span>
  );
}
