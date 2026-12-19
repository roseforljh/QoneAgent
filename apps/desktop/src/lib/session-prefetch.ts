import { useEffect, useState } from "react";
import type { RuntimeCommand } from "@qone/protocol";

const PREFETCH_DEBOUNCE_MS = 40;
const PREFETCH_COOLDOWN_MS = 3_000;
const MAX_PREFETCH_HISTORY = 32;

type PrefetchStateSnapshot = {
  connected: boolean;
  currentSessionId?: string;
  backgroundSessions: Record<string, unknown>;
  runtimeCapabilities: string[];
};

let deferredHandshakeTimer: ReturnType<typeof setTimeout> | undefined;
let prefetchTimer: ReturnType<typeof setTimeout> | undefined;
let scheduledPrefetchSessionId: string | undefined;
let prefetchExecutor: ((sessionId: string) => void) | undefined;
const recentPrefetchTimestamps = new Map<string, number>();

export function cancelDeferredHandshakeCommands(): void {
  if (deferredHandshakeTimer !== undefined) {
    clearTimeout(deferredHandshakeTimer);
    deferredHandshakeTimer = undefined;
  }
}

/**
 * 将非首屏关键的握手查询推迟到下一个宏任务，避免与首屏的 session.list/workspace.list/model.list 争抢运行时主线程与 IPC 通道。
 */
export function scheduleDeferredHandshakeCommands(params: {
  send: (command: RuntimeCommand) => unknown;
  rid: () => string;
  capabilities?: string[];
  browserAutoReconnect: boolean;
  getReplayArgs: () => { sessionId?: string; afterSequence: number };
}): void {
  cancelDeferredHandshakeCommands();
  deferredHandshakeTimer = setTimeout(() => {
    deferredHandshakeTimer = undefined;
    const { send, rid, capabilities, browserAutoReconnect, getReplayArgs } = params;
    send({ type: "mcp.list", requestId: rid() });
    send({ type: "subagent.list", requestId: rid() });
    if (capabilities?.includes("reach.channels")) send({ type: "reach.channels", requestId: rid() });
    if (capabilities?.includes("browser.connect")) {
      send({ type: "browser.status", requestId: rid() });
      if (browserAutoReconnect) void send({ type: "browser.connect", requestId: rid() });
    }
    send({ type: "permission.list", requestId: rid() });
    send({ type: "global-prompt.get", requestId: rid() });
    send({ type: "servers.list", requestId: rid() });
    send({ type: "team.state.get", requestId: rid() });
    const replay = getReplayArgs();
    // Cold starts restore from the session snapshot. Only reconnects can have a live-event gap.
    if (replay.afterSequence >= 0) send({ type: "events.replay", requestId: rid(), ...replay });
  }, 0);
}

export function registerSessionPrefetcher(executor: (sessionId: string) => void): void {
  prefetchExecutor = executor;
}

export function clearSessionPrefetchState(): void {
  cancelSessionPrefetch();
  recentPrefetchTimestamps.clear();
}

export function cancelSessionPrefetch(sessionId?: string): void {
  if (sessionId && scheduledPrefetchSessionId !== sessionId) return;
  if (prefetchTimer !== undefined) {
    clearTimeout(prefetchTimer);
    prefetchTimer = undefined;
  }
  scheduledPrefetchSessionId = undefined;
}

/**
 * 在侧边栏悬停或键盘聚焦会话项时预取单个会话快照，写入受 LRU 限制的 backgroundSessions，使点击切换零骨架屏瞬开。
 */
export function prefetchSessionSnapshot(sessionId: string, getState: () => PrefetchStateSnapshot): void {
  if (!prefetchExecutor) return;
  const state = getState();
  if (!state.connected) return;
  if (!state.runtimeCapabilities.includes("session.snapshot")) return;
  if (state.currentSessionId === sessionId) return;
  if (state.backgroundSessions[sessionId]) return;
  const now = Date.now();
  const lastAt = recentPrefetchTimestamps.get(sessionId);
  if (lastAt !== undefined && now - lastAt < PREFETCH_COOLDOWN_MS) return;

  cancelSessionPrefetch();
  scheduledPrefetchSessionId = sessionId;
  prefetchTimer = setTimeout(() => {
    prefetchTimer = undefined;
    scheduledPrefetchSessionId = undefined;
    const latest = getState();
    if (!latest.connected || latest.currentSessionId === sessionId || latest.backgroundSessions[sessionId]) return;
    if (!latest.runtimeCapabilities.includes("session.snapshot")) return;
    if (recentPrefetchTimestamps.size >= MAX_PREFETCH_HISTORY) {
      const oldestKey = recentPrefetchTimestamps.keys().next().value;
      if (oldestKey !== undefined) recentPrefetchTimestamps.delete(oldestKey);
    }
    recentPrefetchTimestamps.set(sessionId, Date.now());
    prefetchExecutor?.(sessionId);
  }, PREFETCH_DEBOUNCE_MS);
}

/**
 * 延迟展示加载骨架屏：本地快速切换（<90ms）直接过渡不闪烁，仅在真正慢加载时显示骨架屏。
 */
export function useDelayedFlag(active: boolean, delayMs = 90): boolean {
  const [visible, setVisible] = useState(false);
  useEffect(() => {
    if (!active) {
      setVisible(false);
      return;
    }
    const timer = setTimeout(() => setVisible(true), delayMs);
    return () => clearTimeout(timer);
  }, [active, delayMs]);
  return active && visible;
}
