import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { FailureFeedback, type ExecutionAdvice } from "./execution-feedback.js";
import { ExecutionRepairs, type ExecutionExperience } from "./execution-repairs.js";
import { LearnedFixes } from "./learned-fixes.js";
import type { ExperienceRun } from "./memory/experience-run.js";

/** Nested calls have no model-visible result of their own. Deliver their specific
 * diagnosis on the parent instead of adding another tip for the propagated error. */
export function executionAdviceExtension(find: ExecutionAdvice, learning?: () => ExecutionExperience | undefined,
  run?: () => ExperienceRun | undefined): ExtensionFactory {
  return (pi) => {
    let feedback = new FailureFeedback();
    let repairs: ExecutionRepairs | undefined;
    let fixes = new LearnedFixes();
    const pending = new Map<string, Set<string>>();
    pi.on("before_agent_start", () => {
      feedback = new FailureFeedback(); fixes = new LearnedFixes(); pending.clear(); repairs = undefined;
    });
    pi.on("tool_call", (event, { model, cwd }) => {
      try { run?.()?.prepare(event.toolCallId, event.toolName, event.input); } catch { /* Advice never blocks execution. */ }
      if (event.toolName === "edit" || event.toolName === "read") repairs?.start(event.toolCallId);
      const experience = model ? learning?.() : undefined;
      const note = experience && fixes.prepare(event, cwd, experience);
      if (note) pending.set(event.toolCallId, new Set([`Execution tip: ${note}`]));
    });
    pi.on("tool_result", (event, { model, cwd }) => {
      const experience = model ? learning?.() : undefined;
      let learned: string | undefined;
      if (experience && model) {
        if (event.isError) learned = fixes.failed(event, experience);
        else fixes.succeeded(event, cwd, model.provider, model.id, experience);
      }
      if (model && (event.toolName === "edit" || event.toolName === "read") && (repairs || event.isError)) {
        if (experience) (repairs ??= new ExecutionRepairs()).observe(event, model.provider, model.id, experience);
        else repairs = undefined;
      }
      const notes = pending.get(event.toolCallId) ?? new Set<string>();
      const corrected = pending.delete(event.toolCallId);
      if (learned) notes.add(`Execution tip: ${learned}`);
      else if (event.isError && !corrected) {
        const note = feedback.failed(event.toolName, event.input, event,
          model ? (tool, reason, args) => find(model.provider, model.id, tool, reason, args) : undefined);
        if (note) notes.add(note);
      }
      try {
        const skill = run?.()?.finish(event.toolCallId, event.isError, event.content, event.details);
        if (skill) notes.add(skill);
      } catch { /* Memory outages cannot turn a successful action into a failure. */ }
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
