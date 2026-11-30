import { cn } from "../../lib/utils";
import { useStore } from "../../store";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import type { SessionInfo, WorkspaceInfo } from "@qone/protocol";
import { AnimatePresence, motion } from "motion/react";
import { ChevronDownIcon, PinIcon } from "lucide-react";
import { CodexIcon } from "../ui/CodexIcon";
import folderIcon from "../../assets/codex-icons/folder-light-16.svg";
import folderOpenIcon from "../../assets/codex-icons/folder-open-light-16.svg";
import plusIcon from "../../assets/codex-icons/plus-md-light-16.svg";
import { memo, useEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { createSidebarSessionsSelector, isSidebarSessionRunning } from "../../lib/sidebar-sessions";
import { SidebarContextMenu, SidebarEntityMenu, SidebarMenu } from "./sidebar-menu";
import { useLocale } from "../../localization";
import { groupProjectSidebarSessions, sortSidebarWorkspaces, useSidebarPreferences } from "../../lib/sidebar-preferences";
import { MorphingSpinner, SessionCompletionDot } from "./morphing-spinner";
import { SidebarSessionTitle } from "./sidebar-session-title";
import { SidebarSessionActions } from "./sidebar-session-pin-action";
import { ServerPickerDialog } from "./server-picker-dialog";
import { MeasuredCollapse } from "./elements/measured-collapse";

const rowButtonClass = "text-foreground/95 group-hover:text-foreground flex h-full min-w-0 flex-1 items-center gap-2 rounded-md px-2 text-start outline-none transition-colors";

const SessionRow: FC<{ session: SessionInfo; dragGroup: string; fade?: "on" | "off"; accessory?: ReactNode }> = memo(({ session, dragGroup, fade, accessory }) => {
  const { t } = useLocale();
  const currentSessionId = useStore((s) => s.currentSessionId);
  const selectSession = useStore((s) => s.selectSession);
  const renameSession = useStore((s) => s.renameSession);
  const deleteSession = useStore((s) => s.deleteSession);
  const priority = useSidebarPreferences((s) => s.priorityIds.includes(session.id));
  const titleGenerating = useStore((s) => s.titleGeneratingSessionIds.includes(session.id));
  const isRunning = useStore((s) => isSidebarSessionRunning(s, session.id));
  const isCompleted = useStore((s) => s.completedSessionIds.includes(session.id));
  const togglePriority = useSidebarPreferences((s) => s.togglePriority);
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(session.title);
  const inputRef = useRef<HTMLInputElement>(null);
  const active = currentSessionId === session.id;
  useEffect(() => { if (renaming) inputRef.current?.select(); }, [renaming]);
  useEffect(() => { if (!renaming) setTitle(session.title); }, [session.title, renaming]);
  const submitRename = () => {
    const next = title.trim();
    if (next && next !== session.title) renameSession(session.id, next);
    setRenaming(false);
  };
  const isBusy = titleGenerating || isRunning;
  const togglePinned = () => togglePriority(session.id);
  const deleteChat = async () => {
    if (await confirmDestructiveAction(t("session.deleteConfirm", { title: session.title || t("sidebar.newChat") }))) {
      deleteSession(session.id);
    }
  };

  return (
    <SidebarContextMenu
      pinned={priority}
      onTogglePinned={togglePinned}
      onRename={() => setRenaming(true)}
      onDelete={deleteChat}
      disabled={renaming}
    >
    <motion.div layout="position" data-active={active || undefined} data-fade={fade}
      data-sidebar-drag-id={renaming ? undefined : session.id} data-sidebar-drag-kind="session" data-sidebar-drag-group={dragGroup}
      className={cn("q-sidebar-session-row group relative flex h-[30px] items-center rounded-[10px]", renaming && "bg-muted")}>
      {renaming ? (
        <input ref={inputRef} value={title} onChange={(event) => setTitle(event.target.value)} onBlur={submitRename}
          onKeyDown={(event) => { if (event.key === "Enter") submitRename(); if (event.key === "Escape") { setTitle(session.title); setRenaming(false); } }}
          className="border-input bg-background focus:border-ring mx-1 h-6 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none"
          aria-label={t("sidebar.renameSession")} />
      ) : (
        <button type="button" data-sidebar-drag-handle="" className={cn(rowButtonClass, "q-sidebar-session-trigger")}
          onClick={() => selectSession(session.id)} aria-current={active ? "page" : undefined}>
          <span className="q-sidebar-project-session-leading" aria-hidden="true" />
          <SidebarSessionTitle title={session.title || t("sidebar.newChat")}>{session.title || t("sidebar.newChat")}</SidebarSessionTitle>
        </button>
      )}
      {!renaming && accessory}
      {!renaming && (
        <SidebarSessionActions pinned={priority} onTogglePinned={togglePinned}
          status={isRunning ? <MorphingSpinner className="size-3.5" /> : isCompleted ? <SessionCompletionDot /> : isBusy ? <MorphingSpinner className="size-3.5" label={t("chat.generatingTitle")} /> : undefined}>
          <SidebarEntityMenu pinned={priority} onTogglePinned={togglePinned} onRename={() => setRenaming(true)}
            onDelete={deleteChat} ariaLabel={t("sidebar.chatOptions")} />
        </SidebarSessionActions>
      )}
    </motion.div>
    </SidebarContextMenu>
  );
});

const PROJECT_SESSION_PREVIEW = 5;

/** Shows the latest chats plus a faded next one; the toggle fades in on the last visible row. */
export const ProjectSessions: FC<{ workspaceId: string; sessions: SessionInfo[] }> = ({ workspaceId, sessions }) => {
  const { t } = useLocale();
  const [showAll, setShowAll] = useState(false);
  const activeIndex = useStore((s) => sessions.findIndex((session) => session.id === s.currentSessionId));
  if (!sessions.length) return <p className="text-muted-foreground px-2 py-1 text-xs">{t("sidebar.noChatsInProject")}</p>;
  // Collapsed, an older open chat is lifted into the preview; expanded, every chat keeps its own place.
  const lifted = !showAll && activeIndex >= PROJECT_SESSION_PREVIEW ? sessions[activeIndex] : undefined;
  const limit = PROJECT_SESSION_PREVIEW - (lifted ? 1 : 0);
  const [next, ...older] = sessions.slice(limit).filter((session) => session !== lifted);
  const last = older.at(-1);
  const toggle = (
    <button type="button" aria-expanded={showAll} className="q-sidebar-session-toggle" onClick={() => setShowAll((open) => !open)}
      aria-label={t(showAll ? "sidebar.collapseChats" : "sidebar.showAllChats")} title={t(showAll ? "sidebar.collapseChats" : "sidebar.showAllChats")}>
      <ChevronDownIcon className="size-3.5" aria-hidden="true" />
    </button>
  );
  const row = (session: SessionInfo, accessory?: ReactNode, fade?: "on" | "off") => (
    <SessionRow key={session.id} session={session} dragGroup={`session:workspace:${workspaceId}`} accessory={accessory} fade={fade} />
  );
  return (
    <>
      {sessions.slice(0, limit).map((session) => row(session))}
      {lifted && row(lifted)}
      {next && (
        <div>
          {row(next, showAll && last ? undefined : toggle, showAll ? "off" : "on")}
          {older.length > 0 && (
            <MeasuredCollapse open={showAll} unmountOnClose>
              <div className="flex flex-col gap-0.5 pt-0.5">{older.map((session) => row(session, session === last ? toggle : undefined))}</div>
            </MeasuredCollapse>
          )}
        </div>
      )}
    </>
  );
};

const ProjectRow: FC<{ workspace: WorkspaceInfo; sessions: SessionInfo[] }> = ({ workspace, sessions }) => {
  const { t } = useLocale();
  const pinnedWorkspaceIds = useStore((s) => s.pinnedWorkspaceIds);
  const allWorkspaces = useStore((s) => s.workspaces);
  const currentWorkspaceId = useStore((s) => s.currentWorkspaceId);
  const selectWorkspace = useStore((s) => s.selectWorkspace);
  const newSessionInWorkspace = useStore((s) => s.newSessionInWorkspace);
  const renameWorkspace = useStore((s) => s.renameWorkspace);
  const deleteWorkspace = useStore((s) => s.deleteWorkspace);
  const togglePinWorkspace = useStore((s) => s.togglePinWorkspace);
  const expandedWorkspaceIds = useSidebarPreferences((s) => s.expandedWorkspaceIds);
  const expandedStateInitialized = useSidebarPreferences((s) => s.workspaceExpandedStateInitialized);
  const setWorkspaceExpanded = useSidebarPreferences((s) => s.setWorkspaceExpanded);
  const defaultExpandedWorkspaceIds = allWorkspaces.filter((item) => item.id === currentWorkspaceId).map((item) => item.id);
  const expanded = expandedStateInitialized ? expandedWorkspaceIds.includes(workspace.id) : currentWorkspaceId === workspace.id;
  const [renaming, setRenaming] = useState(false);
  const [name, setName] = useState(workspace.name);
  const [serverBinding, setServerBinding] = useState<string[]>();
  const bindServers = () => setServerBinding(useStore.getState().workspaceServerIds[workspace.id] ?? []);
  const inputRef = useRef<HTMLInputElement>(null);
  const pinned = pinnedWorkspaceIds.includes(workspace.id);
  useEffect(() => { if (renaming) inputRef.current?.select(); }, [renaming]);
  const submitRename = () => {
    const next = name.trim();
    if (next && next !== workspace.name) renameWorkspace(workspace.id, next);
    setRenaming(false);
  };
  const deleteProject = async () => {
    if (await confirmDestructiveAction(t("workspace.deleteConfirm", { name: workspace.name }))) deleteWorkspace(workspace.id);
  };
  const startNewChatInProject = () => {
    // 保持当前侧边栏展开状态，避免新建会话时自动展开目标项目
    if (!expandedStateInitialized) {
      setWorkspaceExpanded(workspace.id, expanded, defaultExpandedWorkspaceIds);
    }
    newSessionInWorkspace(workspace.id);
  };

  return (
    <motion.div layout="position" initial={{ opacity: 0, y: 4 }} animate={{ opacity: 1, y: 0 }} exit={{ opacity: 0, y: -4 }} className="relative">
      <SidebarContextMenu
        pinned={pinned}
        onTogglePinned={() => togglePinWorkspace(workspace.id)}
        onRename={() => setRenaming(true)}
        onDelete={deleteProject}
        onBindServers={bindServers}
        onNewChat={startNewChatInProject}
        newChatLabel={t("sidebar.newChatInProject", { name: workspace.name })}
        disabled={renaming}
      >
        <div data-sidebar-drag-id={renaming ? undefined : workspace.id} data-sidebar-drag-kind="workspace"
          data-sidebar-drag-group={pinned ? "workspace:pinned" : "workspace:regular"}
          className={cn("q-sidebar-project-row group relative flex h-[30px] items-center rounded-[10px] transition-colors", renaming && "bg-muted")}>
          {renaming ? (
            <input ref={inputRef} value={name} onChange={(event) => setName(event.target.value)} onBlur={submitRename}
              onKeyDown={(event) => { if (event.key === "Enter") submitRename(); if (event.key === "Escape") { setName(workspace.name); setRenaming(false); } }}
              className="border-input bg-background focus:border-ring mx-1 h-7 min-w-0 flex-1 rounded-md border px-2 text-xs outline-none"
              aria-label={t("sidebar.renameProject")} />
          ) : (
            <button type="button" data-sidebar-drag-handle="" className={cn(rowButtonClass, "q-sidebar-project-trigger")}
              onClick={() => { selectWorkspace(workspace.id); setWorkspaceExpanded(workspace.id, !expanded, defaultExpandedWorkspaceIds); }}
              title={workspace.path} aria-expanded={expanded}>
              <CodexIcon src={expanded ? folderOpenIcon : folderIcon} className="text-muted-foreground size-4 shrink-0" />
              <span className="min-w-0 flex-1 truncate">{workspace.name}</span>
              {pinned && <PinIcon className="q-sidebar-project-pin text-muted-foreground size-3 shrink-0" />}
            </button>
          )}
          {!renaming && (
            <div className="q-sidebar-project-actions flex shrink-0 items-center gap-1">
              <SidebarEntityMenu pinned={pinned} onTogglePinned={() => togglePinWorkspace(workspace.id)}
                onRename={() => setRenaming(true)} onDelete={deleteProject} onBindServers={bindServers}
                ariaLabel={t("sidebar.projectOptions", { name: workspace.name })} />
              <button type="button" className="text-muted-foreground hover:text-foreground grid size-6 shrink-0 place-items-center rounded-md"
                aria-label={t("sidebar.newChatInProject", { name: workspace.name })} title={t("sidebar.newChat")}
                onClick={startNewChatInProject}>
                <CodexIcon src={plusIcon} className="size-3.5" />
              </button>
            </div>
          )}
        </div>
      </SidebarContextMenu>
      {serverBinding && <ServerPickerDialog open onOpenChange={(open) => { if (!open) setServerBinding(undefined); }}
        title={t("sidebar.bindServers")} description={t("sidebar.bindServersDescription", { name: workspace.name })}
        ids={serverBinding} onChange={setServerBinding} onSave={() => useStore.getState().setWorkspaceServerIds(workspace.id, serverBinding)} />}
      <AnimatePresence initial={false}>
        {expanded && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
            <div className="flex min-w-0 flex-col gap-0.5 pb-1">
              <ProjectSessions workspaceId={workspace.id} sessions={sessions} />
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </motion.div>
  );
};

interface ProjectGroupProps {
  dragGroup: string;
  label: string;
  workspaces: WorkspaceInfo[];
  sessionsByWorkspace: ReadonlyMap<string, SessionInfo[]>;
  emptyText: string;
  leadingSessions?: SessionInfo[];
  actions?: ReactNode;
}

const ProjectGroup: FC<ProjectGroupProps & { sectionId: string }> = ({ sectionId, dragGroup, label, workspaces, sessionsByWorkspace, emptyText, leadingSessions = [], actions }) => {
  const expandedSectionIds = useSidebarPreferences((s) => s.expandedSectionIds);
  const expandedStateInitialized = useSidebarPreferences((s) => s.sectionExpandedStateInitialized);
  const setSectionExpanded = useSidebarPreferences((s) => s.setSectionExpanded);
  const open = expandedStateInitialized ? expandedSectionIds.includes(sectionId) : true;
  return (
    <div>
      <div className="q-sidebar-section-row group/section relative flex h-7 items-center">
        <button type="button" className="q-sidebar-section-label text-muted-foreground hover:text-foreground flex min-w-0 flex-1 items-center gap-1 px-1.5 text-sm font-semibold transition-colors"
          onClick={() => setSectionExpanded(sectionId, !open, ["pinned", "projects", "chats"])} aria-expanded={open}>
          <span>{label}</span>
          <ChevronDownIcon className={cn("size-3.5 shrink-0 transition-[transform,rotate,opacity] group-hover/section:opacity-100", open ? "opacity-0" : "-rotate-90 opacity-100")} />
        </button>
        {actions}
      </div>
      <AnimatePresence initial={false}>
        {open && (
          <motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: "auto", opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden">
            <div className="flex flex-col gap-0.5 pb-1">
              <AnimatePresence initial={false} mode="popLayout">
                {leadingSessions.map((session) => <SessionRow key={session.id} session={session} dragGroup={dragGroup} />)}
                {workspaces.map((workspace) => (
                  <ProjectRow key={workspace.id} workspace={workspace} sessions={sessionsByWorkspace.get(workspace.id) ?? []} />
                ))}
              </AnimatePresence>
              {workspaces.length === 0 && leadingSessions.length === 0 && <p className="q-sidebar-empty text-muted-foreground px-2.5 py-1 text-xs">{emptyText}</p>}
            </div>
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export const ProjectSection: FC = () => {
  const { t } = useLocale();
  const workspaces = useStore((s) => s.workspaces);
  const selectSidebarSessions = useMemo(createSidebarSessionsSelector, []);
  const sessions = useStore((s) => selectSidebarSessions(s.sessions));
  const pinnedWorkspaceIds = useStore((s) => s.pinnedWorkspaceIds);
  const chooseWorkspace = useStore((s) => s.chooseWorkspace);
  const [sectionMenuOpen, setSectionMenuOpen] = useState(false);
  const sidebarPreferences = useSidebarPreferences();
  const pinnedWorkspaceSet = new Set(pinnedWorkspaceIds);
  const orderedWorkspaces = sortSidebarWorkspaces(workspaces, sidebarPreferences.workspaceOrder);
  const pinned = orderedWorkspaces.filter((workspace) => pinnedWorkspaceSet.has(workspace.id));
  const regular = orderedWorkspaces.filter((workspace) => !pinnedWorkspaceSet.has(workspace.id));
  const sessionGroups = groupProjectSidebarSessions(sessions, workspaces.map((workspace) => workspace.id), sidebarPreferences);
  return (
    <div className="flex flex-col gap-4">
      {(pinned.length > 0 || sessionGroups.pinned.length > 0) && (
        <ProjectGroup sectionId="pinned" dragGroup="session:pinned" label={t("sidebar.pinnedProjects")} workspaces={pinned}
          sessionsByWorkspace={sessionGroups.byWorkspace} leadingSessions={sessionGroups.pinned} emptyText={t("sidebar.noPinnedProjects")} />
      )}
      <ProjectGroup sectionId="projects" dragGroup="session:projects" label={t("sidebar.projects")} workspaces={regular}
        sessionsByWorkspace={sessionGroups.byWorkspace} emptyText={t("sidebar.noProjects")}
        actions={
          <div className={cn("q-sidebar-section-actions flex shrink-0 items-center gap-1 pr-1", sectionMenuOpen && "is-open")}>
            <SidebarMenu trigger="more" onOpenChange={setSectionMenuOpen} />
            <button type="button" className="text-muted-foreground hover:text-foreground grid size-6 place-items-center rounded-md"
              aria-label={t("chat.importProject")} title={t("chat.importProject")} onClick={chooseWorkspace}>
              <CodexIcon src={plusIcon} className="size-3.5" />
            </button>
          </div>
        } />
      {sessionGroups.unassigned.length > 0 && (
        <ProjectGroup sectionId="chats" dragGroup="session:unassigned" label={t("sidebar.chats")} workspaces={[]}
          sessionsByWorkspace={sessionGroups.byWorkspace} leadingSessions={sessionGroups.unassigned} emptyText="" />
      )}
    </div>
  );
};
