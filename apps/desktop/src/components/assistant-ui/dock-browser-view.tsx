"use client";

import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { useIsPresent } from "motion/react";
import { ArrowLeftIcon, ArrowRightIcon, ChevronDownIcon, ChevronUpIcon, ExternalLinkIcon, GlobeIcon, LoaderCircleIcon, RotateCwIcon, XIcon } from "lucide-react";
import { invoke, listen, openUrl } from "../../lib/desktop-bridge";
import { clipBrowserBounds, createDockBrowserSession } from "../../lib/dock-browser-session";
import { BACKGROUND_BROWSER_BOUNDS } from "../../lib/background-browser";
import { addressToUrl, externalBrowserUrl, htmlFromDataUrl, isHtmlDataUrl, openBrowserInDock, sandboxPreviewHtml } from "../../lib/browser-dock";
import { browserShortcut, type BrowserShortcut } from "../../lib/browser-shortcuts";
import { useBrowserPages } from "../../lib/browser-pages";
import { localizeError } from "../../lib/error-localization";
import { attachDockBrowserTab, isManagedBrowserBusy, isManagedBrowserOpen, setDockBrowserTabSelected, updateManagedBrowserUrl } from "../../store/app-bridge";
import { useLocale } from "../../localization";
import { cn } from "../../lib/utils";
import { mono } from "./elements/surfaces";
import { TooltipIconButton } from "./tooltip-icon-button";

export const BROWSER_HOME = "https://www.bing.com";
const isMac = typeof navigator !== "undefined" && /mac/i.test(navigator.platform);

/** Icon and name of a browser tab: the page's own once it has loaded, its host before that. */
export function DockBrowserTabFace({ browserId, url, label }: { browserId: string; url?: string; label: string }) {
  const page = useBrowserPages((pages) => pages[browserId]);
  const [brokenIcon, setBrokenIcon] = useState<string>();
  const host = url && externalBrowserUrl(url) ? new URL(url).hostname.replace(/^www\./, "") : undefined;
  const name = page?.title || host || label;
  return (
    <>
      {page?.loading ? <LoaderCircleIcon className="settings-spin size-4 shrink-0 text-foreground/55" />
        : page?.favicon && page.favicon !== brokenIcon ? <img src={page.favicon} alt="" className="size-4 shrink-0 rounded-sm" onError={() => setBrokenIcon(page.favicon)} />
          : <GlobeIcon className="size-4 shrink-0 text-foreground/55" />}
      <span title={name} className="truncate text-sm text-foreground/85">{name}</span>
    </>
  );
}

// The page itself is a native view over this area (electron/browser-dock-manager.ts);
// this component owns the toolbar and reports where the page goes.
export function DockBrowserView({ browserId, sessionId, agentManaged = false, selected = false, active, initialUrl, previewHtml, previewId, onNavigated, onClose }: {
  browserId: string;
  sessionId?: string;
  agentManaged?: boolean;
  selected?: boolean;
  active: boolean;
  initialUrl: string;
  previewHtml?: string;
  previewId?: string;
  onNavigated?: (url: string) => void;
  onClose?: () => void;
}) {
  const { t } = useLocale();
  const page = useBrowserPages((pages) => pages[browserId]);
  const hostRef = useRef<HTMLDivElement>(null);
  const addressRef = useRef<HTMLInputElement>(null);
  const findRef = useRef<HTMLInputElement>(null);
  const activeRef = useRef(active);
  const previewHtmlRef = useRef(previewHtml);
  const previewIdRef = useRef(previewId);
  const editingRef = useRef(false);
  /** Where the page went while the user was typing. */
  const missedAddressRef = useRef<string>(undefined);
  const isCodePreview = previewHtml !== undefined;
  const [address, setAddress] = useState(initialUrl);
  const [currentPageUrl, setCurrentPageUrl] = useState(() => previewHtml === undefined ? externalBrowserUrl(initialUrl) : undefined);
  const [currentDataUrl, setCurrentDataUrl] = useState(() => isHtmlDataUrl(initialUrl) ? initialUrl : undefined);
  const [currentPreviewHtml, setCurrentPreviewHtml] = useState(previewHtml);
  const [externalOpenError, setExternalOpenError] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [snapshot, setSnapshot] = useState<string>();
  const [findText, setFindText] = useState<string>();
  const routePresent = useIsPresent();
  // A failed page is blank and would cover the explanation below it.
  const shown = active && routePresent && !failed && !page?.error;
  activeRef.current = shown;
  const sessionRef = useRef<ReturnType<typeof createDockBrowserSession> | undefined>(undefined);

  const command = (name: "browser_navigate" | "browser_action" | "browser_find", args: Record<string, unknown>) => void sessionRef.current?.command(name, args);
  const closeFind = () => {
    setFindText(undefined);
    command("browser_find", { text: "" });
  };
  const runShortcut = (shortcut: BrowserShortcut) => {
    if (shortcut === "address") {
      addressRef.current?.focus();
      addressRef.current?.select();
    } else if (shortcut === "find") {
      setFindText((current) => current ?? "");
      requestAnimationFrame(() => findRef.current?.select());
    } else if (shortcut === "new-tab") openBrowserInDock(BROWSER_HOME, sessionId);
    else if (shortcut === "close-tab") onClose?.();
    else command("browser_action", { action: shortcut });
  };
  const latest = useRef({ runShortcut, onNavigated, sessionId });
  latest.current = { runShortcut, onNavigated, sessionId };

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return undefined;
    let alive = true;
    previewHtmlRef.current = previewHtml;
    previewIdRef.current = previewId;
    setAddress(initialUrl);
    setCurrentPageUrl(previewHtml === undefined ? externalBrowserUrl(initialUrl) : undefined);
    setCurrentDataUrl(isHtmlDataUrl(initialUrl) ? initialUrl : undefined);
    setCurrentPreviewHtml(previewHtml);
    setExternalOpenError(undefined);
    setFailed(undefined);
    setSnapshot(undefined);
    setFindText(undefined);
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
    const listeners = [
      listen<{ browserId: string; url: string }>("browser:navigated", ({ payload: { browserId: id, url } }) => {
        if (!alive || id !== browserId || (previewHtmlRef.current !== undefined && url === "about:blank")) return;
        previewHtmlRef.current = undefined;
        if (!isCodePreview) {
          updateManagedBrowserUrl(browserId, url);
          if (externalBrowserUrl(url)) latest.current.onNavigated?.(url);
        }
        // Keep what the user is typing when a slow page finishes behind it.
        if (editingRef.current) missedAddressRef.current = url;
        else setAddress(url);
        setCurrentPageUrl(externalBrowserUrl(url));
        setCurrentDataUrl(isHtmlDataUrl(url) ? url : undefined);
        setCurrentPreviewHtml(undefined);
        setExternalOpenError(undefined);
      }),
      listen<{ browserId: string; shortcut: BrowserShortcut }>("browser:shortcut", ({ payload }) => {
        if (alive && payload.browserId === browserId) latest.current.runShortcut(payload.shortcut);
      }),
      listen<{ browserId: string; url: string; background: boolean }>("browser:new-tab", ({ payload }) => {
        if (alive && payload.browserId === browserId) openBrowserInDock(payload.url, latest.current.sessionId, payload.background);
      }),
    ];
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
      for (const listener of listeners) listener.then((off) => off()).catch(() => {});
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

  // Only code previews are replaced from outside. A web tab's initialUrl just follows the page (onNavigated, or the
  // agent's own navigation), so loading it again here would reload the page or take the user back.
  useEffect(() => {
    if (previewHtml === undefined || (previewHtmlRef.current === previewHtml && previewIdRef.current === previewId)) return;
    previewHtmlRef.current = previewHtml;
    previewIdRef.current = previewId;
    setAddress(initialUrl);
    setCurrentPageUrl(undefined);
    setCurrentDataUrl(undefined);
    setCurrentPreviewHtml(previewHtml);
    setExternalOpenError(undefined);
    setFailed(undefined);
    void sessionRef.current?.command("browser_preview", { html: previewHtml });
  }, [initialUrl, previewHtml, previewId]);

  // The address that failed is what the user wants to correct or open elsewhere, not the page before it.
  useEffect(() => { if (page?.failedUrl && !editingRef.current) setAddress(page.failedUrl); }, [page?.failedUrl]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const bounds = clipBrowserBounds(host.getBoundingClientRect(), window.innerWidth, window.innerHeight);
    sessionRef.current?.update(bounds, shown);
  }, [shown]);

  const go = () => {
    const url = addressToUrl(address);
    if (!url) return;
    previewHtmlRef.current = undefined;
    editingRef.current = false;
    missedAddressRef.current = undefined;
    addressRef.current?.blur();
    setAddress(url);
    setCurrentDataUrl(undefined);
    setCurrentPreviewHtml(undefined);
    setExternalOpenError(undefined);
    if (!isCodePreview) updateManagedBrowserUrl(browserId, url);
    command("browser_navigate", { url });
  };

  const openExternally = async () => {
    setExternalOpenError(undefined);
    try {
      const url = page?.failedUrl ?? currentPageUrl;
      if (url) {
        await openUrl(url);
        return;
      }
      const preview = currentDataUrl ? htmlFromDataUrl(currentDataUrl) : undefined;
      const html = currentPreviewHtml ?? (preview === undefined ? undefined : sandboxPreviewHtml(preview));
      if (html) await invoke("browser_open_preview_external", { html });
    } catch (error) {
      setExternalOpenError(localizeError(error));
    }
  };

  const onKeyDown = (event: ReactKeyboardEvent) => {
    const shortcut = browserShortcut({ key: event.key, control: event.ctrlKey, meta: event.metaKey, alt: event.altKey, shift: event.shiftKey }, isMac);
    if (!shortcut) return;
    event.preventDefault();
    event.stopPropagation();
    runShortcut(shortcut);
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={onKeyDown}>
      <div className="relative flex shrink-0 items-center gap-0.5 border-b border-border/50 px-2 py-1.5">
        <TooltipIconButton tooltip={t("dock.browserBack")} onClick={() => runShortcut("back")} disabled={!page?.canGoBack} className="size-7">
          <ArrowLeftIcon className="size-3.5" />
        </TooltipIconButton>
        <TooltipIconButton tooltip={t("dock.browserForward")} onClick={() => runShortcut("forward")} disabled={!page?.canGoForward} className="size-7">
          <ArrowRightIcon className="size-3.5" />
        </TooltipIconButton>
        <TooltipIconButton tooltip={t(page?.loading ? "dock.browserStop" : "dock.browserReload")} onClick={() => command("browser_action", { action: page?.loading ? "stop" : "reload" })} className="size-7">
          {page?.loading ? <XIcon className="size-3.5" /> : <RotateCwIcon className="size-3.5" />}
        </TooltipIconButton>
        <form
          className="min-w-0 flex-1"
          onSubmit={(e) => {
            e.preventDefault();
            go();
          }}
        >
          <input
            ref={addressRef}
            value={previewHtmlRef.current !== undefined && address === initialUrl ? t("dock.codePreview") : address}
            onChange={(e) => { editingRef.current = true; setAddress(e.target.value); }}
            onFocus={(e) => { if (!editingRef.current) e.target.select(); }}
            onBlur={() => {
              // Switching to another window also blurs; the user comes back to finish typing.
              if (!document.hasFocus()) return;
              editingRef.current = false;
              if (missedAddressRef.current) setAddress(missedAddressRef.current);
              missedAddressRef.current = undefined;
            }}
            onKeyDown={(e) => {
              if (e.key !== "Escape") return;
              missedAddressRef.current = undefined;
              setAddress(page?.failedUrl ?? currentPageUrl ?? initialUrl);
              e.currentTarget.blur();
            }}
            placeholder={t("dock.browserPlaceholder")}
            aria-label={t("dock.browserPlaceholder")}
            spellCheck={false}
            className={cn(mono, "w-full rounded-full bg-foreground/[0.05] px-3 py-1 text-xs outline-none placeholder:text-foreground/35")}
          />
        </form>
        <TooltipIconButton tooltip={t("dock.browserOpenExternal")} onClick={() => void openExternally()} disabled={!page?.failedUrl && !currentPageUrl && !currentPreviewHtml && !currentDataUrl} className="size-7 shrink-0">
          <ExternalLinkIcon className="size-3.5" />
        </TooltipIconButton>
        <TooltipIconButton tooltip={t("dock.closePanel")} onClick={onClose} className="size-7 shrink-0">
          <XIcon className="size-3.5" />
        </TooltipIconButton>
        {page?.loading && <div aria-hidden="true" className="absolute inset-x-0 -bottom-px h-0.5 animate-pulse bg-blue-500/70" />}
      </div>
      {findText !== undefined && (
        <div className="flex shrink-0 items-center gap-0.5 border-b border-border/50 px-2 py-1">
          <input
            ref={findRef}
            autoFocus
            value={findText}
            onChange={(e) => { setFindText(e.target.value); command("browser_find", { text: e.target.value }); }}
            onKeyDown={(e) => {
              if (e.key === "Escape") closeFind();
              else if (e.key === "Enter" && findText) command("browser_find", { text: findText, next: true, forward: !e.shiftKey });
            }}
            placeholder={t("dock.browserFind")}
            aria-label={t("dock.browserFind")}
            spellCheck={false}
            className="min-w-0 flex-1 bg-transparent px-2 py-0.5 text-xs outline-none placeholder:text-foreground/35"
          />
          {findText && page?.find && <span aria-live="polite" className="px-1 text-xs tabular-nums text-foreground/45">{page.find.active}/{page.find.total}</span>}
          <TooltipIconButton tooltip={t("dock.browserFindPrevious")} disabled={!findText} onClick={() => command("browser_find", { text: findText, next: true, forward: false })} className="size-6"><ChevronUpIcon className="size-3.5" /></TooltipIconButton>
          <TooltipIconButton tooltip={t("dock.browserFindNext")} disabled={!findText} onClick={() => command("browser_find", { text: findText, next: true })} className="size-6"><ChevronDownIcon className="size-3.5" /></TooltipIconButton>
          <TooltipIconButton tooltip={t("dock.browserFindClose")} onClick={closeFind} className="size-6"><XIcon className="size-3.5" /></TooltipIconButton>
        </div>
      )}
      {externalOpenError && <p role="alert" title={externalOpenError} className="shrink-0 truncate px-3 py-1 text-xs text-destructive">{t("dock.browserOpenExternalFailed")}: {externalOpenError}</p>}
      {/* ms-1.5 keeps the native webview clear of the panel resize separator */}
      <div ref={hostRef} className="relative ms-1.5 min-h-0 flex-1">
        {/* 原生视图为弹窗让位时，用隐藏前的截图占位，避免露出空白面板 */}
        {snapshot && !failed && !page?.error && <img src={snapshot} alt="" draggable={false} className="pointer-events-none absolute inset-0 size-full select-none object-cover object-left-top" />}
        {(failed || page?.error) && (
          <div role="alert" className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-6 text-center">
            <GlobeIcon className="size-5 text-foreground/35" />
            <p className="text-sm text-foreground/50">
              {t(!failed ? page?.error === "crashed" ? "dock.browserCrashed" : "dock.browserLoadFailed" : previewHtmlRef.current !== undefined ? "dock.browserPreviewFailed" : "dock.browserFailed")}
            </p>
            {(failed || page?.error !== "crashed") && <p className={cn(mono, "text-xs text-foreground/35")}>{failed ?? page?.error}</p>}
            {!failed && <button type="button" onClick={() => runShortcut("reload")} className="mt-1 rounded-md bg-foreground/[0.07] px-3 py-1 text-xs text-foreground/75 transition-colors hover:bg-foreground/[0.12]">{t("dock.browserRetry")}</button>}
          </div>
        )}
      </div>
    </div>
  );
}
