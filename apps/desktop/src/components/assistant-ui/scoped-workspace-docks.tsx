import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { useStore } from "../../store";
import { sessionById } from "../../lib/store-indexes";
import { dockScopeKey, useDockState } from "../../lib/dock-state";

// Terminal, diff, shiki and file readers stay out of the startup bundle.
const WorkspaceDock = lazy(async () => ({ default: (await import("./workspace-dock")).WorkspaceDock }));

type DockOwner = { key: string; sessionId?: string; workspaceId?: string; hasTabs: boolean };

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
    setRetained((owners) => owners.filter((owner) => owner.key === current.key || (
      owner.hasTabs && !!owner.sessionId && sessionById(sessions, owner.sessionId)
    )));
  }, [sessions, sessionsLoaded, current.key]);

  const handleTabsChange = useCallback((scopeKey: string, hasTabs: boolean, sessionId?: string, workspaceId?: string) => {
    // 草稿仅在选中时挂载，首条消息创建的会话会直接接管同一个实例。
    if (!sessionId) return;
    setRetained((owners) => {
      const existing = owners.find((item) => item.key === scopeKey);
      if (!existing) return hasTabs ? [...owners, { key: scopeKey, sessionId, workspaceId, hasTabs }] : owners;
      if (existing.hasTabs === hasTabs) return owners;
      return owners.map((item) => item.key === scopeKey ? { ...item, hasTabs } : item);
    });
  }, []);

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
