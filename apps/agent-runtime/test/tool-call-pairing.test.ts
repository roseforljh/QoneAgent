import { describe, expect, test } from "bun:test";
import { normalizeContext, type Message } from "@earendil-works/pi-ai";
import { createPiSessionEntries } from "../src/pi-attachments.js";
import { createConfiguredModelStream } from "../src/pi-provider-stream.js";
import { pairToolMessages } from "../src/tool-call-pairing.js";
import { captureWire, wireProblems, WIRE_APIS } from "./tool-wire.js";

const stream = createConfiguredModelStream();
const pair = (messages: Message[]) => pairToolMessages(messages, (message) => message, (_, message) => message);
const user = (text: string): Message => ({ role: "user", content: text, timestamp: 1 });
const call = (ids: string[], stopReason = "toolUse", api = "antigravity-acp"): Message => ({
  role: "assistant", api, provider: api, model: "source", stopReason, timestamp: 1,
  content: [{ type: "text", text: "working" }, ...ids.map((id) => ({ type: "toolCall", name: "read", id, arguments: {} }))],
  usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
}) as Message;
const result = (toolCallId: string, text = toolCallId, image = false): Message =>
  ({ role: "toolResult", toolCallId, toolName: "read", isError: false, timestamp: 1, content: [{ type: "text", text },
    ...(image ? [{ type: "image" as const, data: "iVBORw0KGgo=", mimeType: "image/png" }] : [])] });

/** Small seeded generator: failures reproduce from the printed seed. */
function random(seed: number) {
  return (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor((seed / 2 ** 32) * limit);
  };
}

describe("tool call pairing", () => {
  test("already valid history keeps every message object and its order", () => {
    const valid = [user("go"), call(["a", "b"]), result("b"), result("a"), call(["c"]), result("c"), call([], "stop")];
    const paired = pair(valid);
    expect(paired).toHaveLength(valid.length);
    paired.forEach((message, index) => expect(message).toBe(valid[index]!));
  });

  test("results of unsent turns and results without a call are not sent; reused ids stay distinct and stable", () => {
    expect(pair([call(["a"], "aborted"), result("a"), result("ghost"), user("next")]).map((message) => message.role)).toEqual(["assistant", "user"]);
    const reused = pair([call(["a"]), result("a", "one"), call(["a"]), result("a", "two")]);
    expect(reused.map((message) => message.role === "toolResult" ? message.toolCallId : "call")).toEqual(["call", "a", "call", "r2_a"]);
    expect(pair(reused)).toEqual(reused);
    // A rebuilt session already holds r2_a when the gateway sends "a" once more.
    expect(pair([...reused, call(["a"]), result("a")]).at(-1)).toMatchObject({ toolCallId: "r3_a" });
  });

  test.each(WIRE_APIS)("%s accepts any stored order, interruption, duplicate or reuse", async (api) => {
    for (let seed = 1; seed <= 150; seed++) {
      const next = random(seed);
      const ids = ["a", "b", "c", "d"];
      const messages: Message[] = [user("start")];
      for (let step = 0; step < 14; step++) {
        const id = ids[next(ids.length)]!;
        const kind = next(10);
        if (kind < 4) messages.push(result(id, `${id}${step}`, next(3) === 0));
        else if (kind === 4) messages.push(user(`steer ${step}`));
        else messages.push(call(kind === 5 ? [id, ids[next(ids.length)]!] : [id],
          ["toolUse", "toolUse", "toolUse", "aborted", "error"][next(5)], next(2) ? api : "antigravity-acp"));
      }
      messages.push(user("end"));
      const payload = await captureWire(stream, api, normalizeContext({ messages }));
      expect({ seed, problems: wireProblems(api, payload) }).toEqual({ seed, problems: [] });
    }
  });

  test("stored content Pi cannot represent stays readable, and an unbuildable request fails instead of hanging", async () => {
    const image = { role: "assistant", content: [{ type: "image", image: "data:image/png;base64,AA==", filename: "cat.png" }] };
    const entries = createPiSessionEntries(process.cwd(), [{ role: "assistant", content: "", createdAt: 1, rawMessage: image }]);
    expect(entries[1]).toMatchObject({ message: { content: [{ type: "text", text: "[image: cat.png]" }] } });
    const broken = normalizeContext({ messages: [user("go"), { ...call([]), content: image.content } as never] });
    expect(() => stream({ api: "unknown", provider: "p", id: "m" } as never, broken, {}, [])).toThrow();
    await expect(captureWire(stream, "anthropic-messages", broken)).rejects.toThrow();
  });

  test("the wire check itself catches the reported request", () => {
    const blocks = (role: string, ...content: unknown[]) => ({ role, content });
    const use = (id: string) => ({ type: "tool_use", id });
    const answer = (tool_use_id: string) => ({ type: "tool_result", tool_use_id });
    expect(wireProblems("anthropic-messages", { messages: [
      blocks("assistant", use("a")), blocks("user", answer("a")), blocks("assistant", use("b")), blocks("user", answer("b"), answer("a")),
    ] })).toEqual(["result without call: a"]);
  });
});
