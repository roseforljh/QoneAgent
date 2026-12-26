import { ACTIVITY_TITLE_TOOL, type AssistantMessagePart } from "@qone/protocol";
import type { PartState } from "@assistant-ui/react";
import type { ToolCall } from "../../store";

export type AssistantWaitingPhase = "preparing" | "waiting" | "thinking";

export function assistantWaitingPhase({
  messageRunning,
  compacting,
  hasCurrentText,
  hasReasoning,
  parts,
  visibleTools = parts,
  toolCallsById,
  requestStartedAt,
}: {
  messageRunning: boolean;
  compacting: boolean;
  hasCurrentText: boolean;
  hasReasoning: boolean;
  parts: readonly (AssistantMessagePart | PartState)[];
  visibleTools?: readonly (AssistantMessagePart | PartState)[];
  toolCallsById: ReadonlyMap<string, Pick<ToolCall, "status" | "args">>;
  requestStartedAt?: number;
}): AssistantWaitingPhase | undefined {
  if (!messageRunning || compacting || hasCurrentText || hasReasoning) return undefined;
  if (visibleTools.some((part) => {
    // This control tool has no tool row; only a valid authored title can own feedback.
    if (part.type !== "tool-call" || part.toolName === ACTIVITY_TITLE_TOOL) return false;
    const call = toolCallsById.get(part.toolCallId);
    return call?.status === "running" || call?.status === "waiting"
      || (!call && part.result === undefined && !part.isError);
  })) return undefined;

  // The last visible timeline (including a stage title) takes this phase inline.
  const last = parts.at(-1);
  if (last?.type === "tool-call" && last.toolName !== "present") return "thinking";
  return requestStartedAt === undefined ? "preparing" : "waiting";
}
