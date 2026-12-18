import type { MemoryExperienceInfo as Entry } from "@qone/protocol";
import { MEMORY_SOURCE_WINDOW_MS } from "./memory-store.js";
import { tokenize } from "./memory-retrieval.js";

export const EXPERIENCES_PER_WORKSPACE = 12;
const normalized = (s: string) => s.trim().replace(/\s+/gu, " ");

/** Never merge solely because two tasks use the same tool or touch the same project. */
export function sameProcedure(a: Entry, b: Entry): boolean {
  if (a.workspaceId !== b.workspaceId) return false;
  if (a.slug === b.slug || normalized(a.skill) === normalized(b.skill)) return true;
  // Matching both sides of a correction plus the same procedure is stronger than title similarity.
  const quotes = new Set(a.evidence.map(normalized));
  if (new Set(b.evidence.map(normalized).filter(q => quotes.has(q))).size < 2) return false;
  const left = new Set(tokenize(a.skill)), right = new Set(tokenize(b.skill));
  const common = [...left].filter(word => right.has(word)).length;
  return common > 0 && common * 2 > Math.max(left.size, right.size);
}

/** Keep new verified facts first. A repeated example in one conversation is not independent evidence. */
export function reviseExperience(old: Entry, fresh: Entry): Entry {
  const sourceIds = [...new Set([...old.sourceIds, ...fresh.sourceIds])];
  const evidence = [...new Set([...fresh.evidence, ...old.evidence])].slice(0, 8);
  return { ...old, ...fresh, slug: old.slug, createdAt: Math.min(old.createdAt, fresh.createdAt), sourceIds, evidence };
}

function value(entry: Entry, now: number) {
  const { succeeded = 0, failed = 0, lastUsedAt = 0 } = entry.feedback ?? {};
  const elapsed = Math.max(0, now - Math.max(entry.updatedAt, lastUsedAt));
  // A passive reminder is not a success. Age in the same windows used for sourcing memory.
  return (entry.sourceIds.length + succeeded) / (1 + failed + elapsed / MEMORY_SOURCE_WINDOW_MS);
}

/** Reversible demotion: never evict history just to meet the active prompt budget. */
export function rankExperiences(entries: readonly Entry[], now: number): Entry[] {
  const active = new Set<Entry>();
  const candidates = new Set<Entry>();
  const groups = new Map<string, Entry[]>();
  for (const entry of entries) {
    const group = groups.get(entry.workspaceId);
    if (group) group.push(entry);
    else groups.set(entry.workspaceId, [entry]);
  }
  for (const group of groups.values()) {
    group.sort((a, b) => value(b, now) - value(a, now) || b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug));
    let live = 0, pending = 0;
    for (const item of group) {
      const stats = item.feedback;
      if (stats && stats.failed > stats.succeeded + 1 && (stats.lastUsedAt ?? 0) >= item.updatedAt) continue;
      if (item.sourceIds.length < 2 || item.confidence === "low") {
        if (pending++ < EXPERIENCES_PER_WORKSPACE) candidates.add(item);
      } else if (live++ < EXPERIENCES_PER_WORKSPACE) active.add(item);
    }
  }
  return entries.map(item => {
    const stage = active.has(item) ? "active" : candidates.has(item) ? "candidate" : "archived";
    return item.stage === stage ? item : { ...item, stage };
  });
}

/** One local migration for pre-candidate data. Keep distinct procedures even when descriptions overlap. */
export function migrateExperiences(entries: Entry[], now: number): Entry[] {
  if (entries.every(item => item.stage)) return entries;
  const merged: Entry[] = [];
  for (const item of [...entries].sort((a, b) => a.updatedAt - b.updatedAt)) {
    const index = merged.findIndex(old => sameProcedure(old, item));
    if (index < 0) merged.push({ ...item, sourceIds: [...new Set(item.sourceIds)] });
    else merged[index] = reviseExperience(merged[index]!, item);
  }
  return rankExperiences(merged, now);
}
