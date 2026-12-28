import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";

test("a chat link selects once, then leaves sidebar switches and new drafts alone", async () => {
  const { window } = new JSDOM("<!doctype html><main></main>", { url: "https://qone.local/" });
  const globals = { window, document: window.document, self: window, scrollTo: () => {}, IS_REACT_ACT_ENVIRONMENT: true };
  const saved = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  for (const [key, value] of Object.entries(globals)) Object.defineProperty(globalThis, key, { value, configurable: true });
  const { createRoot } = await import("react-dom/client");
  const { createRootRoute, createRoute, createRouter, createMemoryHistory, RouterProvider, useLocation } = await import("@tanstack/react-router");
  const { RouteSessionSync } = await import("../src/App");
  const { useStore, bridgeDependencies } = await import("../src/store");
  const { useAppNavigation } = await import("../src/components/app-chrome/use-app-navigation");
  const root = createRoot(window.document.querySelector("main")!);
  const previous = useStore.getState();
  const requests: string[] = [];
  const sessions = ["a", "b", "c"].map(id => ({ id, title: id, workspaceId: "w", createdAt: 1, updatedAt: 1 }));
  const history = createMemoryHistory({ initialEntries: ["/chat/a"] });
  const parent = createRootRoute();
  function RouteHarness() {
    const navigation = useAppNavigation(useLocation().pathname);
    return <><RouteSessionSync /><button type="button" id="back" disabled={!navigation.canGoBack} onClick={navigation.goBack} /><button type="button" id="forward" disabled={!navigation.canGoForward} onClick={navigation.goForward} /></>;
  }
  const click = (id: string) => act(async () => window.document.getElementById(id)!.click());
  const routeTree = parent.addChildren([
    createRoute({ getParentRoute: () => parent, path: "/", component: RouteHarness }),
    createRoute({ getParentRoute: () => parent, path: "/schedules", component: RouteHarness }),
    createRoute({ getParentRoute: () => parent, path: "/chat/$sessionId", component: RouteHarness }),
    createRoute({ getParentRoute: () => parent, path: "/workspaces/$workspaceId", component: RouteHarness }),
  ]);
  const router = createRouter({ routeTree, history });
  try {
    useStore.setState({
      sessions: [], currentSessionId: undefined, backgroundSessions: {}, runningSessionIds: ["b", "c"],
      currentWorkspaceId: "w", workspaces: ["w", "other"].map(id => ({ id, name: id, path: id, createdAt: 1, updatedAt: 1 })),
      runtimeCapabilities: [], refreshWorkspace: () => {},
      send: async command => { if (command.type === "session.messages") requests.push(command.sessionId); return true; },
    });
    await router.load();
    await act(async () => root.render(<RouterProvider router={router} />));
    expect(history.location.pathname).toBe("/chat/a");
    expect((window.document.getElementById("back") as HTMLButtonElement).disabled).toBe(true);
    await act(async () => useStore.setState({ sessions }));
    expect(useStore.getState().currentSessionId).toBe("a");
    expect((window.document.getElementById("back") as HTMLButtonElement).disabled).toBe(true);
    for (const id of ["b", "c"]) {
      await act(async () => useStore.getState().selectSession(id));
      expect(useStore.getState().currentSessionId).toBe(id);
    }
    expect(requests).toEqual(["a", "b", "c"]);
    expect(history.location.pathname).toBe("/");
    expect(history.length).toBe(1);
    await act(async () => router.navigate({ to: "/schedules" }));
    await act(async () => router.navigate({ to: "/chat/$sessionId", params: { sessionId: "c" } }));
    expect(history.location.pathname).toBe("/");
    await click("back");
    expect(history.location.pathname).toBe("/schedules");
    await click("forward");
    expect(useStore.getState().currentSessionId).toBe("c");
    await click("back");
    await act(async () => router.navigate({ to: "/chat/$sessionId", params: { sessionId: "a" } }));
    expect(history.location.pathname).toBe("/");
    expect(useStore.getState().currentSessionId).toBe("a");
    await click("back");
    expect(history.location.pathname).toBe("/schedules");
    await click("forward");
    expect(history.location.pathname).toBe("/");
    expect(useStore.getState().currentSessionId).toBe("a");
    await act(async () => useStore.getState().newSession());
    expect(useStore.getState().currentSessionId).toBeUndefined();
    await act(async () => router.navigate({ to: "/workspaces/$workspaceId", params: { workspaceId: "other" } }));
    expect(useStore.getState().currentWorkspaceId).toBe("other");
    await act(async () => useStore.getState().selectSession("b"));
    expect(useStore.getState().currentWorkspaceId).toBe("w");
  } finally {
    await act(async () => root.unmount());
    for (const { id } of sessions) bridgeDependencies().clearSessionMessageRequests(id);
    useStore.setState(previous, true);
    window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
});
