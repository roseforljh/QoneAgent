import { diffLines, type ChangeObject } from "diff";

export function countChanges(changes: ChangeObject<string>[]) {
  let added = 0;
  let removed = 0;
  for (const change of changes) {
    if (change.added) added += change.count;
    else if (change.removed) removed += change.count;
  }
  return { added, removed };
}

export function lineDiffStats(before: string, after: string) {
  return countChanges(diffLines(before, after));
}
