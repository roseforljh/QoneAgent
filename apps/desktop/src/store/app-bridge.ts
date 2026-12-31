import type { BrowserDownload, RuntimeEvent } from "@qone/protocol";
import { invoke } from "../lib/desktop-bridge";
import { resolveDouyinPage } from "../lib/douyin-page-bridge";
import { resolveDouyinAuthorPage } from "../lib/douyin-author-page";
import { DouyinPageError } from "../lib/douyin-video-page";
import { BACKGROUND_BROWSER_BOUNDS } from "../lib/background-browser";
import { closeAgentBrowserInDock, openAgentBrowserInDock, openBrowserInDock } from "../lib/browser-dock";
import { useBrowserTasks } from "../lib/browser-tasks";
import { useBrowserPages } from "../lib/browser-pages";

type BridgeInvoke = <T = unknown>(command: string, args?: Record<string, unknown>) => Promise<T>;

interface ManagedBrowserEntry {
  browserId: string;
  sessionKey: string;
  site: string;
  url: string;
  /** 正在占用该浏览器 CDP 会话的请求集合。 */
  activeRequests: Set<string>;
  /** 当前是否由右侧 WorkspaceDock 的内置浏览器标签页承载显示。 */
  hosted: boolean;
  /** 是否为用户在右侧栏手动打开的标签页。 */
  userOpened?: boolean;
  /** 当前是否为该会话右侧栏选中的浏览器标签页。 */
  selected?: boolean;
  /** 惰性恢复的右侧栏标签页尚未创建原生视图时，按需离屏唤醒。 */
  ensureOpen?: () => Promise<void>;
}

export const douyinRequests = new Map<string, AbortController>();
export const appOpenCliRequests = new Map<string, string>();
const managedBrowsers = new Map<string, ManagedBrowserEntry>();
const sessionPrimaryBrowser = new Map<string, string>();

function sameOriginHost(left: string, right: string): boolean {
  try { return new URL(left).hostname === new URL(right).hostname; }
  catch { return false; }
}

function dropManagedBrowser(browserId: string): void {
  const entry = managedBrowsers.get(browserId);
  managedBrowsers.delete(browserId);
  if (entry && sessionPrimaryBrowser.get(entry.sessionKey) === browserId) {
    const remaining = [...managedBrowsers.values()].filter((item) => item.sessionKey === entry.sessionKey);
    const fallback = remaining.find((item) => item.selected) ?? remaining.at(-1);
    if (fallback) sessionPrimaryBrowser.set(entry.sessionKey, fallback.browserId);
    else sessionPrimaryBrowser.delete(entry.sessionKey);
  }
  for (const [requestId, mappedId] of appOpenCliRequests) {
    if (mappedId === browserId) appOpenCliRequests.delete(requestId);
  }
}

export function isManagedBrowserOpen(browserId: string): boolean {
  return managedBrowsers.has(browserId);
}

export function isManagedBrowserBusy(browserId: string): boolean {
  return (managedBrowsers.get(browserId)?.activeRequests.size ?? 0) > 0;
}

export function updateManagedBrowserUrl(browserId: string, url: string): void {
  const entry = managedBrowsers.get(browserId);
  if (entry) entry.url = url;
  useBrowserTasks.getState().updateUrl(browserId, url);
}

/** 同步右侧栏浏览器标签页的选中态，选中时更新为当前会话优先操作的目标标签。 */
export function setDockBrowserTabSelected(browserId: string, selected: boolean): void {
  const entry = managedBrowsers.get(browserId);
  if (!entry) return;
  if (selected) {
    for (const item of managedBrowsers.values()) {
      if (item.sessionKey === entry.sessionKey && item.browserId !== browserId) {
        item.selected = false;
      }
    }
    entry.selected = true;
    sessionPrimaryBrowser.set(entry.sessionKey, browserId);
    return;
  }
  entry.selected = false;
}

export interface DockBrowserTabRegistration {
  browserId: string;
  sessionId?: string;
  url: string;
  agentManaged: boolean;
  selected: boolean;
  ensureOpen?: () => Promise<void>;
}

/** 将右侧栏内置浏览器标签页（无论 AI 打开或用户手动打开）登记到桥接表，供 AI 发现与操作。 */
export function attachDockBrowserTab(registration: DockBrowserTabRegistration): () => void {
  const { browserId, sessionId, url, agentManaged, selected, ensureOpen } = registration;
  const sessionKey = sessionId || "__default__";
  let entry = managedBrowsers.get(browserId);
  if (entry) {
    entry.hosted = true;
    entry.ensureOpen = ensureOpen;
    if (!entry.url && url) entry.url = url;
  } else {
    entry = {
      browserId,
      sessionKey,
      site: "browser",
      url,
      activeRequests: new Set(),
      hosted: true,
      userOpened: !agentManaged,
      selected: false,
      ensureOpen,
    };
    managedBrowsers.set(browserId, entry);
  }
  if (selected || !sessionPrimaryBrowser.has(entry.sessionKey)) {
    setDockBrowserTabSelected(browserId, selected);
    if (!sessionPrimaryBrowser.has(entry.sessionKey)) {
      sessionPrimaryBrowser.set(entry.sessionKey, browserId);
    }
  }
  return () => {
    const current = managedBrowsers.get(browserId);
    if (!current) return;
    current.hosted = false;
    current.selected = false;
    current.ensureOpen = undefined;
    if (current.activeRequests.size === 0) dropManagedBrowser(browserId);
  };
}

/** 绑定右侧内置浏览器组件为当前原生视图的宿主，卸载时在空闲态下释放索引。 */
export function attachManagedBrowserHost(browserId: string): () => void {
  const entry = managedBrowsers.get(browserId);
  if (entry) entry.hosted = true;
  return () => {
    const current = managedBrowsers.get(browserId);
    if (!current) return;
    current.hosted = false;
    if (current.activeRequests.size === 0) dropManagedBrowser(browserId);
  };
}

/** 用户手动关闭右侧内置浏览器标签页时清理登记，确保随后销毁原生视图。 */
export function notifyManagedBrowserClosed(browserId: string): void {
  dropManagedBrowser(browserId);
  useBrowserTasks.getState().setActive(browserId, false);
}

/** 用户单击右上角任务卡片或时间线下划线时，展开右侧栏并接管存活的内置浏览器（若已关闭则按 URL 打开）。 */
export function openManagedBrowserInDock(browserId: string, fallbackUrl: string, sessionId?: string): void {
  const entry = managedBrowsers.get(browserId);
  if (entry) {
    openAgentBrowserInDock({
      browserId,
      url: entry.url || fallbackUrl,
      sessionId: sessionId ?? (entry.sessionKey !== "__default__" ? entry.sessionKey : undefined),
      onClaimed: () => { entry.hosted = true; },
    });
    return;
  }
  if (fallbackUrl) openBrowserInDock(fallbackUrl, sessionId);
}

export function releaseAppOpenCliRequest(requestId: string, close = false, invokeFn: BridgeInvoke = invoke, tabId?: string): void {
  const mappedBrowserId = appOpenCliRequests.get(requestId);
  appOpenCliRequests.delete(requestId);
  const browserId = tabId || mappedBrowserId;
  if (!browserId) return;
  const entry = managedBrowsers.get(browserId);
  if (!entry) {
    void invokeFn("browser_close", { browserId }).catch(() => undefined);
    return;
  }
  if (mappedBrowserId && mappedBrowserId !== browserId) {
    const mappedEntry = managedBrowsers.get(mappedBrowserId);
    mappedEntry?.activeRequests.delete(requestId);
    if (mappedEntry && mappedEntry.activeRequests.size === 0) {
      useBrowserTasks.getState().setActive(mappedBrowserId, false);
    }
  }
  entry.activeRequests.delete(requestId);
  if (entry.activeRequests.size === 0) {
    useBrowserTasks.getState().setActive(browserId, false);
  }
  if (close) {
    dropManagedBrowser(browserId);
    closeAgentBrowserInDock(browserId);
    void invokeFn("browser_close", { browserId }).catch(() => undefined);
    return;
  }
  // 无界面会话承接（headless/无 DOM 环境或无 sessionId）时立即关闭，避免离屏视图泄漏；
  // 正常聊天会话中保留离屏原生视图，供用户随时通过右上角任务卡片或时间线下划线点击展开查看。
  const hasSessionSurface = typeof window !== "undefined" && entry.sessionKey !== "__default__";
  if (!entry.hosted && !hasSessionSurface && entry.activeRequests.size === 0) {
    dropManagedBrowser(browserId);
    void invokeFn("browser_close", { browserId }).catch(() => undefined);
  }
}

export function releaseAllAppOpenCliRequests(invokeFn: BridgeInvoke = invoke): void {
  for (const requestId of [...appOpenCliRequests.keys()]) {
    releaseAppOpenCliRequest(requestId, false, invokeFn);
  }
}

export async function serveDouyinBridgeRequest(
  request: Extract<RuntimeEvent, { type: "douyin.bridge.request" }>,
  send: (command: Extract<import("@qone/protocol").RuntimeCommand, { type: "douyin.bridge.response" }>) => Promise<boolean>,
): Promise<void> {
  if (douyinRequests.has(request.requestId)) return;
  const controller = new AbortController();
  douyinRequests.set(request.requestId, controller);
  try {
    const result = await (request.operation === "author" ? resolveDouyinAuthorPage : resolveDouyinPage)(invoke, request, controller.signal);
    if (!controller.signal.aborted) await send({ type: "douyin.bridge.response", requestId: request.requestId, ok: true, result });
  } catch (error) {
    if (!controller.signal.aborted) await send({ type: "douyin.bridge.response", requestId: request.requestId, ok: false,
      failure: error instanceof DouyinPageError ? error.failure : "page_unavailable",
      message: error instanceof Error ? error.message : String(error) });
  } finally {
    douyinRequests.delete(request.requestId);
  }
}

export async function serveAppOpenCliRequest(
  request: Extract<RuntimeEvent, { type: "apps.opencli.request" }>,
  send: (command: Extract<import("@qone/protocol").RuntimeCommand, { type: "apps.opencli.response" }>) => Promise<boolean>,
  invokeFn: BridgeInvoke = invoke,
): Promise<void> {
  if (appOpenCliRequests.has(request.requestId)) return;
  const sessionKey = request.sessionId || "__default__";
  if (request.listTabs) {
    const sessionEntries = [...managedBrowsers.values()].filter((entry) => entry.sessionKey === sessionKey);
    const activeId = sessionEntries.find((entry) => entry.selected)?.browserId ?? sessionPrimaryBrowser.get(sessionKey);
    const tabs = sessionEntries.map(({ browserId: id, url }) => ({
      id,
      url,
      ...(useBrowserPages.getState()[id]?.title ? { title: useBrowserPages.getState()[id]!.title } : {}),
      active: id === activeId,
    }));
    await send({ type: "apps.opencli.response", requestId: request.requestId, ok: true, tabs });
    return;
  }

  // 优先响应显式指定的 tabId；否则复用同一轮句柄，新一轮优先命中用户当前选中的右侧栏浏览器标签页。
  const ownerRequestId = request.reuseRequestId ?? request.requestId;
  const handleBrowserId = request.reuseRequestId ? appOpenCliRequests.get(request.reuseRequestId) : undefined;
  const handleEntry = handleBrowserId ? managedBrowsers.get(handleBrowserId) : undefined;
  const sessionEntries = [...managedBrowsers.values()].filter((entry) => entry.sessionKey === sessionKey);
  const canUseForSite = (entry: ManagedBrowserEntry) => (
    request.site === "browser"
    || !entry.userOpened
    || (Boolean(request.url) && sameOriginHost(entry.url, request.url!))
  );

  let candidateEntry: ManagedBrowserEntry | undefined;
  let reusedHandle = false;
  if (request.tabId) {
    const explicit = managedBrowsers.get(request.tabId);
    if (!explicit || explicit.sessionKey !== sessionKey) {
      await send({ type: "apps.opencli.response", requestId: request.requestId, ok: false,
        message: `Built-in browser tab not found: ${request.tabId}. Call qone_browser_tabs to list available tabs.` });
      return;
    }
    if (explicit.activeRequests.size > 0 && !explicit.activeRequests.has(ownerRequestId)) {
      await send({ type: "apps.opencli.response", requestId: request.requestId, ok: false,
        message: `Built-in browser tab is currently busy: ${request.tabId}.` });
      return;
    }
    candidateEntry = explicit;
    reusedHandle = handleEntry?.browserId === explicit.browserId && explicit.activeRequests.has(ownerRequestId);
  } else if (handleEntry?.sessionKey === sessionKey && canUseForSite(handleEntry)) {
    candidateEntry = handleEntry;
    reusedHandle = true;
  } else {
    const selectedEntry = sessionEntries.find((entry) => entry.selected && entry.activeRequests.size === 0 && canUseForSite(entry));
    const primaryId = sessionPrimaryBrowser.get(sessionKey);
    const primaryEntry = primaryId ? managedBrowsers.get(primaryId) : undefined;
    candidateEntry = selectedEntry
      ?? (primaryEntry && primaryEntry.activeRequests.size === 0 && canUseForSite(primaryEntry) ? primaryEntry : undefined)
      ?? [...sessionEntries].reverse().find((entry) => entry.activeRequests.size === 0 && canUseForSite(entry));
  }

  if (candidateEntry) {
    const candidateId = candidateEntry.browserId;
    if (!reusedHandle) {
      // 若同一轮通过 tabId 切换了目标标签，先释放原标签上的占位引用。
      if (handleEntry && handleEntry.browserId !== candidateId) {
        handleEntry.activeRequests.delete(ownerRequestId);
        if (handleEntry.activeRequests.size === 0) useBrowserTasks.getState().setActive(handleEntry.browserId, false);
      }
      // 在 await 前先占位，防止同微任务并发请求共享同一 DockCdp 通道。
      appOpenCliRequests.set(ownerRequestId, candidateId);
      candidateEntry.activeRequests.add(ownerRequestId);
    }
    if (request.tabId) {
      sessionPrimaryBrowser.set(sessionKey, candidateId);
    }
    try {
      await candidateEntry.ensureOpen?.();
      if (request.repaint) await invokeFn("browser_repaint", { browserId: candidateId });
      const endpoint = await invokeFn<string>("opencli_cdp_endpoint", { browserId: candidateId });
      // 标记总是取走清零；只有同一轮 AI 操作（复用句柄）里发生的才算 AI 触发，用户在两轮之间自己点的不算。
      const passkey = await invokeFn<boolean>("browser_take_passkey_request", { browserId: candidateId }).catch(() => false);
      const downloads = await invokeFn<BrowserDownload[] | undefined>("browser_downloads", { browserId: candidateId }).catch(() => undefined);
      if (appOpenCliRequests.get(ownerRequestId) !== candidateId) return;
      if (request.url && request.site !== "browser" && !sameOriginHost(candidateEntry.url, request.url)) {
        await invokeFn("browser_navigate", { browserId: candidateId, url: request.url }).catch(() => undefined);
        candidateEntry.url = request.url;
      }
      candidateEntry.site = request.site;
      if (request.sessionId) {
        useBrowserTasks.getState().upsert({
          id: candidateId,
          sessionId: request.sessionId,
          url: candidateEntry.url,
          site: request.site,
          active: true,
        });
      }
      // 仅对 AI 托管标签在右侧栏已承载时同步 URL，避免把用户手动打开的标签改写为 AI 托管标签。
      if (candidateEntry.hosted && !candidateEntry.userOpened) {
        openAgentBrowserInDock({
          browserId: candidateId,
          url: candidateEntry.url,
          sessionId: request.sessionId,
          keepCollapsed: true,
          onClaimed: () => { candidateEntry.hosted = true; },
        });
      }
      await send({ type: "apps.opencli.response", requestId: request.requestId, ok: true, endpoint, url: candidateEntry.url,
        ...(passkey && reusedHandle ? { loginRequired: "passkey" as const } : {}),
        ...(downloads?.length ? { downloads } : {}) });
      return;
    } catch (error) {
      if (candidateEntry.hosted) {
        if (!reusedHandle) {
          candidateEntry.activeRequests.delete(ownerRequestId);
          if (appOpenCliRequests.get(ownerRequestId) === candidateId) appOpenCliRequests.delete(ownerRequestId);
        }
        if (request.tabId || !request.url) {
          await send({ type: "apps.opencli.response", requestId: request.requestId, ok: false,
            message: error instanceof Error ? error.message : String(error) });
          return;
        }
      } else {
        dropManagedBrowser(candidateId);
      }
    }
  }

  if (!request.url) {
    await send({ type: "apps.opencli.response", requestId: request.requestId, ok: false,
      message: "No active built-in browser page for this conversation. Use qone_browser_open with the requested URL if a new page is needed." });
    return;
  }
  const browserId = `opencli-${request.site}-${request.requestId}`;
  appOpenCliRequests.set(ownerRequestId, browserId);
  try {
    await invokeFn("browser_open", { browserId, url: request.url, ...BACKGROUND_BROWSER_BOUNDS });
    // A release can arrive while browser_open is still preparing WebView2.
    // Close the late-created child instead of leaving an orphaned hidden browser.
    if (appOpenCliRequests.get(ownerRequestId) !== browserId) {
      await invokeFn("browser_close", { browserId }).catch(() => undefined);
      return;
    }
    const endpoint = await invokeFn<string>("opencli_cdp_endpoint", { browserId });
    if (appOpenCliRequests.get(ownerRequestId) !== browserId) {
      await invokeFn("browser_close", { browserId }).catch(() => undefined);
      return;
    }
    const entry: ManagedBrowserEntry = {
      browserId,
      sessionKey,
      site: request.site,
      url: request.url,
      activeRequests: new Set([ownerRequestId]),
      hosted: false,
    };
    managedBrowsers.set(browserId, entry);
    const currentPrimary = sessionPrimaryBrowser.get(sessionKey);
    const currentPrimaryEntry = currentPrimary ? managedBrowsers.get(currentPrimary) : undefined;
    if (!currentPrimaryEntry || currentPrimaryEntry.activeRequests.size === 0) {
      sessionPrimaryBrowser.set(sessionKey, browserId);
    }
    // 登记到后台浏览器任务列表，由右上角卡片弹出提示并供用户按需单击打开右侧栏，不强行顶开右侧栏。
    if (request.sessionId) {
      useBrowserTasks.getState().upsert({
        id: browserId,
        sessionId: request.sessionId,
        url: request.url,
        site: request.site,
        active: true,
      });
    }
    await send({ type: "apps.opencli.response", requestId: request.requestId, ok: true, endpoint, url: request.url });
  } catch (error) {
    const ownsRequest = appOpenCliRequests.get(ownerRequestId) === browserId;
    if (ownsRequest) appOpenCliRequests.delete(ownerRequestId);
    dropManagedBrowser(browserId);
    await invokeFn("browser_close", { browserId }).catch(() => undefined);
    if (ownsRequest) await send({ type: "apps.opencli.response", requestId: request.requestId, ok: false, message: error instanceof Error ? error.message : String(error) });
  }
}
