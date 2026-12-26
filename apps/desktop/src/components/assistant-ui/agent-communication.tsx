import { useState, type ReactNode } from "react";
import { MessagePrimitive, TextMessagePartProvider, useAuiState } from "@assistant-ui/react";
import type { AgentCommunicationInfo } from "@qone/protocol";
import type { PositionedAgentMessage } from "../../lib/agent-communication";
import { CodexIcon } from "../ui/CodexIcon";
import agentSwitchIcon from "../../assets/codex-icons/arrow-left-arrow-right-light-16.svg";
import recoveryIcon from "../../assets/codex-icons/arrow-rotate-counterclockwise-light-16.svg";
import scheduleIcon from "../../assets/codex-icons/clock-light-16.svg";
import { useStore } from "../../store";
import { useConversationStore } from "../../lib/conversation-context";
import { ToolCall } from "./elements/tool-call";
import { CodexChatBubblesIcon, CodexRobotIcon } from "./execution-icons";
import { openSubagent } from "./subagent-navigation";
import { useLocale } from "../../localization";
import { thinkingLevelOptions } from "../../lib/model-settings";
import { ModelLogo } from "./model-logo";
import { MarkdownText } from "./markdown-text";
import { BackgroundJobRow } from "./background-job-view";
import "./agent-communication.css";

export function useAgentCommunication() {
  return useAuiState(state => state.message.metadata.custom?.qoneAgentCommunication as AgentCommunicationInfo | undefined);
}

/** 子代理或同项目其他会话发来的消息与“创建子代理”同为单行入口：默认折叠，点标题打开来源。自动转给其他会话的回答也用这一行，内容与上方回答相同，默认折叠。 */
function AgentMessageRow({ communication, children }: { communication: AgentCommunicationInfo; children: ReactNode }) {
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const [open, setOpen] = useState(Boolean(communication.peerSessionId));
  const { t } = useLocale();
  const sent = communication.peerSent;
  const peer = sent ? communication.toId : communication.peerSessionId;
  const title = sent ? communication.toTitle : communication.fromTitle;
  const label = t(sent ? "peer.autoSentTo" : peer ? "peer.messageFrom" : "subagent.messageFrom");
  return <ToolCall icon={peer ? CodexChatBubblesIcon : CodexRobotIcon} label={label} activeLabel={label} query={title}
    targetAction={peer || sessionId ? { label: title, ariaLabel: `${label}: ${title}`,
      onClick: () => peer ? useStore.getState().selectSession(peer) : openSubagent(communication.fromId, sessionId!) } : undefined}
    result={<div className="q-agent-communication-content">{children}</div>}
    open={open} onOpenChange={setOpen} running={false} className="min-w-0 max-w-none flex-1" />;
}

/** A child message placed inside the reply's execution where it arrived. */
export function InlineAgentMessage({ message }: { message: PositionedAgentMessage }) {
  return <div data-agent-from={message.communication.fromId} data-agent-to={message.communication.toId}>
    <AgentMessageRow communication={message.communication}>
      <TextMessagePartProvider text={message.content}><MarkdownText /></TextMessagePartProvider>
    </AgentMessageRow>
  </div>;
}

/** 代理与系统消息保留在标准消息树中，但视觉克制且不冒充用户输入。 */
export function AgentCommunication({ communication, inline = false }: { communication: AgentCommunicationInfo; inline?: boolean }) {
  const modelConfigs = useStore((state) => state.modelConfigs);
  const { t } = useLocale();

  if (communication.backgroundJobId) return <MessagePrimitive.Root className="q-message-root mx-auto w-full q-thread-content">
    <BackgroundJobRow jobId={communication.backgroundJobId} showIcon />
  </MessagePrimitive.Root>;

  // 重启恢复等系统级提示以单行静默样式呈现，与上下文压缩提示保持一致。
  if (communication.fromId === "qone") return (
    <MessagePrimitive.Root
      className="q-message-root mx-auto w-full q-thread-content q-agent-communication-system"
      data-agent-from={communication.fromId}
      data-agent-to={communication.toId}
    >
      <CodexIcon src={recoveryIcon} className="q-agent-communication-icon" />
      <div className="q-agent-communication-content"><MessagePrimitive.Parts components={{ Text: MarkdownText }} /></div>
    </MessagePrimitive.Root>
  );

  const scheduled = communication.fromId.startsWith("schedule:");
  // 没有落在某次回复执行过程里的子代理消息（旧记录、主代理空闲时送达）仍是单行。
  if (inline && !scheduled) return (
    <MessagePrimitive.Root
      className="q-message-root mx-auto w-full q-thread-content"
      data-agent-from={communication.fromId}
      data-agent-to={communication.toId}
    >
      <AgentMessageRow communication={communication}><MessagePrimitive.Parts components={{ Text: MarkdownText }} /></AgentMessageRow>
    </MessagePrimitive.Root>
  );

  const iconSrc = scheduled ? scheduleIcon : agentSwitchIcon;
  const modelConfig = communication.model
    ? modelConfigs.find((item) => item.id === communication.model || `${item.provider}/${item.model}` === communication.model)
    : undefined;
  const fallbackModelName = communication.model
    ? communication.model.includes("/") ? communication.model.slice(communication.model.indexOf("/") + 1) : communication.model
    : "";
  const modelName = modelConfig?.model ?? fallbackModelName;
  const displayName = modelConfig?.config.displayName;
  const modelLabel = typeof displayName === "string" && displayName ? displayName : modelName;
  const thinkingKey = communication.thinking && communication.thinking !== "none"
    ? thinkingLevelOptions.find((option) => option.value === communication.thinking)?.labelKey
    : undefined;
  const thinkingLabel = thinkingKey ? t(thinkingKey) : "";

  return (
    <MessagePrimitive.Root
      className="q-message-root mx-auto w-full q-thread-content q-agent-communication"
      data-agent-from={communication.fromId}
      data-agent-to={communication.toId}
    >
      <div className="q-agent-communication-heading">
        <CodexIcon src={iconSrc} className="q-agent-communication-icon" />
        <span className="q-agent-communication-peer">{communication.fromTitle}</span>
        <span className="q-agent-communication-arrow" aria-hidden="true">→</span>
        <span className="q-agent-communication-peer">{communication.toTitle}</span>
        {communication.model && (
          <span className="q-agent-communication-model" title={communication.model}>
            <ModelLogo modelName={modelName} label={modelLabel} size={12} />
            <span className="q-agent-communication-model-name">{modelLabel}</span>
            {thinkingLabel && <span className="q-agent-communication-model-effort">{thinkingLabel}</span>}
          </span>
        )}
      </div>
      <div className="q-agent-communication-content"><MessagePrimitive.Parts components={{ Text: MarkdownText }} /></div>
    </MessagePrimitive.Root>
  );
}
