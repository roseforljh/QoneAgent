import { useSyncExternalStore } from "react";
import { sessionMembership } from "./store-indexes";

type SessionKey = string | undefined;

const GOAL_DIRECTIVE_PREFIX = /^:qone-tool\[[^\]\n]*\]\{name=qone-goal\}\s*/iu;

const modes = new Map<SessionKey, boolean>();
const listeners = new Map<SessionKey, Set<() => void>>();

function notify(sessionId: SessionKey) {
  for (const listener of [...(listeners.get(sessionId) ?? [])]) listener();
}

/** 读取指定会话草稿是否开启了底部目标模式。 */
export function getComposerGoalMode(sessionId: SessionKey): boolean {
  return modes.get(sessionId) === true;
}

/** 设置指定会话草稿的目标模式开关。 */
export function setComposerGoalMode(sessionId: SessionKey, enabled: boolean) {
  const prev = getComposerGoalMode(sessionId);
  if (prev === enabled) return;
  if (enabled) modes.set(sessionId, true);
  else modes.delete(sessionId);
  notify(sessionId);
}

/** 切换指定会话草稿的目标模式开关，返回切换后的状态。 */
export function toggleComposerGoalMode(sessionId: SessionKey): boolean {
  const next = !getComposerGoalMode(sessionId);
  setComposerGoalMode(sessionId, next);
  return next;
}

/** 清空指定会话草稿的目标模式。 */
export function clearComposerGoalMode(sessionId: SessionKey) {
  setComposerGoalMode(sessionId, false);
}

/** 读取并消费一次目标模式状态（发送或入队后自动复位）。 */
export function consumeComposerGoalMode(sessionId: SessionKey): boolean {
  if (!getComposerGoalMode(sessionId)) return false;
  clearComposerGoalMode(sessionId);
  return true;
}

/** 订阅指定会话草稿的目标模式状态。 */
export function useComposerGoalMode(sessionId: SessionKey): boolean {
  return useSyncExternalStore(
    (callback) => {
      let set = listeners.get(sessionId);
      if (!set) listeners.set(sessionId, set = new Set());
      set.add(callback);
      return () => {
        set.delete(callback);
        if (set.size === 0) listeners.delete(sessionId);
      };
    },
    () => getComposerGoalMode(sessionId),
    () => getComposerGoalMode(sessionId),
  );
}

/** 清理已删除会话残留的目标模式条目。 */
export function pruneComposerGoalModes(sessionIds: readonly string[] | ((id: string) => boolean)) {
  const isLive = sessionMembership(sessionIds);
  for (const id of [...modes.keys()]) {
    if (id !== undefined && !isLive(id)) {
      modes.delete(id);
      notify(id);
    }
  }
}

/** 剥离文本开头遗留的目标指令芯片，还原为纯净正文与目标布尔标记。 */
export function stripLeadingGoalDirective(text: string): { text: string; goal: boolean } {
  if (!GOAL_DIRECTIVE_PREFIX.test(text)) return { text, goal: false };
  return { text: text.replace(GOAL_DIRECTIVE_PREFIX, ""), goal: true };
}
