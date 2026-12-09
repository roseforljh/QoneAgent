import type { StoreApi } from "zustand";
import type { AgentState } from "../store";
import { sessionKeyList, sessionStateKeys } from "./session-execution-state";

const sources = new WeakMap<StoreApi<AgentState>["getState"], StoreApi<AgentState>["subscribe"]>();
// Cache comparisons without linking each live state to the entire update history.
const sharedChanges = new WeakMap<AgentState, { previous: WeakRef<AgentState>; changed: boolean }>();

export function conversationStateChanged(state: AgentState, previous: AgentState, sessionId: string) {
  let shared = sharedChanges.get(state);
  if (!shared || shared.previous.deref() !== previous) {
    let changed = false;
    for (const key in state) {
      if (key !== "backgroundSessions" && !sessionStateKeys.has(key)
        && state[key as keyof AgentState] !== previous[key as keyof AgentState]) {
        changed = true;
        break;
      }
    }
    shared = { previous: new WeakRef(previous), changed };
    sharedChanges.set(state, shared);
  }
  if (shared.changed) return true;
  if (state.currentSessionId !== sessionId) return state.backgroundSessions[sessionId] !== previous.backgroundSessions[sessionId];
  for (let i = 0; i < sessionKeyList.length; i++) {
    const key = sessionKeyList[i]!;
    if (state[key] !== previous[key]) return true;
  }
  return false;
}

export function sameVisibleState(left: AgentState, right: AgentState) {
  for (const key in left) {
    if (key !== "backgroundSessions" && left[key as keyof AgentState] !== right[key as keyof AgentState]) return false;
  }
  for (const key in right) {
    if (key !== "backgroundSessions" && !(key in left)) return false;
  }
  return true;
}

export function isolateBackgroundSubscriptions(store: StoreApi<AgentState>) {
  const subscribe = store.subscribe;
  const visibility = new WeakMap<AgentState, { previous: WeakRef<AgentState>; changed: boolean }>();
  sources.set(store.getState, subscribe);
  store.subscribe = (listener) => subscribe((state, previous) => {
    let result = visibility.get(state);
    if (!result || result.previous.deref() !== previous) {
      result = { previous: new WeakRef(previous), changed: !sameVisibleState(state, previous) };
      visibility.set(state, result);
    }
    if (result.changed) listener(state, previous);
  });
}

export function subscribeAllSessions(store: StoreApi<AgentState>, listener: (state: AgentState, previous: AgentState) => void) {
  return (sources.get(store.getState) ?? store.subscribe)(listener);
}
