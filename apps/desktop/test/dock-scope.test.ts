import { expect, test } from "bun:test";
import { createDockStateStore, dockScopeKey } from "../src/lib/dock-state";
import { createJSONStorage } from "zustand/middleware";

test("同项目的会话和新草稿拥有不同右侧栏作用域", () => {
  const first = dockScopeKey("session-a", "workspace-1");
  const second = dockScopeKey("session-b", "workspace-1");
  const draft = dockScopeKey(undefined, "workspace-1", "draft-a");
  const nextDraft = dockScopeKey(undefined, "workspace-1", "draft-b");
  expect(new Set([first, second, draft, nextDraft]).size).toBe(4);
  expect(dockScopeKey("session-a", "workspace-2")).toBe(first);
});

test.each(["session", "servers"] as const)("右侧栏每个会话的 %s 标签页和展开状态会持久化", async view => {
  const saved = new Map<string, string>();
  const storage = createJSONStorage(() => ({
    getItem: (key: string) => saved.get(key) ?? null,
    setItem: (key: string, value: string) => { saved.set(key, value); },
    removeItem: (key: string) => { saved.delete(key); },
  }));
  const key = dockScopeKey("session-a", "workspace-1");
  const first = createDockStateStore(storage);
  first.getState().update(key, { sessionId: "session-a", workspaceId: "workspace-1" }, (scope) => ({
    ...scope,
    openTabs: [{ id: "tab-a", view }],
    activeTabId: "tab-a",
    collapsed: false,
    width: 560,
  }));
  const other = dockScopeKey("session-b", "workspace-1");
  first.getState().update(other, { sessionId: "session-b", workspaceId: "workspace-1" }, scope => ({ ...scope, width: 720 }));

  const restored = createDockStateStore(storage);
  await restored.persist.rehydrate();
  expect(restored.getState().scopes[key]).toMatchObject({ collapsed: false, activeTabId: "tab-a", openTabs: [{ id: "tab-a", view }] });
  expect(restored.getState().scopes[key]?.width).toBe(560);
  expect(restored.getState().scopes[other]?.width).toBe(720);
  expect(restored.getState().scopes[other]?.openTabs).toEqual([]);
});
