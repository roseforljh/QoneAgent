import { failureReason, toolLabel } from "./execution-recorder.js";

type Advice = (tool: string, args: unknown) => string | undefined;

/**
 * Feedback appended to a failed tool result while the model decides its retry:
 * the learned advice for that tool once per run, and a warning when the same tool
 * fails the same way again in this run.
 */
export class FailureFeedback {
  private counts = new Map<string, number>();
  private delivered = new Set<string>();

  failed(tool: string, args: unknown, result: unknown, advice?: Advice): string | undefined {
    const reason = failureReason(result);
    if (!reason) return undefined;
    const key = `${tool}\0${reason}`;
    const count = (this.counts.get(key) ?? 0) + 1;
    this.counts.set(key, count);
    const lines: string[] = [];
    const tip = advice?.(toolLabel(tool), args);
    if (tip && !this.delivered.has(tip)) {
      this.delivered.add(tip);
      lines.push(`Execution tip: ${tip}`);
    }
    if (count >= 2) {
      const next = reason === "edit-mismatch"
        ? "Read the current file content before editing again; earlier edits in this run may have changed it."
        : "Re-check the current state and the tool's argument schema, then change the input or the approach.";
      lines.push(`Repeated failure: ${tool} failed ${count} times in this run with the same kind of error (${reason}). Do not resend the same input. ${next}`);
    }
    return lines.length ? lines.join("\n") : undefined;
  }
}
