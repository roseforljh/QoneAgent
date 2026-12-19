import { memo, useEffect, useMemo, useRef, useState, type FC } from "react";
import { Popover } from "radix-ui";
import type { ServerInfo, WorkspaceInfo } from "@qone/protocol";
import chatBubbleIcon from "../../assets/codex-icons/chat-bubble-light-16.svg";
import checkIcon from "../../assets/codex-icons/checkmark-md-light-16.svg";
import desktopIcon from "../../assets/codex-icons/desktop-light-16.svg";
import folderPlusIcon from "../../assets/codex-icons/folder-badge-plus-light-16.svg";
import folderIcon from "../../assets/codex-icons/folder-light-16.svg";
import folderOpenIcon from "../../assets/codex-icons/folder-open-light-16.svg";
import laptopIcon from "../../assets/codex-icons/laptop-light-16.svg";
import searchIcon from "../../assets/codex-icons/magnifying-glass-lg-light-16.svg";
import pinIcon from "../../assets/codex-icons/pin-light-16.svg";
import settingsIcon from "../../assets/codex-icons/gear-light-16.svg";
import { useConversationStore } from "../../lib/conversation-context";
import { conversationSession } from "../../lib/session-execution-state";
import { useServerStore } from "../../lib/server-state";
import { sortSidebarWorkspaces, useSidebarPreferences } from "../../lib/sidebar-preferences";
import { workspaceById } from "../../lib/store-indexes";
import { cn } from "../../lib/utils";
import { useLocale } from "../../localization";
import { useStore } from "../../store";
import { CodexIcon } from "../ui/CodexIcon";
import "./composer-queue.css";
import "./composer-context-bar.css";

const EMPTY_IDS: readonly string[] = [];

function environmentSummary(
  serverIds: readonly string[],
  servers: readonly ServerInfo[],
  t: ReturnType<typeof useLocale>["t"],
): { label: string; title: string; isRemote: boolean; status?: ServerInfo["status"] } {
  if (serverIds.length === 0) {
    const localLabel = t("composer.envThisComputer");
    return { label: localLabel, title: t("composer.envThisComputerHint"), isRemote: false };
  }
  const matched = serverIds
    .map((id) => servers.find((server) => server.id === id))
    .filter((server): server is ServerInfo => Boolean(server));
  if (serverIds.length === 1) {
    const single = matched[0];
    const label = single?.name ?? t("composer.envServerCount", { count: 1 });
    const title = single ? `${single.name} (${single.username}@${single.host})` : label;
    return { label, title, isRemote: true, status: single?.status };
  }
  const title = matched.length > 0
    ? matched.map((server) => server.name).join("、")
    : t("composer.envServerCount", { count: serverIds.length });
  const label = matched[0]
    ? `${matched[0].name} +${serverIds.length - 1}`
    : t("composer.envServerCount", { count: serverIds.length });
  return { label, title, isRemote: true };
}

const EnvironmentPicker: FC<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onOpenServerPicker?: () => void;
}> = ({ open, onOpenChange, onOpenServerPicker }) => {
  const { t } = useLocale();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const servers = useServerStore((state) => state.servers);
  const serverIds = useConversationStore((state) => {
    const options = state.currentSessionId ? state.runOptionsBySession[state.currentSessionId] : state.draftRunOptions;
    return options?.serverIds ?? EMPTY_IDS;
  });
  const setServerIds = useConversationStore((state) => state.setServerIds);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    if (servers.length > 5) requestAnimationFrame(() => searchRef.current?.focus());
  }, [open, servers.length]);

  const filteredServers = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return servers;
    return servers.filter((server) =>
      `${server.name} ${server.host} ${server.username} ${server.system ?? ""}`.toLowerCase().includes(keyword),
    );
  }, [servers, query]);

  const summary = useMemo(() => environmentSummary(serverIds, servers, t), [serverIds, servers, t]);
  const isLocalOnly = serverIds.length === 0;

  const toggleServer = (id: string) => {
    const next = serverIds.includes(id)
      ? serverIds.filter((item) => item !== id)
      : [...serverIds, id];
    setServerIds(next);
  };

  const selectLocal = () => {
    setServerIds([]);
    onOpenChange(false);
  };

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className="q-composer-context-trigger"
          data-composer-env-trigger
          aria-label={`${t("composer.envSelectLabel")}: ${summary.label}`}
          title={summary.title}
        >
          <CodexIcon src={summary.isRemote ? desktopIcon : laptopIcon} className="size-4 shrink-0" />
          {summary.status && (
            <span className={cn("q-composer-context-dot", `is-${summary.status}`)} aria-hidden="true" />
          )}
          <span className="q-composer-context-trigger-label">{summary.label}</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="q-composer-context-popover"
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          {servers.length > 5 && (
            <div className="q-composer-context-search">
              <CodexIcon src={searchIcon} className="size-3.5 shrink-0" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("composer.searchServers")}
                aria-label={t("composer.searchServers")}
                autoComplete="off"
              />
            </div>
          )}
          <div className="q-composer-context-list" role="listbox" aria-label={t("composer.envSelectLabel")}>
            <div className="q-composer-context-section-label">{t("composer.envLocalSection")}</div>
            <button
              type="button"
              role="option"
              aria-selected={isLocalOnly}
              className="q-composer-context-option"
              onClick={selectLocal}
            >
              <CodexIcon src={laptopIcon} className="size-4 shrink-0 text-muted-foreground" />
              <span className="q-composer-context-option-copy">
                <span className="q-composer-context-option-title">
                  <span>{t("composer.envThisComputer")}</span>
                </span>
                <span className="q-composer-context-option-meta">{t("composer.envThisComputerHint")}</span>
              </span>
              {isLocalOnly && <CodexIcon src={checkIcon} className="q-composer-context-option-check size-4" />}
            </button>

            <div className="q-composer-context-separator" role="separator" />
            <div className="q-composer-context-section-label">{t("composer.envServersSection")}</div>

            {filteredServers.length > 0 ? (
              filteredServers.map((server) => {
                const selected = serverIds.includes(server.id);
                return (
                  <button
                    key={server.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="q-composer-context-option"
                    onClick={() => toggleServer(server.id)}
                  >
                    <CodexIcon src={desktopIcon} className="size-4 shrink-0 text-muted-foreground" />
                    <span className="q-composer-context-option-copy">
                      <span className="q-composer-context-option-title">
                        <span className={cn("q-composer-context-dot", `is-${server.status}`)} aria-hidden="true" />
                        <span>{server.name}</span>
                      </span>
                      <span className="q-composer-context-option-meta">
                        {server.username}@{server.host}{server.port !== 22 ? `:${server.port}` : ""}
                      </span>
                    </span>
                    {selected && <CodexIcon src={checkIcon} className="q-composer-context-option-check size-4" />}
                  </button>
                );
              })
            ) : (
              <p className="q-composer-context-empty">
                {servers.length > 0 ? t("composer.noServers") : t("composer.envNoServers")}
              </p>
            )}
          </div>
          <div className="q-composer-context-footer">
            {servers.length > 0 && onOpenServerPicker && (
              <button
                type="button"
                className="q-composer-context-option"
                onClick={() => {
                  onOpenChange(false);
                  onOpenServerPicker();
                }}
              >
                <CodexIcon src={desktopIcon} className="size-4 shrink-0 text-muted-foreground" />
                <span className="q-composer-context-option-copy">
                  <span className="q-composer-context-option-title">
                    <span>{t("composer.envMoreServers")}</span>
                  </span>
                </span>
              </button>
            )}
            <button
              type="button"
              className="q-composer-context-option"
              onClick={() => {
                onOpenChange(false);
                window.dispatchEvent(new CustomEvent("qone-open-settings", { detail: "servers" }));
              }}
            >
              <CodexIcon src={settingsIcon} className="size-4 shrink-0 text-muted-foreground" />
              <span className="q-composer-context-option-copy">
                <span className="q-composer-context-option-title">
                  <span>{t("composer.envManageServers")}</span>
                </span>
              </span>
            </button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
};

const ProjectPicker: FC<{ open: boolean; onOpenChange: (open: boolean) => void }> = ({ open, onOpenChange }) => {
  const { t } = useLocale();
  const [query, setQuery] = useState("");
  const searchRef = useRef<HTMLInputElement>(null);
  const session = useConversationStore(conversationSession);
  const currentSessionId = useConversationStore((state) => state.currentSessionId);
  const workspaces = useConversationStore((state) => state.workspaces);
  const draftWorkspaceId = useConversationStore((state) => state.draftWorkspaceId);
  const currentWorkspaceId = useConversationStore((state) => state.currentWorkspaceId);
  const pinnedWorkspaceIds = useStore((state) => state.pinnedWorkspaceIds);
  const newSessionInWorkspace = useStore((state) => state.newSessionInWorkspace);
  const chooseWorkspace = useStore((state) => state.chooseWorkspace);
  const workspaceOrder = useSidebarPreferences((state) => state.workspaceOrder);

  const activeWorkspaceId = session?.workspaceId ?? draftWorkspaceId ?? currentWorkspaceId;
  const activeWorkspace = workspaceById(workspaces, activeWorkspaceId);
  const isProjectSelected = Boolean(activeWorkspace && activeWorkspace.kind !== "chats");

  const { chatsWorkspace, orderedProjects } = useMemo(() => {
    const pinnedSet = new Set(pinnedWorkspaceIds);
    const chats = workspaces.find((workspace) => workspace.kind === "chats");
    const projects = sortSidebarWorkspaces(
      workspaces.filter((workspace) => workspace.kind !== "chats"),
      workspaceOrder,
    ).sort((a, b) => Number(pinnedSet.has(b.id)) - Number(pinnedSet.has(a.id)));
    return { chatsWorkspace: chats, orderedProjects: projects };
  }, [workspaces, workspaceOrder, pinnedWorkspaceIds]);

  const filteredProjects = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return orderedProjects;
    return orderedProjects.filter(
      (workspace) => workspace.name.toLowerCase().includes(keyword) || workspace.path.toLowerCase().includes(keyword),
    );
  }, [orderedProjects, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    if (orderedProjects.length > 4) requestAnimationFrame(() => searchRef.current?.focus());
  }, [open, orderedProjects.length]);

  const selectWorkspace = (workspace: WorkspaceInfo) => {
    onOpenChange(false);
    if (workspace.id === activeWorkspaceId && !currentSessionId) return;
    // 切换项目前保留侧边栏展开偏好，避免首次未初始化时意外展开目标项目。
    const prefs = useSidebarPreferences.getState();
    if (!prefs.workspaceExpandedStateInitialized) {
      const defaultExpandedIds = workspaces.filter((item) => item.id === currentWorkspaceId).map((item) => item.id);
      prefs.setWorkspaceExpanded(workspace.id, currentWorkspaceId === workspace.id, defaultExpandedIds);
    }
    newSessionInWorkspace(workspace.id);
  };

  const label = isProjectSelected ? activeWorkspace!.name : t("composer.selectProject");
  const title = isProjectSelected
    ? `${activeWorkspace!.name} · ${activeWorkspace!.path}`
    : t("chat.switchProjectHint");

  return (
    <Popover.Root open={open} onOpenChange={onOpenChange}>
      <Popover.Trigger asChild>
        <button
          type="button"
          className={cn("q-composer-context-trigger", !isProjectSelected && "is-placeholder")}
          data-composer-project-trigger
          aria-label={`${t("composer.selectProjectLabel")}: ${label}`}
          title={title}
        >
          <CodexIcon src={folderIcon} className="size-4 shrink-0" />
          <span className="q-composer-context-trigger-label">{label}</span>
        </button>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Content
          className="q-composer-context-popover"
          side="top"
          align="start"
          sideOffset={8}
          collisionPadding={12}
          onCloseAutoFocus={(event) => event.preventDefault()}
        >
          {orderedProjects.length > 4 && (
            <div className="q-composer-context-search">
              <CodexIcon src={searchIcon} className="size-3.5 shrink-0" />
              <input
                ref={searchRef}
                type="search"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder={t("chat.projectPickerSearch")}
                aria-label={t("chat.projectPickerSearch")}
                autoComplete="off"
              />
            </div>
          )}
          <div className="q-composer-context-list" role="listbox" aria-label={t("chat.projectPickerTitle")}>
            {chatsWorkspace && !query.trim() && (
              <>
                <button
                  type="button"
                  role="option"
                  aria-selected={!isProjectSelected}
                  className="q-composer-context-option"
                  onClick={() => selectWorkspace(chatsWorkspace)}
                >
                  <CodexIcon src={chatBubbleIcon} className="size-4 shrink-0 text-muted-foreground" />
                  <span className="q-composer-context-option-copy">
                    <span className="q-composer-context-option-title">
                      <span>{t("composer.clearProject")}</span>
                    </span>
                  </span>
                  {!isProjectSelected && <CodexIcon src={checkIcon} className="q-composer-context-option-check size-4" />}
                </button>
                {filteredProjects.length > 0 && <div className="q-composer-context-separator" role="separator" />}
              </>
            )}

            {filteredProjects.length > 0 ? (
              filteredProjects.map((workspace) => {
                const selected = workspace.id === activeWorkspaceId;
                const pinned = pinnedWorkspaceIds.includes(workspace.id);
                return (
                  <button
                    key={workspace.id}
                    type="button"
                    role="option"
                    aria-selected={selected}
                    className="q-composer-context-option"
                    title={workspace.path}
                    onClick={() => selectWorkspace(workspace)}
                  >
                    <CodexIcon src={selected ? folderOpenIcon : folderIcon} className="size-4 shrink-0 text-muted-foreground" />
                    <span className="q-composer-context-option-copy">
                      <span className="q-composer-context-option-title">
                        <span>{workspace.name}</span>
                        {pinned && <CodexIcon src={pinIcon} className="size-3 shrink-0 text-muted-foreground" />}
                      </span>
                      <span className="q-composer-context-option-meta">{workspace.path}</span>
                    </span>
                    {selected && <CodexIcon src={checkIcon} className="q-composer-context-option-check size-4" />}
                  </button>
                );
              })
            ) : (
              <p className="q-composer-context-empty">{t("chat.projectPickerEmpty")}</p>
            )}
          </div>
          <div className="q-composer-context-footer">
            <button
              type="button"
              className="q-composer-context-option"
              onClick={() => {
                onOpenChange(false);
                chooseWorkspace();
              }}
            >
              <CodexIcon src={folderPlusIcon} className="size-4 shrink-0 text-muted-foreground" />
              <span className="q-composer-context-option-copy">
                <span className="q-composer-context-option-title">
                  <span>{t("chat.importNewProject")}</span>
                </span>
              </span>
            </button>
          </div>
        </Popover.Content>
      </Popover.Portal>
    </Popover.Root>
  );
};

/** 仅在新建会话草稿页贴合于输入框顶部的环境与项目选择栏，避免与进行中会话的队列和目标栏叠层冲突。 */
export const ComposerContextBar: FC<{ onOpenServerPicker?: () => void }> = memo(({ onOpenServerPicker }) => {
  const isDraftComposer = useConversationStore((state) => !state.currentSessionId && !conversationSession(state)?.sideChat);
  const [openMenu, setOpenMenu] = useState<"env" | "project" | null>(null);
  if (!isDraftComposer) return null;
  return (
    <div
      className="q-composer-rail q-composer-context-rail"
      data-composer-rail
      data-composer-context-rail
      data-composer-rail-placement="above"
    >
      <div className="q-composer-rail-item q-composer-context-rail-item" data-composer-rail-item>
        <div className="q-composer-context-bar">
          <div className="q-composer-context-controls">
            <EnvironmentPicker
              open={openMenu === "env"}
              onOpenChange={(next) => setOpenMenu((current) => (next ? "env" : current === "env" ? null : current))}
              onOpenServerPicker={onOpenServerPicker}
            />
            <ProjectPicker
              open={openMenu === "project"}
              onOpenChange={(next) => setOpenMenu((current) => (next ? "project" : current === "project" ? null : current))}
            />
          </div>
        </div>
      </div>
    </div>
  );
});
ComposerContextBar.displayName = "ComposerContextBar";
