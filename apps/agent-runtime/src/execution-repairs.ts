import { createHash } from "node:crypto";
import type { ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { failureReason } from "./execution-recorder.js";
import type { ExecutionStats } from "./execution-stats.js";

export type ExecutionExperience = Pick<ExecutionStats, "confirmRepair" | "saveFix" | "fixes" | "saveOptions" | "options">;

// Keep tentative fingerprints in RAM. A later success on an unrelated target
// (or a parallel call already in flight when the failure arrived) proves nothing.
export class ExecutionRepairs {
  private pending = new Map<string, { at: number; failed: number; original?: string; target?: string; read?: number }>();
  private starts = new Map<string, number>();
  // Parallel calls can finish in the same millisecond. Only event order proves causality.
  private order = 0;

  constructor(private now = Date.now) {}

  start(id: string) {
    if (this.pending.size) this.starts.set(id, ++this.order);
  }

  observe(event: ToolResultEvent, provider: string, model: string, experience: ExecutionExperience) {
    const started = this.starts.get(event.toolCallId) ?? 0;
    this.starts.delete(event.toolCallId);
    const { toolName, input, isError } = event;
    if ((!isError && !started) || (toolName !== "edit" && toolName !== "read")) return;
    const key = (...fields: unknown[]) => createHash("sha256").update(JSON.stringify([provider, model, input.path, ...fields])).digest("hex");
    if (typeof input.path !== "string") return;
    const id = key("edit");
    const before = this.pending.get(id);
    if (toolName === "read") {
      if (before && !isError && started > before.failed) before.read = ++this.order;
      return;
    }
    if (!Array.isArray(input.edits) || input.edits.length !== 1) return;
    const edit = input.edits[0];
    if (typeof edit?.oldText !== "string" || typeof edit.newText !== "string" || !edit.newText) return;
    const target = key("edit", edit.newText);
    if (isError && failureReason(event) === "edit-mismatch") {
      this.pending.set(id, { at: this.now(), failed: ++this.order, target, original: key(edit.oldText) });
    } else if (!isError && before?.read && started > before.read && before.target === target &&
      before.original !== key(edit.oldText) && (event.details as { fileChanges?: unknown[] })?.fileChanges?.length) {
      this.pending.delete(id);
      experience.confirmRepair(provider, model, "fresh-edit", before.at);
    }
  }
}
