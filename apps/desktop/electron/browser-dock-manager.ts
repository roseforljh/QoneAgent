import type { AppWindow } from "./app-window";
import { BaseWindow, WebContentsView, shell, type Session, type WebContents } from "electron";
import fs from "node:fs";
import path from "node:path";
import type { BrowserDownload } from "@qone/protocol";
import { getRuntimeDir } from "./data-paths";
import type { DockCdp } from "./dock-cdp";
import { askPagePermission, emptyPageState, isAskedPermission, quietAgentDialogs, trackDownload, watchPage, type BrowserPageState } from "./browser-page";
import { browserShortcut, type BrowserShortcut } from "../src/lib/browser-shortcuts";
import { installContextMenu } from "./native-menus";

const EVAL_RESULT_TIMEOUT_MS = 10_000;
/** AI 每次操作后页面保持运行的时长；长于单条浏览器命令 90 秒的上限，命令执行中不会休眠。 */
const AWAKE_MS = 120_000;
/** 距 AI 上一次操作这么久以内，页面自己触发的下载和新窗口算 AI 的；更久的多半是用户点的。 */
const AGENT_ACTION_MS = 15_000;

interface BrowserSession {
  id: string;
  view: WebContentsView;
  url: string;
  hidden?: boolean;
  /** 渲染层给的位置在主窗口之外：AI 后台页，或切走后保留的页面。 */
  parked?: boolean;
  /** 存在即表示 AI 正在使用该页面，看不见时也照常渲染；见 keepAwake。 */
  awakeTimer?: ReturnType<typeof setTimeout>;
  /** AI 上一次操作该页面的时间。 */
  agentAt?: number;
  /** 页面发起过通行密钥登录，等 AI 下一次操作时取走并告诉它需要用户登录。 */
  passkeyRequested?: boolean;
  /** 当前页面不出现横向滚动所需的 CSS 宽度；与缩放无关，换页后重测。 */
  minWidth?: number;
  measuring?: boolean;
  remeasure?: boolean;
  /** 每次布局调用递增；等待截图的旧调用据此认出自已过时。 */
  layoutSeq: number;
  page: BrowserPageState;
  downloads: BrowserDownload[];
}

// 返回页面横向溢出时的内容宽度（CSS px），未溢出或页面本身裁掉横向溢出时返回 0。
const MEASURE_OVERFLOW = `(() => {
  const root = document.documentElement;
  if (!root) return 0;
  const rootX = getComputedStyle(root).overflowX;
  const viewportX = rootX === "visible" && document.body ? getComputedStyle(document.body).overflowX : rootX;
  if (viewportX === "hidden" || viewportX === "clip") return 0;
  const width = (document.scrollingElement || root).scrollWidth;
  return width > root.clientWidth + 1 ? width : 0;
})()`;

function isOnScreen({ x, y, width, height }: { x: number; y: number; width: number; height: number }): boolean {
  return width > 0 && height > 0 && x + width > 0 && y + height > 0;
}

export class BrowserDockManager {
  private sessions = new Map<string, BrowserSession>();
  /** Preview files this manager wrote; app exit removes exactly these. */
  private previewFiles = new Set<string>();
  private getMainWindow: () => AppWindow | null;
  private cdpPort: (() => Promise<number>) | null;
  private guardedSessions = new WeakSet<Session>();
  /** 用户对摄像头、定位等授权的回答，按「网站 + 权限」记到退出为止。 */
  private permissionAnswers = new Map<string, Promise<boolean>>();
  /** 弹窗打开期间内置浏览器位于主界面之下。 */
  private underlay = false;
  /** 承载后台页的隐形窗口，见 ensureParkingWindow。 */
  private parkingWindow?: BaseWindow;

  constructor(getMainWindow: () => AppWindow | null, cdpPort: (() => Promise<number>) | null, private readonly dockCdp?: DockCdp) {
    this.getMainWindow = getMainWindow;
    this.cdpPort = cdpPort;
  }

  public async open(
    browserId: string,
    url: string,
    x: number,
    y: number,
    w: number,
    h: number,
    initializationScript?: string
  ): Promise<void> {
    const mainWindow = this.getMainWindow();
    if (!mainWindow) return;

    this.close(browserId);

    const view = new WebContentsView({
      webPreferences: {
        // Preserve the normal browser profile when only the terminal is elevated.
        // A manually elevated desktop keeps untrusted pages in a separate session.
        partition: this.cdpPort || this.dockCdp ? undefined : "persist:qone-administrator-browser",
        sandbox: true,
        contextIsolation: true,
        // 缩放只作用于本视图；默认按域名共享，会连带缩放同域的主界面（开发态 localhost）。
        zoomMode: "isolated",
        enablePreferredSizeMode: true,
        preload: path.join(__dirname, "dock-preload.cjs"),
      },
    });
    this.guardPageSession(view.webContents.session);

    const session: BrowserSession = { id: browserId, view, url, layoutSeq: 0, page: emptyPageState(), downloads: [] };
    this.sessions.set(browserId, session);
    watchPage(view.webContents, (patch) => {
      Object.assign(session.page, patch);
      if (this.sessions.get(browserId) === session) mainWindow.webContents.send("browser:state", { browserId, ...session.page });
    });
    quietAgentDialogs(view.webContents, () => this.isAgentDriven(session), () => Boolean(session.parked || session.hidden));
    view.webContents.on("before-input-event", (event, input) => {
      const shortcut = session.parked || input.type !== "keyDown" ? undefined : browserShortcut(input, process.platform === "darwin");
      if (!shortcut) return;
      event.preventDefault();
      if (this.action(browserId, shortcut)) return;
      // 地址栏、查找栏和标签都在主界面里，先把键盘焦点交还给它。
      mainWindow.webContents.focus();
      mainWindow.webContents.send("browser:shortcut", { browserId, shortcut });
    });

    this.layout(mainWindow, session, {
      x: Math.round(x),
      y: Math.round(y),
      width: Math.max(0, Math.round(w)),
      height: Math.max(0, Math.round(h)),
    });
    this.syncAudio(session);

    view.webContents.on("did-navigate", (_event, navigatedUrl) => {
      session.url = navigatedUrl;
      session.minWidth = undefined;
      this.applyZoom(session);
      // 跨站导航会换渲染进程，唤醒状态不会带过去。
      if (session.awakeTimer) this.wake(session);
      mainWindow.webContents.send("browser:navigated", { browserId, url: navigatedUrl });
    });

    // 单页应用路由切换只触发 did-navigate-in-page，同步回传给地址栏实时更新。
    view.webContents.on("did-navigate-in-page", (_event, navigatedUrl, isMainFrame) => {
      if (!isMainFrame) return;
      session.url = navigatedUrl;
      mainWindow.webContents.send("browser:navigated", { browserId, url: navigatedUrl });
      void this.fitWidth(session);
    });

    // 内容尺寸变化（异步渲染、单页应用切换）后重新检查页面是否被截断。
    view.webContents.on("preferred-size-changed", () => void this.fitWidth(session));

    // 用户点「在新标签页打开」的链接时在右侧面板新开标签；AI 正在操作的页面仍在当前标签内跳转，否则它会停留在旧页面上。
    // 例外：用户浏览器里带窗口特性的 window.open 是第三方登录弹窗，登录结果经 window.opener 回传，必须真开窗口。
    view.webContents.setWindowOpenHandler?.(({ url: nextUrl, disposition }) => {
      if (!/^https?:\/\//i.test(nextUrl)) return { action: "deny" };
      const authPage = browserId.startsWith("auth-page-");
      if (authPage && disposition === "new-window") {
        return { action: "allow", overrideBrowserWindowOptions: { parent: mainWindow, autoHideMenuBar: true } };
      }
      if (!authPage && !this.isAgentDriven(session)) {
        mainWindow.webContents.send("browser:new-tab", { browserId, url: nextUrl, background: disposition === "background-tab" });
        return { action: "deny" };
      }
      session.url = nextUrl;
      view.webContents.loadURL(nextUrl).catch(() => {});
      return { action: "deny" };
    });
    installContextMenu(view.webContents);
    view.webContents.on("ipc-message", (_event, channel) => {
      if (channel === "dock:passkey-request") session.passkeyRequested = true;
    });

    view.webContents.on("did-finish-load", () => {
      mainWindow.webContents.send("browser:loaded", { browserId });
      void this.fitWidth(session);
    });

    if (initializationScript) {
      // 须在页面脚本之前注入（等同 WebView2 AddScriptToExecuteOnDocumentCreated），
      // 否则页面首个接口请求已发出、拦截不到；dom-ready 时页面脚本早已执行。
      view.webContents.debugger.attach("1.3");
      await view.webContents.debugger.sendCommand("Page.enable");
      await view.webContents.debugger.sendCommand("Page.addScriptToEvaluateOnNewDocument", { source: initializationScript });
      if (this.sessions.get(browserId) !== session) return;
    }

    if (url) {
      view.webContents.loadURL(url).catch(() => {});
    }
  }

  public navigate(browserId: string, url: string): void {
    const session = this.sessions.get(browserId);
    if (session) {
      session.url = url;
      session.view.webContents.loadURL(url).catch(() => {});
    }
  }

  /** 工具栏与快捷键的页面操作；返回 false 表示该操作属于主界面（地址栏、查找栏、标签）。 */
  public action(browserId: string, action: BrowserShortcut | "stop"): boolean {
    const session = this.sessions.get(browserId);
    if (!session) return true;
    const contents = session.view.webContents;
    switch (action) {
      case "back": contents.navigationHistory.goBack(); return true;
      case "forward": contents.navigationHistory.goForward(); return true;
      case "stop": contents.stop(); return true;
      case "reload":
      case "reload-hard":
        // 从未加载成功的网址没有可刷新的页面，直接重新打开。
        if (session.page.error) this.navigate(browserId, session.page.failedUrl || session.url);
        else if (action === "reload") contents.reload();
        else contents.reloadIgnoringCache();
        return true;
      default: return false;
    }
  }

  /** 空文本表示结束查找并清除高亮。 */
  public find(browserId: string, text: string, options: { forward?: boolean; next?: boolean } = {}): void {
    const contents = this.sessions.get(browserId)?.view.webContents;
    if (!contents) return;
    if (text) contents.findInPage(text, { forward: options.forward !== false, findNext: !options.next });
    else contents.stopFindInPage("clearSelection");
  }

  public listDownloads(browserId: string): BrowserDownload[] {
    return this.sessions.get(browserId)?.downloads ?? [];
  }

  public preview(browserId: string, html: string): void {
    const session = this.sessions.get(browserId);
    if (session) {
      // Base64 keeps CJK pages ~3x smaller than percent-encoding under Chromium's 2 MB URL limit.
      const dataUri = `data:text/html;charset=utf-8;base64,${Buffer.from(html, "utf8").toString("base64")}`;
      session.view.webContents.loadURL(dataUri).catch(() => {});
    }
  }

  public openPreviewExternal(html: string): void {
    // Keep previews under Qone's own runtime dir so closeAll can remove them;
    // the OS temp dir would accumulate one file per preview forever.
    const directory = path.join(getRuntimeDir(), "previews");
    fs.mkdirSync(directory, { recursive: true });
    const tmpFile = path.join(directory, `preview-${crypto.randomUUID()}.html`);
    fs.writeFileSync(tmpFile, html, "utf8");
    this.previewFiles.add(tmpFile);
    shell.openPath(tmpFile).catch(() => {});
  }

  /** Returns a snapshot of the page when this call parks an on-screen view off-screen. */
  public async bounds(browserId: string, x: number, y: number, w: number, h: number): Promise<string | undefined> {
    const session = this.sessions.get(browserId);
    if (session) {
      const next = { x: Math.round(x), y: Math.round(y), width: Math.max(0, Math.round(w)), height: Math.max(0, Math.round(h)) };
      const seq = ++session.layoutSeq;
      const snapshot = isOnScreen(next) ? undefined : await this.snapshot(session);
      // 截图期间收到更新的布局调用时，本次已过时，不能再把视图移走。
      if (this.sessions.get(browserId) !== session || seq !== session.layoutSeq) return undefined;
      const mainWindow = this.getMainWindow();
      if (!mainWindow || mainWindow.isDestroyed()) return undefined;
      this.layout(mainWindow, session, next);
      this.syncAudio(session);
      this.applyZoom(session);
      void this.fitWidth(session);
      return snapshot;
    }
    return undefined;
  }

  /**
   * 原生视图压在 DOM 之上，弹窗出现时只能隐藏；隐藏前截一张图交给渲染层垫在原位，
   * 弹窗背后仍是网页画面而不是空白面板。
   */
  private async snapshot(session: BrowserSession): Promise<string | undefined> {
    const contents = session.view.webContents;
    if (contents.isDestroyed() || session.hidden || session.parked) return undefined;
    try {
      const image = await contents.capturePage();
      return image.isEmpty() ? undefined : `data:image/jpeg;base64,${image.toJPEG(85).toString("base64")}`;
    } catch {
      return undefined;
    }
  }

  /**
   * 隐藏或停在屏幕外的页面仍在播放（切换会话后保留的 AI 浏览器、后台抖音解析页），
   * 用户找不到画面却听得到声音。看不见就静音，重新显示时恢复。
   */
  private syncAudio(session: BrowserSession): void {
    const contents = session.view.webContents;
    if (contents.isDestroyed()) return;
    contents.setAudioMuted(Boolean(session.hidden || session.parked));
  }

  /**
   * 桌面站点常带固定最小宽度（如抖音），面板比它窄时右侧被截断。
   * 按页面实际需要的宽度等比缩小整页，能自适应的页面保持 100%。
   */
  private async fitWidth(session: BrowserSession): Promise<void> {
    if (session.measuring) {
      session.remeasure = true;
      return;
    }
    session.measuring = true;
    try {
      do {
        session.remeasure = false;
        const contents = session.view.webContents;
        if (contents.isDestroyed()) return;
        const overflow = await contents.executeJavaScript(MEASURE_OVERFLOW).catch(() => 0);
        if (this.sessions.get(session.id) !== session) return;
        if (typeof overflow === "number" && overflow > (session.minWidth ?? 0)) session.minWidth = overflow;
        this.applyZoom(session);
      } while (session.remeasure);
    } finally {
      session.measuring = false;
    }
  }

  private applyZoom(session: BrowserSession): void {
    const contents = session.view.webContents;
    const width = session.view.getBounds().width;
    if (contents.isDestroyed() || width <= 0) return;
    // minWidth 以 CSS 像素计，缩放后视口宽度 = 视图宽度 / 缩放倍数。
    const zoom = session.minWidth ? Math.min(1, width / session.minWidth) : 1;
    if (Math.abs(contents.getZoomFactor() - zoom) > 0.005) contents.setZoomFactor(zoom);
  }

  /**
   * 网页唤起 bytedance:// 等外部协议时，Electron 默认交给系统，Windows 会弹「需要新应用」窗口；
   * 摄像头、屏幕和定位则默认静默放行。内置浏览器拒绝前者，后者先问用户，看不见的页面直接拒绝。
   */
  private guardPageSession(session: Session): void {
    if (this.guardedSessions.has(session)) return;
    this.guardedSessions.add(session);
    // 主界面共用这个会话，保持 Electron 默认的放行。
    session.setPermissionRequestHandler((requester, permission, callback, details) => {
      const mainWindow = this.getMainWindow();
      if (requester === mainWindow?.webContents) return callback(true);
      if (!isAskedPermission(permission)) return callback(permission !== "openExternal");
      const page = this.sessionOf(requester);
      // about:srcdoc 与 blob: 没有站名，无法告诉用户是谁在请求。
      const site = URL.canParse(details.requestingUrl) ? new URL(details.requestingUrl).host : "";
      if (!page || page.parked || page.hidden || !mainWindow || !site) return callback(false);
      const key = `${permission} ${site}`;
      const answer = this.permissionAnswers.get(key) ?? askPagePermission(mainWindow, permission, site).catch(() => false);
      this.permissionAnswers.set(key, answer);
      void answer.then(callback);
    });
    session.on("will-download", (_event, item, contents) => {
      const page = this.sessionOf(contents);
      if (!page) return;
      trackDownload(item, page.downloads, this.isAgentDriven(page));
      // 新标签里打开的是下载链接：标签从未有过网页，下载结束后关掉，否则留下空白标签，重启后还会再下载一次。
      if (!contents.getURL() && !page.parked) item.once("done", () => this.getMainWindow()?.webContents.send("browser:shortcut", { browserId: page.id, shortcut: "close-tab" }));
    });
  }

  private isAgentDriven(session: BrowserSession): boolean {
    return Boolean(session.parked) || Date.now() - (session.agentAt ?? 0) < AGENT_ACTION_MS;
  }

  private sessionOf(contents: WebContents): BrowserSession | undefined {
    for (const session of this.sessions.values()) if (session.view.webContents === contents) return session;
    return undefined;
  }

  /**
   * 弹窗打开时把内置浏览器沉到主界面之下并让主界面透明：渲染层在网页区域挖出透明洞，
   * 弹窗与半透明遮罩盖在实时网页上；关闭后网页回到顶层、主界面恢复不透明。
   */
  public setUnderlay(on: boolean): void {
    if (this.underlay === on) return;
    this.underlay = on;
    const mainWindow = this.getMainWindow();
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (on) mainWindow.setHubTransparent(true);
    for (const session of this.sessions.values()) this.place(mainWindow, session);
    if (!on) mainWindow.setHubTransparent(false);
  }

  /**
   * Chromium 不给完全落在窗口外的视图布局：视口是 0×0，点击落空、截图超时；主窗口最小化时同样截不了图。
   * 看不见的页面因此放进这个始终「显示」、但位于屏幕外且全透明的窗口，保持真实尺寸。
   * 不能设 parent：从属窗口会随主窗口一起最小化。
   */
  private ensureParkingWindow(mainWindow: AppWindow): BaseWindow {
    if (this.parkingWindow && !this.parkingWindow.isDestroyed()) return this.parkingWindow;
    const parking = new BaseWindow({
      x: -32000, y: -32000, width: 1280, height: 720,
      type: process.platform === "win32" ? "toolbar" : undefined, // 不出现在 Alt+Tab
      frame: false, show: false, skipTaskbar: true, focusable: false, opacity: 0,
    });
    parking.setIgnoreMouseEvents(true);
    parking.showInactive();
    this.parkingWindow = parking;
    const placeAll = () => {
      if (mainWindow.isDestroyed()) return;
      for (const session of this.sessions.values()) this.place(mainWindow, session);
    };
    mainWindow.on("minimize", placeAll);
    mainWindow.on("restore", placeAll);
    // 从最小化直接回到最大化时不保证触发 restore。
    mainWindow.on("maximize", placeAll);
    // 留着它，主窗口关闭后应用不会退出。
    mainWindow.on("closed", () => parking.destroy());
    return parking;
  }

  private layout(mainWindow: AppWindow, session: BrowserSession, bounds: { x: number; y: number; width: number; height: number }): void {
    const parked = !isOnScreen(bounds);
    if (session.parked !== parked) {
      session.parked = parked;
      this.place(mainWindow, session);
    }
    session.view.setBounds(parked ? { ...bounds, x: 0, y: 0 } : bounds);
  }

  /**
   * 看不见的页面会被 Chromium 停掉渲染：动画不走，IntersectionObserver 不触发，懒加载内容一直不出现。
   * AI 操作期间让它照常运行，闲置后恢复休眠，避免后台动画页一直占 CPU。
   */
  private keepAwake(session: BrowserSession): void {
    if (session.awakeTimer) clearTimeout(session.awakeTimer);
    else this.wake(session);
    session.awakeTimer = setTimeout(() => {
      session.awakeTimer = undefined;
      const contents = session.view.webContents;
      if (!contents.isDestroyed()) contents.setBackgroundThrottling(true);
    }, AWAKE_MS);
  }

  /**
   * 页面自认为可见、实际没有绘制时，截图永远不返回。承载窗口被「显示桌面」等操作收起，或视图脱离窗口都会这样。
   * 让承载窗口重新显示、视图重新挂上，再改一下尺寸迫使 Chromium 绘制。
   */
  public async repaint(browserId: string): Promise<void> {
    const session = this.sessions.get(browserId);
    if (!session) return;
    const parking = this.parkingWindow;
    if (parking && !parking.isDestroyed() && (session.parked || this.getMainWindow()?.isMinimized())) {
      parking.hide();
      parking.showInactive();
      parking.contentView.removeChildView(session.view);
      parking.contentView.addChildView(session.view);
      if (!session.hidden) session.view.setVisible(true);
    }
    this.wake(session);
    const bounds = session.view.getBounds();    session.view.setBounds({ ...bounds, height: Math.max(0, bounds.height - 1) });
    await new Promise((resolve) => setTimeout(resolve, 50));
    // 等待期间用户可能拖动了面板，只还原没有被别处改过的尺寸。
    if (this.sessions.get(browserId) === session && session.view.getBounds().height === bounds.height - 1) session.view.setBounds(bounds);
  }

  private wake({ view: { webContents } }: BrowserSession): void {
    if (webContents.isDestroyed()) return;
    // 只有从 true 切到 false 才会恢复渲染，重复设 false 无效。
    webContents.setBackgroundThrottling(true);
    webContents.setBackgroundThrottling(false);
  }

  private place(mainWindow: AppWindow, session: BrowserSession): void {
    const { view, parked } = session;
    const parking = this.ensureParkingWindow(mainWindow);
    if (parked || mainWindow.isMinimized()) {
      if (parking.contentView.children.includes(view)) return;
      parking.contentView.addChildView(view);
      // 换窗口后已唤醒的页面会停帧。
      if (session.awakeTimer) this.wake(session);
      return;
    }
    const root = mainWindow.contentView;
    if (!this.underlay) {
      // 已在子视图里时 addChildView 会把它移到最顶层。
      root.addChildView(view);
      return;
    }
    root.addChildView(view, 0);
    // 文档只保证已有子视图会被移到顶层，索引被忽略时先摘下再插入。
    if (root.children.indexOf(view) !== 0) {
      root.removeChildView(view);
      root.addChildView(view, 0);
    }
  }

  public async setVisible(browserId: string, visible: boolean): Promise<string | undefined> {
    const session = this.sessions.get(browserId);
    if (!session) return undefined;
    const seq = ++session.layoutSeq;
    const snapshot = visible ? undefined : await this.snapshot(session);
    if (this.sessions.get(browserId) !== session || seq !== session.layoutSeq) return undefined;
    session.view.setVisible(visible);
    session.hidden = !visible;
    this.syncAudio(session);
    return snapshot;
  }

  public async eval(browserId: string, script: string): Promise<void> {
    const session = this.sessions.get(browserId);
    if (session) {
      await session.view.webContents.executeJavaScript(script);
    }
  }

  public async evalResult(browserId: string, script: string): Promise<string> {
    const session = this.sessions.get(browserId);
    if (!session) throw new Error("browser session not found");
    // 调用方沿用 WebView2 ExecuteScript 约定：返回值恰好 JSON 编码一次。脚本返回的 JSON 字符串
    // 若原样透传，调用方解析一次得到对象而非字符串，结果被当成无效、一直等到超时。
    // executeJavaScript waits for the page to stop loading and never times out; WebView2 answered within 10 s.
    // Not ready by then reads as null ("not yet"), which the polling callers already retry until their own deadline.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const notReady = new Promise<null>((resolve) => { timer = setTimeout(() => resolve(null), EVAL_RESULT_TIMEOUT_MS); });
    try {
      return JSON.stringify(await Promise.race([session.view.webContents.executeJavaScript(script), notReady]) ?? null);
    } finally {
      clearTimeout(timer);
    }
  }

  public close(browserId: string): void {
    const session = this.sessions.get(browserId);
    if (session) {
      for (const window of [this.getMainWindow(), this.parkingWindow]) {
        if (!window || window.isDestroyed()) continue;
        try {
          window.contentView.removeChildView(session.view);
        } catch {
          // 忽略
        }
      }
      clearTimeout(session.awakeTimer);
      this.sessions.delete(browserId);
      const mainWindow = this.getMainWindow();
      if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send("browser:state", { browserId, closed: true });
      this.dockCdp?.close(session.view.webContents);
      // removeChildView only detaches the view; its renderer process and
      // webContents survive until destroyed, leaking one per dock open/close.
      // No beforeunload: a page must not be able to veto the teardown.
      if (!session.view.webContents.isDestroyed()) session.view.webContents.close({ waitForBeforeUnload: false });
    }
  }

  /** 读取并清除「页面要求通行密钥登录」标记。 */
  public takePasskeyRequest(browserId: string): boolean {
    const session = this.sessions.get(browserId);
    const requested = Boolean(session?.passkeyRequested);
    if (session) session.passkeyRequested = false;
    return requested;
  }

  public async getCdpEndpoint(browserId: string): Promise<string> {
    if (!this.cdpPort && !this.dockCdp) throw new Error("Browser remote debugging is disabled in administrator mode");
    const session = this.sessions.get(browserId);
    if (!session) throw new Error("browser session not found");
    this.keepAwake(session);
    session.agentAt = Date.now();
    if (this.dockCdp) return this.dockCdp.endpoint(session.view.webContents);
    if (!this.cdpPort) throw new Error("Browser remote debugging port is unavailable");

    // 按页面自身的 ID 连接：按网址查找时，两个标签开同一网址会连到别的会话的页面，也可能连到页面里的 iframe。
    return `ws://127.0.0.1:${await this.cdpPort()}/devtools/page/${session.view.webContents.getOrCreateDevToolsTargetId()}`;
  }

  public closeAll(): void {
    for (const id of this.sessions.keys()) {
      this.close(id);
    }
    for (const file of this.previewFiles) {
      try { fs.rmSync(file, { force: true }); } catch { /* already gone */ }
    }
    this.previewFiles.clear();
    if (this.parkingWindow && !this.parkingWindow.isDestroyed()) this.parkingWindow.destroy();
    this.dockCdp?.stop();
  }
}
