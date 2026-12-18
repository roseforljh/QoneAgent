import { encode, type RuntimeEvent } from "@qone/protocol";

type StreamEvent = Extract<RuntimeEvent, { type: "agent.event" }>;

function canMerge(previous: StreamEvent, next: StreamEvent) {
  const a = previous.event, b = next.event;
  if (a.type !== b.type || a.sessionId !== b.sessionId || a.runId !== b.runId || a.scope !== b.scope) return false;
  const before = a.payload as Record<string, unknown>, after = b.payload as Record<string, unknown>;
  if (typeof before?.delta !== "string" || typeof after?.delta !== "string") return false;
  let beforeCount = 0;
  for (const key in before) {
    beforeCount++;
    if (key !== "delta" && before[key] !== after[key]) return false;
  }
  let afterCount = 0;
  for (const key in after) {
    afterCount++;
    if (key !== "delta" && before[key] !== after[key]) return false;
  }
  return beforeCount === afterCount;
}

export function createRuntimeOutput(options: {
  write: (line: string) => void;
  intervalMs: number;
  maxEvents: number;
  schedule?: (callback: () => void, delay: number) => () => void;
}) {
  const schedule = options.schedule ?? ((callback, delay) => {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  });
  let pending: { message: StreamEvent; chunks: string[] }[] = [];
  let cancel: (() => void) | undefined;
  const flush = () => {
    cancel?.(); cancel = undefined;
    if (!pending.length) return;
    const batch = pending.map(({ message, chunks }) => chunks.length <= 1 ? message
      : { ...message, event: { ...message.event, payload: { ...(message.event.payload as object), delta: chunks.join("") } } });
    pending = [];
    options.write(encode(batch));
  };
  return {
    flush,
    sendBatch(messages: RuntimeEvent[]) {
      flush();
      if (messages.length) options.write(encode(messages));
    },
    send(message: RuntimeEvent) {
      if (message.type !== "agent.event") {
        flush(); options.write(encode(message)); return;
      }
      const eventType = message.event.type;
      if (eventType === "tool.updated") {
        const toolCallId = (message.event.payload as { toolCallId?: unknown } | undefined)?.toolCallId;
        if (typeof toolCallId === "string" && toolCallId) {
          // 实时工具更新为覆盖快照：同一批处理窗口内仅保留每个工具调用的最新状态，避免高频输出击穿 IPC。
          let matched: { message: StreamEvent; chunks: string[] } | undefined;
          for (let i = pending.length - 1; i >= 0; i--) {
            const entry = pending[i]!;
            const prev = entry.message.event;
            if (prev.type === "tool.updated" && prev.sessionId === message.event.sessionId
              && prev.runId === message.event.runId && prev.scope === message.event.scope
              && (prev.payload as { toolCallId?: unknown } | undefined)?.toolCallId === toolCallId) {
              matched = entry;
              break;
            }
          }
          if (matched) matched.message = message;
          else pending.push({ message, chunks: [] });
          if (pending.length >= options.maxEvents) flush();
          else if (!cancel) cancel = schedule(flush, options.intervalMs);
          return;
        }
      }
      if (eventType !== "message.delta" && eventType !== "message.reasoning.delta") {
        flush(); options.write(encode(message)); return;
      }
      // Concurrent runs interleave their tokens; merge into this run's latest
      // pending entry so per-run order holds and the batch stays one entry per run.
      let last: { message: StreamEvent; chunks: string[] } | undefined;
      for (let i = pending.length - 1; i >= 0; i--) {
        const entry = pending[i]!;
        if (entry.message.event.sessionId === message.event.sessionId && entry.message.event.runId === message.event.runId) {
          last = entry;
          break;
        }
      }
      if (last && canMerge(last.message, message)) {
        last.chunks.push((message.event.payload as { delta: string }).delta);
        last.message = message;
      } else pending.push({ message, chunks: [(message.event.payload as { delta?: string }).delta ?? ""] });
      if (pending.length >= options.maxEvents) flush();
      else if (!cancel) cancel = schedule(flush, options.intervalMs);
    },
  };
}
