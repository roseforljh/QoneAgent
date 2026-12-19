import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { useStore, type AgentState } from "../store";
import {
  getSidebarGoalRunningIds,
  runningBackgroundJobSessionIds,
  subscribeSidebarGoalRunning,
} from "./sidebar-sessions";

export { pruneSidebarGoalRunning, resetSidebarActivity, setSidebarGoalRunning } from "./sidebar-sessions";

let cachedBgJobIds: string[] = [];

function sameIds(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
}

function stableBackgroundJobIds(jobs: AgentState["backgroundJobs"]): string[] {
  const next = runningBackgroundJobSessionIds(jobs);
  if (!sameIds(cachedBgJobIds, next)) cachedBgJobIds = next;
  return cachedBgJobIds;
}

// One subscription to the live conversation. Streaming text and tool deltas
// must not wake every mounted project and session selector on every frame.
function rowState({
  currentSessionId, currentWorkspaceId, pinnedWorkspaceIds, titleGeneratingSessionIds,
  runningSessionIds, subagentRunningSessionIds, backgroundJobs, completedSessionIds, compactionStatuses, autoCompactionStatuses,
  selectSession, renameSession, deleteSession, selectWorkspace, newSessionInWorkspace, renameWorkspace, deleteWorkspace, togglePinWorkspace,
}: AgentState) {
  return {
    currentSessionId, currentWorkspaceId, pinnedWorkspaceIds, titleGeneratingSessionIds,
    runningSessionIds, subagentRunningSessionIds,
    backgroundJobRunningSessionIds: stableBackgroundJobIds(backgroundJobs),
    activeGoalSessionIds: getSidebarGoalRunningIds(),
    completedSessionIds, compactionStatuses, autoCompactionStatuses,
    selectSession, renameSession, deleteSession, selectWorkspace, newSessionInWorkspace, renameWorkspace, deleteWorkspace, togglePinWorkspace,
  };
}

export const useSidebarRows = create(() => rowState(useStore.getState()));

const unsubscribe = useStore.subscribe((state) => {
  const next = rowState(state);
  if (!shallow(useSidebarRows.getState(), next)) useSidebarRows.setState(next);
});
const unsubscribeGoalActivity = subscribeSidebarGoalRunning(() => {
  const next = getSidebarGoalRunningIds();
  if (useSidebarRows.getState().activeGoalSessionIds !== next) {
    useSidebarRows.setState({ activeGoalSessionIds: next });
  }
});
if (import.meta.hot) {
  import.meta.hot.dispose(() => {
    unsubscribe();
    unsubscribeGoalActivity();
  });
}
