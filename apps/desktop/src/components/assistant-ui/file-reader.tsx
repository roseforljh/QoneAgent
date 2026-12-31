import { localizeError } from "../../lib/error-localization";
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { liveFileDraft } from "./live-file-draft";
import { openPath } from "../../lib/desktop-bridge";
import { useStore } from "../../store";
import { workspaceById } from "../../lib/store-indexes";
import { useLocale } from "../../localization";
import type { DockFileTarget } from "../../lib/dock-state";
import { pauseFilePreview, removeFilePreview, requestFilePreview, useFilePreviewStore } from "../../lib/file-preview-state";
import { FileReferenceContext } from "../../lib/file-reference-context";
import { fileReferenceDirectory, workspaceRelativeFilePath } from "../../lib/workspace-file-navigation";
import { FilePreviewContent } from "./file-preview-content";
import { WorkspacePathContextMenu } from "./dock-context-menu";
import { TooltipIconButton } from "./tooltip-icon-button";
import { CodexIcon } from "../ui/CodexIcon";
import { fileTypeIconInfo } from "../../lib/markdown-file-icon";
import codeIcon from "../../assets/codex-icons/code-light-20.svg";
import documentIcon from "../../assets/codex-icons/document-text-light-24.svg";
import externalIcon from "../../assets/codex-icons/arrow-up-right-md-light-20.svg";

// Drafts are uncommitted tool arguments, never executable HTML or resource URLs.
function FileDraft({ text }: { text: string }) {
  const viewport = useRef<HTMLPreElement>(null);
  const follow = useRef(true);
  useLayoutEffect(() => {
    const el = viewport.current;
    if (el && follow.current) el.scrollTop = el.scrollHeight;
  }, [text]);
  return <pre ref={viewport} className="min-h-0 flex-1 overflow-auto px-3 py-2.5 text-xs leading-relaxed" onScroll={({ currentTarget: el }) => {
    follow.current = Math.ceil(el.scrollTop + el.clientHeight) >= el.scrollHeight;
  }}>{text}</pre>;
}

const FileReader = memo(function FileReader({ tabId, workspaceId, sessionId, target, active, refreshNonce }: {
  tabId: string; workspaceId?: string; sessionId?: string; target: DockFileTarget; active: boolean; refreshNonce: number;
}) {
  const { t, locale } = useLocale();
  const send = useStore((state) => state.send);
  const connected = useStore((state) => state.connected);
  const supported = useStore((state) => state.runtimeCapabilities.includes("file.preview"));
  const workspaceRoot = useStore((state) => workspaceById(state.workspaces, workspaceId)?.path);
  const view = useFilePreviewStore((state) => state.views[tabId]);
  const [full, setFull] = useState(false);
  const [source, setSource] = useState(Boolean(target.line));
  const [retry, setRetry] = useState(0);
  const [actionError, setActionError] = useState<string>();
  const draft = useStore((state) => active && connected && supported && (!workspaceId || workspaceId === state.currentWorkspaceId)
    ? liveFileDraft(state, sessionId, target.path, workspaceRoot) : undefined);
  const running = useStore((state) => active && sessionId === state.currentSessionId && state.running);
  const writing = draft !== undefined;
  const reading = active && connected && supported && !writing;
  const file = writing || view?.waiting === "missing" ? undefined : view?.file;
  const lastRefresh = useRef(refreshNonce);
  const name = (file?.absolutePath ?? target.path).split(/[\\/]/).at(-1) ?? target.path;
  const sourceAvailable = file?.content !== undefined && file.kind !== "text";
  const referenceContext = useMemo(() => {
    const path = file?.absolutePath ?? target.path;
    const directory = fileReferenceDirectory(path) ?? workspaceRoot ?? path;
    const root = workspaceRoot && workspaceRelativeFilePath(path, workspaceRoot) ? workspaceRoot : directory;
    return { directory, root, sessionId, workspaceId };
  }, [file?.absolutePath, target.path, workspaceRoot, sessionId, workspaceId]);
  useEffect(() => () => removeFilePreview(tabId), [tabId]);
  useLayoutEffect(() => {
    if (writing) removeFilePreview(tabId);
    else if (!active) pauseFilePreview(tabId);
  }, [tabId, writing, active]);
  useEffect(() => {
    if (!reading) return;
    const previous = useFilePreviewStore.getState().views[tabId];
    const ifVersion = lastRefresh.current === refreshNonce && previous?.path === target.path && !previous.error && !previous.waiting
      ? previous.file?.version : undefined;
    lastRefresh.current = refreshNonce;
    void requestFilePreview(tabId, { workspaceId, path: target.path, full, ifVersion }, send);
  }, [tabId, workspaceId, target.path, target.requestId, full, reading, send, refreshNonce, retry]);
  useEffect(() => {
    // Schedule only after the last response. Hidden tabs and streaming writes do no disk I/O.
    if (!reading || !view || view.loading || view.error || (!view.waiting && !view.file?.version)) return;
    const timer = setTimeout(() => {
      void requestFilePreview(tabId, { workspaceId, path: target.path, full, ifVersion: view.waiting ? undefined : view.file?.version }, send);
    }, running ? 500 : 2000);
    return () => clearTimeout(timer);
  }, [reading, running, view, tabId, workspaceId, target.path, full, send]);
  useEffect(() => { setSource(Boolean(target.line)); setFull(false); }, [target.requestId]);
  const openExternal = async () => {
    setActionError(undefined);
    try { await openPath(file?.absolutePath ?? target.path); } catch (error) { setActionError(localizeError(error)); }
  };
  const error = !connected || view?.error === "disconnected" ? t("dock.fileDisconnected") : !supported ? t("dock.runtimeOutdated") : view?.error;
  const waiting = view?.waiting === "missing" ? t("dock.fileMissing") : view?.waiting === "busy" ? t("dock.fileBusy")
    : file?.size === 0 ? t("dock.fileEmpty") : undefined;
  return <FileReferenceContext.Provider value={referenceContext}>
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={name}>
      <div className="flex min-w-0 shrink-0 items-center gap-2 border-b border-border/50 px-3 py-2">
        {(() => {
          const iconInfo = fileTypeIconInfo(name, file?.mimeType ?? "");
          return <CodexIcon src={iconInfo.icon} className={`size-4 shrink-0 ${iconInfo.colorClass}`} />;
        })()}
        <WorkspacePathContextMenu path={file?.absolutePath ?? target.path} onOpenExternal={file ? () => void openExternal() : undefined}>
          <span tabIndex={0} title={file?.absolutePath ?? target.path} className="min-w-0 flex-1 truncate text-xs text-foreground/70 focus-visible:outline-2 focus-visible:outline-ring">{file?.absolutePath ?? target.path}</span>
        </WorkspacePathContextMenu>
        {writing && <span role="status" className="shrink-0 animate-pulse text-xs text-muted-foreground">{t("dock.fileDraft")}</span>}
        {file && <span className="shrink-0 text-[11px] text-muted-foreground">{new Intl.NumberFormat(locale, { style: "unit", unit: "byte", unitDisplay: "short" }).format(file.size)}</span>}
        {sourceAvailable && <>
          <TooltipIconButton tooltip={t("dock.filePreview")} aria-pressed={!source} onClick={() => setSource(false)} className="size-7"><CodexIcon src={documentIcon} className="size-4" /></TooltipIconButton>
          <TooltipIconButton tooltip={t("dock.fileSource")} aria-pressed={source} onClick={() => setSource(true)} className="size-7"><CodexIcon src={codeIcon} className="size-4" /></TooltipIconButton>
        </>}
        <TooltipIconButton tooltip={t("dock.fileOpenExternal")} onClick={() => void openExternal()} disabled={!file} className="size-7"><CodexIcon src={externalIcon} className="size-4" /></TooltipIconButton>
      </div>
      {actionError && <p role="alert" className="px-3 py-2 text-xs text-destructive">{actionError}</p>}
      {file?.truncated && <div className="flex shrink-0 items-center justify-between gap-3 border-b border-border/50 px-3 py-2 text-xs text-muted-foreground"><span>{t("dock.fileTruncated")}</span><button type="button" onClick={() => setFull(true)} disabled={view?.loading} className="shrink-0 text-primary disabled:opacity-50">{t("dock.fileLoadFull")}</button></div>}
      {writing ? <FileDraft text={draft} />
        : error ? <div role="alert" className="px-6 py-8 text-sm"><p className="break-words text-destructive">{error}</p><button type="button" disabled={!connected || !supported} onClick={() => setRetry((value) => value + 1)} className="mt-3 text-primary disabled:opacity-50">{t("dock.fileRetry")}</button></div>
        : <>
          {(waiting || !file) && <p role="status" className="px-3 py-3 text-sm text-muted-foreground">{waiting ?? t("dock.fileLoading")}</p>}
          {file && file.size > 0 && <FilePreviewContent file={file} relativePath={workspaceRoot ? workspaceRelativeFilePath(file.absolutePath, workspaceRoot) : undefined} source={source && sourceAvailable} target={target} active={active} revision={view?.revision ?? target.requestId} updating={running || Boolean(view?.waiting)} />}
        </>}
      {file?.kind === "binary" && <button type="button" onClick={() => void openExternal()} className="mx-auto mb-8 rounded-lg border border-border px-4 py-2 text-sm text-foreground transition-colors hover:bg-muted">{t("dock.fileOpenExternal")}</button>}
    </section>
  </FileReferenceContext.Provider>;
});

export default FileReader;
