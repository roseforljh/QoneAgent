import type { Api, Model, SimpleStreamOptions, TranscriptContext } from "@earendil-works/pi-ai";
import type { createConfiguredModelStream } from "../src/pi-provider-stream.js";

export const WIRE_APIS = ["anthropic-messages", "openai-completions", "openai-responses", "google-generative-ai"] as const;
type WireApi = typeof WIRE_APIS[number];

/** Build the exact request body and stop before anything is sent. */
export function captureWire(stream: ReturnType<typeof createConfiguredModelStream>, api: WireApi, context: TranscriptContext): Promise<any> {
  const model = {
    id: api === "google-generative-ai" ? "gemini-2.5-pro" : "test-model", name: "Test", api, provider: "test-provider",
    baseUrl: "https://provider.example.test/v1", reasoning: true, input: ["text", "image"],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1_000_000, maxTokens: 32_768,
  } as Model<Api>;
  return new Promise((resolve, reject) => {
    const options: SimpleStreamOptions = { apiKey: "test-key", maxTokens: 4096, onPayload: (payload) => {
      resolve(payload);
      throw new Error("payload captured");
    } };
    stream(model, context, options, ["text", "image"]).result()
      .then((message) => reject(new Error(message.errorMessage ?? "no payload")), reject);
  });
}

/** Provider rules, checked on the wire format alone so the check shares no code with the fix. */
export function wireProblems(api: WireApi, payload: any): string[] {
  const problems: string[] = [];
  const seen = new Set<string>();
  let waiting: string[] = [];
  const calls = (ids: string[]) => {
    for (const id of ids) {
      if (seen.has(id)) problems.push(`duplicate call id: ${id}`);
      seen.add(id);
    }
    waiting.push(...ids);
  };
  const answer = (id: string) => {
    const index = waiting.indexOf(id);
    if (index < 0) problems.push(`result without call: ${id}`);
    else waiting.splice(index, 1);
  };
  const close = () => {
    for (const id of waiting) problems.push(`call without result: ${id}`);
    waiting = [];
  };
  if (api === "anthropic-messages") {
    for (const message of payload.messages) {
      const blocks: any[] = Array.isArray(message.content) ? message.content : [];
      if (message.role === "user") for (const block of blocks) if (block.type === "tool_result") answer(block.tool_use_id);
      close();
      calls(blocks.filter((block) => block.type === "tool_use").map((block) => block.id));
    }
  } else if (api === "openai-completions") {
    for (const message of payload.messages) {
      if (message.role === "tool") { answer(message.tool_call_id); continue; }
      close();
      calls((message.tool_calls ?? []).map((item: any) => item.id));
    }
  } else if (api === "openai-responses") {
    for (const item of payload.input) {
      if (item.type === "function_call") calls([item.call_id]);
      else if (item.type === "function_call_output") answer(item.call_id);
      else if (item.role === "user") close();
    }
  } else {
    // Gemini matches by position: a model turn's calls and the next turn's responses must be equal in number.
    let expected = 0;
    for (const content of payload.contents) {
      const responses = content.parts.filter((part: any) => part.functionResponse).length;
      if (responses !== expected) problems.push(`expected ${expected} responses, got ${responses}`);
      expected = content.parts.filter((part: any) => part.functionCall).length;
    }
    if (expected) problems.push(`${expected} calls without responses`);
  }
  close();
  return problems;
}
