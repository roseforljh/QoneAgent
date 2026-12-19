import { useCallback, useMemo, useRef, useState, type ReactNode } from "react";
import { Popover } from "radix-ui";
import type { SessionInfo, WorkspaceInfo } from "@qone/protocol";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { filterSidebarSessions, sortSidebarSessions, sortSidebarWorkspaces, useSidebarPreferences, useSidebarSort } from "../../lib/sidebar-preferences";
import { RECENT_SIDEBAR_SESSION_LIMIT, recentSidebarSessions } from "../../lib/sidebar-sessions";
import { useSidebarRows } from "../../lib/sidebar-rows";
import { CodexIcon } from "../ui/CodexIcon";
import folderIcon from "../../assets/codex-icons/folder-light-16.svg";
import chevronIcon from "../../assets/codex-icons/chevron-right-md-light-16.svg";
import chatIcon from "../../assets/codex-icons/chat-bubble-light-16.svg";
import chatsIcon from "../../assets/codex-icons/chat-bubbles-on-bubble-light-16.svg";
import historyIcon from "../../assets/codex-icons/clock-arrow-rotate-counterclockwise-light-16.svg";
import pinIcon from "../../assets/codex-icons/pin-light-16.svg";
import plusIcon from "../../assets/codex-icons/plus-md-light-16.svg";
import { TooltipIconButton } from "./tooltip-icon-button";
import { SidebarLoadingSkeleton } from "./loading-skeleton";
import { MorphingSpinner } from "./morphing-spinner";
import { SidebarWindow, SIDEBAR_WINDOW_THRESHOLD } from "./sidebar-window";
import "./collapsed-sidebar.css";

export function ProjectSessionList({ sessions, currentSessionId, runningIds, onSelect }: {
  sessions: readonly SessionInfo[];
  currentSessionId?: string;
  runningIds: readonly string[];
  onSelect: (id: string) => void;
}) {
  const { t } = useLocale();
  const running = new Set(runningIds);
  const itemKey = useCallback((index: number) => sessions[index].id, [sessions]);
  const row = (session: SessionInfo) => <button key={session.id} type="button"
    className="q-project-popover-row" aria-current={session.id === currentSessionId ? "page" : undefined}
    onClick={() => onSelect(session.id)} title={session.title || t("sidebar.newChat")}>
    <CodexIcon src={chatIcon} className="size-4 shrink-0 text-muted-foreground" />
    <span className="min-w-0 flex-1 truncate">{session.title || t("sidebar.newChat")}</span>
    {running.has(session.id) && <MorphingSpinner className="size-3.5 shrink-0" />}
  </button>;
  if (!sessions.length) return <p className="q-project-popover-empty">{t("sidebar.noChatsInProject")}</p>;
  return sessions.length > SIDEBAR_WINDOW_THRESHOLD
    ? <SidebarWindow popover count={sessions.length} itemKey={itemKey}>{(index) => row(sessions[index])}</SidebarWindow>
    : sessions.map(row);
}

/** Card body shared by the project, chats and recent popovers. */
function SessionCard({ title, hint, sessions, newChatLabel, onNewChat, onClose }: {
  title: string;
  hint?: string;
  sessions: readonly SessionInfo[];
  newChatLabel?: string;
  onNewChat?: () => void;
  onClose: () => void;
}) {
  const loaded = useStore((state) => state.sessionsLoaded);
  const currentSessionId = useSidebarRows((state) => state.currentSessionId);
  const runningIds = useSidebarRows((state) => state.runningSessionIds);
  const subagentRunningIds = useSidebarRows((state) => state.subagentRunningSessionIds);
  const backgroundJobRunningIds = useSidebarRows((state) => state.backgroundJobRunningSessionIds);
  const activeGoalIds = useSidebarRows((state) => state.activeGoalSessionIds);
  const compactionStatuses = useSidebarRows((state) => state.compactionStatuses);
  const autoCompactionStatuses = useSidebarRows((state) => state.autoCompactionStatuses);
  const selectSession = useSidebarRows((state) => state.selectSession);
  return <>
    <div className="q-project-popover-heading">
      <span className="min-w-0 flex-1 truncate" title={hint}>{title}</span>
      {onNewChat && <TooltipIconButton tooltip={newChatLabel ?? title} onClick={() => { onNewChat(); onClose(); }}>
        <CodexIcon src={plusIcon} className="size-4" />
      </TooltipIconButton>}
    </div>
    <div className="q-project-popover-list">
      {loaded || sessions.length > 0 ? <ProjectSessionList sessions={sessions} currentSessionId={currentSessionId}
        runningIds={[...runningIds, ...subagentRunningIds, ...backgroundJobRunningIds, ...activeGoalIds, ...Object.keys(compactionStatuses), ...Object.keys(autoCompactionStatuses)]} onSelect={(id) => { selectSession(id); onClose(); }} />
        : <SidebarLoadingSkeleton layout="list" />}
    </div>
  </>;
}

function useWorkspaceSessions(workspaceId: string | undefined) {
  const sessions = useStore((state) => state.sessions);
  const preferences = useSidebarSort();
  // The expanded sidebar moves pinned chats into their own section. These cards
  // must retain every chat belonging to the workspace, including pins.
  return useMemo(() => workspaceId ? sortSidebarSessions(filterSidebarSessions(sessions, workspaceId, []), preferences) : [],
    [sessions, workspaceId, preferences]);
}

function ProjectSessions({ workspace, onClose }: { workspace: WorkspaceInfo; onClose: () => void }) {
  const { t } = useLocale();
  const newSession = useStore((state) => state.newSessionInWorkspace);
  return <SessionCard title={workspace.name} hint={workspace.path} sessions={useWorkspaceSessions(workspace.id)}
    newChatLabel={t("sidebar.newChatInProject", { name: workspace.name })} onNewChat={() => newSession(workspace.id)} onClose={onClose} />;
}

function RailPopover({ label, icon, children }: { label: string; icon: string; children: (close: () => void) => ReactNode }) {
  const [open, setOpen] = useState(false);
  return <Popover.Root open={open} onOpenChange={setOpen}>
    <Popover.Trigger asChild>
      <TooltipIconButton tooltip={label} className="q-sidebar-rail-action">
        <CodexIcon src={icon} className="size-4" />
      </TooltipIconButton>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="q-project-popover q-project-sessions-popover" side="right" align="start" sideOffset={10}
        collisionPadding={12} aria-label={label}>
        {children(() => setOpen(false))}
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}

export function SidebarRecentPopover() {
  const { t } = useLocale();
  const sessions = useStore((state) => state.sessions);
  const recent = useMemo(() => recentSidebarSessions(sessions, RECENT_SIDEBAR_SESSION_LIMIT), [sessions]);
  return <RailPopover label={t("sidebar.recentSection")} icon={historyIcon}>
    {(close) => <SessionCard title={t("sidebar.recentSection")} sessions={recent} onClose={close} />}
  </RailPopover>;
}

export function SidebarChatsPopover() {
  const { t } = useLocale();
  const chats = useStore((state) => state.workspaces.find((workspace) => workspace.kind === "chats"));
  const newSession = useStore((state) => state.newSessionInWorkspace);
  const sessions = useWorkspaceSessions(chats?.id);
  if (!chats) return null;
  return <RailPopover label={t("sidebar.chats")} icon={chatsIcon}>
    {(close) => <SessionCard title={t("sidebar.chats")} sessions={sessions} newChatLabel={t("sidebar.newChat")}
      onNewChat={() => newSession(chats.id)} onClose={close} />}
  </RailPopover>;
}

export function SidebarProjectsPopover() {
  const { t } = useLocale();
  const [open, setOpen] = useState(false);
  const [projectId, setProjectId] = useState<string>();
  const list = useRef<HTMLDivElement>(null);
  const sessionsCard = useRef<HTMLDivElement>(null);
  const workspaces = useStore((state) => state.workspaces);
  const loaded = useStore((state) => state.workspacesLoaded);
  const pinnedIds = useStore((state) => state.pinnedWorkspaceIds);
  const chooseWorkspace = useStore((state) => state.chooseWorkspace);
  const order = useSidebarPreferences((state) => state.workspaceOrder);
  const projects = useMemo(() => {
    const pinned = new Set(pinnedIds);
    return sortSidebarWorkspaces(workspaces.filter((workspace) => workspace.kind !== "chats"), order)
      .sort((a, b) => Number(pinned.has(b.id)) - Number(pinned.has(a.id)));
  }, [workspaces, order, pinnedIds]);
  const project = projectId ? projects.find((workspace) => workspace.id === projectId) : undefined;
  const itemKey = useCallback((index: number) => projects[index].id, [projects]);
  const row = (workspace: WorkspaceInfo) => {
    const selected = workspace.id === projectId;
    const button = <button key={workspace.id} type="button" className="q-project-popover-row" title={workspace.path}
      aria-expanded={selected} data-state={selected ? "open" : "closed"}
      onClick={() => setProjectId((current) => current === workspace.id ? undefined : workspace.id)}>
      <CodexIcon src={folderIcon} className="size-4 shrink-0 text-muted-foreground" />
      <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
      {pinnedIds.includes(workspace.id) && <CodexIcon src={pinIcon} className="size-3 shrink-0 text-muted-foreground" />}
      <CodexIcon src={chevronIcon} className="size-3.5 shrink-0 text-muted-foreground" />
    </button>;
    return selected ? <Popover.Anchor key={workspace.id} asChild>{button}</Popover.Anchor> : button;
  };
  const changeOpen = (next: boolean) => { setOpen(next); setProjectId(undefined); };
  const close = () => changeOpen(false);
  return <Popover.Root open={open} onOpenChange={changeOpen}>
    <Popover.Trigger asChild>
      <TooltipIconButton tooltip={t("sidebar.projects")} className="q-sidebar-rail-action">
        <CodexIcon src={folderIcon} className="size-4" />
      </TooltipIconButton>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Content className="q-project-popover" side="right" align="start" sideOffset={10} collisionPadding={12}
        aria-label={t("sidebar.projects")} onInteractOutside={(event) => {
          // The session card is portalled; interacting with it is still inside this picker.
          if (sessionsCard.current?.contains(event.target as Node)) event.preventDefault();
        }}>
        <div className="q-project-popover-heading">
          <span className="flex-1">{t("sidebar.projects")}</span>
          <TooltipIconButton tooltip={t("chat.importProject")} onClick={() => { close(); chooseWorkspace(); }}>
            <CodexIcon src={plusIcon} className="size-4" />
          </TooltipIconButton>
        </div>
        {/* One card follows the selected row, so switching projects never closes and reopens a popover. */}
        <Popover.Root open={Boolean(project)} onOpenChange={(next) => { if (!next) setProjectId(undefined); }}>
          <div ref={list} className="q-project-popover-list">
            {!loaded ? <SidebarLoadingSkeleton layout="project" /> : !projects.length
              ? <p className="q-project-popover-empty">{t("sidebar.noProjects")}</p>
              : projects.length > SIDEBAR_WINDOW_THRESHOLD
                ? <SidebarWindow popover count={projects.length} itemKey={itemKey}>{(index) => row(projects[index])}</SidebarWindow>
                : projects.map(row)}
          </div>
          <Popover.Portal>
            <Popover.Content ref={sessionsCard} className="q-project-popover q-project-sessions-popover"
              side="right" align="start" sideOffset={10} collisionPadding={12} aria-label={project?.name}
              // Keep focus on the project row and let other rows switch the card instead of dismissing it.
              onOpenAutoFocus={(event) => event.preventDefault()}
              onInteractOutside={(event) => { if (list.current?.contains(event.target as Node)) event.preventDefault(); }}>
              {project && <ProjectSessions workspace={project} onClose={close} />}
            </Popover.Content>
          </Popover.Portal>
        </Popover.Root>
      </Popover.Content>
    </Popover.Portal>
  </Popover.Root>;
}
