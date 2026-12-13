import type { AgentCommunicationInfo } from "@qone/protocol";
import type { ChatMessage } from "../store";

/**
 * A message between agents is stored as `role: "user"` so the model sees it as
 * input, but it is not a turn the person typed. Anything that treats a user
 * message as "the user's turn" (pairing, retry, history, scroll anchoring)
 * must skip these.
 */
export function isAgentCommunicationMessage(message: { communication?: unknown } | undefined): boolean {
  return Boolean(message?.communication);
}

/** The same marker after conversion into an assistant-ui thread message. */
export function isAgentCommunicationThreadMessage(message: { metadata?: { custom?: Record<string, unknown> } } | undefined): boolean {
  return Boolean(message?.metadata?.custom?.qoneAgentCommunication);
}

/** The latest turn the person actually typed, without copying the history. */
export function lastUserTurn<T extends { role: string; communication?: unknown }>(messages: readonly T[]): T | undefined {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]!;
    if (message.role === "user" && !message.communication) return message;
  }
  return undefined;
}

export interface PositionedAgentMessage {
  id: string;
  partIndex: number;
  startedAt: number;
  communication: AgentCommunicationInfo;
  content: string;
}

/** The reply segment a message arrived in: the run's next assistant row, or the live one. */
function replySegment(messages: readonly ChatMessage[], index: number, runId: string, streamingRunId?: string): ChatMessage | "streaming" | undefined {
  for (let next = index + 1; next < messages.length; next++) {
    const candidate = messages[next]!;
    if (candidate.runId !== runId) continue;
    if (candidate.role === "assistant") return candidate;
    if (candidate.role === "user" && !candidate.communication) return undefined;
  }
  return streamingRunId === runId ? "streaming" : undefined;
}

/** Records saved before positions were recorded: after the last tool call started before arrival. */
function arrivalPartIndex(parts: ChatMessage["parts"], arrivedAt: number, toolStartedAt: ReadonlyMap<string, number>): number {
  let count = 0;
  let position = 0;
  for (const part of parts ?? []) {
    if (part.type === "reasoning") continue;
    count++;
    const startedAt = part.type === "tool-call" ? toolStartedAt.get(part.toolCallId) : undefined;
    if (startedAt !== undefined && startedAt <= arrivedAt) position = count;
  }
  return position;
}

const isChildMessage = (communication: AgentCommunicationInfo) => !communication.backgroundJobId
  && communication.fromId !== "qone" && !communication.fromId.startsWith("schedule:");

/**
 * A child message delivered into a live reply belongs inside that reply's
 * execution, at the part position recorded on arrival (or derived from tool
 * start times for older records). Keyed by the assistant row that owns it;
 * anything without a reply to join stays a standalone row.
 */
export function inlineAgentMessages(messages: readonly ChatMessage[], streamingRunId?: string, toolCalls: readonly { toolCallId: string; startedAt?: number }[] = []): Map<string, PositionedAgentMessage[]> {
  const byAssistant = new Map<string, PositionedAgentMessage[]>();
  let toolStartedAt: Map<string, number> | undefined;
  messages.forEach((message, index) => {
    const communication = message.communication;
    if (message.role !== "user" || !message.runId || !communication || !isChildMessage(communication)) return;
    const target = replySegment(messages, index, message.runId, streamingRunId);
    if (!target) return;
    let partIndex = communication.partIndex;
    if (partIndex === undefined) {
      if (target === "streaming" || message.createdAt === undefined) return;
      toolStartedAt ??= new Map(toolCalls.flatMap((call) => call.startedAt === undefined ? [] : [[call.toolCallId, call.startedAt] as const]));
      partIndex = arrivalPartIndex(target.parts, message.createdAt, toolStartedAt);
    }
    const id = target === "streaming" ? target : target.id;
    const entry = { id: message.id, partIndex, startedAt: message.createdAt ?? 0, communication, content: message.content };
    byAssistant.set(id, [...(byAssistant.get(id) ?? []), entry]);
  });
  return byAssistant;
}

/** Message ids that render inside a reply instead of as their own row. */
export function inlineAgentMessageIds(positioned: ReadonlyMap<string, readonly PositionedAgentMessage[]>): Set<string> {
  return new Set([...positioned.values()].flatMap((entries) => entries.map((entry) => entry.id)));
}
