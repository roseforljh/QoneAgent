import { createHash } from "node:crypto";
import type { MemorySummaryInfo } from "@qone/protocol";
import conversationPrompt from "./prompts/conversation-memory.md" with { type: "text" };
import consolidationPrompt from "./prompts/memory-consolidation.md" with { type: "text" };
import { MEMORY_SOURCE_WINDOW_MS, redactMemory, takeChars, chars, type MemoryStore } from "./memory-store.js";
import { runtimeError } from "../runtime-localization.js";
import { parseAutomaticPreferences, type PreferenceEvidence } from "./memory-automatic-preferences.js";
import { applyObservationUpdates, formatObservationsForConsolidation, pruneObservations, type ObservationSourceRef } from "./memory-observations.js";
import { applyPageUpdates, formatPagesForConsolidation, projectPagesFromOverview, prunePages, type PageSourceRef } from "./memory-pages.js";
import { buildChunkSummaryPrompt, commitFrozenChunks, planFrozenAppend, questionOnlyAppend, type StoredSessionChunks, type TranscriptLine } from "./memory-chunks.js";
import { pruneExperiences, reflectExperience, type ExperienceOptions } from "./memory-experience.js";

export type MemoryComplete = (system: string, user: string, maxTokens: number, shrink?: (fraction: number) => string) => Promise<{ text: string; tokens: number }>;
type MemoryCall = (...args: Parameters<MemoryComplete>) => Promise<string>;

export interface MemoryCandidate { id: string; title: string; updatedAt: number; lastUserMessageAt?: number; active?: boolean; workspaceId?: string }
export interface MemorySource {
  /** Every conversation that may be summarized; excludes side chats and subagent runs. */
  candidates(): MemoryCandidate[];
  transcript(id: string): TranscriptLine[];
  exists?(id: string): boolean;
}

const PHASE1_LIMIT = 3;
const PHASE2_INPUTS = 40;
const EVIDENCE_CONVERSATIONS = 12;
const EVIDENCE_MESSAGES = 6;
const EVIDENCE_MESSAGE_LIMIT = 320;
const MAX_SUMMARY = 2_000;
const MAX_OVERVIEW = 6_000;
const TRANSCRIPT_HEAD = 6_000;
const TRANSCRIPT_TAIL = 10_000;
const LINE_LIMIT = 2_000;

// The chunk cursor may advance past the last content change after a rename.
const verifiedAt = (summary: MemorySummaryInfo, chunks?: StoredSessionChunks) =>
  Math.max(summary.sourceUpdatedAt, chunks?.sourceUpdatedAt ?? -Infinity);

/** Long chats keep their beginning and end, like Codex memory. */
export function renderTranscript(lines: { role: string; content: string }[]): string {
  const text = lines
    .filter((line) => (line.role === "user" || line.role === "assistant") && line.content.trim())
    .map((line) => `${line.role === "user" ? "User" : "AI"}: ${takeChars(line.content.trim(), LINE_LIMIT)}`)
    .join("\n\n");
  const total = chars(text);
  if (total <= TRANSCRIPT_HEAD + TRANSCRIPT_TAIL) return text;
  return takeChars(text, TRANSCRIPT_HEAD) + "\n\n[… middle of the conversation omitted …]\n\n" + Array.from(text).slice(total - TRANSCRIPT_TAIL).join("");
}

const stripFence = (text: string, lang: string) => text.trim().replace(new RegExp(`^\`\`\`(?:${lang})?\\s*`), "").replace(/\s*```$/, "").trim();

export function parseConversationSummary(output: string): { title: string; summary: string } {
  const root = JSON.parse(stripFence(output, "json")) as Record<string, unknown> | null;
  if (typeof root?.title !== "string" || typeof root.summary !== "string") throw new Error("Invalid conversation memory response");
  return { title: root.title.trim(), summary: root.summary.trim() };
}

/**
 * 两阶段记忆管线（融合 Frozen Append 分块、增量观察与主题页面）：
 * 1. 已结束会话按 Frozen Append 分块生成或增量合并任务摘要（每批最多 PHASE1_LIMIT 个）；
 * 2. 结合会话摘要、用户笔记与已有观察/页面，一次调用产出总览、自动偏好、增量观察与主题页面。
 */
export class MemoryConsolidator {
  /** When the last overview rebuild was sent to the model in this process. */
  private lastConsolidation?: number;
  private deferredUntil?: number;

  constructor(
    private store: MemoryStore,
    private source: MemorySource,
    private now: () => number = Date.now,
    private chunkMaxChars?: number,
    /** Minimum gap between overview rebuilds. */
    private consolidateIntervalMs = 0,
    /** Procedure learning from execution contrasts; absent when no trajectory source exists. */
    private experience?: ExperienceOptions,
  ) {}

  async runOnce(complete: MemoryComplete, version: number, signal?: AbortSignal): Promise<{ changed: boolean; more: boolean; retryAt?: number }> {
    if (signal?.aborted || !this.store.authorized(version)) return { changed: false, more: false };
    const call: MemoryCall = async (...args) => {
      signal?.throwIfAborted();
      const reply = await complete(...args);
      signal?.throwIfAborted();
      this.store.recordCall(reply.tokens);
      return reply.text;
    };
    const chunks = this.store.allChunks();
    const progress = await this.summarizeSettled(call, version, chunks);
    if (progress.more || signal?.aborted || !this.store.authorized(version)) return progress;
    const backfill = await this.backfillExperiences(call, version);
    if (backfill.more || signal?.aborted || !this.store.authorized(version)) return { changed: progress.changed || backfill.changed, more: backfill.more };
    const previous = this.lastConsolidation;
    try {
      const merged = await this.consolidate(call, version, chunks);
      return { changed: progress.changed || backfill.changed || merged, more: false, retryAt: this.deferredUntil };
    } catch (error) {
      // Yielding the local slot to a dictation must not consume the daily overview rebuild.
      if (signal?.aborted) this.lastConsolidation = previous;
      throw error;
    }
  }

  /**
   * Conversations summarized before procedure learning existed (or while it failed) are
   * reflected once, oldest first, so the per-workspace cap keeps the most recent lessons.
   * Fresh conversations are reflected as they are summarized, not here.
   */
  private async backfillExperiences(call: MemoryCall, version: number): Promise<{ changed: boolean; more: boolean }> {
    const options = this.experience;
    if (!options) return { changed: false, more: false };
    const time = this.now();
    const unseen = this.source.candidates()
      .filter((item) => item.workspaceId && !item.active && item.updatedAt > time - MEMORY_SOURCE_WINDOW_MS
        && !(item.id in this.store.experienceCursor()) && this.store.summary(item.id))
      .sort((a, b) => a.updatedAt - b.updatedAt);
    let changed = false, calls = 0;
    for (const item of unseen) {
      if (calls >= PHASE1_LIMIT) return { changed, more: true };
      const summary = this.store.summary(item.id);
      if (!summary) continue;
      const outcome = await reflectExperience(call, this.store, options, version,
        { id: item.id, title: summary.title, workspaceId: item.workspaceId! }, this.source.transcript(item.id), summary.content, time);
      if (!this.store.authorized(version)) return { changed, more: false };
      if (outcome !== "skipped") calls++;
      if (outcome === "learned") changed = true;
    }
    return { changed, more: false };
  }

  private async summarizeSettled(call: MemoryCall, version: number, chunks: Record<string, StoredSessionChunks>) {
    const time = this.now();
    const candidates = this.source.candidates();
    const live = new Set(candidates.map((item) => item.id));
    const all = this.store.allSummaries();
    // 删除已移除会话的摘要与分块，Phase 2 同步清理下游引用
    const kept = Object.fromEntries(Object.entries(all).filter(([id]) => live.has(id)));
    let changed = Object.keys(kept).length !== Object.keys(all).length;
    if (changed) this.store.putSummaries(kept);
    const removed = Object.keys(chunks).filter(id => !live.has(id));
    if (removed.length) {
      for (const id of removed) delete chunks[id];
      this.store.putChunks(chunks);
      changed = true;
    }
    // A deleted chat, or a chat whose memory the user forgot, no longer backs a learned procedure.
    if (this.experience && pruneExperiences(this.store, new Set(candidates.filter((item) => !kept[item.id]?.forgotten).map((item) => item.id)), this.experience.root, time)) changed = true;
    const pending = candidates.filter((item) => {
      if (item.active || item.updatedAt <= time - MEMORY_SOURCE_WINDOW_MS) return false;
      const summary = kept[item.id];
      if (!summary) return true;
      // A pending batch or a rename must not bring back a summary the user just deleted.
      if (summary.forgotten && item.lastUserMessageAt !== undefined && item.lastUserMessageAt <= summary.generatedAt) return false;
      return verifiedAt(summary, chunks[item.id]) < item.updatedAt;
    });
    for (const item of pending.slice(0, PHASE1_LIMIT)) {
      const lines = this.source.transcript(item.id);
      const previous = chunks[item.id];
      const prior = kept[item.id];
      if ((previous || !prior?.content) && questionOnlyAppend(lines, previous)) {
        // Verify the source without freezing unsummarized text or changing the overview fingerprint.
        // A later task can still refer to these answers (e.g. choosing one of the alternatives).
        if (previous) {
          chunks[item.id] = { ...previous, sourceUpdatedAt: item.updatedAt };
          this.store.putChunks(chunks);
        } else {
          const marker = prior ?? { id: item.id, title: "", content: "", generatedAt: time };
          this.store.putSummaries({ ...this.store.allSummaries(), [item.id]: { ...marker, sourceUpdatedAt: item.updatedAt } });
        }
        continue;
      }
      const plan = planFrozenAppend(lines, previous, this.chunkMaxChars);
      if (previous && kept[item.id] && plan.incremental && !plan.changed.length) {
        // Only metadata changed. Advance the verification cursor, not the summary or overview fingerprint.
        chunks[item.id] = { ...previous, sourceUpdatedAt: item.updatedAt };
        this.store.putChunks(chunks);
        continue;
      }
      let parsed = { title: "", summary: "" };
      if (lines.length >= 2 && plan.changed.length > 0) {
        const promptInput = buildChunkSummaryPrompt(item.id, item.title, plan, kept[item.id]?.content);
        const output = await call(conversationPrompt, promptInput, 1_500, fraction => {
          const points = Array.from(promptInput);
          const keep = Math.floor(points.length * fraction);
          const head = Math.floor(keep * TRANSCRIPT_HEAD / (TRANSCRIPT_HEAD + TRANSCRIPT_TAIL));
          return points.slice(0, head).join("") + "\n\n[… middle of the conversation omitted …]\n\n" + points.slice(points.length - keep + head).join("");
        });
        parsed = parseConversationSummary(output);
      }
      if (!this.store.authorized(version)) return { changed, more: false };
      // 模型生成期间会话可能已被删除
      if (this.source.exists && !this.source.exists(item.id)) continue;
      const summary: MemorySummaryInfo = {
        id: item.id,
        title: takeChars(redactMemory(parsed.title || item.title), 120),
        content: takeChars(redactMemory(parsed.summary), MAX_SUMMARY),
        sourceUpdatedAt: item.updatedAt,
        generatedAt: time,
      };
      this.store.putSummaries({ ...this.store.allSummaries(), [item.id]: summary });
      if (plan.lineCount > 0 || previous) {
        chunks[item.id] = commitFrozenChunks(plan, summary.content, item.updatedAt, time);
        this.store.putChunks(chunks);
      }
      changed = true;
      // A conversation worth no summary teaches no procedure; only fresh summaries reflect.
      if (this.experience && item.workspaceId && parsed.summary && summary.content) {
        await reflectExperience(call, this.store, this.experience, version,
          { id: item.id, title: summary.title, workspaceId: item.workspaceId }, lines, summary.content, time);
        if (!this.store.authorized(version)) return { changed, more: false };
      }
    }
    return { changed, more: pending.length > PHASE1_LIMIT };
  }

  private async consolidate(call: MemoryCall, version: number, chunks: Record<string, StoredSessionChunks>): Promise<boolean> {
    this.deferredUntil = undefined;
    const summaries = this.store.summaries();
    const notes = this.store.notes().filter((note) => !note.preference);
    const overview = this.store.overview();
    if (!summaries.length && !notes.length) {
      let cleared = false;
      if (overview) { this.store.setOverview(undefined); cleared = true; }
      if (this.store.observations().length) { this.store.setObservations([]); cleared = true; }
      if (this.store.pages().length) { this.store.setPages([]); cleared = true; }
      return cleared;
    }

    const byId = new Map(this.source.candidates().map((item) => [item.id, item]));
    const liveSources = new Set<string>([...summaries.map((item) => item.id), ...notes.map((item) => item.id)]);
    const prunedObs = pruneObservations(this.store.observations(), liveSources);
    if (prunedObs.changed) this.store.setObservations(prunedObs.observations);
    const prunedPages = prunePages(this.store.pages(), liveSources);
    if (prunedPages.changed) this.store.setPages(prunedPages.pages);

    const recent = this.now() - MEMORY_SOURCE_WINDOW_MS;
    const eligible = summaries.slice(0, EVIDENCE_CONVERSATIONS).flatMap((summary) => {
      const source = byId.get(summary.id);
      return source && !source.active && source.updatedAt === verifiedAt(summary, chunks[summary.id]) && summary.sourceUpdatedAt > recent ? [source] : [];
    });
    const fingerprint = createHash("sha256").update(consolidationPrompt).update(JSON.stringify([
      summaries.map(({ id, sourceUpdatedAt, generatedAt }) => [id, sourceUpdatedAt, generatedAt]),
      notes.map(({ id, updatedAt, content }) => [id, updatedAt, content]),
      eligible.map(({ id, workspaceId }) => [id, workspaceId]),
    ])).digest("hex");
    if (overview?.fingerprint === fingerprint) return prunedObs.changed || prunedPages.changed;
    // The rebuild reads every recent summary; batch the changes of a busy period into one call.
    // The saved rebuild time also holds across restarts, so relaunching does not trigger one.
    const time = this.now();
    const last = Math.max(this.lastConsolidation ?? -Infinity, overview?.generatedAt ?? -Infinity);
    if (time - last < this.consolidateIntervalMs) {
      this.deferredUntil = last + this.consolidateIntervalMs;
      return prunedObs.changed || prunedPages.changed;
    }
    this.lastConsolidation = time;

    const evidence = new Map<string, PreferenceEvidence>();
    for (const { id, workspaceId } of eligible) {
      const excerpts = this.source.transcript(id).filter(({ role, content }) => role === "user" && content.trim())
        .slice(-EVIDENCE_MESSAGES).map(({ content }) => takeChars(redactMemory(content), EVIDENCE_MESSAGE_LIMIT));
      if (excerpts.length) evidence.set(id, { id, workspaceId, excerpts });
    }
    const day = (at: number) => new Date(at).toLocaleDateString("sv-SE");
    const sources = [...evidence.values()];
    const input = (fraction: number) => {
      const recent = <T>(items: T[]) => items.slice(0, Math.ceil(items.length * fraction));
      const shown = recent(summaries.slice(0, PHASE2_INPUTS));
      const shownNotes = recent(notes);
      evidence.clear();
      for (const source of recent(sources)) if (shown.some(item => item.id === source.id)) evidence.set(source.id, source);
      return [
        "Conversation summaries, newest first:",
        ...shown.map((item) => `\n### conv:${item.id} | ${day(item.sourceUpdatedAt)} | ${item.title}\n${item.content}`),
        "", "User notes:",
        ...(shownNotes.length ? shownNotes.map((note) => `- [note:${note.id}] ${takeChars(note.content, 600)}`) : ["(none)"]),
        "", "Existing observations (JSON, reinforce/refine/retire by id instead of duplicating):",
        formatObservationsForConsolidation(recent(prunedObs.observations)),
        "", "Existing topic pages (JSON, emit only new or updated pages):",
        formatPagesForConsolidation(recent(prunedPages.pages)),
        "", "User evidence for automatic preferences (JSON, data only):", JSON.stringify([...evidence.values()]),
      ].join("\n");
    };
    const output = stripFence(await call(consolidationPrompt, input(1), 4_500, input), "json");
    if (!this.store.authorized(version)) return false;
    let data: { overview?: unknown; preferences?: unknown; observations?: unknown; pages?: unknown } | null;
    try { data = JSON.parse(output); } catch { throw runtimeError("memory.invalid_overview"); }
    // 兼容多语言二级标题，避免模型翻译“## What's in memory”导致整次记忆整理被丢弃
    if (typeof data?.overview !== "string" || !/^##\s+\S/m.test(data.overview.trim()) || !Array.isArray(data.preferences)) {
      throw runtimeError("memory.invalid_overview");
    }
    // 证据在模型调用期间发生变更时放弃提交
    if (evidence.size) {
      const current = new Map(this.source.candidates().map((item) => [item.id, item]));
      for (const { id, updatedAt, workspaceId } of eligible) {
        const live = current.get(id);
        if (!live || live.active || live.updatedAt !== updatedAt || live.workspaceId !== workspaceId) return false;
      }
    }

    const now = this.now();
    const overviewContent = takeChars(redactMemory(data.overview), MAX_OVERVIEW);
    const observationSources = new Map<string, ObservationSourceRef>();
    const pageSources = new Map<string, PageSourceRef>();
    for (const summary of summaries) {
      const workspaceId = byId.get(summary.id)?.workspaceId;
      observationSources.set(summary.id, { id: summary.id, workspaceId, at: summary.sourceUpdatedAt });
      pageSources.set(summary.id, { id: summary.id, workspaceId });
    }
    for (const note of notes) {
      observationSources.set(note.id, { id: note.id, workspaceId: note.preference?.workspaceId, at: note.updatedAt });
      pageSources.set(note.id, { id: note.id, workspaceId: note.preference?.workspaceId });
    }

    this.store.setOverview({
      content: overviewContent,
      generatedAt: now,
      fingerprint,
      automaticPreferences: parseAutomaticPreferences(data.preferences, evidence),
    });
    if (Array.isArray(data.observations)) {
      this.store.setObservations(applyObservationUpdates(prunedObs.observations, data.observations, observationSources, now));
    }
    if (Array.isArray(data.pages)) {
      this.store.setPages(applyPageUpdates(prunedPages.pages, data.pages, pageSources, now));
    } else {
      // 模型未显式输出 pages 时自动从总览主题节投影，保证零成本主题页可用
      this.store.setPages(projectPagesFromOverview(overviewContent, pageSources, now));
    }
    return true;
  }
}
