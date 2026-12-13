import type { ThreadAssistantMessagePart, ThreadMessage } from "@assistant-ui/react";
import type { AssistantMessagePart, RunInfo, SubagentMessageInfo, SubagentRunInfo } from "@qone/protocol";
import { assistantMessageContent } from "./assistant-message-parts";
import { isActiveSubagent } from "./subagent-state";

const userMessages = new WeakMap<SubagentMessageInfo, { text: string; message: ThreadMessage }>();
const turns = new WeakMap<SubagentMessageInfo, { dependencies: unknown[]; message: ThreadMessage }>();

function userMessage(source: SubagentMessageInfo, task: string): ThreadMessage {
  const text = source.sequence === 0 ? task : source.content;
  const cached = userMessages.get(source);
  if (cached?.text === text) return cached.message;
  const message: ThreadMessage = {
    id: source.id, role: "user", createdAt: new Date(source.createdAt),
    content: [{ type: "text", text }], attachments: [],
    metadata: { custom: source.communication ? { qoneAgentCommunication: source.communication } : {} },
  };
  userMessages.set(source, { text, message });
  return message;
}

export function subagentMessages(item: SubagentRunInfo): ThreadMessage[] {
  const transcript: ThreadMessage[] = [];
  const history: SubagentMessageInfo[] = item.messages?.length ? item.messages : [{
    id: `${item.id}:task`, sequence: 0, role: "user", createdAt: item.startedAt, content: item.task,
  }];
  let savedParts = 0;
  let input: SubagentMessageInfo | undefined;
  let saved: SubagentMessageInfo[] = [];

  // Pi saves one assistant message per tool round. Only a visible input starts
  // a new display turn; tool results and the live tail belong to that same turn.
  function flush(last: boolean) {
    const status = last ? item.status : "completed";
    const running = isActiveSubagent(status);
    const tail = last ? item.parts.slice(savedParts) : [];
    const text = last ? item.streaming || (!item.messages?.length && !tail.length ? item.content : "") : "";
    if (!saved.length && !tail.length && !text && !running) return;

    const startedAt = input?.sequence ? input.createdAt : item.startedAt;
    const completedAt = last ? item.completedAt : saved.at(-1)?.createdAt;
    const id = `${item.id}:turn:${input?.sequence ?? 0}`;
    const dependencies = [id, startedAt, completedAt, status, text, last && item.error, ...saved, ...tail];
    const cached = input && turns.get(input);
    if (cached && cached.dependencies.length === dependencies.length && dependencies.every((value, i) => Object.is(value, cached.dependencies[i]))) {
      transcript.push(cached.message);
      return;
    }

    const parts: AssistantMessagePart[] = [];
    for (const source of saved) {
      if (source.parts?.length) parts.push(...source.parts);
      else if (source.content) parts.push({ type: "text", text: source.content, messageSequence: source.sequence });
    }
    parts.push(...tail);
    // A terminal patch can arrive before the final snapshot clears the text buffer.
    if (!running && text) parts.push({ type: "text", text, messageSequence: parts.at(-1)?.messageSequence ?? 0 });
    const run: RunInfo = { id: item.id, sessionId: item.parentSessionId, status, startedAt, completedAt };
    const message: ThreadMessage = {
      id, role: "assistant", createdAt: new Date(startedAt),
      content: assistantMessageContent({ content: running ? text : "", parts }, [], running) as readonly ThreadAssistantMessagePart[],
      status: running ? { type: "running" }
        : status === "failed" ? { type: "incomplete", reason: "error", error: item.error }
          : status === "cancelled" || status === "interrupted" ? { type: "incomplete", reason: "cancelled" }
            : { type: "complete", reason: "stop" },
      metadata: { unstable_state: null, unstable_annotations: [], unstable_data: [], steps: [], custom: { qoneSubagentRun: run } },
    };
    if (input) turns.set(input, { dependencies, message });
    transcript.push(message);
  }

  for (const source of history) {
    if (source.role === "assistant") savedParts += source.parts?.length ?? 0;
    if (source.internal && !source.communication) continue;
    if (source.role === "user") {
      flush(false);
      saved = [];
      input = source;
      transcript.push(userMessage(source, item.task));
    } else if (source.role === "assistant") saved.push(source);
  }
  flush(true);
  return transcript;
}
