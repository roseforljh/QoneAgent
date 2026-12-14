import type { Api, AssistantMessage, AssistantMessageEventStream, Model } from "@earendil-works/pi-ai";

export const MODEL_OUTPUT_STALL_MS = 90_000;

/** Time model progress, not HTTP traffic: a relay can keep a dead request alive with SSE comments. */
export function failStalledOutput(stream: AssistantMessageEventStream, cancel: AbortController, {
  model, signal, thinkingIdleMs,
}: { model: Pick<Model<Api>, "api" | "provider" | "id">; signal?: AbortSignal; thinkingIdleMs: number }): void {
  if (signal?.aborted) return;
  const push = stream.push.bind(stream);
  const timestamp = Date.now();
  let partial: AssistantMessage | undefined;
  let idleMs = MODEL_OUTPUT_STALL_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    clearTimeout(timer);
    timer = undefined;
    signal?.removeEventListener("abort", stop);
  };
  const stall = () => {
    stop();
    // Before the first SDK event there is no partial message for Pi's retry loop.
    const errorMessage = `Model stream stalled: no progress for ${idleMs / 1000}s (timed out)`;
    push({ type: "error", reason: "error", error: {
      ...(partial ?? {
        role: "assistant", content: [], api: model.api, provider: model.provider, model: model.id, timestamp,
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
      }),
      stopReason: "error", errorMessage,
    } });
    stream.end();
    cancel.abort(new Error(errorMessage));
  };
  timer = setTimeout(stall, idleMs);
  signal?.addEventListener("abort", stop, { once: true });
  void stream.result().then(stop);
  stream.push = (event) => {
    if (timer && "partial" in event) {
      partial = event.partial;
      // Headers alone (start) and empty deltas are not model output.
      if (event.type !== "start" && !("delta" in event && !event.delta)) {
        idleMs = event.type === "thinking_start" || event.type === "thinking_delta" ? thinkingIdleMs : MODEL_OUTPUT_STALL_MS;
        clearTimeout(timer);
        timer = setTimeout(stall, idleMs);
      }
    }
    push(event);
  };
}
