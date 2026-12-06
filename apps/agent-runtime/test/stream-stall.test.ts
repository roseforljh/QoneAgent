import { expect, test } from "bun:test";
import { createAssistantMessageEventStream, isRetryableAssistantError, type AssistantMessage } from "@earendil-works/pi-ai";
import { failStalledOutput } from "../src/stream-stall";

const partial = { role: "assistant", content: [], stopReason: "pending" } as unknown as AssistantMessage;

test("a response that stops mid tool call fails with a retryable error and cancels the request", async () => {
  const stream = createAssistantMessageEventStream();
  const cancel = new AbortController();
  failStalledOutput(stream, cancel, 50);
  stream.push({ type: "start", partial });
  stream.push({ type: "toolcall_delta", contentIndex: 0, delta: "{\"code\":\"for(", partial });
  const result = await stream.result();
  expect(result.stopReason).toBe("error");
  expect(isRetryableAssistantError(result)).toBe(true);
  expect(cancel.signal.aborted).toBe(true);
});

test("silent reasoning and completed responses are not timed", async () => {
  const thinking = createAssistantMessageEventStream();
  const cancel = new AbortController();
  failStalledOutput(thinking, cancel, 30);
  thinking.push({ type: "text_delta", contentIndex: 0, delta: "a", partial });
  thinking.push({ type: "thinking_start", contentIndex: 1, partial });
  await Bun.sleep(80);
  expect(cancel.signal.aborted).toBe(false);

  const done = createAssistantMessageEventStream();
  failStalledOutput(done, cancel, 30);
  done.push({ type: "text_delta", contentIndex: 0, delta: "a", partial });
  done.push({ type: "done", reason: "stop", message: partial });
  await Bun.sleep(80);
  expect(cancel.signal.aborted).toBe(false);
  expect((await done.result()).stopReason).toBe("pending");
});
