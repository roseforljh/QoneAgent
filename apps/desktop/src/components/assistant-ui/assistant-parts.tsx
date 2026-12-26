import { useConversationStore, useConversationStoreApi } from "../../lib/conversation-context";
import { Fragment, useMemo, type FC } from "react";
import { MessagePrimitive, useAuiState, type PartState } from "@assistant-ui/react";
import { MarkdownText } from "./markdown-text";
import { GenerativeUIPresentation, SessionTimeline, visibleTimelineToolParts } from "./session-timeline";
import { assistantPartRanges, assistantRangeSections, executionDisplayBlocks, hasVisibleAnswer, type AssistantPartRange } from "./assistant-part-ranges";
import { AssistantExecution } from "./assistant-execution";
import { executionStatusAtStart } from "./execution-disclosure-state";
import { RunFileChangesAttachment } from "./run-file-changes-attachment";
import { Image } from "./elements/image";
import { ImageGallery } from "./elements/image-gallery";
import { ImageGeneration } from "./elements/image-generation";
import { SubagentMedia } from "./subagent-view";
import { Reasoning } from "./reasoning";
import { ContextCompactionMarker } from "./context-compaction-marker";
import { compactionDisplayIndex, positionedAssistantRanges, type PositionedMarker } from "./compaction-ranges";
import { InlineAgentMessage } from "./agent-communication";
import { executionActivityItems } from "./execution-activity-items";
import { createPartToolsSelector, messageById, runById } from "../../lib/store-indexes";
import { assistantWaitingPhase } from "./assistant-waiting-phase";
import { AssistantWaiting } from "./assistant-waiting";
import { useLocale } from "../../localization";
import type { ExecutionPhase } from "../../store";
import type { RunInfo, SubagentRunInfo } from "@qone/protocol";

const EMPTY_SUBAGENTS: readonly SubagentRunInfo[] = [];
const EMPTY_MESSAGES: readonly { runId?: string; parts?: readonly { type: string; toolCallId?: string; toolName?: string }[] }[] = [];
const REASONING_PART_COMPONENTS = { Reasoning };
const TEXT_PART_COMPONENTS = { Text: MarkdownText };
const IMAGE_PART_COMPONENTS = { Image };

function regenerateCurrentTurn(messageId: string, owner: ReturnType<typeof useConversationStoreApi>): void {
  const state = owner.getState();
  const messages = state.messages;
  const end = messageId === "streaming" ? messages.length : messages.findIndex((message) => message.id === messageId);
  // An agent-to-agent row is a user turn by role only; regenerating from it
  // would resend another agent's text as the person's prompt.
  for (let index = (end < 0 ? messages.length : end) - 1; index >= 0; index--) {
    const source = messages[index]!;
    if (source.role !== "user" || source.communication) continue;
    state.runAgent(source.content, source.id, source.attachments, undefined, Boolean(source.goalId), undefined, source.quote);
    return;
  }
}

type VisibleImagePart = Extract<PartState, { type: "image" }>;

const AssistantImageGallery: FC<{ parts: VisibleImagePart[] }> = ({ parts }) => {
  return <ImageGallery
    images={parts.map((part, index) => ({ id: `${index}-${part.image.slice(-24)}`, src: part.image, alt: part.filename || `Generated image ${index + 1}`, filename: part.filename }))}
  />;
};

function imageGenerationField(custom: unknown, key: "prompt" | "error"): string | undefined {
  if (!custom || typeof custom !== "object") return undefined;
  const value = (custom as Record<string, unknown>).qoneImageGeneration;
  if (!value || typeof value !== "object") return undefined;
  const field = (value as Record<string, unknown>)[key];
  return typeof field === "string" ? field : undefined;
}

const PendingImageGeneration: FC = () => {
  const owner = useConversationStoreApi();
  // Select primitives: a fresh object per snapshot makes useSyncExternalStore re-render forever.
  const prompt = useAuiState((state) => imageGenerationField(state.message.metadata?.custom, "prompt"));
  const error = useAuiState((state) => imageGenerationField(state.message.metadata?.custom, "error"));
  const messageId = useAuiState((state) => state.message.id);
  if (prompt === undefined) return null;
  return <ImageGeneration prompt={prompt} error={error} generating={!error} onRegenerate={() => regenerateCurrentTurn(messageId, owner)} />;
};

export const AssistantParts: FC<{ compactions?: readonly PositionedMarker[] }> = ({ compactions }) => {
  const { t } = useLocale();
  const parts = useAuiState((state) => state.message.parts);
  const hasImage = parts.some((part) => part.type === "image");
  const ranges = useMemo(() => assistantPartRanges(parts), [parts]);
  const messageId = useAuiState((state) => state.message.id);
  const messageRunning = useAuiState((state) => state.message.status?.type === "running");
  const runId = useConversationStore((state) => messageId === "streaming" ? state.activeRunId : messageById(state.messages, messageId)?.runId);
  const subagentRun = useAuiState((state) => state.message.metadata.custom?.qoneSubagentRun as RunInfo | undefined);
  const runStatus = useConversationStore((state) => subagentRun?.status ?? runById(state.runs, runId)?.status);
  const compacting = useConversationStore((state) => Boolean(runId && state.currentSessionId && state.autoCompactionStatuses[state.currentSessionId]?.runId === runId));
  const positionedRanges = useMemo(() => compactions?.length
    ? positionedAssistantRanges(ranges, compactions.map((marker) => ({ ...marker, partIndex: compactionDisplayIndex(parts, marker.partIndex) })))
    : ranges, [ranges, parts, compactions]);
  const sections = useMemo(() => assistantRangeSections(positionedRanges), [positionedRanges]);
  const displayBlocks = useMemo(() => executionDisplayBlocks(sections.process), [sections.process]);
  // Messages between conversations and media can come first; the elapsed status still needs a block to sit on.
  const firstActivityBlockIndex = displayBlocks.findIndex((block) => block.kind === "activity");
  const lastActivityBlockIndex = displayBlocks.reduce((last, block, index) => block.kind === "activity" ? index : last, -1);
  const finalAnswerStarted = hasVisibleAnswer(parts, sections.answer);
  const firstActivityRange = sections.activity[0];
  const disclosureStartIndex = firstActivityRange && ("index" in firstActivityRange ? firstActivityRange.index : firstActivityRange.startIndex);
  const statusAtStart = executionStatusAtStart(finalAnswerStarted, runStatus, messageRunning);
  // Grouping and waiting don't depend on streamed tool output. Each timeline subscribes to its own results.
  const selectTools = useMemo(() => createPartToolsSelector((a, b) =>
    a.toolCallId === b.toolCallId && a.status === b.status && a.args === b.args), []);
  const toolCalls = useConversationStore((state) => selectTools(state.toolCalls, parts));
  const toolCallsById = useMemo(() => new Map(toolCalls.map((call) => [call.toolCallId, call])), [toolCalls]);
  const activityItems = useMemo(() => {
    return displayBlocks.map((block) => executionActivityItems(block.ranges, parts, toolCallsById));
  }, [displayBlocks, parts, toolCallsById]);
  const request = useConversationStore((state) => messageRunning && state.modelRequest?.runId === runId ? state.modelRequest : undefined);
  const executionPhase = useConversationStore((state) => state.executionPhase?.runId === runId ? state.executionPhase?.phase : undefined);
  // 仅在流式运行期间订阅子代理与消息列表，避免已完成的历史消息产生多余重渲染。
  const sessionId = useConversationStore((state) => messageRunning ? state.currentSessionId : undefined);
  const subagents = useConversationStore((state) => messageRunning ? state.subagents : EMPTY_SUBAGENTS);
  const conversationMessages = useConversationStore((state) => messageRunning ? state.messages : EMPTY_MESSAGES);
  const imageGeneration = useAuiState((state) => Boolean(state.message.metadata?.custom?.qoneImageGeneration));
  // Earlier commentary/reasoning must not hide the gap after a completed tool.
  let latestVisiblePart: PartState | undefined;
  for (const part of parts) {
    if ((part.type !== "text" && part.type !== "reasoning") || part.text.trim()) latestVisiblePart = part;
  }
  const normalPhase = imageGeneration ? undefined : assistantWaitingPhase({
    messageRunning,
    compacting,
    hasCurrentText: finalAnswerStarted || latestVisiblePart?.type === "text" || latestVisiblePart?.type === "image"
      || latestVisiblePart?.type === "tool-call" && latestVisiblePart.toolName === "present" && !latestVisiblePart.isError,
    hasReasoning: latestVisiblePart?.type === "reasoning" && latestVisiblePart.status.type === "running",
    parts, toolCallsById, requestStartedAt: request?.startedAt,
    visibleTools: messageRunning ? visibleTimelineToolParts(parts, 0, parts.length, toolCallsById, subagents, conversationMessages, sessionId, runId) : [],
  });
  const responseDetail = request?.errorStatus === 429 ? t("chat.modelRateLimited")
    : request?.errorStatus ? t("chat.modelResponseError", { status: request.errorStatus }) : undefined;
  const requestDetail = request?.retry
    ? [responseDetail, t("chat.modelRetry", request.retry)].filter(Boolean).join(" · ") : responseDetail;
  const executionDetail = requestDetail ?? (executionPhase ? ({
    preparing: t("chat.executionPreparing"),
    downloading: t("chat.executionDownloading"),
    "media-attachment": t("chat.executionMediaAttachment"),
    "provider-processing": t("chat.executionProviderProcessing"),
    "model-generation": t("chat.executionModelGeneration"),
    "external-tool": t("chat.executionExternalTool"),
  } satisfies Record<ExecutionPhase, string>)[executionPhase] : undefined);
  // 若末尾已有可见工具行/工具组，直接把等待光波复用在上面那一行，不再在下方重复渲染等待行。
  let awaitingActivityTarget: { blockIndex: number; itemIndex: number } | undefined;
  const showRetry = messageRunning && !imageGeneration && !compacting && Boolean(requestDetail);
  const waitingPhase = showRetry ? "waiting" : normalPhase;
  if (normalPhase && !showRetry && displayBlocks.length > 0) {
    const lastBlockIndex = displayBlocks.length - 1;
    const lastBlock = displayBlocks[lastBlockIndex];
    if (lastBlock?.kind === "activity") {
      const items = activityItems[lastBlockIndex] ?? [];
      for (let itemIndex = items.length - 1; itemIndex >= 0; itemIndex--) {
        const item = items[itemIndex]!;
        if (item.kind === "part" && item.range.type === "reasoning") {
          const part = parts[item.range.index];
          if (part?.type === "reasoning" && !part.text.trim()) continue;
          break;
        }
        if (item.kind === "tools") {
          if (item.title || visibleTimelineToolParts(parts, item.startIndex, item.endIndex, toolCallsById, subagents, conversationMessages, sessionId, runId).length > 0) {
            awaitingActivityTarget = { blockIndex: lastBlockIndex, itemIndex };
          }
        } else if (item.range.type === "tools") {
          if (visibleTimelineToolParts(parts, item.range.startIndex, item.range.endIndex, toolCallsById, subagents, conversationMessages, sessionId, runId).length > 0) {
            awaitingActivityTarget = { blockIndex: lastBlockIndex, itemIndex };
          }
        }
        break;
      }
    }
  }
  const awaitingLabel = executionPhase === "provider-processing" ? executionDetail : undefined;

  const renderRange = (range: AssistantPartRange, awaitingNext = false) => {
    if (range.type === "reasoning") return <MessagePrimitive.PartByIndex key={`reasoning-${range.index}`} index={range.index} components={REASONING_PART_COMPONENTS} />;
    if (range.type === "text") return (
      <div className="q-assistant-text text-foreground" data-aui-quote-selectable="true" key={`text-${range.index}`}>
        <MessagePrimitive.PartByIndex index={range.index} components={TEXT_PART_COMPONENTS} />
      </div>
    );
    if (range.type === "image") return <MessagePrimitive.PartByIndex key={`image-${range.index}`} index={range.index} components={IMAGE_PART_COMPONENTS} />;
    if (range.type === "compaction") return <ContextCompactionMarker key={range.marker.id} {...range.marker} />;
    if (range.type === "agent-message") return <div className="py-1.5" key={range.message.id}><InlineAgentMessage message={range.message} /></div>;
    if (range.type === "sent-message") return <div className="py-1.5" key={`sent-${range.index}`}><SessionTimeline startIndex={range.index} endIndex={range.index + 1} /></div>;
    if (range.type === "images") {
      const imageParts = parts.slice(range.startIndex, range.endIndex).filter((part): part is VisibleImagePart => part.type === "image");
      return <AssistantImageGallery key={`images-${range.startIndex}`} parts={imageParts} />;
    }
    if (range.type === "presentation") return <GenerativeUIPresentation key={`present-${range.index}`} index={range.index} />;
    if (range.type !== "tools") return null;
    return <SessionTimeline key={`tools-${range.startIndex}`} startIndex={range.startIndex} endIndex={range.endIndex} awaitingNext={awaitingNext} awaitingLabel={awaitingNext ? awaitingLabel : undefined} />;
  };

  return <>
    {!hasImage && <PendingImageGeneration />}
    {sections.leading.map((range) => renderRange(range))}
    {displayBlocks.map((block, index) => block.kind === "persistent"
      ? <Fragment key={`persistent-${index}`}>{block.ranges.map((range) => renderRange(range))}</Fragment>
      : <AssistantExecution key={`activity-${index}`} subagentRun={subagentRun} ranges={block.ranges} statusRanges={sections.activity} finalAnswerStarted={finalAnswerStarted} disclosureStartIndex={disclosureStartIndex} showStatus={index === (statusAtStart ? firstActivityBlockIndex : lastActivityBlockIndex)} statusAtStart={statusAtStart}>
          {activityItems[index]?.map((item, itemIndex) => {
            const isAwaiting = awaitingActivityTarget?.blockIndex === index && awaitingActivityTarget.itemIndex === itemIndex;
            return item.kind === "part" ? renderRange(item.range, isAwaiting)
              : <SessionTimeline key={`activity-${item.startIndex}`} startIndex={item.startIndex} endIndex={item.endIndex} activityRanges={item.ranges} title={item.title} awaitingNext={isAwaiting} awaitingLabel={isAwaiting ? awaitingLabel : undefined} />;
          })}
        </AssistantExecution>)}
    {sections.answer.map((range) => renderRange(range))}
    {waitingPhase && !awaitingActivityTarget && <AssistantWaiting phase={waitingPhase} detail={executionDetail} />}
    <SubagentMedia />
    <RunFileChangesAttachment messageId={messageId} runId={runId} />
  </>;
};
