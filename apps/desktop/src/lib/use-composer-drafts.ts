import { useEffect } from "react";
import type { AssistantRuntime } from "@assistant-ui/react";
import { useStore } from "../store";
import { bindComposerDrafts } from "./composer-drafts";

/** Call after useExternalStoreRuntime so its adapter effect runs first. */
export function useComposerDrafts(runtime: AssistantRuntime) {
  const sessionId = useStore((state) => state.currentSessionId);

  useEffect(() => bindComposerDrafts(
    runtime,
    sessionId,
    () => useStore.getState().currentSessionId === sessionId,
  ), [runtime, sessionId]);
}
