import { useConversationStore, useConversationStoreApi } from "../../lib/conversation-context";
import { conversationSession } from "../../lib/session-execution-state";
import { localizeError } from "../../lib/error-localization";
import { ComposerAttachments, ComposerAddAttachment } from "./elements/attachment.aui";
import { UserMessage, UserMessageContent } from "./user-message";
import { ComposerGoalModePill, ComposerToolsPopover, useComposerTools, type ComposerTool } from "./composer-tools";
import { ComposerQuoteAttachments } from "./composer-quote";
import { clearComposerGoalMode, setComposerGoalMode, toggleComposerGoalMode } from "../../lib/composer-goal-mode";
import { clearComposerQuotes } from "../../lib/composer-quotes";
import { ComposerContextBar } from "./composer-context-bar";
import { ComposerServers } from "./composer-servers";
import { ServerPickerDialog } from "./server-picker-dialog";
import { ComposerTriggers } from "./composer-triggers";
import { ComposerEditorBridge, type ComposerSelectionActions, type InsertComposerCommand, type InsertComposerTool, type InsertComposerToolOptions } from "./composer-editor-bridge";
import { ComposerActionGlyph } from "./composer-action-glyph";
import { ComposerDictationBar, ComposerDictationButton, ComposerDictationErrorBanner, useComposerDictation, type ComposerDictationController } from "./composer-dictation";
import { LongPasteAttachmentPlugin } from "./long-paste-attachment";
import { ComposerLinkNode } from "./composer-link-node";
import { ComposerLinkPastePlugin } from "./composer-link-paste";
import { composerLinkFormatter } from "./composer-link-formatter";
import { ComposerDirectiveChip } from "./composer-link-chip";
import { ComposerLinkOptionsPlugin } from "./composer-link-options";
import { ComposerUnlinkedNode } from "./composer-unlinked-node";
import "./composer-links.css";
import { AssistantParts } from "./assistant-parts";
import { AssistantMessageLayout } from "./assistant-message-layout";
import { DeliveredFiles } from "./delivered-files";
import { MessagePair } from "./elements/message-pair";
import { DaySeparatorMarker } from "./elements/day-separator";
import { chatRunErrorMessageId } from "../../lib/chat-run-error-message";
import { pairMessageIds } from "./message-pairing";
import { messageDaySeparators } from "./message-day-separators";
import { MessageSourcesView } from "./message-sources-view";
import { AssistantContext } from "./assistant-context";
import { AssistantMessageActions, UserMessageActions } from "./message-actions";
import { SelectedTextActions } from "./selected-text-actions";
import { Button } from "../ui/Button";
import { CodexIcon } from "../ui/CodexIcon";
import paperclipIcon from "../../assets/codex-icons/paperclip-light-20.svg";
import { cn } from "../../lib/utils";
import { ModelPicker } from "./model-picker";
import { AntigravityQuotaRing } from "./antigravity-quota";
import { RunOptionsPopover } from "./run-options-popover";
import { ConversationMapAui } from "./elements/conversation-map.aui";
import { ContextCompactionMarker } from "./context-compaction-marker";
import { compactionAssistantId, type PositionedCompaction, type PositionedMarker } from "./compaction-ranges";
import { inlineAgentMessages } from "../../lib/agent-communication";
import { RunFileChangesSummary } from "./run-file-changes-summary";
import { ComposerLoadingSkeleton, ConversationLoadingSkeleton } from "./loading-skeleton";
import { useDelayedFlag } from "../../lib/session-prefetch";
import { ThreadHistory } from "./thread-history";
import { SessionThreadViewport, ThreadScrollFollower } from "./thread-scroll-follower";
import { ThreadScrollToBottom } from "./thread-scroll-to-bottom";
import "./thread-viewport.css";
import "./composer-actions.css";
import { ComposerQueue } from "./composer-queue";
import { ComposerGoalBar } from "./composer-goal-bar";
import { ElicitationPanel, useConversationElicitation } from "../mcp/ElicitationPanel";
import { useStore } from "../../store";
import { workspaceById } from "../../lib/store-indexes";
import { activeThreadAnchorId, createMessageStructureSelector } from "../../lib/thread-message-structure";
import { useLocale } from "../../localization";
import { pickNativeAttachmentFiles, pickNativeAttachmentFolder } from "../../lib/native-file-drop";
import { hasDesktopBridge } from "../../store";
import { getQoneMessageQueue } from "../../lib/qone-message-queue";
import { ComposerQueueEnterPlugin } from "./composer-queue-enter";
import { ComposerHistoryPlugin } from "./composer-history";
import {
  AuiIf,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useAui,
  useAuiState,
} from "@assistant-ui/react";
import type { ThreadMessage } from "@assistant-ui/react";
import { LexicalComposerInput } from "@assistant-ui/react-lexical";
import {
  CornerDownRightIcon,
  FolderPlusIcon,
  Loader2Icon,
} from "lucide-react";
import { motion, useReducedMotion } from "motion/react";
import { createContext, memo, useCallback, useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode, type FC, type RefObject } from "react";

type CompactionMarker = Omit<PositionedCompaction, "partIndex"> & { throughMessageId: string; runId?: string; partIndex?: number };
type MessageRenderState = {
  sessionBoundary?: string;
  pairedUserIds: ReadonlySet<string>;
  daySeparators: ReturnType<typeof messageDaySeparators>;
  pairedUserIdByAssistant: ReturnType<typeof pairMessageIds>;
  runIdByMessage: ReadonlyMap<string, string>;
  lastOfRunMessageIds: ReadonlySet<string>;
  latestAssistantId?: string;
  lastMessageId?: string;
  anchorId: ReturnType<typeof activeThreadAnchorId>;
  compactionMarkersByMessage: { after: Map<string, CompactionMarker[]>; between: Map<string, CompactionMarker[]>; within: Map<string, PositionedMarker[]> };
  dayFormatter: Intl.DateTimeFormat;
};
const MessageRenderStateContext = createContext<MessageRenderState | null>(null);
const THREAD_ROOT_STYLE = {
  ["--composer-bg" as string]: "var(--q-surface)",
  ["--composer-radius" as string]: "var(--radius-thread)",
} as const;

const EMPTY_TOOL_STARTS: readonly { toolCallId: string; startedAt?: number }[] = [];
const EMPTY_SERVER_IDS: readonly string[] = [];

function createToolStartTimesSelector() {
  let previous: readonly { toolCallId: string; startedAt?: number }[] = EMPTY_TOOL_STARTS;
  return (calls: readonly { toolCallId: string; startedAt?: number }[]) => {
    if (previous.length === calls.length) {
      let same = true;
      for (let i = 0; i < calls.length; i++) {
        if (calls[i]!.toolCallId !== previous[i]!.toolCallId || calls[i]!.startedAt !== previous[i]!.startedAt) {
          same = false;
          break;
        }
      }
      if (same) return previous;
    }
    previous = calls.map((call) => ({ toolCallId: call.toolCallId, startedAt: call.startedAt }));
    return previous;
  };
}

const MessageBlock: FC<{ message: ThreadMessage }> = memo(({ message }) => {
  const { t } = useLocale();
  const state = useContext(MessageRenderStateContext)!;
  if (message.id === state.sessionBoundary) return <div className="mx-auto w-full q-thread-content border-y border-border/60 py-3 text-center text-xs text-muted-foreground">{t("chat.sideChatBoundary")}</div>;
  if (message.role === "user" && state.pairedUserIds.has(message.id)) return null;
  const date = state.daySeparators.get(message.id);
  return (
    <div
      className="q-message-block flex w-full flex-col gap-4"
      data-message-block
      data-turn-id={message.role === "user" ? message.id : state.pairedUserIdByAssistant.get(message.id)}
      data-static-turn={message.id !== state.anchorId && message.id !== state.latestAssistantId && message.id !== state.lastMessageId ? "" : undefined}
    >
      {message.role === "user"
        ? <UserMessage />
        : <AssistantMessage
          userMessageId={state.pairedUserIdByAssistant.get(message.id)}
          runId={state.runIdByMessage.get(message.id)}
          lastOfRun={state.lastOfRunMessageIds.has(message.id)}
          compactions={state.compactionMarkersByMessage.within.get(message.id)}
          betweenContent={state.compactionMarkersByMessage.between.get(message.id)?.map((marker) => (
            <ContextCompactionMarker key={marker.id} status={marker.status} source={marker.source} startedAt={marker.startedAt} />
          ))}
        />}
      {date && <DaySeparatorMarker day={state.dayFormatter.format(date)} className="mx-auto q-thread-content" />}
      {state.compactionMarkersByMessage.after.get(message.id)?.map((marker) => (
        <ContextCompactionMarker key={marker.id} status={marker.status} source={marker.source} startedAt={marker.startedAt} />
      ))}
    </div>
  );
});

// assistant-ui 的消息项会长期持有挂载时拿到的渲染函数。组件内创建的闭包会连带引用 Thread 当时的整个作用域
// （messages、toolCalls 等大数组），每次刷新都会被新挂载的消息铉住一份旧副本，长会话下渲染进程最终内存耗尽。
// 因此渲染函数放在模块级，数据经 Context 传入。
const renderMessage = ({ message }: { message: ThreadMessage }) => <MessageBlock message={message} />;

export const Thread: FC<{ children?: ReactNode }> = ({ children }) => {
  const { locale, t } = useLocale();
  // 拆细标量订阅，避免 session.updatedAt 变动或无关工作区更新触发整棵 Thread 重渲。
  const sessionBoundary = useConversationStore((state) => conversationSession(state)?.sideChat?.boundaryMessageId);
  const canChat = useConversationStore((state) => {
    const wsId = conversationSession(state)?.workspaceId ?? state.draftWorkspaceId;
    return Boolean(wsId && workspaceById(state.workspaces, wsId));
  });
  const currentSessionId = useConversationStore((state) => state.currentSessionId);
  const creatingSession = useConversationStore((state) => state.creatingSession);
  const sessionsLoaded = useConversationStore((state) => state.sessionsLoaded);
  const workspacesLoaded = useConversationStore((state) => state.workspacesLoaded);
  const messagesLoadingSessionId = useConversationStore((state) => state.messagesLoadingSessionId);
  const messageStructure = useMemo(createMessageStructureSelector, []);
  const threadMessages = useAuiState((state) => messageStructure(state.thread.messages));
  const chatRunError = useConversationStore((state) => state.chatRunError);
  const messages = useConversationStore((state) => state.messages);
  const activeRunId = useConversationStore((state) => state.activeRunId);
  const compactions = useConversationStore((state) => state.compactions);
  const needsLegacyToolStarts = useMemo(
    () => messages.some((m) => m.role === "user" && Boolean(m.runId) && Boolean(m.communication)
      && !m.communication!.backgroundJobId && m.communication!.partIndex === undefined
      && m.communication!.fromId !== "qone" && !m.communication!.fromId.startsWith("schedule:")),
    [messages],
  );
  const selectToolStarts = useMemo(createToolStartTimesSelector, []);
  // 仅当存在缺少 partIndex 的旧子代理消息时订阅 toolCalls 启动时间，切断 32ms tool.updated 触发整棵 Thread 重渲。
  const toolCalls = useConversationStore((state) => needsLegacyToolStarts ? selectToolStarts(state.toolCalls) : EMPTY_TOOL_STARTS);
  const compactionStatus = useConversationStore((state) => state.currentSessionId ? state.compactionStatuses[state.currentSessionId] : undefined);
  const autoCompactionStatus = useConversationStore((state) => state.currentSessionId ? state.autoCompactionStatuses[state.currentSessionId] : undefined);
  const [today, setToday] = useState(() => new Date());
  useEffect(() => {
    const nextMidnight = new Date(today.getFullYear(), today.getMonth(), today.getDate() + 1);
    const timer = setTimeout(() => setToday(new Date()), nextMidnight.getTime() - Date.now());
    return () => clearTimeout(timer);
  }, [today]);
  const pairableMessages = threadMessages as unknown as Parameters<typeof pairMessageIds>[0];
  const pairedUserIdByAssistant = useMemo(() => pairMessageIds(pairableMessages), [pairableMessages]);
  const pairedUserIds = useMemo(() => new Set(pairedUserIdByAssistant.values()), [pairedUserIdByAssistant]);
  const compactionMarkersByMessage = useMemo(() => {
    const visibleAnchorByUser = new Map([...pairedUserIdByAssistant].map(([assistantId, userId]) => [userId, assistantId]));
    const visibleMessageIds = new Set(threadMessages.map((message) => message.id));
    type Marker = CompactionMarker;
    const after = new Map<string, Marker[]>();
    const between = new Map<string, Marker[]>();
    const streamingRunId = visibleMessageIds.has("streaming") ? activeRunId : undefined;
    const within = new Map<string, PositionedMarker[]>(inlineAgentMessages(messages, streamingRunId, toolCalls));
    const markers: Marker[] = compactions.map((item) => ({ ...item, startedAt: item.createdAt }));
    if (compactionStatus) markers.push({ ...compactionStatus, id: compactionStatus.requestId, status: "running", source: "manual" });
    if (autoCompactionStatus) markers.push({ ...autoCompactionStatus, status: "running", source: "automatic" });
    const messageIndices = markers.length ? new Map(messages.map((message, index) => [message.id, index])) : undefined;
    for (const marker of markers) {
      if (marker.runId && marker.partIndex !== undefined) {
        const assistantId = compactionAssistantId(messages, messageIndices?.get(marker.throughMessageId) ?? -1, marker.runId, streamingRunId);
        if (assistantId && visibleMessageIds.has(assistantId)) {
          within.set(assistantId, [...(within.get(assistantId) ?? []), { ...marker, partIndex: marker.partIndex }]);
          continue;
        }
      }
      const pairedAssistantId = visibleAnchorByUser.get(marker.throughMessageId);
      const anchorId = pairedAssistantId ?? marker.throughMessageId;
      if (!visibleMessageIds.has(anchorId)) continue;
      const target = pairedAssistantId ? between : after;
      target.set(anchorId, [...(target.get(anchorId) ?? []), marker]);
    }
    return { after, between, within };
  }, [messages, activeRunId, toolCalls, compactions, compactionStatus, autoCompactionStatus, pairedUserIdByAssistant, threadMessages]);
  const errorMessageId = chatRunError && chatRunError.sessionId === currentSessionId ? chatRunErrorMessageId(chatRunError.userMessageId) : undefined;
  const latestAssistantId = useMemo(() => {
    for (let index = threadMessages.length - 1; index >= 0; index--) {
      const message = threadMessages[index]!;
      if (message.role === "assistant" && message.id !== errorMessageId) return message.id;
    }
    return undefined;
  }, [threadMessages, errorMessageId]);
  const dayMessages = threadMessages as unknown as Parameters<typeof messageDaySeparators>[0];
  const threadRunning = useAuiState((state) => state.thread.isRunning);
  const daySeparators = useMemo(() => messageDaySeparators(dayMessages, pairedUserIdByAssistant, today, threadRunning), [dayMessages, pairedUserIdByAssistant, today, threadRunning]);
  const dayFormatter = useMemo(() => new Intl.DateTimeFormat(locale, { year: "numeric", month: "long", day: "numeric" }), [locale]);
  // 单次 O(N) 反向扫描预计算每条消息的 runId 与每个已完成 run 的最后助手消息，替代每条 AssistantMessage 内的 O(N²) 切片查询。
  const { runIdByMessage, lastOfRunMessageIds } = useMemo(() => {
    const runIds = new Map<string, string>();
    const lastIds = new Set<string>();
    const seenRuns = new Set<string>();
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i]!;
      if (!msg.runId) continue;
      runIds.set(msg.id, msg.runId);
      if (msg.role === "assistant" && msg.runId !== activeRunId && !seenRuns.has(msg.runId)) {
        seenRuns.add(msg.runId);
        lastIds.add(msg.id);
      }
    }
    return { runIdByMessage: runIds, lastOfRunMessageIds: lastIds };
  }, [messages, activeRunId]);
  const messageRenderState = useMemo((): MessageRenderState => ({
    sessionBoundary,
    pairedUserIds,
    daySeparators,
    pairedUserIdByAssistant,
    runIdByMessage,
    lastOfRunMessageIds,
    latestAssistantId,
    lastMessageId: threadMessages.at(-1)?.id,
    anchorId: activeThreadAnchorId(threadMessages, threadRunning),
    compactionMarkersByMessage,
    dayFormatter,
  }), [sessionBoundary, pairedUserIds, daySeparators, pairedUserIdByAssistant,
    runIdByMessage, lastOfRunMessageIds, latestAssistantId, threadMessages, threadRunning, compactionMarkersByMessage, dayFormatter]);
  // Project file loading must not unmount the selected conversation's viewport.
  const initialBootLoading = !sessionsLoaded || !workspacesLoaded;
  const switchingMessages = Boolean(currentSessionId && messagesLoadingSessionId === currentSessionId);
  const delayedSwitchSkeleton = useDelayedFlag(switchingMessages, 90);
  const conversationLoading = initialBootLoading || delayedSwitchSkeleton;
  const messageListRef = useRef<HTMLDivElement>(null);
  const threadRef = useRef<HTMLDivElement>(null);
  return (
    <ComposerPrimitive.AttachmentDropzone
      render={<ThreadPrimitive.Root />}
      disabled={!canChat}
      ref={threadRef}
      data-conversation-id={currentSessionId}
      className="aui-root aui-thread-root relative bg-background text-foreground flex h-full flex-col items-stretch px-4 [--q-chat-bg:var(--background)]"
      style={THREAD_ROOT_STYLE}
    >
      {canChat && <SelectedTextActions key={currentSessionId} scopeRef={threadRef} />}
      {conversationLoading ? (
        <>
          <ConversationLoadingSkeleton />
          <div className="mx-auto w-full shrink-0 q-composer-content pb-2">
            {canChat ? <Composer placeholder={t("chat.placeholder")} /> : <ComposerLoadingSkeleton />}
          </div>
        </>
      ) : <>
      {!switchingMessages && (
        <AuiIf condition={(s) => s.thread.isEmpty}>
          <EmptyState canChat={canChat} creatingSession={creatingSession} />
        </AuiIf>
      )}

        <SessionThreadViewport
          sessionId={currentSessionId}
          turnAnchor="top"
          // assistant-ui's default clamp over-scrolls any message taller than
          // 10em, pushing ordinary multi-line bubbles above the viewport top.
          // Text is already capped at 20 lines by the bubble's own collapse, so
          // this ceiling only matters for attachment-heavy messages; when it
          // does trigger, keep most of the viewport visible.
          topAnchorMessageClamp={{ tallerThan: "100em", visibleHeight: "60em" }}
          scrollToBottomOnInitialize={false}
          scrollToBottomOnRunStart={false}
          scrollToBottomOnThreadSwitch={false}
          className="aui-viewport flex min-h-0 grow flex-col overflow-y-auto"
        >
          <ThreadScrollFollower contentRef={messageListRef}>
          <ConversationMapAui />
          <div ref={messageListRef} className="q-message-list relative flex w-full min-w-0 shrink-0 flex-col gap-5 pb-7">
            <div data-conversation-rail-content aria-hidden="true" className="pointer-events-none invisible absolute inset-x-0 top-0 mx-auto h-0 w-full q-thread-content" />
            <ThreadHistory messages={threadMessages} />
            <MessageRenderStateContext.Provider value={messageRenderState}>
              <ThreadPrimitive.Messages>
                {renderMessage}
              </ThreadPrimitive.Messages>
            </MessageRenderStateContext.Provider>
          </div>
          <div data-thread-end-content className="mx-auto w-full shrink-0 q-thread-content pb-7 empty:hidden">{children}</div>

          <ThreadPrimitive.ViewportFooter data-thread-scroll-footer className="q-chat-footer sticky bottom-0 z-20 mt-auto flex w-full shrink-0 flex-col overflow-visible">
            <ThreadScrollToBottom />
            {canChat && <RunFileChangesSummary />}
            <div className="q-chat-composer-anchor relative w-full pb-2">
              <div className="relative mx-auto w-full q-composer-content">
                {canChat && <ElicitationPanel />}
                {canChat ? <Composer placeholder={t("chat.placeholder")} /> : <ProjectImportPrompt compact />}
              </div>
            </div>
          </ThreadPrimitive.ViewportFooter>
          </ThreadScrollFollower>
        </SessionThreadViewport>
      </>}
      {canChat && <div className="q-thread-drop-overlay" aria-hidden="true">
        <div className="q-thread-drop-card">
          <div className="q-thread-drop-icon"><CodexIcon src={paperclipIcon} className="size-5" /></div>
          <strong>{t("attachment.dropTitle")}</strong>
          <p>{t("attachment.dropDescription")}</p>
        </div>
      </div>}
    </ComposerPrimitive.AttachmentDropzone>
  );
};
const ProjectImportPrompt: FC<{ compact?: boolean }> = ({ compact = false }) => {
  const { t } = useLocale();
  const chooseWorkspace = useConversationStore((state) => state.chooseWorkspace);
  return <div className={cn("q-project-required", compact && "q-project-required-compact")}>
    {!compact && <><p className="q-project-required-title">{t("chat.projectRequired")}</p><p className="q-project-required-description">{t("chat.projectRequiredDescription")}</p></>}
    <button type="button" className="q-project-import-button" onClick={chooseWorkspace}><FolderPlusIcon className="size-4" />{t("chat.importProject")}</button>
  </div>;
};

const SessionCreatingState: FC = () => {
  const { t } = useLocale();
  return <div className="flex grow flex-col items-center justify-center px-4 pb-[16vh]">
    <div className="flex flex-col items-center gap-3 text-muted-foreground">
      <Loader2Icon className="size-6 animate-spin" aria-hidden="true" />
      <p className="text-sm">{t("chat.creatingSession")}</p>
    </div>
  </div>;
};

const EmptyState: FC<{ canChat: boolean; creatingSession: boolean }> = ({ canChat, creatingSession }) => {
  const { t } = useLocale();
  const reduceMotion = useReducedMotion();
  if (creatingSession) return <SessionCreatingState />;
  return (
    <motion.div
      initial={reduceMotion ? false : { opacity: 0, y: 8, scale: 0.992 }}
      animate={{ opacity: 1, y: 0, scale: 1 }}
      transition={reduceMotion ? { duration: 0 } : { duration: 0.22, ease: [0.22, 1, 0.36, 1] }}
      className="flex grow flex-col items-center justify-center px-4 pb-[16vh]"
    >
      <div className="mx-auto flex w-full q-composer-content flex-col items-stretch gap-5">
        {canChat ? <>
          <p className="text-center text-xl leading-7 font-normal text-foreground">{t("chat.welcome")}</p>
          <Composer placeholder={t("chat.placeholder")} />
        </> : <ProjectImportPrompt />}
      </div>
    </motion.div>
  );
};

const composerInputClass =
  "aui-composer-input [&_.aui-lexical-placeholder]:text-muted-foreground/60 relative max-h-48 min-h-11 w-full resize-none bg-transparent px-3 py-0 text-sm leading-5 outline-none [&_.aui-lexical-input]:min-h-lh [&_.aui-lexical-input]:outline-none [&_.aui-lexical-placeholder]:pointer-events-none [&_.aui-lexical-placeholder]:absolute [&_.aui-lexical-placeholder]:top-0 [&_.aui-lexical-placeholder]:right-0 [&_.aui-lexical-placeholder]:left-0 [&_.aui-lexical-placeholder]:truncate [&_.aui-lexical-placeholder]:px-3 [&_.aui-lexical-placeholder]:py-0";
const composerNodes = [ComposerLinkNode, ComposerUnlinkedNode] as const;

// assistant-ui snapshots runConfig before it starts preparing attachments for any send method.
function SecretReplyBinding() {
  const aui = useAui();
  const request = useConversationElicitation();
  const id = request?.secretTarget ? request.id : undefined;
  const sessionId = request?.sessionId;
  const runId = useConversationStore((state) => state.activeRunId);
  const config = useAuiState((state) => state.composer.runConfig);
  useLayoutEffect(() => {
    const custom = config.custom ?? {};
    if (custom.declineSecretId === id && (!id || (custom.secretSessionId === sessionId && custom.secretRunId === runId))) return;
    aui.composer().setRunConfig({ ...config, custom: { ...custom, declineSecretId: id, secretSessionId: sessionId, secretRunId: runId } });
  }, [aui, config, id, sessionId, runId]);
  return null;
}

const Composer: FC<{ placeholder: string }> = memo(({ placeholder }) => {
  const aui = useAui();
  const owner = useConversationStoreApi();
  // 仅订阅是否为侧边对话布尔值，避免 session.updatedAt/title 变化牵连 Lexical 输入框重渲染。
  const isSideChat = useConversationStore((state) => Boolean(conversationSession(state)?.sideChat));
  const { t } = useLocale();
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const compactSession = useConversationStore((state) => state.compactSession);
  const compacting = useConversationStore((state) => Boolean(state.currentSessionId && state.compactionStatuses[state.currentSessionId]));
  const editingQueueItem = useConversationStore((state) => state.editingQueueItem);
  const insertToolRef = useRef<InsertComposerTool | null>(null);
  const insertCommandRef = useRef<InsertComposerCommand | null>(null);
  const selectionActionsRef = useRef<ComposerSelectionActions | null>(null);
  const tools = useComposerTools();
  const [toolsMenuOpen, setToolsMenuOpen] = useState(false);
  const [mentionOpen, setMentionOpen] = useState(false);
  const [slashOpen, setSlashOpen] = useState(false);
  const [serversOpen, setServersOpen] = useState(false);
  const shellRef = useRef<HTMLDivElement>(null);
  const onNativeFiles = useCallback(async (files: globalThis.File[]) => {
    await Promise.all(files.map(async (file) => {
      try {
        await aui.composer.addAttachment(file);
      } catch {
        // The composer runtime emits composer.attachmentAddError for rejected files.
      }
    }));
  }, [aui]);
  const onEditorReady = useCallback((insert: InsertComposerTool | null) => { insertToolRef.current = insert; }, []);
  const onCommandReady = useCallback((insert: InsertComposerCommand | null) => { insertCommandRef.current = insert; }, []);
  const onSelectionReady = useCallback((actions: ComposerSelectionActions | null) => { selectionActionsRef.current = actions; }, []);
  const readTriggerOffset = useCallback((char: string) => selectionActionsRef.current?.readTriggerOffset(char), []);
  const restoreCursorOffset = useCallback((offset: number) => { selectionActionsRef.current?.restoreOffset(offset); }, []);
  const onCommandSelect = useCallback<InsertComposerCommand>((command, options) => { insertCommandRef.current?.(command, options); }, []);
  const onToolSelect = useCallback((tool: ComposerTool, options?: InsertComposerToolOptions) => {
    if (tool.id === "attachment") {
      if (hasDesktopBridge()) void pickNativeAttachmentFiles().then(onNativeFiles).catch((error) => {
        useStore.setState({ lastError: localizeError(error) });
      });
      else shellRef.current?.querySelector<HTMLButtonElement>(".aui-composer-add-attachment")?.click();
    }
    else if (tool.id === "folder") void pickNativeAttachmentFolder().then(onNativeFiles).catch((error) => {
      useStore.setState({ lastError: localizeError(error) });
    });
    else if (tool.id === "servers") setServersOpen(true);
    else if (tool.id === "compact") compactSession();
    else if (tool.id === "goal") {
      if (options?.atOffset !== undefined) setComposerGoalMode(sessionId, true);
      else toggleComposerGoalMode(sessionId);
    }
    else insertToolRef.current?.({ id: tool.id, label: tool.label }, options);
  }, [compactSession, onNativeFiles, sessionId]);
  const showContextBar = !sessionId && !isSideChat;
  const serverIds = useConversationStore((state) => (state.currentSessionId ? state.runOptionsBySession[state.currentSessionId] : state.draftRunOptions)?.serverIds ?? EMPTY_SERVER_IDS);
  const setServerIds = useConversationStore((state) => state.setServerIds);
  const openServerPicker = useCallback(() => setServersOpen(true), []);
  const menuOpen = toolsMenuOpen || mentionOpen || slashOpen;
  const onDictationInsert = useCallback((text: string) => { selectionActionsRef.current?.insertText(text); }, []);
  const onDictationSend = useCallback(() => {
    const thread = aui.thread.getState();
    if (compacting || (thread.isRunning && !thread.capabilities.queue)) return;
    aui.composer().send();
  }, [aui, compacting]);
  const dictationSendBlocked = useAuiState((state) => compacting || (state.thread.isRunning && !state.thread.capabilities.queue));
  const dictation = useComposerDictation({
    onInsertText: onDictationInsert,
    onSend: onDictationSend,
    disabled: compacting,
    isSideChat,
    sessionId,
    containerRef: shellRef,
  });
  const dictationActive = dictation.phase === "recording" || dictation.phase === "transcribing";

  return (
    <ComposerPrimitive.Root className="aui-composer-root relative flex w-full flex-col">
      <SecretReplyBinding />
      <ComposerQueue allowSideChat={!isSideChat} />
      <ComposerGoalBar />
      {showContextBar && <ComposerContextBar onOpenServerPicker={openServerPicker} />}
      <ComposerPrimitive.Unstable_TriggerPopoverRoot>
        <div
          ref={shellRef}
          data-slot="aui_composer-shell"
          className="q-composer-shell relative z-10 flex w-full cursor-text flex-col gap-0 rounded-(--composer-radius) bg-(--composer-bg) p-0 transition-[border-color,box-shadow]"
        >
          {editingQueueItem && (
            <div className="flex items-center justify-between px-2.5 py-1 text-xs text-muted-foreground" role="status">
              <span>{t("chat.queueEditing")}</span>
              <button type="button" className="rounded px-1.5 py-0.5 hover:bg-foreground/10" onClick={() => { void aui.composer().reset(); clearComposerGoalMode(sessionId); clearComposerQuotes(sessionId); owner.setState({ editingQueueItem: undefined }); if (sessionId) getQoneMessageQueue(sessionId)?.cancelEdit(); }}>{t("common.cancel")}</button>
            </div>
          )}
          <ComposerAttachments>
            <ComposerQuoteAttachments />
          </ComposerAttachments>
          <ComposerAddAttachment hidden />
          <LexicalComposerInput nodes={composerNodes} formatter={composerLinkFormatter} autoFocus submitMode="none" placeholder={placeholder} className={composerInputClass} directiveChip={ComposerDirectiveChip}>
            <ComposerEditorBridge onReady={onEditorReady} onCommandReady={onCommandReady} onSelectionReady={onSelectionReady} />
            <LongPasteAttachmentPlugin />
            <ComposerLinkPastePlugin />
            <ComposerLinkOptionsPlugin />
            <ComposerQueueEnterPlugin menuOpen={menuOpen} compacting={compacting} />
            <ComposerHistoryPlugin menuOpen={menuOpen} />
          </LexicalComposerInput>
          <ComposerTriggers tools={tools} suspended={toolsMenuOpen} onToolSelect={onToolSelect} readTriggerOffset={readTriggerOffset} restoreCursorOffset={restoreCursorOffset} onCommandSelect={onCommandSelect} onMentionStateChange={setMentionOpen} onSlashStateChange={setSlashOpen} />
          <ComposerDictationErrorBanner controller={dictation} />
          {dictationActive ? (
            <ComposerDictationBar controller={dictation} sendDisabled={dictationSendBlocked} />
          ) : (
            <ComposerAction showServersPill={!showContextBar} serversOpen={serversOpen} onServersOpenChange={setServersOpen} dictation={dictation} toolsMenu={
              <ComposerToolsPopover anchor={shellRef} tools={tools} open={toolsMenuOpen} onOpenChange={setToolsMenuOpen} onToolSelect={onToolSelect} />
            } />
          )}
        </div>
      </ComposerPrimitive.Unstable_TriggerPopoverRoot>
      {showContextBar && <ServerPickerDialog open={serversOpen} onOpenChange={setServersOpen} title={t("servers.title")} description={t("composer.toolServersDescription")} ids={serverIds} onChange={setServerIds} />}
    </ComposerPrimitive.Root>
  );
});

const ComposerAction: FC<{ toolsMenu: ReactNode; showServersPill: boolean; serversOpen: boolean; onServersOpenChange: (open: boolean) => void; dictation: ComposerDictationController }> = memo(({ toolsMenu, showServersPill, serversOpen, onServersOpenChange, dictation }) => {
  const { t } = useLocale();
  const isRunning = useAuiState((state) => state.thread.isRunning);
  const stopping = useConversationStore((state) => state.stoppingRunId !== undefined);
  const showSend = useAuiState((state) => !state.thread.isRunning || (!stopping && state.thread.capabilities.queue && state.composer.canSend));
  const compacting = useConversationStore((state) => Boolean(state.currentSessionId && state.compactionStatuses[state.currentSessionId]));
  const editing = useConversationStore((state) => Boolean(state.editingQueueItem));
  const waitingForSecret = useConversationElicitation()?.secretTarget;
  const sendLabel = t(editing ? "chat.queueSave" : isRunning && !waitingForSecret ? "chat.queueSend" : "chat.sendMessage");
  // The same button forces the stop when the requested run is still active.
  const stopLabel = t(stopping ? "chat.forceStop" : "chat.stopGenerating");
  return (
    <div className="aui-composer-action-wrapper relative flex min-h-7 items-center justify-between gap-2 px-2 pb-2 mt-1">
      <div className="q-composer-actions-leading flex min-w-0 items-center gap-1">
        {toolsMenu}
        <RunOptionsPopover />
        <ComposerGoalModePill />
        {showServersPill && <ComposerServers open={serversOpen} onOpenChange={onServersOpenChange} />}
        <AntigravityQuotaRing />
      </div>
      <div className="q-composer-actions-trailing flex min-w-0 flex-1 items-center justify-end gap-1">
        <AssistantContext />
        <ModelPicker />
        <ComposerDictationButton controller={dictation} disabled={compacting} />
        <div className="q-composer-submit-control relative size-7 shrink-0">
          <span className="q-composer-submit-glyph pointer-events-none absolute inset-0 z-10 flex items-center justify-center">
            <ComposerActionGlyph stopped={!showSend} />
          </span>
          <AuiIf condition={() => showSend}>
            <ComposerPrimitive.Send asChild>
              <Button
                type="button"
                variant="default"
                size="icon"
                className="aui-composer-send absolute inset-0"
                aria-label={sendLabel}
                title={sendLabel}
                disabled={compacting}
              >
                <span className="sr-only">{sendLabel}</span>
              </Button>
            </ComposerPrimitive.Send>
          </AuiIf>
          <AuiIf condition={() => !showSend}>
            <ComposerPrimitive.Cancel asChild>
              <Button type="button" variant="default" size="icon" data-stopping={stopping || undefined} className="aui-composer-cancel absolute inset-0 data-[stopping]:animate-pulse motion-reduce:animate-none" aria-label={stopLabel} title={stopLabel}>
                <span className="sr-only">{stopLabel}</span>
              </Button>
            </ComposerPrimitive.Cancel>
          </AuiIf>
        </div>
      </div>
    </div>
  );
});

const continueFailedRun = (owner: ReturnType<typeof useConversationStoreApi>, prompt: string) => {
  owner.getState().runAgent(prompt, undefined, undefined, undefined, undefined, undefined, undefined, true);
};

const AssistantMessage: FC<{ userMessageId?: string; runId?: string; lastOfRun: boolean; betweenContent?: ReactNode; compactions?: readonly PositionedMarker[] }> = memo(({ userMessageId, runId, lastOfRun, betweenContent, compactions }) => {
  const owner = useConversationStoreApi();
  const { t } = useLocale();
  const messageId = useAuiState((state) => state.message.id);
  const messageRunning = useAuiState((state) => state.message.status?.type === "running");
  const answerError = useConversationStore((state) => {
    const error = state.chatRunError;
    if (!error || error.sessionId !== state.currentSessionId) return undefined;
    return messageId === chatRunErrorMessageId(error.userMessageId) ? error : undefined;
  });
  const runIds = useMemo(() => runId ? [runId] : [], [runId]);
  return (
      <MessagePair
        userMessage=""
        words={[]}
        visibleWords={0}
        streaming={false}
        showUser={Boolean(userMessageId)}
        className="aui-message-pair mx-auto w-full q-thread-content gap-5"
        userContent={userMessageId ? (
          <ThreadPrimitive.Unstable_MessageById
            messageId={userMessageId}
            components={{ Message: UserMessageContent }}
          />
        ) : undefined}
        userContentIsSurface={Boolean(userMessageId)}
        userActions={userMessageId ? (
          <ThreadPrimitive.Unstable_MessageById
            messageId={userMessageId}
            components={{ Message: UserMessageActions }}
          />
        ) : undefined}
        betweenContent={betweenContent}
        assistantContent={
          <AssistantMessageLayout actions={answerError || messageRunning ? undefined : <AssistantMessageActions />}>
            {answerError ? <div className="flex flex-col gap-1 text-sm leading-relaxed" role="alert">
              <p className="font-medium text-foreground">{t("chat.runFailed")}</p>
              <p className="whitespace-pre-wrap break-words text-muted-foreground">{answerError.detail || t("chat.runFailedDetail")}</p>
              <button type="button" className="mt-1 flex w-fit items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground" onClick={() => continueFailedRun(owner, t("chat.continueMessage"))}>
                <CornerDownRightIcon className="size-3.5" />{t("chat.continueMessage")}
              </button>
            </div> : <AssistantParts compactions={compactions} />}
            {!answerError && <>
              {lastOfRun && <DeliveredFiles runIds={runIds} />}
              <MessageSourcesView />
            </>}
          </AssistantMessageLayout>
        }
      />
  );
});
AssistantMessage.displayName = "AssistantMessage";
