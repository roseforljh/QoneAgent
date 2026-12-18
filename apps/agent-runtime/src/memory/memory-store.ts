import { createHash } from "node:crypto";
import type { SettingsRepo } from "@qone/database";
import { MEMORY_PREFERENCE_MAX_LENGTH, MEMORY_AUTOMATIC_PREFERENCES_PER_SCOPE, type MemoryNoteInfo, type MemoryObservationInfo, type MemoryPageInfo, type MemoryPreferenceScope, type MemoryStateInfo, type MemorySummaryInfo } from "@qone/protocol";
import { runtimeError } from "../runtime-localization.js";
import type { StoredAutomaticPreference } from "./memory-automatic-preferences.js";
import type { StoredSessionChunks } from "./memory-chunks.js";
import type { ExperienceEntry } from "./memory-experience.js";

export const MEMORY_SOURCE_WINDOW_MS = 30 * 24 * 60 * 60_000;

/** Unicode code points, so emoji are not counted twice. */
export const chars = (text: string) => Array.from(text).length;
export const takeChars = (text: string, max: number) => Array.from(text).slice(0, Math.max(0, max)).join("");

// Known credential shapes and explicit secret fields only; this cannot recognize every secret.
const SENSITIVE = /(\b(?:sk|ghp|github_pat)[-_][A-Za-z0-9_-]{8,}|\bAKIA[A-Z0-9]{16}\b|\bBearer\s+\S+|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|(?:api[_ -]?key|secret|password|passwd|access[_ -]?token|cookie|密码|密钥|验证码|银行卡(?:号)?)\s*[:：=]\s*\S+)/gi;
const FORGED_BOUNDARY = /<\/?\s*qone-memory\b/gi;

const normalize = (content: string) => content.replace(/\r\n?/g, "\n").trim();
export const preferenceContentKey = (text: string, workspaceId?: string) => createHash("sha256")
  .update(JSON.stringify([workspaceId, text.replace(/\s+/gu, " ").trim().toLowerCase()])).digest("hex");

/** Model output is not rejected wholesale; credentials and forged boundaries are replaced. */
export function redactMemory(content: string): string {
  return normalize(content).replace(SENSITIVE, "[REDACTED]").replace(FORGED_BOUNDARY, "[tag]");
}

/** Every write path shares this check; prompts and model promises cannot replace it. */
export function validateMemory(content: string): string {
  const value = normalize(content);
  if (!value) throw runtimeError("memory.empty");
  if (new RegExp(SENSITIVE.source, "i").test(value)) throw runtimeError("memory.sensitive");
  if (new RegExp(FORGED_BOUNDARY.source, "i").test(value)) throw runtimeError("memory.forged_boundary");
  return value;
}

interface Settings { enabled: boolean; version: number }
interface Overview { content: string; generatedAt: number; fingerprint: string; automaticPreferences?: StoredAutomaticPreference[] }
interface Stats { calls: number; tokens: number }
// Old numbers count loose pairs. New reviews count only strict matches after that legacy boundary.
type ExperienceCursor = Record<string, number | { legacy: number; reviewed: number }>;

const KEY = {
  settings: "memory.settings",
  notes: "memory.notes",
  summaries: "memory.summaries",
  overview: "memory.overview",
  observations: "memory.observations",
  pages: "memory.pages",
  chunks: "memory.chunks",
  reviewed: "memory.reviewedPreferences",
  experiences: "memory.experiences",
  experienceCursor: "memory.experienceCursor",
  stats: "memory.stats",
} as const;

/**
 * All memory data lives in the runtime database because it is derived from
 * local sessions. `version` advances whenever the user changes permission or
 * content, so a slow background task holding an older version cannot write back.
 */
export class MemoryStore {
  private cachedVersion = -1;
  private parsedCache = new Map<string, unknown>();

  constructor(private repo: SettingsRepo) {}

  private repoVersion(): number {
    return typeof (this.repo as { version?: () => number }).version === "function"
      ? (this.repo as { version: () => number }).version()
      : -1;
  }

  private readCached<T>(key: string): T | undefined {
    const version = this.repoVersion();
    if (version < 0) return this.repo.get<T>(key);
    if (this.cachedVersion !== version) {
      this.cachedVersion = version;
      this.parsedCache.clear();
    }
    if (this.parsedCache.has(key)) return this.parsedCache.get(key) as T | undefined;
    const value = this.repo.get<T>(key);
    this.parsedCache.set(key, value);
    return value;
  }

  /** 对外暴露当前底层设置版本号，便于上层按版本复用检索文档集与索引。 */
  storageVersion(): number {
    return this.repoVersion();
  }

  settings(): Settings {
    const value = this.readCached<Partial<Settings>>(KEY.settings);
    return { enabled: value?.enabled === true, version: Number(value?.version) || 0 };
  }

  authorized(version: number): boolean {
    const settings = this.settings();
    return settings.enabled && settings.version === version;
  }

  private advance(enabled = this.settings().enabled) {
    this.repo.set(KEY.settings, { enabled, version: this.settings().version + 1 });
  }

  setEnabled(enabled: boolean): boolean {
    if (this.settings().enabled === enabled) return false;
    this.advance(enabled);
    return true;
  }

  notes(): MemoryNoteInfo[] {
    return this.readCached<MemoryNoteInfo[]>(KEY.notes) ?? [];
  }

  /** Model writes pass the version they were authorized with; manual edits do not need it. */
  saveNote(content: string, options: { id?: string; origin?: MemoryNoteInfo["origin"]; version?: number; preference?: MemoryNoteInfo["preference"] | null } = {}): MemoryNoteInfo {
    if (options.version !== undefined && !this.authorized(options.version)) throw runtimeError("memory.stale");
    const value = validateMemory(content);
    const notes = this.notes();
    const old = options.id ? notes.find((note) => note.id === options.id) : undefined;
    if (options.id && !old) throw runtimeError("memory.deleted");
    const preference = options.preference === undefined ? old?.preference : options.preference ?? undefined;
    const sameScope = (note: MemoryNoteInfo) => Boolean(note.preference) === Boolean(preference) && note.preference?.workspaceId === preference?.workspaceId;
    const duplicate = notes.find((note) => note.id !== options.id && sameScope(note) && note.content === value);
    if (duplicate) {
      if (old) throw runtimeError("memory.duplicate");
      return duplicate;
    }
    if (old?.content === value && sameScope(old)) return old;
    if (preference && chars(value) > MEMORY_PREFERENCE_MAX_LENGTH) {
      throw runtimeError("memory.preference_length", { limit: MEMORY_PREFERENCE_MAX_LENGTH });
    }
    const now = Math.max(Date.now(), (old?.updatedAt ?? 0) + 1);
    const saved: MemoryNoteInfo = { id: old?.id ?? crypto.randomUUID(), content: value, origin: old?.origin ?? options.origin ?? "manual", createdAt: old?.createdAt ?? now, updatedAt: now, ...(preference && { preference }) };
    this.repo.set(KEY.notes, old ? notes.map((note) => note.id === saved.id ? saved : note) : [saved, ...notes]);
    if (options.version === undefined) this.advance();
    return saved;
  }

  deleteNote(id: string, version?: number) {
    if (version !== undefined && !this.authorized(version)) throw runtimeError("memory.stale");
    const notes = this.notes();
    const note = notes.find((item) => item.id === id);
    if (!note) throw runtimeError("memory.deleted");
    this.repo.set(KEY.notes, notes.filter((note) => note.id !== id));
    this.advance();
  }

  /** Includes blank summaries: they remember the source time so unchanged chats are not re-summarized. */
  allSummaries() {
    return this.readCached<Record<string, MemorySummaryInfo & { forgotten?: boolean }>>(KEY.summaries) ?? {};
  }

  summaries(): MemorySummaryInfo[] {
    return Object.values(this.allSummaries()).filter((item) => item.content).sort((a, b) => b.sourceUpdatedAt - a.sourceUpdatedAt || a.id.localeCompare(b.id));
  }

  summary(id: string): MemorySummaryInfo | undefined {
    const item = this.allSummaries()[id];
    return item?.content ? item : undefined;
  }

  putSummaries(items: Record<string, MemorySummaryInfo>) {
    this.repo.set(KEY.summaries, items);
  }

  /**
   * Deleting a chat memory keeps its source time with empty content, so the
   * same chat is not summarized again until it gets new messages.
   */
  forgetSummary(id: string) {
    const all = this.allSummaries();
    const old = all[id];
    if (!old) throw runtimeError("memory.deleted");
    const tombstone = { ...old, content: "", forgotten: true, generatedAt: Math.max(Date.now(), old.generatedAt + 1) };
    this.putSummaries({ ...all, [id]: tombstone });
    const chunks = this.allChunks();
    if (id in chunks) {
      const { [id]: _removed, ...rest } = chunks;
      this.putChunks(rest);
    }
    this.advance();
  }

  overview(): Overview | undefined {
    const value = this.readCached<Overview>(KEY.overview);
    return value?.content ? value : undefined;
  }

  setOverview(value: Overview | undefined) {
    this.repo.set(KEY.overview, value ?? null);
  }

  observations(): MemoryObservationInfo[] {
    return this.readCached<MemoryObservationInfo[]>(KEY.observations) ?? [];
  }

  setObservations(items: MemoryObservationInfo[]) {
    this.repo.set(KEY.observations, items);
  }

  pages(): MemoryPageInfo[] {
    return this.readCached<MemoryPageInfo[]>(KEY.pages) ?? [];
  }

  page(slug: string): MemoryPageInfo | undefined {
    return this.pages().find((item) => item.slug === slug);
  }

  setPages(items: MemoryPageInfo[]) {
    this.repo.set(KEY.pages, items);
  }

  /** Procedures distilled from execution contrasts, delivered as on-demand skills. */
  experiences(): ExperienceEntry[] {
    return this.readCached<ExperienceEntry[]>(KEY.experiences) ?? [];
  }

  setExperiences(items: ExperienceEntry[]) {
    this.repo.set(KEY.experiences, items);
  }

  /** A user deletion: advancing the version discards any reflection already in flight, so it cannot write the entry back. */
  deleteExperience(workspaceId: string, slug: string): ExperienceEntry[] {
    const entries = this.experiences();
    const next = entries.filter((entry) => entry.workspaceId !== workspaceId || entry.slug !== slug);
    if (next.length === entries.length) throw runtimeError("memory.deleted");
    this.setExperiences(next);
    this.advance();
    return next;
  }

  /** Contrasts already reviewed per conversation, so unchanged evidence is never reflected twice. */
  experienceCursor(): ExperienceCursor {
    return this.readCached<ExperienceCursor>(KEY.experienceCursor) ?? {};
  }

  setExperienceCursor(value: ExperienceCursor) {
    this.repo.set(KEY.experienceCursor, value);
  }

  allChunks(): Record<string, StoredSessionChunks> {
    // 分块历史体积较大且仅后台增量摘要时读取，不常驻解析缓存。
    return this.repo.get<Record<string, StoredSessionChunks>>(KEY.chunks) ?? {};
  }

  chunks(sessionId: string): StoredSessionChunks | undefined {
    return this.allChunks()[sessionId];
  }

  putChunks(items: Record<string, StoredSessionChunks>) {
    this.repo.set(KEY.chunks, items);
  }

  automaticPreferences(isLive: (item: StoredAutomaticPreference) => boolean = () => true): StoredAutomaticPreference[] {
    // Legacy suggestions were drafted for review, not automatic delivery. The updated
    // consolidation prompt changes the fingerprint and regenerates the preferences.
    const automatic = this.overview()?.automaticPreferences;
    if (!automatic?.length) return [];
    const suppressed = new Set(this.readCached<string[]>(KEY.reviewed));
    const pinned = new Set(this.notes().flatMap(({ content, preference }) => preference ? [preferenceContentKey(content, preference.workspaceId)] : []));
    const counts = new Map<string | undefined, number>();
    const summaries = this.allSummaries();
    const recent = Date.now() - MEMORY_SOURCE_WINDOW_MS;
    return automatic.filter((item) => {
      const { workspaceId } = item.preference;
      const count = counts.get(workspaceId) ?? 0;
      if (count >= MEMORY_AUTOMATIC_PREFERENCES_PER_SCOPE || pinned.has(item.id) || item.keys.some((key) => suppressed.has(key))
        || !item.sources.every(({ id }) => summaries[id]?.content && summaries[id].sourceUpdatedAt > recent) || !isLive(item)) return false;
      counts.set(workspaceId, count + 1);
      return true;
    });
  }

  editAutomaticPreference(id: string, value: { content: string; preference: MemoryPreferenceScope } | null,
    isLive: (item: StoredAutomaticPreference) => boolean) {
    this.repo.transaction(() => {
      const overview = this.overview();
      const item = this.automaticPreferences(isLive).find((entry) => entry.id === id);
      if (!overview || !item) throw runtimeError("memory.automatic_preference_unavailable");
      if (value) this.saveNote(value.content, { preference: value.preference });
      const suppressed = new Set(this.readCached<string[]>(KEY.reviewed));
      item.keys.forEach((key) => suppressed.add(key));
      this.repo.set(KEY.reviewed, [...suppressed]);
      this.setOverview({ ...overview, automaticPreferences: overview.automaticPreferences?.filter((entry) => entry.id !== id) });
      this.advance();
    });
  }

  recordCall(tokens: number) {
    const stats = this.repo.get<Stats>(KEY.stats) ?? { calls: 0, tokens: 0 };
    this.repo.set(KEY.stats, { calls: stats.calls + 1, tokens: stats.tokens + Math.max(0, tokens) });
  }

  state(isLive?: (item: StoredAutomaticPreference) => boolean): MemoryStateInfo {
    const stats = this.repo.get<Stats>(KEY.stats) ?? { calls: 0, tokens: 0 };
    const overview = this.overview();
    const summaries = this.summaries();
    const observations = this.observations();
    const pages = this.pages();
    return {
      enabled: this.settings().enabled,
      overview: overview && { content: overview.content, generatedAt: overview.generatedAt },
      summaries,
      notes: this.notes(),
      automaticPreferences: this.automaticPreferences(isLive).map(({ keys: _keys, ...item }) => item),
      observations,
      pages,
      experiences: this.experiences(),
      stats: {
        ...stats,
        lastUpdatedAt: Math.max(
          0,
          overview?.generatedAt ?? 0,
          ...summaries.map((item) => item.generatedAt),
          ...observations.map((item) => item.updatedAt),
          ...pages.map((item) => item.updatedAt),
        ),
      },
    };
  }
}
