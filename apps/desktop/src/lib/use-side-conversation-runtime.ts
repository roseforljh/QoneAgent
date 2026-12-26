import { useConversationStore } from "./conversation-context";
import { lastUserTurn } from "./agent-communication";
import { useShallow } from "zustand/react/shallow";
import { EMPTY_TOOL_CALLS, needsToolCallsForMessages, useConversationMessages } from "./use-conversation-messages";
import { createSubagentImagesSelector } from "./subagent-images";
import { addComposerHistory } from "./composer-history";
import { useEffect, useMemo } from "react";
import { useExternalStoreRuntime, type AppendMessage } from "@assistant-ui/react";
import { sameUserInput } from "@qone/protocol";
import { useStore } from "../store";
import { workspaceById } from "./store-indexes";
import { sessionStore } from "./session-execution-state";
import { createQoneMessageQueue, getQoneMessageQueue, messageServerIds } from "./qone-message-queue";
import { bindSessionQueue, hydrateSessionQueue } from "./session-queue-lifecycle";
import { convertedMessage } from "./runtime-message-converter";
import { QoneAttachmentAdapter } from "./file-attachment-adapter";
import { extractComposerPrompt, withGoalDirective } from "./composer-prompt";
import { clearComposerGoalMode, consumeComposerGoalMode, getComposerGoalMode, setComposerGoalMode } from "./composer-goal-mode";
import { clearComposerQuotes, consumeComposerQuotes, getComposerQuotes, mergeComposerQuotes, setComposerQuotes } from "./composer-quotes";
import { translateCurrent as t } from "../localization";
import { serializeMessageAttachments } from "./message-attachments";
import { localizeError } from "./error-localization";
import { bindComposerDrafts, composerDrafts } from "./composer-drafts";
import { queueMessageComposerDraft } from "./queue-composer-edit";
import { useSteeringMessages } from "./use-steering-messages";
import { useMessageQueueAdapter } from "./use-message-queue-adapter";
import { loadSideConversation } from "./side-conversation";

const attachmentAdapter = new QoneAttachmentAdapter();

export function useSideConversationRuntime(sessionId: string) {
  const state = useConversationStore(useShallow((state) => ({
    queueLoadedSessionId: state.queueLoadedSessionId,
    queueItems: state.queueItems,
    editingQueueItem: state.editingQueueItem,
    activeRunId: state.activeRunId,
    messages: state.messages,
    streaming: state.streaming,
    streamingParts: state.streamingParts,
    running: state.running,
    selectedModel: state.modelConfigs.find((model) => model.id === state.selectedModelId),
    chatRunError: state.chatRunError,
    // 仅存在需要回退的旧消息时订阅 toolCalls，避免流式 tool.updated 反复重建侧边对话 runtime。
    toolCalls: needsToolCallsForMessages(state.messages) ? state.toolCalls : EMPTY_TOOL_CALLS,
  })));
  const connected = useStore((global) => global.connected);
  const workspaceReady = useStore((global) => {
    const workspaceId = global.sideChats[sessionId]?.workspaceId;
    return Boolean(workspaceId && workspaceById(global.workspaces, workspaceId));
  });
  const ready = connected && workspaceReady && state.queueLoadedSessionId === sessionId;
  // 重启恢复或后台缓存淘汰后，侧边聊天挂载时按需拉取快照，避免长期停留在禁用空态。
  useEffect(() => {
    if (connected && state.queueLoadedSessionId !== sessionId) loadSideConversation(sessionId);
  }, [sessionId, connected, state.queueLoadedSessionId]);
  const owner = useMemo(() => sessionStore(useStore, sessionId), [sessionId]);
  const submit = (message: AppendMessage, queueItemId: string | undefined, attachments: Awaited<ReturnType<typeof serializeMessageAttachments>>, fromComposer = false, declineSecretId?: string) => {
    const goalMode = fromComposer ? getComposerGoalMode(sessionId) : false;
    const composerQuote = fromComposer ? mergeComposerQuotes(getComposerQuotes(sessionId)) : undefined;
    const prompt = extractComposerPrompt(message, { goalMode, quote: composerQuote });
    if (prompt.goal && !prompt.text.trim()) return false;
    const sent = useStore.getState().runAgent(prompt.text, undefined, attachments, queueItemId, prompt.goal, sessionId, prompt.quote, undefined, messageServerIds(message), declineSecretId);
    if (sent && fromComposer) {
      clearComposerGoalMode(sessionId);
      clearComposerQuotes(sessionId);
    }
    if (sent && prompt.text.trim()) addComposerHistory(sessionId, prompt.text);
    return sent;
  };
  const queue = useMemo(() => ready ? getQoneMessageQueue(sessionId) ?? createQoneMessageQueue({
    sessionId,
    getServerIds: () => useStore.getState().runOptionsBySession[sessionId]?.serverIds ?? [],
    consumeGoal: () => consumeComposerGoalMode(sessionId) ? t("composer.toolGoal") : undefined,
    consumeQuote: () => mergeComposerQuotes(consumeComposerQuotes(sessionId)),
    isRunning: () => owner.getState().running || Boolean(useStore.getState().compactionStatuses[sessionId]),
    getActiveRunId: () => owner.getState().activeRunId,
    isDuplicate: (message, attachments) => {
      const state = owner.getState();
      const previous = lastUserTurn(state.messages);
      return state.running && Boolean(previous && sameUserInput(previous, { content: extractComposerPrompt(message).text, attachments }));
    },
    editPending: (message) => {
      const editing = owner.getState().editingQueueItem;
      const activeQueue = getQoneMessageQueue(sessionId);
      const localId = editing && activeQueue?.getLocalId(editing.id);
      if (!editing || !activeQueue || !localId) return false;
      void activeQueue.edit(localId, message).then((saved) => {
        if (saved) owner.setState({ editingQueueItem: undefined });
      }).catch((error) => {
        if (!composerDrafts.get(sessionId)) {
          const restored = queueMessageComposerDraft(message);
          composerDrafts.set(sessionId, restored.draft);
          if (restored.goal) setComposerGoalMode(sessionId, true);
          if (restored.quote) setComposerQuotes(sessionId, [restored.quote]);
        }
        useStore.setState({ lastError: localizeError(error) });
      });
      return true;
    },
    send: (message, id, attachments, declineSecretId) => submit(message, id, attachments, false, declineSecretId),
    steer: (message, queueItemId, attachments, runId, declineSecretId) => {
      if (!runId || !owner.getState().running || owner.getState().activeRunId !== runId) return Promise.resolve(false);
      const prompt = extractComposerPrompt(message);
      if (prompt.text.trim()) addComposerHistory(sessionId, prompt.text);
      return useStore.getState().steerAgent({ sessionId, runId, queueItemId, declineSecretId, message: prompt.text, attachments, quote: prompt.quote });
    },
    sync: (items) => { void useStore.getState().send({ type: "queue.sync", requestId: crypto.randomUUID(), sessionId, items }); },
    onError: (message) => useStore.setState({ lastError: message }),
  }) : null, [sessionId, ready, owner]);
  useEffect(() => {
    if (queue && state.queueLoadedSessionId === sessionId) hydrateSessionQueue(queue, state.queueItems, state.editingQueueItem?.id);
  }, [queue, sessionId, state.queueLoadedSessionId, state.queueItems, state.editingQueueItem?.id]);
  useEffect(() => { if (queue) bindSessionQueue(sessionId, queue); }, [queue, sessionId]);
  const queueAdapter = useMessageQueueAdapter(queue);
  const steers = useSteeringMessages(queue, queueAdapter, state.queueItems, state.activeRunId);
  const selectChildImages = useMemo(createSubagentImagesSelector, []);
  const childImagesByRun = useConversationStore(selectChildImages);
  const messages = useConversationMessages({
    messages: state.messages,
    streaming: state.streaming,
    streamingParts: state.streamingParts,
    running: state.running,
    activeRunId: state.activeRunId,
    currentSessionId: sessionId,
    chatRunError: state.chatRunError,
    toolCalls: state.toolCalls,
    childImagesByRun,
    selectedModel: state.selectedModel,
  }, steers);
  const runtime = useExternalStoreRuntime({
    messages, isRunning: state.running, isDisabled: !ready, convertMessage: convertedMessage,
    onNew: async (message) => {
      const localId = state.editingQueueItem && queue?.getLocalId(state.editingQueueItem.id);
      if (localId && queue) {
        const goalMode = getComposerGoalMode(sessionId);
        const composerQuote = mergeComposerQuotes(getComposerQuotes(sessionId));
        let editedMessage = goalMode ? withGoalDirective(message, t("composer.toolGoal")) : message;
        if (composerQuote) {
          editedMessage = { ...editedMessage, metadata: { ...editedMessage.metadata, custom: { ...editedMessage.metadata?.custom, quote: composerQuote } } };
        }
        if (await queue.edit(localId, editedMessage)) {
          clearComposerGoalMode(sessionId);
          clearComposerQuotes(sessionId);
          owner.setState({ editingQueueItem: undefined });
        }
        return;
      }
      submit(message, undefined, await serializeMessageAttachments(message), true);
    },
    onReload: async (parentId) => {
      if (!parentId) return;
      const state = owner.getState();
      const source = state.messages.find((message) => message.id === parentId && message.role === "user" && !message.communication);
      if (source) state.runAgent(source.content, source.id, source.attachments, undefined, Boolean(source.goalId), sessionId, source.quote);
    },
    onEdit: async (message) => {
      const sourceId = message.sourceId;
      const current = owner.getState();
      if (!sourceId || current.running) return;
      const source = current.messages.find((item) => item.id === sourceId && item.role === "user" && !item.communication);
      const prompt = extractComposerPrompt(message, { goalMode: getComposerGoalMode(sessionId), quote: mergeComposerQuotes(getComposerQuotes(sessionId)) });
      let attachments: Awaited<ReturnType<typeof serializeMessageAttachments>>;
      try { attachments = await serializeMessageAttachments(message); }
      catch (error) { useStore.setState({ lastError: String(error) }); throw error; }
      if (!prompt.text.trim() && attachments.length === 0) return;
      if (prompt.goal && !prompt.text.trim()) return;
      clearComposerGoalMode(sessionId);
      clearComposerQuotes(sessionId);
      if (prompt.text.trim()) addComposerHistory(sessionId, prompt.text);
      current.runAgent(prompt.text, sourceId, attachments, undefined, prompt.goal || Boolean(source?.goalId), sessionId, prompt.quote ?? source?.quote);
    },
    onCancel: async () => useStore.getState().stopAgent(sessionId),
    adapters: { threadList: { threadId: sessionId }, attachments: attachmentAdapter },
    queue: queueAdapter,
  });
  useEffect(() => bindComposerDrafts(runtime, sessionId, () => Boolean(useStore.getState().sideChats[sessionId])), [runtime, sessionId]);
  return runtime;
}
