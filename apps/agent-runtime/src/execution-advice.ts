import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FailureFeedback, type ExecutionAdvice } from "./execution-feedback.js";
import { ExecutionRepairs, searchKey, type ExecutionExperience } from "./execution-repairs.js";
import { unclosedGroup } from "./codemode-grep.js";

/** Nested calls have no model-visible result of their own. Deliver their specific
 * diagnosis on the parent instead of adding another tip for the propagated error. */
export function executionAdviceExtension(find: ExecutionAdvice, learning?: () => ExecutionExperience | undefined): ExtensionFactory {
  return (pi) => {
    let feedback = new FailureFeedback();
    let repairs: ExecutionRepairs | undefined;
    const pending = new Map<string, Set<string>>();
    let literalReported = false;
    pi.on("before_agent_start", () => {
      feedback = new FailureFeedback(); pending.clear(); repairs = undefined; literalReported = false;
    });
    pi.on("tool_call", (event, { model, cwd }) => {
      if (event.toolName !== "grep" && event.toolName !== "edit" && event.toolName !== "read") return;
      repairs?.start(event.toolCallId);
      if (!model || event.toolName !== "grep" || event.input.literal !== undefined) return;
      const { pattern } = event.input;
      if (typeof pattern !== "string" || pattern.includes("|") || !unclosedGroup(pattern)) return;
      if (learning?.()?.verifiedLiteral(model.provider, model.id, searchKey(cwd, event.input))) {
        event.input.literal = true;
        if (!literalReported) pending.set(event.toolCallId, new Set(["Using verified literal search for an unclosed regex group."]));
      }
    });
    pi.on("tool_result", (event, { model, cwd }) => {
      if (model && (event.toolName === "edit" || event.toolName === "grep" || event.toolName === "read") &&
        (repairs || event.isError)) {
        const experience = learning?.();
        if (experience) (repairs ??= new ExecutionRepairs(cwd)).observe(event, model.provider, model.id, experience);
        else repairs = undefined;
      }
      const nested = pending.get(event.toolCallId);
      pending.delete(event.toolCallId);
      if (nested && event.toolName === "grep") {
        if (event.isError || literalReported) return;
        literalReported = true;
      }
      const notes = nested ?? new Set<string>();
      if (event.isError && !nested) {
        const note = feedback.failed(event.toolName, event.input, event,
          model ? (tool, reason, args) => find(model.provider, model.id, tool, reason, args) : undefined);
        if (note) notes.add(note);
      }
      if (!notes.size) return;
      const owner = event.parentToolCallId;
      if (owner) {
        pending.set(owner, new Set([...pending.get(owner) ?? [], ...notes]));
        return;
      }
      return {
        content: [...event.content, { type: "text", text: [...notes].join("\n") }],
        structuredContent: event.structuredContent,
      };
    });
  };
}
