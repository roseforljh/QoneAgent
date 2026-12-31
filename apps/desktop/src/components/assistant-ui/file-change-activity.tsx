import { conversationWorkspace } from "../../lib/session-execution-state";
import { useConversationStore } from "../../lib/conversation-context";
import { useMemo, useState } from "react";
import { useLocale } from "../../localization";
import { openWorkspaceFile, resolveToolFilePath, workspaceRelativeFilePath } from "../../lib/workspace-file-navigation";
import { FileChangeHeader } from "./elements/file-change-header";
import { ToolCall } from "./elements/tool-call";
import { ToolResultView } from "./elements/tool-result";
import { useFileDiffCounts } from "./use-file-diff-counts";
import { hasAppliedChange, type FileChangeActivity } from "./file-change-activity-data";

export interface FileChangeActivityProps {
  activity: FileChangeActivity;
  status?: string;
  operation?: string;
  activeLabel?: string;
  fallbackText?: string;
  showIcon?: boolean;
  shimmer?: boolean;
  onOpenFile?: (path: string) => void;
}

function countTextLines(content: string): number {
  if (!content) return 0;
  const trimmed = content.endsWith("\n") ? content.slice(0, -1) : content;
  return trimmed ? trimmed.split("\n").length : 1;
}

/** The disclosure owns the diff; its sibling filename owns file navigation. */
export function FileChangeActivityRow({ activity, status = "success", operation, activeLabel, fallbackText, showIcon = true, shimmer = false, onOpenFile }: FileChangeActivityProps) {
  const { locale, t } = useLocale();
  const [open, setOpen] = useState(false);
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const workspace = useConversationStore(conversationWorkspace);
  const { path, changeKind, presentation } = activity;
  const name = path.replaceAll("\\", "/").split("/").at(-1) || path;
  const toolPaths = useConversationStore((state) => state.toolPaths);
  const absolutePath = resolveToolFilePath(path, workspace?.path, toolPaths);
  const previewPath = (workspace && absolutePath && workspaceRelativeFilePath(absolutePath, workspace.path)) ?? absolutePath;
  const fileRemoved = status === "success" && changeKind === "deleted";
  const navigate = fileRemoved ? undefined : onOpenFile ? () => onOpenFile(path) : sessionId && previewPath
    ? () => openWorkspaceFile({ sessionId, workspaceId: workspace?.id, path: previewPath }) : undefined;
  const running = status === "running" || status === "generating";
  const liveStat = running || status === "queued" || status === "waiting";
  const visiblePresentation = status === "failed" || status === "cancelled" ? undefined : presentation;
  const diffStat = useFileDiffCounts(visiblePresentation, liveStat);
  const stat = useMemo(() => {
    if (!visiblePresentation) return undefined;
    if (visiblePresentation.kind === "diff") {
      if (!diffStat) return undefined;
      return status === "success" || diffStat.added > 0 || diffStat.removed > 0 ? diffStat : undefined;
    }
    if (liveStat && visiblePresentation.kind === "file") {
      const added = countTextLines(visiblePresentation.content);
      return added > 0 ? { file: name, added, removed: 0 } : undefined;
    }
    return undefined;
  }, [diffStat, liveStat, name, status, visiblePresentation]);
  const canExpand = status === "success" ? hasAppliedChange(activity) : status === "failed" && Boolean(fallbackText);
  const completedLabel = locale === "en"
    ? { created: "Created", edited: "Edited", deleted: "Deleted" }[changeKind ?? "edited"]
    : { created: "新建了", edited: "修改了", deleted: "删除了" }[changeKind ?? "edited"];
  const applyingLabel = locale === "en"
    ? { created: "Creating", edited: "Editing", deleted: "Deleting" }[changeKind ?? "edited"]
    : { created: "正在新建", edited: "正在修改", deleted: "正在删除" }[changeKind ?? "edited"];
  const label = status === "failed" ? t("chat.toolActionFailed", { operation: operation ?? completedLabel })
    : status === "queued" || status === "waiting" ? activeLabel ?? applyingLabel
      : !changeKind && operation === "write" ? locale === "en" ? "Written" : "写入了" : completedLabel;
  const liveLabel = status === "generating" || status === "queued" || status === "waiting" ? activeLabel ?? applyingLabel
    : !changeKind && operation === "write" ? locale === "en" ? "Writing" : "正在写入" : applyingLabel;
  const emptyText = fallbackText ?? t(status === "failed" ? "chat.toolFailed" : status === "success" ? "chat.toolNoResult" : "chat.toolResultPending");

  return <div title={status === "failed" ? fallbackText : undefined} data-slot="file-change-activity" data-change-kind={changeKind} className="min-w-0 flex-1">
    <ToolCall canExpand={canExpand} label={label} activeLabel={liveLabel} query={name} fullTarget={path}
      header={(panelId) => <FileChangeHeader label={running ? liveLabel : label} name={name} path={path} open={open && canExpand} panelId={canExpand ? panelId : undefined}
        menuPath={absolutePath} fileRemoved={fileRemoved}
        diffLabel={locale === "en" ? `${open ? "Collapse" : "Show"} diff for ${name}` : `${open ? "收起" : "展开"}${name}的差异`}
        fileLabel={locale === "en" ? `Open file: ${path}` : `打开文件：${path}`} onOpenFile={navigate}
        running={running} shimmer={shimmer} liveStat={liveStat} failed={status === "failed"} waiting={status === "waiting"} showIcon={showIcon} changeKind={changeKind} stat={stat} />}
      resultHasOwnFrame={Boolean(visiblePresentation && visiblePresentation.kind !== "text")}
      result={<>
        {visiblePresentation ? visiblePresentation.kind === "diff" && stat && !stat.added && !stat.removed
          ? <p className="p-3 text-xs text-foreground/50">{locale === "en" ? "No line changes" : "无行内容变化"}</p>
          : <ToolResultView presentation={visiblePresentation} emptyText={emptyText} />
          : <p className="p-1 text-xs text-foreground/60">{emptyText}</p>}
      </>}
      running={running} shimmer={shimmer} pending={status === "generating" || status === "queued"} waiting={status === "waiting"} failed={status === "failed"}
      open={open} onOpenChange={setOpen} />
  </div>;
}
