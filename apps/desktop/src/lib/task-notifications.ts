import { useSyncExternalStore } from "react";
import type { GoalInfo, TaskNotice } from "@qone/protocol";
import { invoke, isDesktop } from "./desktop-bridge";
import { translateCurrent as t } from "../localization";

/** Windows / 系统桌面通知触发策略：仅窗口在后台时通知、始终通知、或关闭。 */
export type TaskNotificationMode = "background" | "always" | "off";

const PREF_STORAGE_KEY = "qone-task-notifications";

let mode: TaskNotificationMode = readStoredMode();
const listeners = new Set<() => void>();
/** 目标在回合进行中达成或受阻时先留着，等整件事收尾再弹，与任务完成合并为一条。 */
const heldGoalNotices = new Map<string, { title: string; body: string }>();
const previousGoalStatuses = new Map<string, GoalInfo["status"]>();

type NativeNotifyInvoker = (args: {
  title: string;
  body: string;
  onlyWhenUnfocused: boolean;
  sessionId?: string;
}) => Promise<boolean>;

let nativeInvoker: NativeNotifyInvoker = async (args) => {
  if (!isDesktop()) return false;
  return Boolean(await invoke<boolean>("show_desktop_notification", args));
};

function readStoredMode(): TaskNotificationMode {
  try {
    const raw = window.localStorage.getItem(PREF_STORAGE_KEY);
    if (raw === "off" || raw === "false") return "off";
    if (raw === "always") return "always";
    if (raw === "background" || raw === "true") return "background";
  } catch { /* 忽略受限或测试环境 */ }
  return "background";
}

function notify() {
  for (const listener of listeners) listener();
}

export function getTaskNotificationMode(): TaskNotificationMode {
  return mode;
}

export function setTaskNotificationMode(next: TaskNotificationMode): void {
  if (mode === next) return;
  mode = next;
  try {
    window.localStorage.setItem(PREF_STORAGE_KEY, next);
  } catch { /* ignore */ }
  notify();
}

export function subscribeTaskNotificationMode(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useTaskNotificationMode(): TaskNotificationMode {
  return useSyncExternalStore(subscribeTaskNotificationMode, getTaskNotificationMode, getTaskNotificationMode);
}

function cleanSnippet(text: string | undefined, maxLen = 90): string {
  const line = (text ?? "")
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!line) return "";
  return line.length > maxLen ? `${line.slice(0, maxLen - 1)}…` : line;
}

/** 经 Electron 主进程发送 Windows / 系统右下角桌面通知。 */
export async function dispatchSystemNotification(options: {
  title: string;
  body: string;
  sessionId?: string;
  force?: boolean;
}): Promise<boolean> {
  if (!options.force && mode === "off") return false;
  const onlyWhenUnfocused = options.force ? false : mode === "background";
  try {
    return await nativeInvoker({
      title: options.title,
      body: options.body,
      onlyWhenUnfocused,
      ...(options.sessionId ? { sessionId: options.sessionId } : {}),
    });
  } catch {
    return false;
  }
}

/** 发送一条测试系统通知，用于设置页立即验证 Windows 通知中心是否正常弹出。 */
export function sendTestDesktopNotification(): Promise<boolean> {
  return dispatchSystemNotification({
    title: "QoneAgent",
    body: t("notifications.testBody"),
    force: true,
  });
}

/** 用户交代的事真正收尾（完成、失败，或只剩不会自行结束的后台命令）时触发 Windows 系统通知。 */
export function notifyAgentTaskFinished(options: {
  sessionId?: string;
  sessionTitle?: string;
  status: TaskNotice;
  summary?: string;
  error?: string;
}): void {
  const goal = options.sessionId ? heldGoalNotices.get(options.sessionId) : undefined;
  if (options.sessionId) heldGoalNotices.delete(options.sessionId);
  if (mode === "off") return;
  if (goal && options.status !== "failed") {
    void dispatchSystemNotification({ ...goal, sessionId: options.sessionId });
    return;
  }
  const sessionTitle = options.sessionTitle?.trim() || t("sidebar.newChat");
  const title = options.status === "failed"
    ? t("notifications.taskFailedTitle", { title: sessionTitle })
    : t(options.status === "running" ? "notifications.taskRunningTitle" : "notifications.taskCompletedTitle", { title: sessionTitle });
  const body = options.status === "failed"
    ? cleanSnippet(options.error) || t("notifications.taskFailedBody")
    : cleanSnippet(options.summary) || t("notifications.taskCompletedBody");
  void dispatchSystemNotification({ title, body, sessionId: options.sessionId });
}

/** 目标状态变为已完成或已阻塞时通知（仅在状态跃迁时一次）；回合还在进行则等它收尾。 */
export function notifyGoalStatusTransition(goal: GoalInfo, sessionTitle?: string, running = false): void {
  const prev = previousGoalStatuses.get(goal.id);
  previousGoalStatuses.set(goal.id, goal.status);
  if (prev === goal.status) return;
  heldGoalNotices.delete(goal.sessionId);
  if (goal.status !== "complete" && goal.status !== "blocked") return;
  const label = sessionTitle?.trim() || t("sidebar.newChat");
  const complete = goal.status === "complete";
  const notice = {
    title: t(complete ? "notifications.goalCompletedTitleWithName" : "notifications.goalBlockedTitleWithName", { title: label }),
    body: cleanSnippet(goal.stopReason) || t(complete ? "notifications.goalCompletedBody" : "notifications.goalBlockedBody"),
  };
  if (running) heldGoalNotices.set(goal.sessionId, notice);
  else void dispatchSystemNotification({ ...notice, sessionId: goal.sessionId });
}

/** 用户停下了这一轮，留着的目标通知不再需要。 */
export function dropHeldGoalNotice(sessionId: string): void {
  heldGoalNotices.delete(sessionId);
}

/** 记录历史快照中的目标状态，避免切会话加载旧目标时误弹通知。 */
export function seedGoalStatus(goal: GoalInfo | undefined): void {
  if (goal) previousGoalStatuses.set(goal.id, goal.status);
}

/** 仅用于单元测试重置状态与替换原生派发器。 */
export function _resetTaskNotificationsForTest(
  nextMode: TaskNotificationMode = "background",
  customInvoker?: NativeNotifyInvoker,
): void {
  heldGoalNotices.clear();
  previousGoalStatuses.clear();
  mode = nextMode;
  nativeInvoker = customInvoker ?? (async (args) => {
    if (!isDesktop()) return false;
    return Boolean(await invoke<boolean>("show_desktop_notification", args));
  });
  notify();
}
