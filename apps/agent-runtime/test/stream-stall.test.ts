import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { createAssistantMessageEventStream, fauxAssistantMessage, isRetryableAssistantError } from "@earendil-works/pi-ai";
import { SettingsManager } from "@earendil-works/pi-coding-agent";
import { failStalledOutput, MODEL_OUTPUT_STALL_MS as idle } from "../src/stream-stall";

const model = { api: "openai-responses", provider: "test", id: "local" };
const thinkingIdleMs = SettingsManager.inMemory().getHttpIdleTimeoutMs();
beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => { jest.useRealTimers(); });

function request() {
  const stream = createAssistantMessageEventStream();
  const cancel = new AbortController();
  const user = new AbortController();
  const partial = fauxAssistantMessage([]);
  failStalledOutput(stream, cancel, { model, signal: user.signal, thinkingIdleMs });
  return { stream, cancel, user, partial };
}

test("a request without even a start event returns a complete, retryable error", async () => {
  const { stream, cancel, partial } = request();
  jest.advanceTimersByTime(idle);
  expect(cancel.signal.aborted).toBe(true);
  const result = await stream.result();
  expect(result).toMatchObject({ role: "assistant", api: model.api, provider: model.provider, model: model.id,
    content: [], usage: { totalTokens: 0 }, stopReason: "error" });
  expect(isRetryableAssistantError(result)).toBe(true);
  stream.push({ type: "start", partial });
  stream.push({ type: "done", reason: "stop", message: partial });
  expect(await stream.result()).toBe(result);
  expect(jest.getTimerCount()).toBe(0);
});

test("headers and empty deltas do not keep a silent model alive", async () => {
  const { stream, cancel, partial } = request();
  jest.advanceTimersByTime(idle / 2);
  stream.push({ type: "start", partial });
  stream.push({ type: "text_delta", contentIndex: 0, delta: "", partial });
  jest.advanceTimersByTime(idle / 2);
  expect(cancel.signal.aborted).toBe(true);
  expect(isRetryableAssistantError(await stream.result())).toBe(true);
});

test("reasoning has a longer, renewable but finite silence budget", async () => {
  const { stream, cancel, partial } = request();
  stream.push({ type: "thinking_start", contentIndex: 0, partial });
  jest.advanceTimersByTime(idle);
  expect(cancel.signal.aborted).toBe(false);
  stream.push({ type: "thinking_delta", contentIndex: 0, delta: "progress", partial });
  jest.advanceTimersByTime(thinkingIdleMs - 1);
  expect(cancel.signal.aborted).toBe(false);
  jest.advanceTimersByTime(1);
  expect(cancel.signal.aborted).toBe(true);
  expect(isRetryableAssistantError(await stream.result())).toBe(true);
});

test("after reasoning, tool output renews the normal deadline and a stall is retryable", async () => {
  const { stream, cancel, partial } = request();
  stream.push({ type: "thinking_start", contentIndex: 0, partial });
  stream.push({ type: "thinking_end", contentIndex: 0, content: "", partial });
  jest.advanceTimersByTime(idle - 1);
  stream.push({ type: "toolcall_delta", contentIndex: 1, delta: "{", partial });
  jest.advanceTimersByTime(idle - 1);
  expect(cancel.signal.aborted).toBe(false);
  jest.advanceTimersByTime(1);
  expect(cancel.signal.aborted).toBe(true);
  expect(isRetryableAssistantError(await stream.result())).toBe(true);
});

test("user stop, provider error and completion disarm the deadline", async () => {
  const stopped = request(), failed = request(), done = request();
  stopped.user.abort();
  failed.stream.push({ type: "error", reason: "error", error: fauxAssistantMessage([], { stopReason: "error" }) });
  done.stream.push({ type: "text_delta", contentIndex: 0, delta: "a", partial: done.partial });
  done.stream.push({ type: "done", reason: "stop", message: done.partial });
  await Promise.all([failed.stream.result(), done.stream.result()]);
  jest.advanceTimersByTime(thinkingIdleMs);
  for (const { cancel } of [stopped, failed, done]) expect(cancel.signal.aborted).toBe(false);
});
