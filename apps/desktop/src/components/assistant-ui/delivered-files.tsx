import { memo, useMemo, type FC } from "react";
import { ExternalLinkIcon, FolderOpenIcon, Trash2Icon } from "lucide-react";
import { DIRECTORY_MIME_TYPE, type ArtifactInfo } from "@qone/protocol";
import { useConversationStore } from "../../lib/conversation-context";
import { conversationSession } from "../../lib/session-execution-state";
import { localizeError } from "../../lib/error-localization";
import { openPath, revealItemInDir } from "../../lib/desktop-bridge";
import { useLocalFilePreview } from "../../lib/local-file-preview";
import { openWorkspaceFile } from "../../lib/workspace-file-navigation";
import { attachmentFileIcon } from "../../lib/attachment-file-kind";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { CodexIcon } from "../ui/CodexIcon";
import { TooltipIconButton } from "./tooltip-icon-button";
import { Image } from "./elements/image";
import { formatFileSize } from "./elements/file";

const reportError = (error: unknown) => useStore.setState({ lastError: localizeError(error) });

/** Image, video and audio stream from disk in place; nothing is copied or loaded whole. */
function DeliveredMedia({ artifact, url }: { artifact: ArtifactInfo; url: string }) {
  if (artifact.type === "image") return <Image.Root><Image.Zoom src={url} alt={artifact.name} filename={artifact.name}><Image.Preview src={url} alt={artifact.name} /></Image.Zoom></Image.Root>;
  if (artifact.type === "video") return <video src={url} controls preload="metadata" playsInline className="max-h-[min(60vh,480px)] w-full rounded-xl bg-black" />;
  return <audio src={url} controls preload="metadata" className="w-full" />;
}

const isMediaArtifact = (artifact: ArtifactInfo) =>
  artifact.type === "image" || artifact.type === "video" || artifact.type === "audio";

const DeliveredFileRow = memo(function DeliveredFileRow({ artifact, missing = false }: { artifact: ArtifactInfo; missing?: boolean }) {
  const { t } = useLocale();
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const workspaceId = useConversationStore((state) => conversationSession(state)?.workspaceId);
  const folder = artifact.type === "folder";
  const open = () => folder
    ? void openPath(artifact.path).catch(reportError)
    : openWorkspaceFile({ sessionId, workspaceId, path: artifact.path });
  const remove = async () => {
    if (!sessionId || !await confirmDestructiveAction(t("delivered.deleteConfirm", { name: artifact.name }))) return;
    useStore.getState().send({ type: "artifact.delete", requestId: crypto.randomUUID(), sessionId, artifactId: artifact.id });
  };
  const meta = missing ? t("delivered.missing") : folder ? t("delivered.folder") : artifact.size !== undefined ? formatFileSize(artifact.size) : artifact.mimeType;
  return <div data-slot="delivered-file-row" className="flex min-h-10 min-w-0 items-center gap-2.5 px-3 py-2 transition-colors hover:bg-foreground/[0.03]">
    <CodexIcon src={attachmentFileIcon(artifact.name, folder ? DIRECTORY_MIME_TYPE : artifact.mimeType ?? "")} className="size-4 shrink-0 text-foreground/60" />
    <button type="button" onClick={open} title={artifact.path} className="flex min-w-0 flex-1 items-baseline gap-2 text-start">
      <span className="truncate text-[13px] font-medium text-foreground/90 hover:text-foreground">{artifact.name}</span>
      {meta && <span className="shrink-0 text-xs text-foreground/50 tabular-nums">{meta}</span>}
    </button>
    <div className="flex shrink-0 items-center gap-0.5">
      <TooltipIconButton tooltip={t("delivered.open")} onClick={() => void openPath(artifact.path).catch(reportError)}><ExternalLinkIcon /></TooltipIconButton>
      <TooltipIconButton tooltip={t("delivered.reveal")} onClick={() => void revealItemInDir(artifact.path).catch(reportError)}><FolderOpenIcon /></TooltipIconButton>
      <TooltipIconButton tooltip={t("delivered.delete")} onClick={() => void remove()} className="hover:text-destructive"><Trash2Icon /></TooltipIconButton>
    </div>
  </div>;
});

const DeliveredMediaFile = memo(function DeliveredMediaFile({ artifact }: { artifact: ArtifactInfo }) {
  const preview = useLocalFilePreview(artifact.path, artifact.id);
  return <div data-slot="delivered-file" className="flex flex-col gap-2">
    {preview.url && <DeliveredMedia artifact={artifact} url={preview.url} />}
    <div className="overflow-hidden rounded-xl border border-border/60 bg-muted/15">
      <DeliveredFileRow artifact={artifact} missing={Boolean(preview.error)} />
    </div>
  </div>;
});

/** Files the agent delivered during a run: generated media and anything sent with qone_send_file. */
export const DeliveredFiles: FC<{ runIds: readonly string[] }> = ({ runIds }) => {
  const artifacts = useConversationStore((state) => state.artifacts);
  const groups = useMemo(() => {
    const ids = new Set(runIds);
    const visible = artifacts.filter((artifact) => artifact.runId && ids.has(artifact.runId)).reverse();
    // 连续的普通文件合并进同一张列表卡片，媒体预览各自保留上方展示区。
    const result: Array<{ kind: "media"; artifact: ArtifactInfo } | { kind: "files"; items: ArtifactInfo[] }> = [];
    for (const artifact of visible) {
      if (isMediaArtifact(artifact)) {
        result.push({ kind: "media", artifact });
        continue;
      }
      const last = result.at(-1);
      if (last?.kind === "files") last.items.push(artifact);
      else result.push({ kind: "files", items: [artifact] });
    }
    return result;
  }, [artifacts, runIds]);
  if (!groups.length) return null;
  const mergeable = groups[0]?.kind === "files";
  return <div data-slot="delivered-files" data-mergeable={mergeable ? "true" : undefined} className="mt-3 flex flex-col gap-2">
    {groups.map((group) => group.kind === "media"
      ? <DeliveredMediaFile key={group.artifact.id} artifact={group.artifact} />
      : <div key={group.items[0]!.id} data-slot="delivered-file-list" className="divide-y divide-border/50 overflow-hidden rounded-xl border border-border/60 bg-muted/15">
          {group.items.map((artifact) => <DeliveredFileRow key={artifact.id} artifact={artifact} />)}
        </div>)}
  </div>;
};
