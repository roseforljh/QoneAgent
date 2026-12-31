import { app, dialog, type DownloadItem, type WebContents } from "electron";
import fs from "node:fs";
import path from "node:path";
import type { BrowserDownload } from "@qone/protocol";
import type { AppWindow } from "./app-window";
import { nativeCopy } from "./native-menus";

/** What the dock shows around a page; sent to the renderer as `browser:state`. */
export interface BrowserPageState {
  title: string;
  favicon?: string;
  loading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  /** Why the page is blank: Chromium's network error name, or "crashed". */
  error?: string;
  /** The address that failed, which the page itself never reached. */
  failedUrl?: string;
  find?: { active: number; total: number };
}


export const emptyPageState = (): BrowserPageState => ({ title: "", loading: false, canGoBack: false, canGoForward: false });

const ERR_ABORTED = -3;

export function watchPage(contents: WebContents, publish: (patch: Partial<BrowserPageState>) => void): void {
  const history = () => ({ canGoBack: contents.navigationHistory.canGoBack(), canGoForward: contents.navigationHistory.canGoForward() });
  contents.on("did-start-navigation", ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) publish({ loading: true, error: undefined, failedUrl: undefined, find: undefined });
  });
  contents.on("did-stop-loading", () => publish({ loading: false, ...history() }));
  contents.on("did-navigate", () => publish({ title: contents.getTitle(), favicon: undefined, ...history() }));
  contents.on("did-navigate-in-page", (_event, _url, isMainFrame) => { if (isMainFrame) publish(history()); });
  contents.on("page-title-updated", (_event, title) => publish({ title }));
  contents.on("page-favicon-updated", (_event, icons) => publish({ favicon: icons.find((icon) => /^(https?:|data:image\/)/i.test(icon)) }));
  contents.on("did-fail-load", (_event, code, description, failedUrl, isMainFrame) => {
    // Aborted loads are replaced navigations and downloads, not failures.
    if (isMainFrame && code !== ERR_ABORTED) publish({ loading: false, error: description || `ERR ${code}`, failedUrl });
  });
  contents.on("render-process-gone", (_event, { reason }) => {
    if (reason !== "clean-exit") publish({ loading: false, error: "crashed" });
  });
  contents.on("found-in-page", (_event, { activeMatchOrdinal, matches }) => publish({ find: { active: activeMatchOrdinal, total: matches } }));
}

type PageDialog = { frame: { executeJavaScript(code: string): Promise<unknown> } };
type DialogListener = (info: PageDialog, answer: (accept: boolean, text: string) => void) => unknown;
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * The agent's command answers alert/confirm/prompt over CDP, but Electron also opens a system message box for each and
 * leaves it on the user's desktop. While the agent drives the page, wait for its answer first; only a dialog that still
 * blocks the page is shown, or dismissed when the page is out of sight.
 * Electron has no public hook for this, so its own listener is wrapped; without that listener nothing changes.
 */
export function quietAgentDialogs(contents: Pick<WebContents, "listeners" | "removeAllListeners">, agentDriven: () => boolean, hidden: () => boolean): void {
  const event = "-run-dialog";
  const show = contents.listeners?.(event)[0] as DialogListener | undefined;
  if (!show) return;
  contents.removeAllListeners(event);
  (contents as unknown as { on(name: string, listener: DialogListener): void }).on(event, async (info, answer) => {
    if (agentDriven()) {
      await delay(300);
      // A page blocked by an open dialog cannot run scripts; one that navigated away has none to answer.
      const answered = await Promise.race([info.frame.executeJavaScript("true").then(() => true, () => true), delay(500).then(() => false)]);
      if (answered) return;
      if (hidden()) return answer(false, "");
    }
    show.call(contents, info, answer);
  });
}

function freeDownloadPath(directory: string, file: string, taken: ReadonlySet<string>): string {
  const { name, ext } = path.parse(file);
  for (let index = 0; ; index++) {
    const candidate = path.join(directory, index ? `${name} (${index})${ext}` : file);
    if (!taken.has(candidate) && !fs.existsSync(candidate)) return candidate;
  }
}

/** The agent cannot answer a save dialog, so its downloads go straight to the Downloads folder. The user still gets the dialog. */
export function trackDownload(item: DownloadItem, downloads: BrowserDownload[], agentDriven: boolean): void {
  if (agentDriven) {
    const name = path.basename(item.getFilename()) || "download";
    item.setSavePath(freeDownloadPath(app.getPath("downloads"), name, new Set(downloads.map((entry) => entry.path))));
  }
  const entry: BrowserDownload = { file: path.basename(item.getSavePath() || item.getFilename()), path: item.getSavePath(), state: "progressing", bytes: 0, startedAt: Date.now() };
  downloads.push(entry);
  if (downloads.length > 50) downloads.shift();
  item.on("updated", () => { entry.bytes = item.getReceivedBytes(); });
  item.once("done", (_event, state) => {
    const saved = item.getSavePath();
    Object.assign(entry, { file: path.basename(saved || entry.file), path: saved, bytes: item.getReceivedBytes(), state: state === "completed" ? "completed" : "failed" });
  });
}

const permissionMessage = { media: "permissionMedia", geolocation: "permissionLocation", "geolocation-approximate": "permissionLocation", "display-capture": "permissionScreen" } as const;
export type AskedPermission = keyof typeof permissionMessage;
export const isAskedPermission = (permission: string): permission is AskedPermission => Object.hasOwn(permissionMessage, permission);

/** Electron grants every request silently; a web page must not reach the camera, screen or location that way. */
export async function askPagePermission(window: AppWindow, permission: AskedPermission, site: string): Promise<boolean> {
  const { response } = await dialog.showMessageBox(window, {
    type: "question", noLink: true, defaultId: 1, cancelId: 1,
    buttons: [nativeCopy.permissionAllow, nativeCopy.permissionBlock],
    message: nativeCopy[permissionMessage[permission]].replace("{site}", site),
  });
  return response === 0;
}
