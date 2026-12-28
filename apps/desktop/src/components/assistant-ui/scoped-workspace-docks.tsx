import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useStore } from "../../store";
import { sessionById } from "../../lib/store-indexes";
import { dockScopeKey, useDockState } from "../../lib/dock-state";

// Terminal, diff, shiki and file readers stay out of the startup bundle.
const WorkspaceDock = lazy(async () => ({ default: (await import("./workspace-dock")).WorkspaceDock }));

export const MAX_RETAINED_IDLE_DOCKS = 2;

export type DockOwner = { key: string; sessionId?: string; workspaceId?: string; hasTabs: boolean; keepAlive?: boolean };

/** 限制后台静态 Dock 挂载数：当前会话及含终端/浏览器/侧聊的 Dock 始终保留，其余按 LRU 仅保留最近 2 个。 */
export function pruneRetainedDocks(
  owners: readonly DockOwner[],
  currentKey: string,
  hasSession: (id: string) => boolean,
  maxIdle = MAX_RETAINED_IDLE_DOCKS,
): DockOwner[] {
  const valid = owners.filter((owner) => owner.key === currentKey || (
    owner.hasTabs && Boolean(owner.sessionId) && hasSession(owner.sessionId!)
  ));
  let idleCount = 0;
  for (let i = 0; i < valid.length; i++) {
    const owner = valid[i]!;
    if (owner.key !== currentKey && !owner.keepAlive) idleCount++;
  }
  if (idleCount <= maxIdle) return valid;
  let toDrop = idleCount - maxIdle;
  return valid.filter((owner) => {
    if (toDrop > 0 && owner.key !== currentKey && !owner.keepAlive) {
      toDrop--;
      return false;
    }
    return true;
  });
}

export function ScopedWorkspaceDocks({ onViewChange }: { onViewChange: (view: string | undefined) => void }) {
  const sessionId = useStore((state) => state.currentSessionId);
  const workspaceId = useStore((state) => state.currentWorkspaceId);
  const draftDockId = useStore((state) => state.draftDockId);
  const sessions = useStore((state) => state.sessions);
  const sessionsLoaded = useStore((state) => state.sessionsLoaded);
  const current: DockOwner = { key: dockScopeKey(sessionId, workspaceId, draftDockId), sessionId, workspaceId, hasTabs: false };
  const [retained, setRetained] = useState<DockOwner[]>([]);

  useEffect(() => {
    if (!sessionsLoaded) return;
    setRetained((owners) => {
      const idx = owners.findIndex((owner) => owner.key === current.key);
      const ordered = idx >= 0 && idx < owners.length - 1
        ? [...owners.slice(0, idx), ...owners.slice(idx + 1), owners[idx]!]
        : owners;
      return pruneRetainedDocks(ordered, current.key, (id) => Boolean(sessionById(sessions, id)));
    });
  }, [sessions, sessionsLoaded, current.key]);

  const handleTabsChange = useCallback((scopeKey: string, hasTabs: boolean, ownerSessionId?: string, ownerWorkspaceId?: string, keepAlive?: boolean) => {
    // 草稿仅在选中时挂载，首条消息创建的会话会直接接管同一个实例。
    if (!ownerSessionId) return;
    setRetained((owners) => {
      const existing = owners.find((item) => item.key === scopeKey);
      if (!existing) {
        if (!hasTabs) return owners;
        const next = [...owners, { key: scopeKey, sessionId: ownerSessionId, workspaceId: ownerWorkspaceId, hasTabs, keepAlive }];
        return pruneRetainedDocks(next, current.key, (id) => Boolean(sessionById(useStore.getState().sessions, id)));
      }
      if (existing.hasTabs === hasTabs && existing.keepAlive === keepAlive) return owners;
      const updated = owners.map((item) => item.key === scopeKey ? { ...item, hasTabs, keepAlive } : item);
      return pruneRetainedDocks(updated, current.key, (id) => Boolean(sessionById(useStore.getState().sessions, id)));
    });
  }, [current.key]);

  // Render the selected owner immediately, before its tabs are reported.
  const owners = retained.some((owner) => owner.key === current.key) ? retained : [...retained, current];
  return <Suspense fallback={null}>{owners.map((owner) => {
    const active = owner.key === current.key;
    const ownerWorkspaceId = owner.sessionId
      ? sessionById(sessions, owner.sessionId)?.workspaceId ?? owner.workspaceId
      : owner.workspaceId;
    return <WorkspaceDock
      key={useDockState.getState().scopes[owner.key]?.mountKey ?? owner.key}
      scopeKey={owner.key}
      scopeActive={active}
      sessionId={owner.sessionId}
      workspaceId={ownerWorkspaceId}
      onViewChange={active ? onViewChange : undefined}
      onTabsChange={handleTabsChange}
    />;
  })}</Suspense>;
}
