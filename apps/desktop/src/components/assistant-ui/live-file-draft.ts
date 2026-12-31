import type { AssistantMessagePart } from "@qone/protocol";
import type { AgentState } from "../../store";
import { createRunToolsSelector, toolCallById } from "../../lib/store-indexes";
import { isActiveSubagent } from "../../lib/subagent-state";
import { resolveFileReferencePath, resolveToolFilePath } from "../../lib/workspace-file-navigation";
import { toolArg } from "./tool-presentation";

const runTools = createRunToolsSelector();

function fileKey(absolute?: string) {
  return absolute && /^(?:[a-z]:\/|\/\/)/i.test(absolute) ? absolute.toLowerCase() : absolute;
}

// An empty string means the writer has named the file but hasn't emitted text yet.
// Edits describe fragments, not a replacement file; wait for their disk snapshot.
export function liveFileDraft(state: AgentState, sessionId: string | undefined, path: string, root?: string): string | undefined {
  if (!sessionId || state.currentSessionId !== sessionId) return;
  const target = fileKey(resolveFileReferencePath(path, root));
  if (!target) return;
  function content(args: unknown) {
    const name = toolArg(args, "path");
    if (name && fileKey(resolveToolFilePath(name, root, state.toolPaths)) === target) return toolArg(args, "content") ?? "";
  }
  function find(parts: readonly AssistantMessagePart[]) {
    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i]!;
      if (part.type !== "tool-call" || part.toolName !== "write" || part.isError || part.result !== undefined) continue;
      const call = toolCallById(state.toolCalls, part.toolCallId);
      if (call && call.status !== "running" && call.status !== "waiting") continue;
      const draft = content(part.args);
      if (draft !== undefined) return draft;
    }
  }
  if (state.running && state.activeRunId) {
    const draft = find(state.streamingParts);
    if (draft !== undefined) return draft;
    // Nested codemode calls are not transcript parts.
    for (const call of runTools(state.toolCalls, state.activeRunId)) {
      if (!call.parentToolCallId || call.toolName !== "write" || (call.status !== "running" && call.status !== "waiting")) continue;
      const nested = content(call.args);
      if (nested !== undefined) return nested;
    }
  }
  for (const child of state.subagents) {
    if (child.parentSessionId !== sessionId || !isActiveSubagent(child.status)) continue;
    const draft = find(child.parts);
    if (draft !== undefined) return draft;
  }
}
