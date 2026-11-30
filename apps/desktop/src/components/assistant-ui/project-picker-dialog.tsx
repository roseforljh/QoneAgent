import type { WorkspaceInfo } from "@qone/protocol";
import { type FC, type KeyboardEvent, useEffect, useMemo, useRef, useState } from "react";
import checkIcon from "../../assets/codex-icons/checkmark-md-light-16.svg";
import folderPlusIcon from "../../assets/codex-icons/folder-badge-plus-light-16.svg";
import folderIcon from "../../assets/codex-icons/folder-light-16.svg";
import folderOpenIcon from "../../assets/codex-icons/folder-open-light-16.svg";
import searchIcon from "../../assets/codex-icons/magnifying-glass-lg-light-16.svg";
import pinIcon from "../../assets/codex-icons/pin-light-16.svg";
import { sortSidebarWorkspaces, useSidebarPreferences } from "../../lib/sidebar-preferences";
import { useLocale } from "../../localization";
import { useStore } from "../../store";
import { CodexIcon } from "../ui/CodexIcon";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import "./project-picker-dialog.css";

const PROJECT_TOKEN = "__QONE_PROJECT_TOKEN__";

interface ProjectPickerDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  activeWorkspaceId?: string;
}

export const ProjectPickerDialog: FC<ProjectPickerDialogProps> = ({ open, onOpenChange, activeWorkspaceId }) => {
  const { t } = useLocale();
  const workspaces = useStore((s) => s.workspaces);
  const pinnedWorkspaceIds = useStore((s) => s.pinnedWorkspaceIds);
  const currentWorkspaceId = useStore((s) => s.currentWorkspaceId);
  const currentSessionId = useStore((s) => s.currentSessionId);
  const newSessionInWorkspace = useStore((s) => s.newSessionInWorkspace);
  const chooseWorkspace = useStore((s) => s.chooseWorkspace);
  const workspaceOrder = useSidebarPreferences((s) => s.workspaceOrder);
  const [query, setQuery] = useState("");
  const [highlightedIndex, setHighlightedIndex] = useState(0);
  const searchInputRef = useRef<HTMLInputElement>(null);

  const orderedWorkspaces = useMemo(() => {
    const pinnedSet = new Set(pinnedWorkspaceIds);
    return sortSidebarWorkspaces(workspaces, workspaceOrder).sort(
      (a, b) => Number(pinnedSet.has(b.id)) - Number(pinnedSet.has(a.id)),
    );
  }, [workspaces, workspaceOrder, pinnedWorkspaceIds]);

  const filteredWorkspaces = useMemo(() => {
    const keyword = query.trim().toLowerCase();
    if (!keyword) return orderedWorkspaces;
    return orderedWorkspaces.filter(
      (workspace) => workspace.name.toLowerCase().includes(keyword) || workspace.path.toLowerCase().includes(keyword),
    );
  }, [orderedWorkspaces, query]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    const currentIndex = orderedWorkspaces.findIndex((workspace) => workspace.id === activeWorkspaceId);
    setHighlightedIndex(Math.max(currentIndex, 0));
    requestAnimationFrame(() => searchInputRef.current?.focus());
  }, [open, activeWorkspaceId, orderedWorkspaces]);

  useEffect(() => {
    setHighlightedIndex((prev) => {
      if (filteredWorkspaces.length === 0) return 0;
      return Math.min(prev, filteredWorkspaces.length - 1);
    });
  }, [filteredWorkspaces.length]);

  const selectProject = (workspace: WorkspaceInfo) => {
    onOpenChange(false);
    // 已处于目标项目的草稿页时直接关闭对话框，避免重复刷新工作区
    if (workspace.id === activeWorkspaceId && !currentSessionId) return;
    // 切换项目前保留当前侧边栏展开状态，防止首次未初始化时自动展开目标项目
    const prefs = useSidebarPreferences.getState();
    if (!prefs.workspaceExpandedStateInitialized) {
      const defaultExpandedIds = workspaces.filter((item) => item.id === currentWorkspaceId).map((item) => item.id);
      prefs.setWorkspaceExpanded(workspace.id, currentWorkspaceId === workspace.id, defaultExpandedIds);
    }
    newSessionInWorkspace(workspace.id);
  };

  const handleImportProject = () => {
    onOpenChange(false);
    chooseWorkspace();
  };

  const handleSearchKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      if (filteredWorkspaces.length > 0) {
        setHighlightedIndex((prev) => (prev + 1) % filteredWorkspaces.length);
      }
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      if (filteredWorkspaces.length > 0) {
        setHighlightedIndex((prev) => (prev - 1 + filteredWorkspaces.length) % filteredWorkspaces.length);
      }
    } else if (event.key === "Enter" && filteredWorkspaces[highlightedIndex]) {
      event.preventDefault();
      selectProject(filteredWorkspaces[highlightedIndex]);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="q-project-picker-dialog">
        <DialogHeader className="q-project-picker-header">
          <DialogTitle className="q-project-picker-title">{t("chat.projectPickerTitle")}</DialogTitle>
          <DialogDescription className="q-project-picker-description">
            {t("chat.projectPickerDescription")}
          </DialogDescription>
        </DialogHeader>

        {orderedWorkspaces.length > 1 && (
          <div className="q-project-picker-search">
            <CodexIcon src={searchIcon} className="size-4 shrink-0 text-muted-foreground" />
            <input
              ref={searchInputRef}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={handleSearchKeyDown}
              placeholder={t("chat.projectPickerSearch")}
              aria-label={t("chat.projectPickerSearch")}
              autoComplete="off"
            />
          </div>
        )}

        <div className="q-project-picker-list overflow-y-auto" role="listbox" aria-label={t("chat.projectPickerTitle")}>
          {filteredWorkspaces.length > 0 ? (
            filteredWorkspaces.map((workspace, index) => {
              const selected = workspace.id === activeWorkspaceId;
              const pinned = pinnedWorkspaceIds.includes(workspace.id);
              const highlighted = index === highlightedIndex;
              return (
                <button
                  key={workspace.id}
                  type="button"
                  role="option"
                  aria-selected={selected}
                  data-selected={selected || undefined}
                  data-highlighted={highlighted || undefined}
                  className="q-project-picker-item"
                  title={workspace.path}
                  onMouseEnter={() => setHighlightedIndex(index)}
                  onClick={() => selectProject(workspace)}
                >
                  <span className="q-project-picker-item-icon" aria-hidden="true">
                    <CodexIcon src={selected ? folderOpenIcon : folderIcon} className="size-4" />
                  </span>
                  <span className="q-project-picker-item-copy">
                    <span className="q-project-picker-item-title">
                      <strong>{workspace.name}</strong>
                      {pinned && <CodexIcon src={pinIcon} className="size-3 shrink-0 text-muted-foreground" />}
                    </span>
                    <span className="q-project-picker-item-path">{workspace.path}</span>
                  </span>
                  {selected && (
                    <span className="q-project-picker-item-meta">
                      <span className="q-project-picker-current-badge">{t("chat.projectPickerCurrent")}</span>
                      <CodexIcon src={checkIcon} className="size-4 shrink-0" />
                    </span>
                  )}
                </button>
              );
            })
          ) : (
            <p className="q-project-picker-empty">{t("chat.projectPickerEmpty")}</p>
          )}
        </div>

        <footer className="q-project-picker-footer">
          <button type="button" className="q-project-picker-import" onClick={handleImportProject}>
            <CodexIcon src={folderPlusIcon} className="size-4 shrink-0" />
            <span>{t("chat.importNewProject")}</span>
          </button>
          <button type="button" className="q-project-picker-cancel" onClick={() => onOpenChange(false)}>
            {t("common.cancel")}
          </button>
        </footer>
      </DialogContent>
    </Dialog>
  );
};

export const WelcomeProjectHeading: FC<{
  workspace: WorkspaceInfo;
  interactive?: boolean;
}> = ({ workspace, interactive = true }) => {
  const { t } = useLocale();
  const [pickerOpen, setPickerOpen] = useState(false);
  const template = t("chat.welcomeProject", { project: PROJECT_TOKEN });
  const [prefix = "", suffix = ""] = template.split(PROJECT_TOKEN);

  return (
    <>
      <h1 className="q-welcome-heading">
        {prefix && <span>{prefix}</span>}
        {interactive ? (
          <button
            type="button"
            className="q-welcome-project-trigger"
            onClick={() => setPickerOpen(true)}
            title={`${workspace.name} · ${workspace.path}`}
            aria-label={`${workspace.name} (${t("chat.switchProjectHint")})`}
            aria-haspopup="dialog"
            aria-expanded={pickerOpen}
          >
            <span className="q-welcome-project-name">{workspace.name}</span>
          </button>
        ) : (
          <span className="q-welcome-project-static" title={workspace.path}>
            <span className="q-welcome-project-name">{workspace.name}</span>
          </span>
        )}
        {suffix && <span>{suffix}</span>}
      </h1>
      {interactive && (
        <ProjectPickerDialog open={pickerOpen} onOpenChange={setPickerOpen} activeWorkspaceId={workspace.id} />
      )}
    </>
  );
};
