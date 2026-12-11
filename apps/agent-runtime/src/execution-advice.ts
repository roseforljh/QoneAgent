import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FailureFeedback } from "./execution-feedback.js";

/** Failure feedback for Pi runs, delivered on the failed result itself, never on a success. */
export function executionAdviceExtension(find: (provider: string, model: string, tool: string, input: unknown) => string | undefined): ExtensionFactory {
  return (pi) => {
    let feedback = new FailureFeedback();
    const pending = new Map<string, string[]>();
    pi.on("before_agent_start", () => { feedback = new FailureFeedback(); pending.clear(); });
    pi.on("tool_result", (event, { model }) => {
      const note = event.isError
        ? feedback.failed(event.toolName, event.input, event, model ? (tool, args) => find(model.provider, model.id, tool, args) : undefined)
        : undefined;
      // Nested calls do not have their own model-visible result. Append to the outer result.
      const owner = event.parentToolCallId?.split("/")[0];
      if (owner) {
        if (note) pending.set(owner, [...pending.get(owner) ?? [], note]);
        return;
      }
      const notes = [...pending.get(event.toolCallId) ?? [], ...note ? [note] : []];
      pending.delete(event.toolCallId);
      if (!notes.length) return;
      return {
        content: [...event.content, { type: "text", text: notes.join("\n") }],
        structuredContent: event.structuredContent,
      };
    });
  };
}
