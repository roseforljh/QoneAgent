import type { AssistantMessage, AssistantMessageEvent, AssistantMessageEventStream } from "@earendil-works/pi-ai";

/** Silence allowed while the model writes text or tool arguments. Reasoning may stay silent much longer, so it is not timed. */
export const MODEL_OUTPUT_STALL_MS = 90_000;

/**
 * Fails a response whose output stops mid-stream while the connection stays open
 * (relay keep-alives keep HTTP idle timeouts from firing). The error text is one Pi
 * retries automatically; `cancel` then releases the dead request.
 */
export function failStalledOutput(stream: AssistantMessageEventStream, cancel: AbortController, idleMs = MODEL_OUTPUT_STALL_MS): void {
  const push = stream.push.bind(stream);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let partial: AssistantMessage | undefined;
  const stall = () => {
    push({ type: "error", reason: "error", error: { ...partial!, stopReason: "error",
      errorMessage: `Model stream stalled: no data for ${Math.round(idleMs / 1000)}s while writing the response (timed out)` } });
    stream.end();
    cancel.abort(new Error("Model stream stalled"));
  };
  stream.push = (event: AssistantMessageEvent) => {
    clearTimeout(timer);
    timer = undefined;
    if ("partial" in event) partial = event.partial;
    if (/^(text|toolcall)_/.test(event.type)) timer = setTimeout(stall, idleMs);
    push(event);
  };
}
