import type { ThreadAssistantMessagePart, ThreadMessageLike } from "@assistant-ui/react";
import { hasRunningTool, type AssistantMessagePart, type AssistantTextPhase } from "@qone/protocol";
import type { ToolCall } from "../store";

type JsonValue = null | boolean | number | string | readonly JsonValue[] | { readonly [key: string]: JsonValue };
type JsonObject = { readonly [key: string]: JsonValue };
export type DisplayTextPhase = AssistantTextPhase | "pending";
const TEXT_PHASE_PREFIX = "pi:phase:";

function textParentId(phase: DisplayTextPhase, sequence: string | number): string {
  return `${TEXT_PHASE_PREFIX}${phase}:${sequence}`;
}

export function textPhaseFromParentId(parentId: string | undefined): DisplayTextPhase | undefined {
  if (!parentId?.startsWith(TEXT_PHASE_PREFIX)) return undefined;
  const phase = parentId.slice(TEXT_PHASE_PREFIX.length).split(":", 1)[0];
  return phase === "commentary" || phase === "final_answer" || phase === "pending" ? phase : undefined;
}

function asJsonObject(value: unknown): JsonObject {
  return value && typeof value === "object" && !Array.isArray(value) ? value as JsonObject : {};
}

function stringifyToolValue(value: unknown): string {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value ?? {}) ?? "{}"; } catch { return "{}"; }
}

const orderedPartCache = new WeakMap<AssistantMessagePart, { parentId: string; streaming: boolean; converted: ThreadAssistantMessagePart }>();

function orderedPart(part: AssistantMessagePart, parentId: string, streaming: boolean): ThreadAssistantMessagePart {
  // 对已完成且未变化的分片复用转换结果，避免流式刷新时重复 JSON.stringify 大型工具参数。
  const effectiveStreaming = part.type === "reasoning" ? streaming && !part.complete : false;
  const cached = orderedPartCache.get(part);
  if (cached && cached.parentId === parentId && cached.streaming === effectiveStreaming) return cached.converted;

  let converted: ThreadAssistantMessagePart;
  if (part.type === "text") {
    converted = { type: "text", text: part.text, parentId: part.phase ? textParentId(part.phase, part.messageSequence) : parentId };
  } else if (part.type === "reasoning") {
    converted = {
      type: "reasoning", text: part.text,
      parentId: `${parentId}:reasoning:${part.contentIndex ?? 0}`,
      status: { type: effectiveStreaming ? "running" : "complete" },
    };
  } else if (part.type === "image") {
    converted = { type: "image", image: part.image, filename: part.filename };
  } else {
    converted = {
      type: "tool-call",
      toolCallId: part.toolCallId,
      toolName: part.toolName,
      args: asJsonObject(part.args),
      argsText: stringifyToolValue(part.args),
      ...(part.result !== undefined ? { result: part.result } : {}),
      ...(part.isError ? { isError: true } : {}),
      parentId,
    };
  }
  orderedPartCache.set(part, { parentId, streaming: effectiveStreaming, converted });
  return converted;
}

export function assistantMessageContent(
  message: { content: string; parts?: AssistantMessagePart[] },
  legacyCalls: readonly ToolCall[],
  streaming: boolean,
): ThreadMessageLike["content"] {
  const parts = message.parts;
  if (parts) {
    let toolGroupStart = -1;
    const content: ThreadAssistantMessagePart[] = parts.map((part, index) => {
      const previous = parts[index - 1];
      if (part.type === "tool-call" && previous?.type !== "tool-call") {
        toolGroupStart = index;
      }
      const parentId = part.type === "tool-call"
        ? `pi:tools:${toolGroupStart}`
        : `pi:${part.messageSequence}`;
      return orderedPart(part, parentId, streaming);
    });
    // 正文即时展示，后续工具仍可能把它归回 commentary；显示正文不代表本轮执行已结束。
    // 仍有工具未结束时（如 Antigravity 的 schedule 等待期间）输出的正文必然还有后续，按 commentary 留在执行过程内。
    if (streaming && message.content) {
      const toolRunning = hasRunningTool(parts);
      content.push({ type: "text", text: message.content, ...(toolRunning ? { parentId: textParentId("commentary", "live") } : {}) });
    }
    if (!streaming && content.length === 0 && message.content) content.push({ type: "text", text: message.content });
    return content;
  }

  // Rows created before ordered parts existed retain their final text and tool list.
  return [
    ...legacyCalls.map((call) => ({
      type: "tool-call" as const,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      args: asJsonObject(call.args),
      argsText: call.argsText ?? stringifyToolValue(call.args),
      ...(call.status === "success" || call.status === "failed" ? { result: call.result ?? call.summary ?? "" } : {}),
      ...(call.status === "failed" ? { isError: true } : {}),
    })),
    ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
  ];
}
