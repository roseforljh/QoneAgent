import { persistedToolResult } from "./file-changes";

/** Visible Pi assistant content, in event and content-block order. */
export type AssistantTextPhase = "commentary" | "final_answer";

export type AssistantMessagePart =
  | { type: "text"; text: string; messageSequence: number; phase?: AssistantTextPhase }
  | { type: "reasoning"; text: string; messageSequence: number; contentIndex?: number; complete?: boolean }
  | { type: "image"; image: string; filename?: string; messageSequence: number }
  | {
      type: "tool-call";
      toolCallId: string;
      toolName: string;
      args: unknown;
      messageSequence: number;
      result?: unknown;
      isError?: boolean;
    };

export function hasRunningTool(parts: readonly AssistantMessagePart[]): boolean {
  return parts.some((part) => part.type === "tool-call" && part.result === undefined && !part.isError);
}

/** A new text block continues the answer. Only a tool or reasoning boundary
 * turns the preceding text into execution commentary. */
export function textBeforeAssistantBlock(parts: readonly AssistantMessagePart[], text: string, messageSequence: number, nextType: unknown): AssistantMessagePart[] {
  if (!text) return [];
  const commentary = nextType !== "text" || hasRunningTool(parts);
  return [{ type: "text", text, messageSequence, ...(commentary ? { phase: "commentary" } : {}) }];
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

export function assistantPartsFromPiMessage(payload: unknown, messageSequence: number, forcedPhase?: AssistantTextPhase): AssistantMessagePart[] {
  const message = asRecord(asRecord(payload)?.message);
  if (message?.role !== "assistant" || !Array.isArray(message.content)) return [];
  const phase: AssistantTextPhase | undefined = forcedPhase ?? (message.content.some((block) => asRecord(block)?.type === "toolCall")
    || message.stopReason === "toolUse" ? "commentary"
    : message.stopReason === "stop" ? "final_answer" : undefined);

  return message.content.flatMap((value: unknown, index: number): AssistantMessagePart[] => {
    const block = asRecord(value);
    if (block?.type === "thinking" && typeof block.thinking === "string" && block.thinking) {
      return [{ type: "reasoning", text: block.thinking, messageSequence, contentIndex: index, complete: true }];
    }
    if (block?.type === "text" && typeof block.text === "string" && block.text) {
      return [{ type: "text", text: block.text, messageSequence, ...(phase ? { phase } : {}) }];
    }
    if (block?.type === "image" && typeof block.image === "string" && block.image) {
      return [{ type: "image", image: block.image, filename: typeof block.filename === "string" ? block.filename : undefined, messageSequence }];
    }
    if (block?.type === "toolCall") {
      return [{
        type: "tool-call",
        toolCallId: typeof block.id === "string" && block.id ? block.id : `pi-${messageSequence}-${index}`,
        toolName: typeof block.name === "string" ? block.name : "tool",
        args: block.arguments ?? {},
        messageSequence,
      }];
    }
    return [];
  });
}

/** Keep provider reasoning separate from answer text, including interrupted turns. */
export function applyReasoningDelta(parts: readonly AssistantMessagePart[], payload: unknown, messageSequence: number): AssistantMessagePart[] {
  const event = asRecord(payload);
  if (!event || (event.complete !== true && (typeof event.delta !== "string" || !event.delta))) return parts as AssistantMessagePart[];
  const delta = typeof event.delta === "string" ? event.delta : "";
  const contentIndex = typeof event.contentIndex === "number" ? event.contentIndex : undefined;
  let index = -1;
  for (let i = parts.length - 1; i >= 0; i--) {
    const part = parts[i]!;
    if (part.type === "reasoning" && part.messageSequence === messageSequence && part.contentIndex === contentIndex) {
      index = i;
      break;
    }
  }
  if (index < 0) return delta ? [...parts, { type: "reasoning", text: delta, messageSequence, contentIndex, ...(event.complete === true ? { complete: true } : {}) }] : parts as AssistantMessagePart[];
  const next = parts.slice();
  const existing = next[index]! as Extract<AssistantMessagePart, { type: "reasoning" }>;
  next[index] = { ...existing, text: existing.text + delta, ...(event.complete === true ? { complete: true } : {}) };
  return next;
}

export function applyAssistantToolEvent(
  parts: readonly AssistantMessagePart[],
  type: "tool.started" | "tool.completed" | "tool.failed",
  payload: unknown,
): AssistantMessagePart[] {
  const event = asRecord(payload);
  if (typeof event?.toolCallId !== "string") return parts as AssistantMessagePart[];
  const targetId = event.toolCallId;
  let matched = false;
  let next: AssistantMessagePart[] | undefined;
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i]!;
    if (part.type !== "tool-call" || part.toolCallId !== targetId) continue;
    if (!next) next = parts.slice();
    matched = true;
    next[i] = type === "tool.started"
      ? { ...part, toolName: typeof event.toolName === "string" ? event.toolName : part.toolName, args: event.args ?? event.input ?? part.args }
      : { ...part, result: persistedToolResult(event.result ?? event.content), isError: type === "tool.failed" || event.isError === true };
  }
  return matched ? next! : parts as AssistantMessagePart[];
}
