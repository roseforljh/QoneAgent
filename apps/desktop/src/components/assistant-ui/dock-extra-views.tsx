import { mcpAvailable, mcpCredentialKeys } from "@qone/protocol";
import { localizeError } from "../../lib/error-localization";
"use client";

import { useEffect, useRef, useState } from "react";
import { useIsPresent } from "motion/react";
import {
  ArrowLeftIcon,
  ArrowRightIcon,
  ChevronRightIcon,
  ExternalLinkIcon,
  GlobeIcon,
  LoaderCircleIcon,
  PlugIcon,
  RotateCwIcon,
  Trash2Icon,
  XIcon,
} from "lucide-react";
import { invoke } from "../../lib/desktop-bridge";
import { listen } from "../../lib/desktop-bridge";
import { openPath, openUrl } from "../../lib/desktop-bridge";
import { workspaceById } from "../../lib/store-indexes";
import { useStore, hasDesktopBridge } from "../../store";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { clipBrowserBounds, createDockBrowserSession } from "../../lib/dock-browser-session";
import { BACKGROUND_BROWSER_BOUNDS } from "../../lib/background-browser";
import { attachDockBrowserTab, isManagedBrowserBusy, isManagedBrowserOpen, setDockBrowserTabSelected, updateManagedBrowserUrl } from "../../store/app-bridge";
import { FadeScroll, mono } from "./elements/surfaces";
import { TooltipIconButton } from "./tooltip-icon-button";
import { cn } from "../../lib/utils";
import { useLocale } from "../../localization";
import { externalBrowserUrl, htmlFromDataUrl, isHtmlDataUrl, sandboxPreviewHtml } from "../../lib/browser-dock";
import { resolveFileReferencePath } from "../../lib/workspace-file-navigation";
import { WorkspacePathContextMenu } from "./dock-context-menu";
import { SkillIcon } from "../skills/SkillIcon";

const rid = () => crypto.randomUUID();
const BROWSER_HOME = "https://www.bing.com";

/** Normalize an address bar entry: bare domains get https://, everything else
 * without a scheme is treated as a search query. */
function toUrl(input: string): string | undefined {
  const text = input.trim();
  if (!text) return undefined;
  if (/^[a-z][a-z0-9+.-]*:/i.test(text)) return text;
  if (!text.includes(" ") && /^[\w-]+(\.[\w-]+)+(:\d+)?([/?#].*)?$/.test(text)) return `https://${text}`;
  if (text === "localhost" || /^[\w-]+:\d+/.test(text)) return `http://${text}`;
  return `https://www.bing.com/search?q=${encodeURIComponent(text)}`;
}

// The page area is a real WebView2 child of the main window (electron
// browser.rs); this view only owns the toolbar and reports its rect.
export function DockBrowserView({ browserId, sessionId, agentManaged = false, selected = false, active, initialUrl, previewHtml, previewId, onClose }: { browserId: string; sessionId?: string; agentManaged?: boolean; selected?: boolean; active: boolean; initialUrl: string; previewHtml?: string; previewId?: string; onClose?: () => void }) {
  const { t } = useLocale();
  const hostRef = useRef<HTMLDivElement>(null);
  const activeRef = useRef(active);
  const browserUrlRef = useRef(initialUrl);
  const previewHtmlRef = useRef(previewHtml);
  const previewIdRef = useRef(previewId);
  const isCodePreview = previewHtml !== undefined;
  const [address, setAddress] = useState(initialUrl);
  const [currentPageUrl, setCurrentPageUrl] = useState(() => previewHtml === undefined ? externalBrowserUrl(initialUrl) : undefined);
  const [currentDataUrl, setCurrentDataUrl] = useState(() => isHtmlDataUrl(initialUrl) ? initialUrl : undefined);
  const [currentPreviewHtml, setCurrentPreviewHtml] = useState(previewHtml);
  const [externalOpenError, setExternalOpenError] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [snapshot, setSnapshot] = useState<string>();
  const routePresent = useIsPresent();
  activeRef.current = active && routePresent && !failed;
  const sessionRef = useRef<ReturnType<typeof createDockBrowserSession> | undefined>(undefined);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let alive = true;
    browserUrlRef.current = initialUrl;
    previewHtmlRef.current = previewHtml;
    previewIdRef.current = previewId;
    setAddress(initialUrl);
    setCurrentPageUrl(previewHtml === undefined ? externalBrowserUrl(initialUrl) : undefined);
    setCurrentDataUrl(isHtmlDataUrl(initialUrl) ? initialUrl : undefined);
    setCurrentPreviewHtml(previewHtml);
    setExternalOpenError(undefined);
    setFailed(undefined);
    setSnapshot(undefined);
    const alreadyOpen = agentManaged && isManagedBrowserOpen(browserId);
    const session = createDockBrowserSession(
      invoke,
      browserId,
      initialUrl,
      (error) => setFailed(localizeError(error)),
      previewHtml,
      undefined,
      {
        onSnapshot: setSnapshot,
        ...(!isCodePreview
          ? {
              alreadyOpen,
              parkBounds: BACKGROUND_BROWSER_BOUNDS,
              shouldCloseOnDispose: () => !isManagedBrowserBusy(browserId),
            }
          : {}),
      },
    );
    sessionRef.current = session;
    const sync = () => {
      if (!alive) return;
      const bounds = clipBrowserBounds(host.getBoundingClientRect(), window.innerWidth, window.innerHeight);
      session.update(bounds, activeRef.current);
    };
    sync();
    const unNav = listen<{ browserId: string; url: string }>("browser:navigated", (event) => {
      if (!alive || event.payload.browserId !== browserId || (previewHtmlRef.current !== undefined && event.payload.url === "about:blank")) return;
      previewHtmlRef.current = undefined;
      if (!isCodePreview) updateManagedBrowserUrl(browserId, event.payload.url);
      setAddress(event.payload.url);
      setCurrentPageUrl(externalBrowserUrl(event.payload.url));
      setCurrentDataUrl(isHtmlDataUrl(event.payload.url) ? event.payload.url : undefined);
      setCurrentPreviewHtml(undefined);
      setExternalOpenError(undefined);
    });
    const ro = new ResizeObserver(sync);
    ro.observe(host);
    // 右侧面板打开/收起动画改变外层裁剪容器宽度，监听裁剪容器确保原生视图逐帧跟随显示。
    const clip = host.closest<HTMLElement>(".q-workspace-dock-clip");
    if (clip) ro.observe(clip);
    window.addEventListener("resize", sync);
    window.addEventListener("transitionend", sync);
    return () => {
      alive = false;
      ro.disconnect();
      window.removeEventListener("resize", sync);
      window.removeEventListener("transitionend", sync);
      unNav.then((off) => off()).catch(() => {});
      session.dispose();
      sessionRef.current = undefined;
    };
  }, [browserId, agentManaged, isCodePreview]);

  // 草稿获得会话 ID 时只重绑工具登记，不关闭或重新导航正在浏览的网页。
  useEffect(() => {
    const session = sessionRef.current;
    if (!session || isCodePreview) return;
    return attachDockBrowserTab({
      browserId, sessionId, agentManaged, selected,
      url: currentPageUrl ?? currentDataUrl ?? initialUrl,
      ensureOpen: () => session.ensureOpen(),
    });
  }, [browserId, agentManaged, sessionId, isCodePreview]);

  useEffect(() => {
    if (!isCodePreview) setDockBrowserTabSelected(browserId, selected);
  }, [browserId, selected, isCodePreview]);

  useEffect(() => {
    if (browserUrlRef.current === initialUrl && previewHtmlRef.current === previewHtml && previewIdRef.current === previewId) return;
    browserUrlRef.current = initialUrl;
    previewHtmlRef.current = previewHtml;
    previewIdRef.current = previewId;
    if (agentManaged) {
      // 模型驱动的页面导航由 CDP 与桥接层直接完成，避免重复 loadURL 与 CDP 竞态。
      return;
    }
    setAddress(initialUrl);
    setCurrentPageUrl(previewHtml === undefined ? externalBrowserUrl(initialUrl) : undefined);
    setCurrentDataUrl(isHtmlDataUrl(initialUrl) ? initialUrl : undefined);
    setCurrentPreviewHtml(previewHtml);
    setExternalOpenError(undefined);
    setFailed(undefined);
    if (previewHtml !== undefined) {
      void sessionRef.current?.command("browser_preview", { html: previewHtml });
    } else {
      void sessionRef.current?.command("browser_navigate", { url: initialUrl });
    }
  }, [initialUrl, previewHtml, previewId, agentManaged]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const bounds = clipBrowserBounds(host.getBoundingClientRect(), window.innerWidth, window.innerHeight);
    sessionRef.current?.update(bounds, active && routePresent && !failed);
  }, [active, routePresent, failed]);

  const go = () => {
    const url = toUrl(address);
    if (url) {
      previewHtmlRef.current = undefined;
      setCurrentDataUrl(undefined);
      setCurrentPreviewHtml(undefined);
      setExternalOpenError(undefined);
      if (!isCodePreview) updateManagedBrowserUrl(browserId, url);
      void sessionRef.current?.command("browser_navigate", { url });
    }
  };

  const openExternally = async () => {
    setExternalOpenError(undefined);
    try {
      if (currentPageUrl) {
        await openUrl(currentPageUrl);
        return;
      }
      const preview = currentDataUrl ? htmlFromDataUrl(currentDataUrl) : undefined;
      const html = currentPreviewHtml ?? (preview === undefined ? undefined : sandboxPreviewHtml(preview));
      if (html) await invoke("browser_open_preview_external", { html });
    } catch (error) {
      setExternalOpenError(localizeError(error));
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-0.5 border-b border-border/50 px-2 py-1.5">
        <TooltipIconButton tooltip={t("dock.browserBack")} onClick={() => sessionRef.current?.command("browser_eval", { script: "history.back()" })} className="size-7">
          <ArrowLeftIcon className="size-3.5" />
        </TooltipIconButton>
        <TooltipIconButton tooltip={t("dock.browserForward")} onClick={() => sessionRef.current?.command("browser_eval", { script: "history.forward()" })} className="size-7">
          <ArrowRightIcon className="size-3.5" />
        </TooltipIconButton>
        <TooltipIconButton tooltip={t("dock.browserReload")} onClick={() => sessionRef.current?.command("browser_eval", { script: "location.reload()" })} className="size-7">
          <RotateCwIcon className="size-3.5" />
        </TooltipIconButton>
        <form
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            go();
          }}
        >
          <input
            value={previewHtmlRef.current !== undefined && address === initialUrl ? t("dock.codePreview") : address}
            onChange={(e) => setAddress(e.target.value)}
            placeholder={t("dock.browserPlaceholder")}
            spellCheck={false}
            className={cn(mono, "w-full rounded-full bg-foreground/[0.05] px-3 py-1 text-xs outline-none placeholder:text-foreground/35")}
          />
        </form>
        <TooltipIconButton tooltip={t("dock.browserOpenExternal")} onClick={() => void openExternally()} disabled={!currentPageUrl && !currentPreviewHtml && !currentDataUrl} className="size-7 shrink-0">
          <ExternalLinkIcon className="size-3.5" />
        </TooltipIconButton>
        <TooltipIconButton tooltip={t("dock.closePanel")} onClick={onClose} className="size-7 shrink-0">
          <XIcon className="size-3.5" />
        </TooltipIconButton>
      </div>
      {externalOpenError && <p role="alert" title={externalOpenError} className="shrink-0 truncate px-3 py-1 text-xs text-destructive">{t("dock.browserOpenExternalFailed")}: {externalOpenError}</p>}
      {/* ms-1.5 keeps the native webview clear of the panel resize separator */}
      <div ref={hostRef} className="relative ms-1.5 min-h-0 flex-1">
        {/* 原生视图为弹窗让位时，用隐藏前的截图占位，避免露出空白面板 */}
        {snapshot && !failed && <img src={snapshot} alt="" draggable={false} className="pointer-events-none absolute inset-0 size-full select-none object-cover object-left-top" />}
        {failed && (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <GlobeIcon className="size-5 text-foreground/35" />
            <p className="text-sm text-foreground/50">{t(previewHtmlRef.current !== undefined ? "dock.browserPreviewFailed" : "dock.browserFailed")}</p>
            <p className={cn(mono, "text-xs text-foreground/35")}>{failed}</p>
          </div>
        )}
      </div>
    </div>
  );
}

// Same row model as assistant-ui's mcp-server-panel: collapsed to name +
// status dot, expands to transport, status and controls.
export function DockMcpView({ refreshNonce }: { refreshNonce: number }) {
  const { t } = useLocale();
  const send = useStore((s) => s.send);
  const servers = useStore((s) => s.mcpServers);
  const connectingIds = useStore((s) => s.mcpConnectingIds);
  const [openId, setOpenId] = useState<string>();

  useEffect(() => {
    send({ type: "mcp.list", requestId: rid() });
  }, [send, refreshNonce]);

  const connected = servers.filter(mcpAvailable).length;

  const reconnect = async (serverId: string) => {
    const server = servers.find((item) => item.id === serverId);
    if (!server) return;
    if (!await send({ type: "permission.set", requestId: rid(), subjectId: `mcp:${server.id}`, permission: "mcp.connect", decision: "allow" })) return;
    await send({ type: "mcp.connect", requestId: rid(), config: server });
  };

  const remove = async (serverId: string, name: string, tokenKey?: string) => {
    if (!await confirmDestructiveAction(t("mcp.deleteConfirm", { name }))) return;
    const key = tokenKey ?? `mcp.oauth:${serverId}`;
    const stillUsed = servers.some((item) => item.id !== serverId && mcpCredentialKeys(item).includes(key));
    if (hasDesktopBridge() && !stillUsed) await invoke("secret_delete", { key }).catch(() => undefined);
    send({ type: "mcp.delete", requestId: rid(), serverId });
    window.setTimeout(() => send({ type: "mcp.list", requestId: rid() }), 500);
  };

  if (!servers.length) return <p className="px-3 py-4 text-sm text-foreground/45">{t("mcp.noConnections")}</p>;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <p className={cn(mono, "shrink-0 px-3 py-2 text-xs text-foreground/45")}>
        {t("dock.mcpConnected", { connected, total: servers.length })}
      </p>
      <FadeScroll className="min-h-0 flex-1 py-1">
        {servers.map((server) => {
          const open = openId === server.id;
          const connecting = connectingIds.includes(server.id);
          const transport = server.command ? `stdio · ${[server.command, ...(server.args ?? [])].join(" ")}` : `http · ${server.url ?? ""}`;
          return (
            <div key={server.id} className="mx-1.5 mb-1 overflow-hidden rounded-lg">
              <button
                type="button"
                onClick={() => setOpenId(open ? undefined : server.id)}
                aria-expanded={open}
                className="text-foreground/80 hover:bg-foreground/[0.05] flex w-full min-w-0 items-center gap-2 px-2 py-1.5 text-start transition-colors"
              >
                <ChevronRightIcon className={cn("size-3 shrink-0 text-foreground/40 transition-transform duration-150", open && "rotate-90")} />
                <PlugIcon className="size-3.5 shrink-0 text-foreground/45" />
                <span className="min-w-0 flex-1 truncate text-sm">{server.name}</span>
                <span className={cn(mono, "shrink-0 text-xs text-foreground/40")}>{server.toolCount ?? 0} {t("mcp.tools")}</span>
                <span
                  className={cn("size-1.5 shrink-0 rounded-full", mcpAvailable(server) ? "bg-emerald-500" : server.oauth ? "bg-amber-500" : "bg-foreground/25")}
                  title={connecting ? t("mcp.connectingStatus") : mcpAvailable(server) ? t(server.connected ? "mcp.connectedStatus" : "mcp.standbyStatus") : t("mcp.disconnectedStatus")}
                />
              </button>
              {open && (
                <div className="px-3 pb-2.5 pt-1">
                  <p className={cn(mono, "truncate text-xs text-foreground/45")} title={transport}>{transport}</p>
                  <p className="mt-1 flex items-center gap-1.5 text-xs text-foreground/50">{connecting && <LoaderCircleIcon className="settings-spin size-3 shrink-0" aria-hidden="true" />}{connecting ? t("mcp.connectingStatus") : mcpAvailable(server) ? t(server.connected ? "mcp.connectedStatus" : "mcp.standbyStatus") : t("mcp.disconnectedStatus")}</p>
                  <div className="mt-2 flex items-center gap-1.5">
                    {server.oauth && !mcpAvailable(server) && !connecting && (
                      <button
                        type="button"
                        onClick={() => send({ type: "mcp.oauth.begin", requestId: rid(), serverId: server.id })}
                        className="rounded-md bg-amber-500/15 px-2 py-1 text-xs font-medium text-amber-600 transition-colors hover:bg-amber-500/25 dark:text-amber-400"
                      >
                        {t("mcp.authorize")}
                      </button>
                    )}
                    {!mcpAvailable(server) && (
                      <button
                        type="button"
                        disabled={connecting}
                        onClick={() => reconnect(server.id)}
                        className="rounded-md bg-foreground/[0.07] px-2 py-1 text-xs font-medium text-foreground/75 transition-colors hover:bg-foreground/[0.12]"
                      >
                        {t("dock.mcpReconnect")}
                      </button>
                    )}
                    <button
                      type="button"
                      aria-label={t("mcp.delete", { name: server.name })}
                      onClick={() => void remove(server.id, server.name, server.oauth?.tokenSecretKey)}
                      className="ms-auto rounded-md p-1 text-foreground/40 transition-colors hover:text-red-500"
                    >
                      <Trash2Icon className="size-3.5" />
                    </button>
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </FadeScroll>
    </div>
  );
}

export function DockSkillsView({ workspaceId, refreshNonce }: { workspaceId?: string; refreshNonce: number }) {
  const { t } = useLocale();
  const send = useStore((s) => s.send);
  const allSkills = useStore((s) => s.skills);
  const skills = allSkills.filter((skill) => skill.enabled !== false);
  const workspacePath = useStore((s) => workspaceById(s.workspaces, workspaceId)?.path);

  useEffect(() => {
    send({ type: "skills.list", requestId: rid(), cwd: workspacePath });
  }, [send, workspacePath, refreshNonce]);

  if (!skills.length) return <p className="px-3 py-4 text-sm text-foreground/45">{t("skills.none")}</p>;

  return (
    <FadeScroll className="min-h-0 flex-1 py-1">
      {skills.map((skill) => {
        const path = resolveFileReferencePath(skill.path, workspacePath);
        const open = () => void openPath(path ?? skill.path).catch((error) => useStore.setState({ lastError: localizeError(error) }));
        return <WorkspacePathContextMenu key={skill.id} path={path ?? skill.path} onOpenExternal={path ? open : undefined}>
          <button
            type="button"
            onClick={open}
            className="text-foreground/80 hover:bg-foreground/[0.05] flex w-full min-w-0 items-center gap-2 px-3 py-1.5 text-start transition-colors"
          >
            <SkillIcon skill={skill} className="size-4 shrink-0 text-violet-500/80 dark:text-violet-400/80" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-sm">{skill.name}</span>
              {skill.description && <span className="block truncate text-xs text-foreground/45">{skill.description}</span>}
            </span>
          </button>
        </WorkspacePathContextMenu>;
      })}
    </FadeScroll>
  );
}
