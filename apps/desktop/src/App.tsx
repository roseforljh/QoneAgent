import { EMPTY_TOOL_CALLS, needsToolCallsForMessages, useConversationMessages } from "./lib/use-conversation-messages";
import { lastUserTurn } from "./lib/agent-communication";
import { PendingApprovals } from "./components/assistant-ui/pending-approvals";
import { bindSessionQueue, hydrateSessionQueue } from "./lib/session-queue-lifecycle";
import { sessionStore } from "./lib/session-execution-state";
import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useStore, initBridge, type ToolCall } from "./store";
import { reportStartup } from "./lib/startup-diagnostic";
import { localizeError } from "./lib/error-localization";
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
  type AppendMessage,
  type ExternalStoreThreadData,
  type ExternalStoreThreadListAdapter,
} from "@assistant-ui/react";
import { sameUserInput, type MessageAttachmentInfo, type MessageQuoteInfo } from "@qone/protocol";
import { convertedMessage } from "./lib/runtime-message-converter";
import { createSubagentImagesSelector } from "./lib/subagent-images";
import { createSidebarSessionsSelector } from "./lib/sidebar-sessions";
import { sessionById } from "./lib/store-indexes";
import { serializeMessageAttachments } from "./lib/message-attachments";
import { extractComposerPrompt, withGoalDirective } from "./lib/composer-prompt";
import { clearComposerGoalMode, consumeComposerGoalMode, getComposerGoalMode, setComposerGoalMode } from "./lib/composer-goal-mode";
import { clearComposerQuotes, consumeComposerQuotes, getComposerQuotes, mergeComposerQuotes, setComposerQuotes } from "./lib/composer-quotes";
import { addComposerHistory } from "./lib/composer-history";
import { sessionActivityAt } from "./lib/session-recency";
import { useComposerDrafts } from "./lib/use-composer-drafts";
import { composerDrafts } from "./lib/composer-drafts";
import { queueMessageComposerDraft } from "./lib/queue-composer-edit";
import { createQoneMessageQueue, getQoneMessageQueue, messageServerIds } from "./lib/qone-message-queue";
import { useSteeringMessages } from "./lib/use-steering-messages";
import { useMessageQueueAdapter } from "./lib/use-message-queue-adapter";
import { QoneAttachmentAdapter } from "./lib/file-attachment-adapter";
import { ThreadListItems, ThreadListNew, ThreadListRoot } from "./components/assistant-ui/thread-list";
import { ScopedWorkspaceDocks } from "./components/assistant-ui/scoped-workspace-docks";
import { ThreadHeader } from "./components/assistant-ui/thread-header";
import { BackgroundTasks } from "./components/assistant-ui/background-tasks";
import { ProjectSection } from "./components/assistant-ui/project-section";
import { ConversationLoadingSkeleton, ComposerLoadingSkeleton, SidebarLoadingSkeleton } from "./components/assistant-ui/loading-skeleton";
import { TooltipIconButton } from "./components/assistant-ui/tooltip-icon-button";
import { Link, useLocation } from "@tanstack/react-router";
import { Moon, Sun, X } from "lucide-react";
import { CodexIcon } from "./components/ui/CodexIcon";
import sidebarIcon from "./assets/codex-icons/sidebar-light-16.svg";
import closeIcon from "./assets/codex-icons/xmark-md-light-16.svg";
import gearIcon from "./assets/codex-icons/gear-light-16.svg";
import { cn } from "./lib/utils";
import { ConfirmationDialogHost } from "./components/ui/ConfirmationDialog";
import { listen } from "./lib/desktop-bridge";
import { confirmDestructiveAction } from "./lib/confirm-action";
import { AnimatedSidebarIcon } from "./components/ui/AnimatedSidebarIcon";
import { useLocale } from "./localization";
import { QoneSelect } from "./components/ui/Select";
import { sortSidebarSessions, useSidebarPreferences, useSidebarSort } from "./lib/sidebar-preferences";
import qonePenguinUrl from "./assets/qone-penguin.png";
import { ChatSearchDialog } from "./components/assistant-ui/chat-search-dialog";
import { AppChrome } from "./components/app-chrome/AppChrome";
import { PageTransitionStage } from "./components/app-chrome/PageTransitionStage";
import { loadBrowserPage, loadSchedulesPage, loadTeamPage, pageTransitionKey } from "./lib/page-transition";
import { ResizableSidebar } from "./components/assistant-ui/resizable-sidebar";
import { CollapsedSidebar } from "./components/assistant-ui/collapsed-sidebar";
import { setThemeSetting, useAppearance } from "./lib/appearance";
import { nativeDroppedDirectories, useNativePathDrop } from "./lib/native-file-drop";

type PendingRun = { text: string; attachments: MessageAttachmentInfo[]; goal?: boolean; quote?: MessageQuoteInfo };

// 启动时立即预加载主聊天区 chunk，消除首屏挂载时的 Suspense 骨架屏闪烁。
const threadModulePromise = import("./components/assistant-ui/Thread");
const Thread = lazy(async () => ({ default: (await threadModulePromise).Thread }));
import type { SettingsSectionId } from "./components/settings/SettingsDialog";
const SettingsDialog = lazy(async () => ({ default: (await import("./components/settings/SettingsDialog")).SettingsDialog }));
const SETTINGS_SECTION_IDS = new Set<SettingsSectionId>(["general", "personalization", "memory", "execution", "servers", "configuration", "models", "mcp", "skills", "subagents", "compaction"]);
const BrowserPage = lazy(async () => ({ default: (await loadBrowserPage()).BrowserPage }));
const TeamPage = lazy(async () => ({ default: (await loadTeamPage()).TeamPage }));
const SchedulesPage = lazy(async () => ({ default: (await loadSchedulesPage()).SchedulesPage }));

function ThemeButton() {
  const { t } = useLocale();
  const { resolvedTheme: theme } = useAppearance();
  const nextTheme = theme === "dark" ? "light" : "dark";
  return (
    <TooltipIconButton
      tooltip={t(nextTheme === "light" ? "general.light" : "general.dark")}
      onClick={(event) => setThemeSetting(nextTheme, event.currentTarget)}
      className="size-8"
    >
      {theme === "dark" ? <Sun className="size-4" /> : <Moon className="size-4" />}
    </TooltipIconButton>
  );
}

const attachmentAdapter = new QoneAttachmentAdapter();

function useQoneRuntime(pendingRun: { current: PendingRun | null }) {
  const { t } = useLocale();
  const messages = useStore((s) => s.messages);
  const streaming = useStore((s) => s.streaming);
  const streamingParts = useStore((s) => s.streamingParts);
  const running = useStore((s) => s.running);
  const connected = useStore((s) => s.connected);
  const activeRunId = useStore((s) => s.activeRunId);
  const queueItems = useStore((s) => s.queueItems);
  const queueLoadedSessionId = useStore((s) => s.queueLoadedSessionId);
  // 仅存在需要回退的旧历史/通知消息时订阅 toolCalls，避免 32ms 流式工具更新反复重建对话 runtime。
  const toolCalls = useStore((s) => needsToolCallsForMessages(s.messages) ? s.toolCalls : EMPTY_TOOL_CALLS);
  const selectChildImages = useMemo(createSubagentImagesSelector, []);
  const childImagesByRun = useStore(selectChildImages);
  const selectedModel = useStore((s) => s.modelConfigs.find((config) => config.id === s.selectedModelId));
  const chatRunError = useStore((s) => s.chatRunError);
  const selectSidebarSessions = useMemo(createSidebarSessionsSelector, []);
  // Project rows use our own store. Giving the runtime the full list makes it
  // rebuild every thread item on each switch, even with the list hidden.
  const listLayout = useSidebarPreferences((s) => s.layout === "list");
  const sessions = useStore((s) => listLayout ? selectSidebarSessions(s.sessions) : undefined);
  const currentSessionId = useStore((s) => s.currentSessionId);
  const runAgent = useStore((s) => s.runAgent);
  const stopAgent = useStore((s) => s.stopAgent);
  const steerAgent = useStore((s) => s.steerAgent);
  const newSession = useStore((s) => s.newSession);
  const selectSession = useStore((s) => s.selectSession);
  const deleteSession = useStore((s) => s.deleteSession);
  const sidebarPreferences = useSidebarSort();
  const prioritySession = sidebarPreferences.sort === "priority" && !sidebarPreferences.priorityIds.length ? currentSessionId : undefined;
  const queueReady = Boolean(currentSessionId && connected &&
    (getQoneMessageQueue(currentSessionId) || queueLoadedSessionId === currentSessionId));

  const queue = useMemo(() => currentSessionId && queueReady ? getQoneMessageQueue(currentSessionId) ?? createQoneMessageQueue({
    sessionId: currentSessionId,
    getServerIds: () => useStore.getState().runOptionsBySession[currentSessionId]?.serverIds ?? [],
    consumeGoal: () => consumeComposerGoalMode(currentSessionId) ? t("composer.toolGoal") : undefined,
    consumeQuote: () => mergeComposerQuotes(consumeComposerQuotes(currentSessionId)),
    isRunning: () => sessionStore(useStore, currentSessionId).getState().running || Boolean(useStore.getState().compactionStatuses[currentSessionId]),
    getActiveRunId: () => sessionStore(useStore, currentSessionId).getState().activeRunId,
    isDuplicate: (message, attachments) => {
      const state = sessionStore(useStore, currentSessionId).getState();
      const previous = lastUserTurn(state.messages);
      return state.running && Boolean(previous && sameUserInput(previous, { content: extractComposerPrompt(message).text, attachments }));
    },
    editPending: (message) => {
      const owner = sessionStore(useStore, currentSessionId);
      const editing = owner.getState().editingQueueItem;
      if (!editing) return false;
      const activeQueue = getQoneMessageQueue(currentSessionId);
      const localId = activeQueue?.getLocalId(editing.id);
      if (!activeQueue || !localId) { owner.setState({ editingQueueItem: undefined }); return false; }
      void activeQueue.edit(localId, message).then((saved) => {
        if (!saved) return;
        if (owner.getState().editingQueueItem?.id === editing.id) owner.setState({ editingQueueItem: undefined });
      }).catch((error) => {
        // Restore by conversation, including after its composer unmounts.
        if (!composerDrafts.get(currentSessionId)) {
          const restored = queueMessageComposerDraft(message);
          composerDrafts.set(currentSessionId, restored.draft);
          if (restored.goal) setComposerGoalMode(currentSessionId, true);
          if (restored.quote) setComposerQuotes(currentSessionId, [restored.quote]);
        }
        useStore.setState({ lastError: localizeError(error) });
      });
      return true;
    },
    send: (message, queueItemId, attachments, declineSecretId) => { const prompt = extractComposerPrompt(message); const sent = runAgent(prompt.text, undefined, attachments, queueItemId, prompt.goal, currentSessionId, prompt.quote, undefined, messageServerIds(message), declineSecretId); if (sent && prompt.text.trim()) addComposerHistory(currentSessionId, prompt.text); return sent; },
    steer: (message, queueItemId, attachments, targetRunId, declineSecretId) => {
      const state = sessionStore(useStore, currentSessionId).getState();
      if (!targetRunId || state.activeRunId !== targetRunId || !state.running) return Promise.resolve(false);
      const prompt = extractComposerPrompt(message);
      if (prompt.text.trim()) addComposerHistory(currentSessionId, prompt.text);
      return steerAgent({ sessionId: currentSessionId, runId: targetRunId, queueItemId, declineSecretId, message: prompt.text, attachments, quote: prompt.quote });
    },
    sync: (items) => { void useStore.getState().send({ type: "queue.sync", requestId: crypto.randomUUID(), sessionId: currentSessionId, items }); },
    onError: (message) => useStore.setState({ lastError: message }),
  }) : null, [currentSessionId, queueReady, runAgent, steerAgent, t]);

  const queueAdapter = useMessageQueueAdapter(queue);
  const submittedSteers = useSteeringMessages(queue, queueAdapter, queueItems, activeRunId);

  useEffect(() => {
    if (queue && currentSessionId && queueLoadedSessionId === currentSessionId) {
      hydrateSessionQueue(queue, queueItems, sessionStore(useStore, currentSessionId).getState().editingQueueItem?.id);
    }
  }, [queue, currentSessionId, queueLoadedSessionId, queueItems]);
  useEffect(() => {
    if (queue && currentSessionId) bindSessionQueue(currentSessionId, queue);
  }, [queue, currentSessionId]);

  const convertedMessages = useConversationMessages({
    messages, streaming, streamingParts, running, activeRunId, currentSessionId,
    selectedModel,
    chatRunError, toolCalls, childImagesByRun,
  }, submittedSteers);

  const threads = useMemo<ExternalStoreThreadData<"regular">[] | undefined>(
    () => sessions && sortSidebarSessions(sessions, {
      ...sidebarPreferences,
      priorityIds: prioritySession ? [prioritySession] : sidebarPreferences.priorityIds,
    }).map((session) => ({
      id: session.id,
      title: session.title,
      status: "regular",
      // passed through to threadItems via the adapter's spread
      lastMessageAt: new Date(sessionActivityAt(session)),
    } as ExternalStoreThreadData<"regular">)),
    [sessions, sidebarPreferences, prioritySession],
  );

  const threadList = useMemo<ExternalStoreThreadListAdapter>(() => ({
    threadId: currentSessionId,
    threads,
    onSwitchToNewThread: () => newSession(),
    onSwitchToThread: (threadId) => selectSession(threadId),
    onDelete: async (threadId) => {
      const title = sessionById(useStore.getState().sessions, threadId)?.title ?? t("sidebar.newChat");
      if (!await confirmDestructiveAction(t("session.deleteConfirm", { title }))) return;
      deleteSession(threadId);
    },
  }), [threads, currentSessionId, newSession, selectSession, deleteSession, t]);

  const runtime = useExternalStoreRuntime({
    messages: convertedMessages,
    isRunning: running,
    // Do not bypass the queue through onNew while its initial snapshot is
    // still loading after selection or reconnect.
    isSendDisabled: Boolean(currentSessionId && !queueReady),
    convertMessage: convertedMessage,
    onNew: async (message) => {
      const goalMode = getComposerGoalMode(currentSessionId);
      const composerQuote = mergeComposerQuotes(getComposerQuotes(currentSessionId));
      const prompt = extractComposerPrompt(message, { goalMode, quote: composerQuote });
      const text = prompt.text;
      if (currentSessionId && text.trim()) addComposerHistory(currentSessionId, text);
      let attachments: MessageAttachmentInfo[];
      try { attachments = await serializeMessageAttachments(message); }
      catch (error) { useStore.setState({ lastError: String(error) }); throw error; }
      if (!text && attachments.length === 0) return;
      if (prompt.goal && !text.trim()) return;
      const state = useStore.getState();
      if (state.editingQueueItem && state.currentSessionId === currentSessionId && queue) {
        const localId = queue.getLocalId(state.editingQueueItem.id);
        if (localId) {
          let editedMessage = goalMode ? withGoalDirective(message, t("composer.toolGoal")) : message;
          if (composerQuote) {
            editedMessage = { ...editedMessage, metadata: { ...editedMessage.metadata, custom: { ...editedMessage.metadata?.custom, quote: composerQuote } } };
          }
          if (await queue.edit(localId, editedMessage)) {
            clearComposerGoalMode(currentSessionId);
            clearComposerQuotes(currentSessionId);
            sessionStore(useStore, currentSessionId).setState({ editingQueueItem: undefined });
          }
          return;
        }
      }
      if (!state.currentSessionId && state.draftWorkspaceId) {
        clearComposerGoalMode(currentSessionId);
        clearComposerQuotes(currentSessionId);
        runAgent(text, undefined, attachments, undefined, prompt.goal, undefined, prompt.quote);
        return;
      }
      if (!state.currentSessionId) {
        if (!state.currentWorkspaceId || !state.workspaces.some((workspace) => workspace.id === state.currentWorkspaceId)) {
          useStore.setState({ lastError: t("error.projectBeforeMessage") });
          return;
        }
        clearComposerGoalMode(currentSessionId);
        clearComposerQuotes(currentSessionId);
        pendingRun.current = { text, attachments, goal: prompt.goal, quote: prompt.quote };
        newSession();
        return;
      }
      clearComposerGoalMode(currentSessionId);
      clearComposerQuotes(currentSessionId);
      runAgent(text, undefined, attachments, undefined, prompt.goal, undefined, prompt.quote);
    },
    onReload: async (parentId) => {
      if (!parentId) return;
      const source = useStore.getState().messages.find((message) => message.id === parentId && message.role === "user" && !message.communication);
      if (source) runAgent(source.content, source.id, source.attachments, undefined, Boolean(source.goalId), undefined, source.quote);
    },
    onEdit: async (message) => {
      const sourceId = message.sourceId;
      const state = useStore.getState();
      if (!sourceId || !state.currentSessionId || state.running) return;
      const source = state.messages.find((item) => item.id === sourceId && item.role === "user" && !item.communication);
      const prompt = extractComposerPrompt(message, { goalMode: getComposerGoalMode(state.currentSessionId), quote: mergeComposerQuotes(getComposerQuotes(state.currentSessionId)) });
      let attachments: MessageAttachmentInfo[];
      try { attachments = await serializeMessageAttachments(message); }
      catch (error) { useStore.setState({ lastError: String(error) }); throw error; }
      if (!prompt.text.trim() && attachments.length === 0) return;
      if (prompt.goal && !prompt.text.trim()) return;
      clearComposerGoalMode(state.currentSessionId);
      clearComposerQuotes(state.currentSessionId);
      if (prompt.text.trim()) addComposerHistory(state.currentSessionId, prompt.text);
      runAgent(prompt.text, sourceId, attachments, undefined, prompt.goal || Boolean(source?.goalId), state.currentSessionId, prompt.quote ?? source?.quote);
    },
    onCancel: async () => stopAgent(),
    queue: queueAdapter,
    adapters: { threadList, attachments: attachmentAdapter },
  });

  useComposerDrafts(runtime);
  return runtime;
}

function Logo({ collapsed }: { collapsed: boolean }) {
  const { t } = useLocale();
  return (
    <Link
      to="/"
      aria-label={t("app.backHome")}
      className={cn(
        "ml-2 flex min-w-0 items-center gap-2 truncate text-[15px] font-semibold transition-[opacity,max-width] duration-200 hover:opacity-80",
        collapsed ? "max-w-0 opacity-0" : "max-w-32 opacity-100",
      )}
    >
      <img src={qonePenguinUrl} alt="" aria-hidden="true" className="qone-logo size-5 shrink-0" />
      <span className="text-foreground truncate">Qone</span>
    </Link>
  );
}

function ThreadLoadingFallback() {
  const { t } = useLocale();
  return (
    <div className="aui-root aui-thread-root relative flex h-full min-h-0 flex-col items-stretch bg-background px-4" aria-busy="true" aria-label={t("app.loadingChat")}>
      <ConversationLoadingSkeleton />
      <div className="mx-auto w-full shrink-0 q-composer-content pb-2">
        <ComposerLoadingSkeleton />
      </div>
    </div>
  );
}

function SidebarFooter({ collapsed, onOpenSettings }: { collapsed: boolean; onOpenSettings: () => void }) {
  const { t } = useLocale();
  return (
    <div className="mt-auto shrink-0 p-2">
      <button
        type="button"
        onClick={onOpenSettings}
        className={cn(
          "q-sidebar-settings hover:bg-muted text-foreground/90 hover:text-foreground flex h-8 cursor-pointer items-center gap-2 rounded-md transition-colors",
          collapsed ? "w-8 justify-center px-0" : "w-full px-2",
        )}
      >
        <CodexIcon src={gearIcon} className="size-3.5 shrink-0" />
        <span className={cn("overflow-hidden whitespace-nowrap transition-[max-width] duration-200", collapsed ? "max-w-0" : "max-w-24")}>{t("common.settings")}</span>
      </button>
    </div>
  );
}

const dismissLastError = () => useStore.setState({ lastError: undefined });

/** 独立订阅当前工作区可用性，避免工作区列表刷新触发整棵 ChatPageContent 重渲染。 */
const NewChatButton = memo(function NewChatButton() {
  const disabled = useStore((s) => !s.currentWorkspaceId || !s.workspaces.some((workspace) => workspace.id === s.currentWorkspaceId));
  return (
    <ThreadListNew
      disabled={disabled}
      className={cn(
        "group h-[30px] overflow-hidden transition-all duration-200",
        "w-full gap-2 px-2.5",
      )}
      labelClassName="overflow-hidden whitespace-nowrap"
    />
  );
});

/** 仅负责新会话创建后派发挂起的首条消息，避免切会话触发侧边栏与主布局壳重渲染。 */
function PendingRunDispatcher({ pendingRun }: { pendingRun: React.MutableRefObject<PendingRun | null> }) {
  const currentSessionId = useStore((s) => s.currentSessionId);
  const runAgent = useStore((s) => s.runAgent);
  useEffect(() => {
    if (currentSessionId && pendingRun.current) {
      const { text, attachments, goal, quote } = pendingRun.current;
      pendingRun.current = null;
      runAgent(text, undefined, attachments, undefined, goal, undefined, quote);
    }
  }, [currentSessionId, pendingRun, runAgent]);
  return null;
}

/** 仅在访问 /chat/:id 或 /workspaces/:id 路由时同步激活态，避免根 App 订阅高频会话列表。 */
function RouteSessionSync({ pathname }: { pathname: string }) {
  const sessionMatch = pathname.match(/^\/chat\/([^/]+)/);
  const workspaceMatch = pathname.match(/^\/workspaces\/([^/]+)/);
  const routeSessionId = sessionMatch ? decodeURIComponent(sessionMatch[1]!) : undefined;
  const routeWorkspaceId = workspaceMatch ? decodeURIComponent(workspaceMatch[1]!) : undefined;
  const canSelectSession = useStore((s) => Boolean(routeSessionId && s.currentSessionId !== routeSessionId && sessionById(s.sessions, routeSessionId)));
  const canSelectWorkspace = useStore((s) => Boolean(routeWorkspaceId && s.currentWorkspaceId !== routeWorkspaceId && s.workspaces.some((w) => w.id === routeWorkspaceId)));
  const selectSession = useStore((s) => s.selectSession);
  const selectWorkspace = useStore((s) => s.selectWorkspace);
  useEffect(() => {
    if (routeSessionId && canSelectSession) selectSession(routeSessionId);
    if (routeWorkspaceId && canSelectWorkspace) selectWorkspace(routeWorkspaceId);
  }, [routeSessionId, canSelectSession, routeWorkspaceId, canSelectWorkspace, selectSession, selectWorkspace]);
  return null;
}

function ChatPageContent({ initialSettingsOpen = false, pendingRun }: { initialSettingsOpen?: boolean; pendingRun: React.MutableRefObject<PendingRun | null> }) {
  const { t } = useLocale();
  const sidebarCollapsed = useSidebarPreferences((state) => state.collapsed);
  const setSidebarCollapsed = useSidebarPreferences((state) => state.setCollapsed);
  const [dockView, setDockView] = useState<string>();
  const [settingsOpen, setSettingsOpen] = useState(initialSettingsOpen);
  const [settingsMounted, setSettingsMounted] = useState(initialSettingsOpen);
  const [settingsSection, setSettingsSection] = useState<SettingsSectionId | undefined>(undefined);
  const [searchOpen, setSearchOpen] = useState(false);
  const openSettings = useCallback((event?: Event) => {
    const detail = event instanceof CustomEvent ? event.detail : undefined;
    if (typeof detail === "string" && SETTINGS_SECTION_IDS.has(detail as SettingsSectionId)) {
      setSettingsSection(detail as SettingsSectionId);
    }
    setSettingsMounted(true);
    setSettingsOpen(true);
  }, []);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  const closeSearch = useCallback(() => setSearchOpen(false), []);
  const openSidebar = useCallback(() => setSidebarCollapsed(false), [setSidebarCollapsed]);
  useEffect(() => {
    window.addEventListener("qone-open-settings", openSettings);
    window.addEventListener("qone-close-settings", closeSettings);
    return () => {
      window.removeEventListener("qone-open-settings", openSettings);
      window.removeEventListener("qone-close-settings", closeSettings);
    };
  }, [openSettings, closeSettings]);
  useEffect(() => {
    // 用户在当前会话里有任何交互（点击、按键、滚轮）即视为已读，清掉侧栏完成小圆点。
    // selectSession 传入当前会话 id 时只做"已读"处理，不会触发切换。
    const acknowledge = () => {
      const { currentSessionId, completedSessionIds, selectSession } = useStore.getState();
      if (currentSessionId && completedSessionIds.includes(currentSessionId)) selectSession(currentSessionId);
    };
    const events = ["pointerdown", "keydown", "wheel"] as const;
    events.forEach((type) => window.addEventListener(type, acknowledge, { capture: true, passive: true }));
    return () => events.forEach((type) => window.removeEventListener(type, acknowledge, { capture: true }));
  }, []);
  useEffect(() => {
    const toggleSidebar = () => setSidebarCollapsed((collapsed) => !collapsed);
    const openSearch = () => setSearchOpen(true);
    window.addEventListener("qone-toggle-sidebar", toggleSidebar);
    window.addEventListener("qone-open-search", openSearch);
    return () => {
      window.removeEventListener("qone-toggle-sidebar", toggleSidebar);
      window.removeEventListener("qone-open-search", openSearch);
    };
  }, [setSidebarCollapsed]);
  useEffect(() => {
    const onShortcut = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
        event.preventDefault();
        setSearchOpen(true);
      }
    };
    window.addEventListener("keydown", onShortcut);
    return () => window.removeEventListener("keydown", onShortcut);
  }, []);
  const lastError = useStore((s) => s.lastError);
  const importWorkspace = useStore((s) => s.importWorkspace);
  const [sidebarDropActive, setSidebarDropActive] = useState(false);
  const sidebarRef = useRef<HTMLElement>(null);
  const handleSidebarPaths = useCallback(async (paths: string[]) => {
    const directories = await nativeDroppedDirectories(paths);
    await Promise.all(directories.map((path) => importWorkspace(path)));
  }, [importWorkspace]);
  const handleSidebarHover = useCallback((active: boolean) => setSidebarDropActive(active), []);
  useNativePathDrop(sidebarRef, handleSidebarPaths, handleSidebarHover);

  const sidebarLayout = useSidebarPreferences((s) => s.layout);
  const sessionsLoaded = useStore((s) => s.sessionsLoaded);
  const workspacesLoaded = useStore((s) => s.workspacesLoaded);
  const collapsedSidebar = useMemo(
    () => <CollapsedSidebar collapsed={sidebarCollapsed} onOpenSidebar={openSidebar} onOpenSettings={openSettings} />,
    [sidebarCollapsed, openSidebar, openSettings],
  );

  return (
      <div className="q-chat-layout relative flex h-full w-full overflow-hidden">
        <PendingRunDispatcher pendingRun={pendingRun} />
        <ResizableSidebar collapsed={sidebarCollapsed} onCollapsedChange={setSidebarCollapsed} collapsedContent={collapsedSidebar}>
        <aside
          ref={sidebarRef}
          data-native-folder-drop={sidebarDropActive || undefined}
          className={cn(
            "q-sidebar bg-background flex h-full w-full flex-col overflow-hidden border-r border-border/50",
          )}
        >
          <div className="flex h-12 shrink-0 items-center overflow-hidden px-2">
            <TooltipIconButton
              variant="ghost"
              size="icon"
              tooltip={t("sidebar.collapse")}
              side="right"
              onClick={() => setSidebarCollapsed(true)}
              className="size-8 shrink-0"
            >
              <CodexIcon src={sidebarIcon} className="size-4" />
            </TooltipIconButton>
            <Logo collapsed={false} />
            <TooltipIconButton
              variant="ghost"
              size="icon"
              tooltip={t("sidebar.searchChats")}
              side="right"
              onClick={() => setSearchOpen(true)}
              className="q-sidebar-search-trigger ml-auto size-8 shrink-0 p-2"
            >
              <AnimatedSidebarIcon kind="search" />
            </TooltipIconButton>
          </div>
          <ThreadListRoot className="relative min-h-0 w-full flex-1 gap-0 overflow-hidden">
            <div className="flex shrink-0 flex-col gap-0.5 px-2 pb-2">
              <NewChatButton />
              <Link
                to="/teams"
                aria-label={t("team.title")}
                data-slot="q-sidebar-app-link"
                onMouseEnter={() => { void loadTeamPage(); }}
                onFocus={() => { void loadTeamPage(); }}
                className={cn(
                  "group hover:bg-muted text-foreground/95 hover:text-foreground flex h-[30px] items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors",
                  "w-full",
                )}
              >
                <AnimatedSidebarIcon kind="team" />
                <span className="overflow-hidden whitespace-nowrap">{t("team.title")}</span>
              </Link>
              <Link
                to="/schedules"
                aria-label={t("schedules.title")}
                data-slot="q-sidebar-app-link"
                onMouseEnter={() => { void loadSchedulesPage(); }}
                onFocus={() => { void loadSchedulesPage(); }}
                className="group hover:bg-muted text-foreground/95 hover:text-foreground flex h-[30px] w-full items-center gap-2.5 rounded-md px-2.5 text-sm transition-colors"
              >
                <AnimatedSidebarIcon kind="schedule" />
                <span className="overflow-hidden whitespace-nowrap">{t("schedules.title")}</span>
              </Link>
            </div>
            <div className="scrollbar-none flex min-h-0 flex-1 flex-col gap-4 overflow-x-hidden overflow-y-auto px-2 pt-1 pb-2">
              {sidebarLayout === "project" && (!workspacesLoaded || !sessionsLoaded) && <SidebarLoadingSkeleton layout="project" />}
              {sidebarLayout === "project" && workspacesLoaded && sessionsLoaded && <div>
                <ProjectSection />
              </div>}
              {sidebarLayout === "list" && !sessionsLoaded && <SidebarLoadingSkeleton layout="list" />}
              {sidebarLayout === "list" && sessionsLoaded && <ThreadListItems />}
            </div>
          </ThreadListRoot>
          <SidebarFooter collapsed={false} onOpenSettings={openSettings} />
        </aside>
        </ResizableSidebar>

        <ChatRuntimeHost dockView={dockView} lastError={lastError} dismissError={dismissLastError} />
        <ScopedWorkspaceDocks onViewChange={setDockView} />
        {settingsMounted && <Suspense fallback={null}>
          <SettingsDialog open={settingsOpen} onClose={closeSettings} initialSection={settingsSection} />
        </Suspense>}
        {searchOpen && <ChatSearchDialog open onClose={closeSearch} />}
      </div>
  );
}

const ChatRuntimeHost = memo(function ChatRuntimeHost({ dockView, lastError, dismissError }: { dockView?: string; lastError?: string; dismissError: () => void }) {
  const { t } = useLocale();
  return <>
    <div className="q-chat-shell relative flex min-w-0 flex-1 flex-col overflow-hidden bg-background">
      <BackgroundTasks dockOpen={Boolean(dockView)} dockView={dockView} renderHeader={(taskToggle) => <ThreadHeader dockView={dockView} taskToggle={taskToggle} />}>
        <div className="q-chat-content relative min-h-0 min-w-0 flex-1 overflow-hidden">
          {lastError && <div className="error-banner absolute inset-x-4 top-2 z-50" role="alert">
            <span>{lastError}</span>
            <button className="icon-button" onClick={dismissError} aria-label={t("common.dismissError")}><X size={15} /></button>
          </div>}
          <Suspense fallback={<ThreadLoadingFallback />}><Thread><PendingApprovals /></Thread></Suspense>
        </div>
      </BackgroundTasks>
    </div>
  </>;
});

function ChatPageRuntime({ pendingRun, ...props }: Omit<React.ComponentProps<typeof ChatPageContent>, "pendingRun"> & { pendingRun: React.MutableRefObject<PendingRun | null> }) {
  const runtime = useQoneRuntime(pendingRun);
  return <AssistantRuntimeProvider runtime={runtime}><StableChatPageContent pendingRun={pendingRun} {...props} /></AssistantRuntimeProvider>;
}

const StableChatPageContent = memo(ChatPageContent);

function ChatPage({ initialSettingsOpen = false }: { initialSettingsOpen?: boolean }) {
  const pendingRun = useRef<PendingRun | null>(null);
  return <ChatPageRuntime pendingRun={pendingRun} initialSettingsOpen={initialSettingsOpen} />;
}

function PageLayout({ title, children }: { title: string; children: ReactNode }) {
  const { t } = useLocale();
  return (
    <div className="page-shell">
      <header className="page-topbar">
        <div className="page-topbar-actions">
          <Link to="/" className="page-back-link page-back-link-icon" aria-label={t("common.close")} title={t("common.close")}>
            <CodexIcon src={closeIcon} className="size-4" />
          </Link>
          <span className="page-title">{title}</span>
        </div>
        <ThemeButton />
      </header>
      <main className="page-content">{children}</main>
    </div>
  );
}

function ManagementPanel({ kind }: { kind: "skills" | "permissions" }) {
  const { t } = useLocale();
  const send = useStore((state) => state.send);
  const skills = useStore((state) => state.skills);
  const workspaces = useStore((state) => state.workspaces);
  const currentWorkspaceId = useStore((state) => state.currentWorkspaceId);
  const permissionRules = useStore((state) => state.permissionRules);
  const setPermission = useStore((state) => state.setPermission);
  const lastError = useStore((state) => state.lastError);
  useEffect(() => {
    if (kind === "skills") send({ type: "skills.list", requestId: crypto.randomUUID(), cwd: workspaces.find((w) => w.id === currentWorkspaceId)?.path });
    if (kind === "permissions") send({ type: "permission.list", requestId: crypto.randomUUID() });
  }, [kind, send, workspaces, currentWorkspaceId]);
  const titles = { skills: t("nav.skills"), permissions: t("composer.permissions") };
  return <PageLayout title={titles[kind]}>
    {lastError && <p className="error-banner" role="alert">{lastError}</p>}
    <div className="settings-panel">
      {kind === "skills" && <div className="simple-list">{skills.length === 0 ? <p className="muted-copy">{t("app.noSkills")}</p> : skills.map((skill) => <div className="simple-list-row stacked" key={skill.id}><strong>{skill.name}</strong><small>{skill.description}</small><code>{skill.path}</code></div>)}</div>}
      {kind === "permissions" && <div className="simple-list">{permissionRules.length === 0 ? <p className="muted-copy">{t("app.noPermissions")}</p> : permissionRules.map((rule) => <div className="simple-list-row" key={`${rule.subjectId}:${rule.permission}`}><div><strong>{rule.subjectId}</strong><small>{rule.permission}</small></div><QoneSelect value={rule.decision} onChange={(value) => setPermission({ subjectId: rule.subjectId, permission: rule.permission, decision: value as "allow" | "ask" | "deny" })} options={[{ value: "allow", label: t("app.allow") }, { value: "ask", label: t("app.ask") }, { value: "deny", label: t("app.deny") }]} ariaLabel={t("app.subjectPermissions", { subject: rule.subjectId })} triggerClassName="qone-select-trigger-compact" /></div>)}</div>}
    </div>
  </PageLayout>;
}

export default function App() {
  const { t } = useLocale();
  const { pathname } = useLocation();

  useEffect(() => {
    reportStartup("Application route mounted");
    initBridge();
  }, []);

  useEffect(() => {
    let dispose: (() => void) | undefined;
    let active = true;
    void listen<{ sessionId?: string }>("notification:clicked", (event) => {
      const sessionId = event.payload?.sessionId;
      if (!sessionId) return;
      window.dispatchEvent(new CustomEvent("qone-close-settings"));
      useStore.getState().selectSession(sessionId);
    }).then((unlisten) => {
      if (active) dispose = unlisten;
      else unlisten();
    }).catch(() => undefined);
    return () => {
      active = false;
      dispose?.();
    };
  }, []);

  const pageKey = pageTransitionKey(pathname);

  return <AppChrome path={pathname}>
    <RouteSessionSync pathname={pathname} />
    <PageTransitionStage pageKey={pageKey}>
      {pageKey === "browser"
        ? <Suspense fallback={<ConversationLoadingSkeleton />}><BrowserPage /></Suspense>
        : pageKey === "teams"
        ? <Suspense fallback={<ConversationLoadingSkeleton />}><TeamPage /></Suspense>
        : pageKey === "schedules"
        ? <PageLayout title={t("schedules.title")}><Suspense fallback={null}><SchedulesPage /></Suspense></PageLayout>
        : pageKey === "skills" || pageKey === "permissions"
        ? <ManagementPanel kind={pageKey} />
        : <ChatPage initialSettingsOpen={pathname === "/settings"} />}
    </PageTransitionStage>
    {/* Every page asks for confirmation through this one host. */}
    <ConfirmationDialogHost />
  </AppChrome>;
}
