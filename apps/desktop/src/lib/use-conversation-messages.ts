import { useEffect, useMemo, useRef, useState } from "react";
import type { ChatMessage, ChatRunError, ToolCall } from "../store";
import type { AssistantMessagePart, ModelConfigInfo } from "@qone/protocol";
import { memoizeConvertedMessages, type ConversionMemo } from "./conversation-message-conversion";
import { useLocale } from "../localization";
import { createMessageConverter } from "./runtime-message-converter";
import { insertChatRunErrorMessage } from "./chat-run-error-message";
import { isImageModel } from "./image-model-config";
import { localImagePreview, releaseLocalImagePreview, retainLocalImagePreview } from "./local-image-preview";
import { appendSteeringMessages } from "./use-steering-messages";
import { withoutDuplicateBackgroundNotices } from "./background-job-links";
import { inlineAgentMessageIds, inlineAgentMessages } from "./agent-communication";
import type { subagentImagesByRun } from "./subagent-images";

type ConversationMessages = {
  messages: ChatMessage[]; streaming: string; streamingParts: AssistantMessagePart[];
  running: boolean; activeRunId?: string; currentSessionId?: string;
  selectedModel?: ModelConfigInfo; chatRunError?: ChatRunError; toolCalls: ToolCall[];
  childImagesByRun: ReturnType<typeof subagentImagesByRun>;
};

/** Both placements use the same message conversion and media/error handling. */
export function useConversationMessages({ messages, streaming, streamingParts, running, activeRunId, currentSessionId, selectedModel, chatRunError, toolCalls, childImagesByRun }: ConversationMessages, submittedSteers: ChatMessage[]) {
  const { t } = useLocale();
  const hasStreamingAssistant = running;
  const imageGenerationError = !hasStreamingAssistant && chatRunError && chatRunError.sessionId === currentSessionId && chatRunError.userMessageId && isImageModel(selectedModel)
    ? messages.find((message) => message.id === chatRunError.userMessageId)
    : undefined;
  const answerError = !hasStreamingAssistant && chatRunError?.sessionId === currentSessionId && !imageGenerationError ? chatRunError : undefined;
  const visibleMessages = useMemo(() => {
    const withoutNotices = withoutDuplicateBackgroundNotices(messages, toolCalls);
    // Child messages placed inside a reply's execution are not separate rows.
    const inline = inlineAgentMessageIds(inlineAgentMessages(withoutNotices, hasStreamingAssistant ? activeRunId : undefined, toolCalls));
    return inline.size ? withoutNotices.filter((message) => !inline.has(message.id)) : withoutNotices;
  }, [messages, toolCalls, hasStreamingAssistant, activeRunId]);
  const runtimeMessages = useMemo(() => {
    // An empty current segment is authoritative: undefined would replay legacy tools from this run.
    if (hasStreamingAssistant) return appendSteeringMessages([...visibleMessages, { id: "streaming", role: "assistant", content: streaming, parts: streamingParts, runId: activeRunId, createdAt: messages.at(-1)?.createdAt ?? Date.now() }], submittedSteers);
    if (imageGenerationError) return [...visibleMessages, { id: `image-error:${imageGenerationError.id}`, role: "assistant", content: "", createdAt: Date.now() }];
    if (answerError) return insertChatRunErrorMessage(visibleMessages, answerError, `${t("chat.runFailed")}\n${answerError.detail || t("chat.runFailedDetail")}`);
    return visibleMessages;
  }, [messages, visibleMessages, streaming, streamingParts, activeRunId, hasStreamingAssistant, imageGenerationError, answerError, submittedSteers, t]);
  const [imagePreviews, setImagePreviews] = useState<Record<string, string>>({});
  const imageAttachmentMessages = useMemo(() => appendSteeringMessages(messages, submittedSteers), [messages, submittedSteers]);
  // Paths this mounted conversation currently holds. A run that ends while its
  // request is in flight still applies its result: the request is keyed by path,
  // not by the effect run that started it, so a re-render cannot lose a preview.
  const heldPreviews = useRef(new Set<string>());
  useEffect(() => {
    const paths = new Set<string>();
    for (const message of imageAttachmentMessages) {
      for (const attachment of message.attachments ?? []) {
        if (attachment.type === "image" && attachment.localPath) paths.add(attachment.localPath);
      }
    }
    const held = heldPreviews.current;
    for (const path of paths) if (!held.has(path)) { held.add(path); retainLocalImagePreview(path); }
    const dropped = [...held].filter((path) => !paths.has(path));
    for (const path of dropped) { held.delete(path); releaseLocalImagePreview(path); }
    if (dropped.length > 0) {
      setImagePreviews((current) => {
        if (!dropped.some((path) => path in current)) return current;
        const next = { ...current };
        for (const path of dropped) delete next[path];
        return next;
      });
    }
    if (paths.size === 0) return;
    let cancelled = false;
    void Promise.all([...paths].map(async (path) => {
      try { return [path, await localImagePreview(path)] as const; }
      catch { return undefined; }
    })).then((entries) => {
      if (cancelled) return;
      setImagePreviews((current) => {
        const next = { ...current };
        let changed = false;
        for (const entry of entries) if (entry && next[entry[0]] !== entry[1]) {
          next[entry[0]] = entry[1];
          changed = true;
        }
        return changed ? next : current;
      });
    });
    return () => { cancelled = true; };
  }, [imageAttachmentMessages]);
  // The conversation unmounts: hand every path back so the cache tracks owners.
  useEffect(() => () => {
    for (const path of heldPreviews.current) releaseLocalImagePreview(path);
    heldPreviews.current.clear();
  }, []);
  const imageWindows = useMemo(() => {
    const windows = new Map<string, { after?: number; through?: number }>();
    const lastAssistantByRun = new Map<string, number>();
    for (const message of messages) {
      if (message.role !== "assistant" || !message.runId) continue;
      windows.set(message.id, {
        after: lastAssistantByRun.get(message.runId),
        through: message.createdAt,
      });
      if (message.createdAt !== undefined) lastAssistantByRun.set(message.runId, message.createdAt);
    }
    if (running && activeRunId) windows.set("streaming", { after: lastAssistantByRun.get(activeRunId) });
    return windows;
  }, [messages, running, activeRunId]);
  const toolCallsByRun = useMemo(() => {
    const grouped = new Map<string, ToolCall[]>();
    for (const call of toolCalls) {
      const current = grouped.get(call.runId) ?? [];
      current.push(call);
      grouped.set(call.runId, current);
    }
    return grouped;
  }, [toolCalls]);

  const goalKickoffIds = useMemo(() => {
    const seen = new Set<string>();
    const ids = new Set<string>();
    for (const message of messages) {
      if (message.role !== "user" || message.communication || !message.goalId || seen.has(message.goalId)) continue;
      seen.add(message.goalId);
      ids.add(message.id);
    }
    return ids;
  }, [messages]);

  const convertMessage = useMemo(createMessageConverter, []);
  const convertedCache = useRef<ConversionMemo | undefined>(undefined);
  const convertedMessages = useMemo(() => {
    const context = {
      imagePreviews, toolCallsByRun, imageWindows, childImagesByRun, goalKickoffIds, running,
      imageModel: isImageModel(selectedModel), imageGenerationError, chatRunErrorDetail: chatRunError?.detail,
    };
    return memoizeConvertedMessages(runtimeMessages, context, [
      imagePreviews, toolCallsByRun, imageWindows, childImagesByRun, goalKickoffIds, running,
      context.imageModel, imageGenerationError, context.chatRunErrorDetail,
    ], convertMessage, convertedCache);
  }, [runtimeMessages, convertMessage, imagePreviews, toolCallsByRun, imageWindows, childImagesByRun, goalKickoffIds, running, selectedModel, imageGenerationError, chatRunError?.detail]);

  return convertedMessages;
}
