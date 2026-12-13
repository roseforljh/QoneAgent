import { compact, convertToLlm, generateSummary, serializeConversation, type ExtensionFactory } from "@earendil-works/pi-coding-agent";

type StreamFn = Parameters<typeof compact>[7];
type Message = Parameters<typeof generateSummary>[0][number];

/** Serialized summary prompts measure about 3.3 characters per token on CJK-heavy transcripts. */
const CHARS_PER_TOKEN = 3;

const estimate = (text = "") => Math.ceil(text.length / CHARS_PER_TOKEN);
const messageTokens = (message: Message) => estimate(serializeConversation(convertToLlm([message])));

/** Discovery schemas are available again by name. Project only the summary input;
 * never edit a retained message or a tool's actual execution result. */
function forSummary(message: Message): Message {
  if (message.role !== "toolResult" || message.toolName !== "tool_search" || message.isError) return message;
  const names = (message.details as { matches?: unknown } | undefined)?.matches;
  if (!Array.isArray(names) || !names.length || !names.every(name => typeof name === "string")) return message;
  return { ...message, content: [{ type: "text", text: `Discovered (tool_search for schemas): ${names.join(", ")}` }] };
}

/**
 * Pi summarizes everything before the cut point in a single request. History restored from a
 * larger-context model can exceed the current model's window, and that request then fails every
 * time. Split it into chunks of half the window, folding each summary into the next request.
 */
export function chunkedCompactionExtension(stream: () => StreamFn | undefined): ExtensionFactory {
  return (pi) => {
    pi.on("session_before_compact", async ({ preparation, customInstructions, signal }, ctx) => {
      const model = ctx.model;
      if (!model?.contextWindow) return;
      const budget = Math.floor(model.contextWindow / 2);
      preparation.messagesToSummarize = preparation.messagesToSummarize.map(forSummary);
      preparation.turnPrefixMessages = preparation.turnPrefixMessages.map(forSummary);
      const messages = [...preparation.messagesToSummarize, ...preparation.turnPrefixMessages];
      const sizes = messages.map(messageTokens);
      if (sizes.reduce((sum, size) => sum + size, estimate(preparation.previousSummary)) <= budget) return;

      const chunks: Message[][] = [[]];
      let used = 0;
      messages.forEach((message, index) => {
        if (used + sizes[index]! > budget && chunks.at(-1)!.length) { chunks.push([]); used = 0; }
        chunks.at(-1)!.push(message);
        used += sizes[index]!;
      });

      const auth = await ctx.modelRegistry.getApiKeyAndHeaders(model);
      if (!auth.ok) throw new Error(auth.error);
      const requestModel = auth.baseUrl ? { ...model, baseUrl: auth.baseUrl } : model;
      // A null header value means "remove this header"; the summary request has nothing to remove it from.
      const headers = auth.headers && Object.fromEntries(Object.entries(auth.headers).filter((entry): entry is [string, string] => entry[1] !== null));
      let summary = preparation.previousSummary;
      for (const chunk of chunks.slice(0, -1)) {
        summary = await generateSummary(chunk, requestModel, undefined, auth.apiKey, headers, signal,
          customInstructions, summary, ctx.thinkingLevel, stream(), auth.env);
      }
      // The last chunk goes through Pi's own compact so file lists, usage and the kept boundary stay Pi's.
      return {
        compaction: await compact({ ...preparation, messagesToSummarize: chunks.at(-1)!, turnPrefixMessages: [], isSplitTurn: false, previousSummary: summary },
          requestModel, auth.apiKey, headers, customInstructions, signal, ctx.thinkingLevel, stream(), auth.env),
      };
    });
  };
}
