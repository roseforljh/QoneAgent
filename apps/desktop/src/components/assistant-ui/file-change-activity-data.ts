import { toolFileChanges, type ToolFileChange } from "@qone/protocol";
import { parsePatch } from "diff";
import { detectToolPreview } from "./tool-preview";
import { detectToolPresentation, splitMutationPatch, toolArg, toolDiffStats, toolMutationPresentations, type ToolPresentation } from "./tool-presentation";

export type FileChangeKind = "created" | "edited" | "deleted";
export interface FileChangeActivity {
  path: string;
  changeKind?: FileChangeKind;
  presentation?: ToolPresentation;
}

/** Only an applied change warrants a diff disclosure. A preview can still show live counts. */
export function hasAppliedChange({ changeKind, presentation }: FileChangeActivity): boolean {
  if (!changeKind || presentation?.kind !== "diff") return false;
  if (changeKind !== "edited") return true;
  if (!presentation.patch) return presentation.oldFile?.content !== presentation.newFile?.content;
  const stat = toolDiffStats(presentation);
  return Boolean(stat && (stat.added || stat.removed));
}

/** Null means absence; a write operation alone cannot prove file creation. */
export function fileChangeKind(change: ToolFileChange): FileChangeKind {
  if ("oldContent" in change) return change.oldContent === null ? "created" : change.newContent === null ? "deleted" : "edited";
  try {
    const patch = parsePatch(change.patch)[0];
    return patch?.oldFileName === "/dev/null" ? "created" : patch?.newFileName === "/dev/null" ? "deleted" : "edited";
  } catch { return "edited"; }
}

/** A failed call's own error text, without the file evidence of files it did write. */
export function failureResult(result: unknown): unknown {
  let parsed = result;
  if (typeof parsed === "string") try { parsed = JSON.parse(parsed); } catch { return result; }
  const content = parsed && typeof parsed === "object" ? (parsed as { content?: unknown }).content : undefined;
  return content === undefined ? result : { content };
}

/** Per-operation entries, independent of completed-run summary ownership. */
export function toolFileActivities(toolName: string, result: unknown, args: unknown, status: string): FileChangeActivity[] {
  const evidence = toolFileChanges(result);
  if (evidence.length) return evidence.flatMap((change) => {
    const presentation = detectToolPresentation(toolName, { details: { fileChanges: [change] } });
    if (presentation.kind !== "diff") return [];
    return splitMutationPatch(presentation).map((item) => ({ path: item.name ?? change.path, changeKind: fileChangeKind(change), presentation: item }));
  });
  if (toolName !== "edit" && toolName !== "write") return [];
  if (status === "success") {
    const changes = toolMutationPresentations(toolName, result, args);
    if (changes.length) return changes.flatMap((presentation) => presentation.name ? [{ path: presentation.name, changeKind: "edited" as const, presentation }] : []);
  }
  const path = toolArg(args, "path");
  if (!path) return [];
  // Arguments are a preview only, never an applied diff after failure or a
  // fabricated baseline for a legacy write that has already completed.
  return [{ path, presentation: status === "failed" || status === "success" ? undefined : detectToolPreview(toolName, args) }];
}
