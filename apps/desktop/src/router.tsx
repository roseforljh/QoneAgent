import { createRootRoute, createRoute, createRouter } from "@tanstack/react-router";
import App from "./App";
import { CrashRecovery } from "./components/CrashRecovery";

const rootRoute = createRootRoute();
const indexRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: App });
const settingsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/settings", component: App });
const browserRoute = createRoute({ getParentRoute: () => rootRoute, path: "/browser", component: App });
const teamsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/teams", component: App });
const skillsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/skills", component: App });
const schedulesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/schedules", component: App });
const permissionsRoute = createRoute({ getParentRoute: () => rootRoute, path: "/permissions", component: App });
const chatRoute = createRoute({ getParentRoute: () => rootRoute, path: "/chat/$sessionId", component: App });
const workspaceRoute = createRoute({ getParentRoute: () => rootRoute, path: "/workspaces/$workspaceId", component: App });

const routeTree = rootRoute.addChildren([
  indexRoute,
  settingsRoute,
  browserRoute,
  teamsRoute,
  skillsRoute,
  schedulesRoute,
  permissionsRoute,
  chatRoute,
  workspaceRoute,
]);

export const router = createRouter({ routeTree, defaultErrorComponent: CrashRecovery });

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router;
  }
}
