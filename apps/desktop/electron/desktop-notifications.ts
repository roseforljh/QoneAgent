import { execFile } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { Notification, type Tray } from "electron";
import type { AppWindow } from "./app-window";

export interface DesktopNotificationPayload {
  title: string;
  body: string;
  sessionId?: string;
  onlyWhenUnfocused?: boolean;
}

const APP_USER_MODEL_ID = "com.qone.agent";

function resolveIconPath(): string | undefined {
  const candidates = [
    path.join(__dirname, "../resources/icon.png"),
    path.join(__dirname, "../resources/icon.ico"),
  ];
  return candidates.find((candidate) => fs.existsSync(candidate));
}

function runRegAdd(args: string[]): Promise<void> {
  return new Promise((resolve) => {
    execFile("reg.exe", args, { windowsHide: true, timeout: 3_000 }, () => resolve());
  });
}

/**
 * Windows 10/11 原生 Toast 要求 AppUserModelId 已注册；
 * 打包安装版由安装程序写入开始菜单快捷方式，开发态或绿色目录通过 HKCU 当前用户键补齐注册（无需管理员权限），
 * 防止 Windows 静默丢弃 Notification。
 */
export async function ensureWindowsNotificationIdentity(): Promise<void> {
  if (process.platform !== "win32") return;
  const regKey = `HKCU\\Software\\Classes\\AppUserModelId\\${APP_USER_MODEL_ID}`;
  const iconPath = resolveIconPath();
  await runRegAdd(["add", regKey, "/v", "DisplayName", "/t", "REG_SZ", "/d", "QoneAgent", "/f"]);
  if (iconPath) {
    await runRegAdd(["add", regKey, "/v", "IconUri", "/t", "REG_SZ", "/d", iconPath, "/f"]);
  }
}

function focusMainWindow(getMainWindow: () => AppWindow | null, sessionId?: string): void {
  const win = getMainWindow();
  if (!win || win.isDestroyed()) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
  if (sessionId) win.webContents.send("notification:clicked", { sessionId });
}

/**
 * 在操作系统右下角弹出原生桌面通知（Windows 通知中心 Toast，失败时回退系统托盘气泡）。
 * 窗口是否聚焦由主进程直接判定，避免渲染进程 document.hasFocus() 在多视图场景下失准。
 */
export function showDesktopNotification(
  payload: DesktopNotificationPayload,
  getMainWindow: () => AppWindow | null,
  getTray?: () => Tray | null,
): boolean {
  const win = getMainWindow();
  const isWindowFocused = Boolean(
    win
    && !win.isDestroyed()
    && win.isVisible()
    && !win.isMinimized()
    && win.isFocused(),
  );
  if (payload.onlyWhenUnfocused && isWindowFocused) return false;

  const title = payload.title.trim() || "QoneAgent";
  const body = payload.body.trim();
  const sessionId = payload.sessionId?.trim() || undefined;
  const iconPath = resolveIconPath();

  if (win && !win.isDestroyed() && !isWindowFocused) {
    try { win.flashFrame(true); } catch { /* 忽略不支持闪烁的平台 */ }
  }

  const fallbackBalloon = () => {
    if (process.platform !== "win32") return false;
    const tray = getTray?.();
    if (!tray || tray.isDestroyed()) return false;
    try {
      tray.once("balloon-click", () => focusMainWindow(getMainWindow, sessionId));
      tray.displayBalloon({
        title,
        content: body || title,
        iconType: "info",
        ...(iconPath ? { icon: iconPath } : {}),
      });
      return true;
    } catch {
      return false;
    }
  };

  if (!Notification.isSupported()) return fallbackBalloon();

  try {
    const note = new Notification({
      title,
      body,
      ...(iconPath ? { icon: iconPath } : {}),
    });
    note.on("click", () => focusMainWindow(getMainWindow, sessionId));
    note.on("failed", () => { fallbackBalloon(); });
    note.show();
    return true;
  } catch (error) {
    console.error("[notifications] native notification failed:", error);
    return fallbackBalloon();
  }
}
