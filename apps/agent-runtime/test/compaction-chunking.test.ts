import { expect, test } from "bun:test";
import { chunkedCompactionExtension } from "../src/compaction-chunking.js";

test("summarizes history larger than the model window in chunks that each fit", async () => {
  let handler: any;
  chunkedCompactionExtension(() => stream as never)({ on: (_event: string, fn: unknown) => { handler = fn; } } as never);
  const prompts: string[] = [];
  const stream = async (_model: unknown, context: { messages: unknown[] }) => {
    prompts.push(JSON.stringify(context.messages));
    return { result: async () => ({ role: "assistant", content: [{ type: "text", text: `summary-${prompts.length}` }], stopReason: "stop", usage: {} }) };
  };
  const messages = Array.from({ length: 12 }, (_, i) => ({ role: "user", content: [{ type: "text", text: `turn ${i} ${"x".repeat(900)}` }], timestamp: i }));
  const result = await handler({
    preparation: { firstKeptEntryId: "keep", messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 5000, fileOps: { read: new Set(), written: new Set(), edited: new Set() }, settings: {} },
    signal: new AbortController().signal,
  }, { model: { provider: "p", id: "m", api: "openai-responses", contextWindow: 2000, reasoning: false }, modelRegistry: { getApiKeyAndHeaders: async () => ({ ok: true }) } });

  expect(prompts.length).toBeGreaterThan(1);
  for (const prompt of prompts) expect(prompt.length / 3).toBeLessThan(2000);
  expect(prompts[1]).toContain("summary-1");
  expect(prompts.at(-1)).toContain("turn 11");
  expect(result.compaction).toMatchObject({ summary: expect.stringContaining(`summary-${prompts.length}`), firstKeptEntryId: "keep", tokensBefore: 5000 });
});

test("leaves history that fits to Pi's default compaction", async () => {
  let handler: any;
  chunkedCompactionExtension(() => undefined)({ on: (_event: string, fn: unknown) => { handler = fn; } } as never);
  const result = await handler({
    preparation: { messagesToSummarize: [{ role: "user", content: [{ type: "text", text: "short" }], timestamp: 1 }], turnPrefixMessages: [] },
  }, { model: { contextWindow: 272000 } });
  expect(result).toBeUndefined();
});
