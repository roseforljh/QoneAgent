import { create } from "zustand";
import { shallow } from "zustand/shallow";
import { useStore, type AgentState } from "../store";

// One subscription to the live conversation. Streaming text and tool deltas
// must not wake every mounted project and session selector on every frame.
function rowState({
  currentSessionId, currentWorkspaceId, pinnedWorkspaceIds, titleGeneratingSessionIds,
  runningSessionIds, subagentRunningSessionIds, completedSessionIds, compactionStatuses, autoCompactionStatuses,
  selectSession, renameSession, deleteSession, selectWorkspace, newSessionInWorkspace, renameWorkspace, deleteWorkspace, togglePinWorkspace,
}: AgentState) {
  return {
    currentSessionId, currentWorkspaceId, pinnedWorkspaceIds, titleGeneratingSessionIds,
    runningSessionIds, subagentRunningSessionIds, completedSessionIds, compactionStatuses, autoCompactionStatuses,
    selectSession, renameSession, deleteSession, selectWorkspace, newSessionInWorkspace, renameWorkspace, deleteWorkspace, togglePinWorkspace,
  };
}

export const useSidebarRows = create(() => rowState(useStore.getState()));
const unsubscribe = useStore.subscribe((state) => {
  const next = rowState(state);
  if (!shallow(useSidebarRows.getState(), next)) useSidebarRows.setState(next);
});
if (import.meta.hot) import.meta.hot.dispose(unsubscribe);
