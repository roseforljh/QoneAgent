import { useSyncExternalStore } from "react";
import type { BackgroundShellJobInfo, GoalInfo } from "@qone/protocol";
import { invoke, isDesktop } from "./desktop-bridge";
import { translateCurrent as t } from "../localization";

/** Windows / 系统桌面通知触发策略：仅窗口在后台时通知、始终通知、或关闭。 */
export type TaskNotificationMode = "background" | "always" | "off";

const PREF_STORAGE_KEY = "qone-task-notifications";
const GOAL_DEDUP_WINDOW_MS = 3_000;

let mode: TaskNotificationMode = readStoredMode();
const listeners = new Set<() => void>();
const recentGoalCompletedAt = new Map<string, number>();
const previousGoalStatuses = new Map<string, GoalInfo["status"]>();
const previousJobStatuses = new Map<string, BackgroundShellJobInfo["status"]>();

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

/** 主会话任务结束（完成/失败）时触发 Windows 系统通知，自动规避刚弹出的目标完成重复提示。 */
export function notifyAgentTaskFinished(options: {
  sessionId?: string;
  sessionTitle?: string;
  status: "completed" | "failed";
  summary?: string;
  error?: string;
}): void {
  if (mode === "off") return;
  if (options.status === "completed" && options.sessionId) {
    const goalAt = recentGoalCompletedAt.get(options.sessionId);
    if (goalAt && Date.now() - goalAt < GOAL_DEDUP_WINDOW_MS) {
      recentGoalCompletedAt.delete(options.sessionId);
      return;
    }
  }
  const sessionTitle = options.sessionTitle?.trim() || t("sidebar.newChat");
  const title = options.status === "failed"
    ? t("notifications.taskFailedTitle", { title: sessionTitle })
    : t("notifications.taskCompletedTitle", { title: sessionTitle });
  const body = options.status === "failed"
    ? cleanSnippet(options.error) || t("notifications.taskFailedBody")
    : cleanSnippet(options.summary) || t("notifications.taskCompletedBody");
  void dispatchSystemNotification({ title, body, sessionId: options.sessionId });
}

/** 目标状态变为已完成或已阻塞时触发 Windows 系统通知（仅在状态跃迁时触发一次）。 */
export function notifyGoalStatusTransition(goal: GoalInfo, sessionTitle?: string): void {
  const prev = previousGoalStatuses.get(goal.id);
  previousGoalStatuses.set(goal.id, goal.status);
  if (prev === goal.status || mode === "off") return;
  const label = sessionTitle?.trim() || t("sidebar.newChat");
  if (goal.status === "complete") {
    recentGoalCompletedAt.set(goal.sessionId, Date.now());
    void dispatchSystemNotification({
      title: t("notifications.goalCompletedTitleWithName", { title: label }),
      body: cleanSnippet(goal.stopReason) || t("notifications.goalCompletedBody"),
      sessionId: goal.sessionId,
    });
  } else if (goal.status === "blocked") {
    void dispatchSystemNotification({
      title: t("notifications.goalBlockedTitleWithName", { title: label }),
      body: cleanSnippet(goal.stopReason) || t("notifications.goalBlockedBody"),
      sessionId: goal.sessionId,
    });
  }
}

/** 记录历史快照中的目标状态，避免切会话加载旧目标时误弹通知。 */
export function seedGoalStatus(goal: GoalInfo | undefined): void {
  if (goal) previousGoalStatuses.set(goal.id, goal.status);
}

/** 记录批量加载的后台命令状态，避免加载历史任务时误弹通知。 */
export function seedBackgroundJobs(jobs: readonly BackgroundShellJobInfo[]): void {
  for (const job of jobs) previousJobStatuses.set(job.id, job.status);
}

/** 后台命令从运行态转为终态（完成/失败）时触发 Windows 系统通知。 */
export function notifyBackgroundJobUpdate(job: BackgroundShellJobInfo, sessionTitle?: string): void {
  const prev = previousJobStatuses.get(job.id);
  previousJobStatuses.set(job.id, job.status);
  if (mode === "off" || prev !== "running" || job.status === "running" || job.status === "stopped") return;
  const failed = typeof job.exitCode === "number" && job.exitCode !== 0;
  const task = cleanSnippet(job.command, 48) || t("notifications.jobTitleFallback");
  const session = sessionTitle?.trim() || task;
  void dispatchSystemNotification({
    title: failed
      ? t("notifications.jobFailedTitle", { title: session })
      : t("notifications.jobCompletedTitle", { title: session }),
    body: failed
      ? t("notifications.jobFailedBody", { task })
      : t("notifications.jobCompletedBody", { task }),
    sessionId: job.sessionId,
  });
}

/** 仅用于单元测试重置状态与替换原生派发器。 */
export function _resetTaskNotificationsForTest(
  nextMode: TaskNotificationMode = "background",
  customInvoker?: NativeNotifyInvoker,
): void {
  recentGoalCompletedAt.clear();
  previousGoalStatuses.clear();
  previousJobStatuses.clear();
  mode = nextMode;
  nativeInvoker = customInvoker ?? (async (args) => {
    if (!isDesktop()) return false;
    return Boolean(await invoke<boolean>("show_desktop_notification", args));
  });
  notify();
}
