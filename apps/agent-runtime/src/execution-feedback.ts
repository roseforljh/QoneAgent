import { failureReason, toolLabel, type Reason } from "./execution-recorder.js";
import { localAdvice } from "./memory/memory-incidents.js";

export type ExecutionAdvice = (provider: string, model: string, tool: string, reason: Reason, input: unknown) => string | undefined;
type Advice = (tool: string, reason: Reason, args: unknown) => string | undefined;

/** One actionable hint per symptom per run. A prior authorized failure can bring it
 * forward to the first retry; otherwise only use evidence from this run. */
export class FailureFeedback {
  private seen = new Set<string>();
  private delivered = new Set<string>();

  failed(tool: string, args: unknown, result: unknown, advice?: Advice): string | undefined {
    const reason = failureReason(result);
    if (!reason || reason === "nonzero-exit" || reason === "unclassified") return;
    const key = `${tool}\0${reason}`;
    if (this.delivered.has(key)) return;
    const repeated = this.seen.has(key);
    this.seen.add(key);
    const label = toolLabel(tool);
    const tip = advice?.(label, reason, args) ?? (repeated ? localAdvice(label, reason, args) : undefined);
    if (!tip) return;
    this.delivered.add(key);
    return `Execution tip: ${tip}`;
  }
}
