import { randomUUID, createHash } from "node:crypto";
import type { ExecutionIncidentRepo, ExecutionLessonRepo, ExecutionUsageRepo, PreferencesRepo } from "@qone/database";
import {
  emptyStats, finishStats, newStats, rangeStart,
  type ExecutionSource, type ExecutionStatsInfo, type ExecutionStatsRange, type ModelUsageStats,
} from "@qone/protocol";
import type { ProviderUsageReport } from "./usage-capture.js";
import type { ExecutionRecorder, Reason } from "./execution-recorder.js";
import { localAdvice } from "./memory/memory-incidents.js";
import { fixKey } from "./learned-fixes.js";

const SOURCES: ExecutionSource[] = ["chat", "memory", "other"];
const RECORD_ERRORS = "execution.incident.record";
// The old global analysis flag was a pause switch, not all-model consent.
const ACCESS_SINCE = "execution.memory.accessSince";

interface UsageRecord extends ProviderUsageReport {
  source: ExecutionSource;
  sessionId?: string;
  /** Real request time, captured when the provider answered, not when the batch was flushed. */
  at: number;
}

/**
 * Local execution statistics. Telemetry only: it never changes a request, the
 * transcript or cache settings, and it never sends anything anywhere.
 */
export class ExecutionStats {
  private queue: UsageRecord[] = [];
  private flushScheduled = false;
  private closed = false;
  private recordingResumedAt = 0;
  private periodCache = new Map<ExecutionStatsRange, { version: number; from: number; maxAt: number; result: ExecutionStatsInfo["period"] }>();

  constructor(private input: {
    usage: ExecutionUsageRepo;
    incidents: ExecutionIncidentRepo;
    lessons: ExecutionLessonRepo;
    prefs: PreferencesRepo;
    /** Configured models are listed for filtering only, including ones without usage yet. */
    models(): ExecutionStatsInfo["models"];
    /** A usage row or a failure was just written; the statistics page refreshes on it. */
    onRecorded?(kind: "usage" | "incident"): void;
    onError(error: unknown): void;
    recorder: Pick<ExecutionRecorder, "toolFailed" | "runFailed">;
    scheduleFlush?: (flush: () => void) => void;
  }, private now: () => number = Date.now) {}

  // --- error attribution ---

  runFailed(runId: string, at: number, error?: string) {
    try {
      this.input.recorder.runFailed(runId, at, error);
      this.input.onRecorded?.("incident");
    } catch (error) { this.input.onError(error); }
  }

  /** Only the tool label and a controlled reason are recorded; never command text or output. */
  toolFailed(runId: string, toolCallId: string, toolName: string, result: unknown, at: number) {
    try {
      this.input.recorder.toolFailed(runId, toolCallId, toolName, result, at);
      this.input.onRecorded?.("incident");
    } catch (error) { this.input.onError(error); }
  }

  // --- usage ---

  /**
   * Usage is independent of the local error switch: it always feeds the statistics page.
   */
  observe(sessionId: string | undefined, usage: ProviderUsageReport, source: ExecutionSource = "chat", at = this.now()): void {
    if (this.closed) return;
    try {
      this.queue.push({ ...usage, source, sessionId: sessionId || undefined, at });
      this.schedule();
    } catch (error) { this.input.onError(error); }
  }

  /** Coalesced write: a burst of requests costs one scheduled flush, not one per request. */
  private schedule() {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    (this.input.scheduleFlush ?? ((flush) => setImmediate(flush)))(() => {
      this.flushScheduled = false;
      this.flush();
    });
  }

  flush(): void {
    if (!this.queue.length) return;
    const batch = this.queue;
    this.queue = [];
    try {
      const rows = batch.map((record) => ({
        requestKey: randomUUID(),
        sessionId: record.sessionId,
        at: record.at, source: record.source,
        provider: record.provider, model: record.model, cache: record.cache,
        input: record.input, output: record.output, cacheRead: record.cacheRead, cacheWrite: record.cacheWrite,
        durationMs: record.durationMs ?? 0,
      }));
      if (typeof this.input.usage.addMany === "function") this.input.usage.addMany(rows);
      else for (const row of rows) this.input.usage.add(row);
      this.input.onRecorded?.("usage");
    } catch (error) { this.input.onError(error); }
  }

  close() {
    this.flush();
    this.closed = true;
  }

  // --- global switches; every incident retains the actual provider and model ---

  recordEnabled(): boolean {
    return this.input.prefs.get<boolean>(RECORD_ERRORS) !== false;
  }

  setRecord(record: boolean) {
    if (record && !this.recordEnabled()) this.recordingResumedAt = this.now();
    this.input.prefs.set(RECORD_ERRORS, record);
  }

  private grantedAt(): number | undefined {
    const since = this.input.prefs.get<number>(ACCESS_SINCE);
    return typeof since === "number" && Number.isFinite(since) ? since : undefined;
  }

  memoryAccess(): boolean {
    return this.grantedAt() !== undefined;
  }

  setMemoryAccess(enabled: boolean) {
    if (enabled === this.memoryAccess()) return;
    if (enabled) this.input.prefs.set(ACCESS_SINCE, this.now());
    else this.input.prefs.delete(ACCESS_SINCE);
  }

  recover() {
    if (!this.recordEnabled()) return;
    try { this.input.incidents.recover(this.now()); }
    catch (error) { this.input.onError(error); }
  }

  advice(provider: string, model: string, tool: string, reason: Reason, args: unknown) {
    const since = this.grantedAt();
    if (since === undefined) return;
    try {
      const saved = this.input.lessons.find(provider, model, tool, reason, since);
      if (!saved && !this.input.incidents.hasFailure(tool, reason, since)) return;
      return localAdvice(tool, reason, args, saved);
    } catch (error) { this.input.onError(error); }
  }

  /** One authorized failure and its corrected success of the very same read-only call.
   * Stores only the call hash and the switch values. */
  saveOptions(provider: string, model: string, tool: string, key: string, set: Record<string, boolean | number>, startedAt: number) {
    if (!this.learnable(startedAt)) return;
    try {
      this.input.lessons.put({ provider, model, tool, reason: `exact:${key}`, advice: JSON.stringify(set), at: this.now() });
    } catch (error) { this.input.onError(error); }
  }

  options(tool: string, key: string): Record<string, boolean | number> | undefined {
    const since = this.grantedAt();
    if (since === undefined) return;
    try {
      const saved = this.input.lessons.latest(tool, `exact:${key}`, since);
      return saved ? JSON.parse(saved) : undefined;
    } catch (error) { this.input.onError(error); }
  }

  private learnable(startedAt: number) {
    const since = this.grantedAt();
    return since !== undefined && startedAt > Math.max(since, this.recordingResumedAt) && this.recordEnabled();
  }

  /** Learned corrections are local data, stored per model and reused for the same tool by any model
   * once two separate failures were corrected the same way. */
  saveFix(provider: string, model: string, tool: string, fix: { from: string; to: string }, startedAt: number) {
    const since = this.grantedAt();
    if (since === undefined || !this.learnable(startedAt)) return;
    try {
      const reason = `fix:${createHash("sha256").update(fixKey(fix.from)).digest("hex").slice(0, 32)}`;
      const saved = this.input.lessons.find(provider, model, tool, reason, since);
      let count = 1;
      try { count += saved ? (JSON.parse(saved) as { count?: number }).count ?? 1 : 0; } catch { /* Replaced below. */ }
      this.input.lessons.put({ provider, model, tool, reason, advice: JSON.stringify({ ...fix, count }), at: this.now() });
    } catch (error) { this.input.onError(error); }
  }

  fixes(tool: string): { from: string; to: string }[] {
    const since = this.grantedAt();
    if (since === undefined) return [];
    try {
      const byShape = new Map<string, { from: string; to: string; count: number }>();
      for (const { reason, advice } of this.input.lessons.fixes(tool, since)) {
        let fix: { from: string; to: string; count?: number };
        try { fix = JSON.parse(advice); } catch { continue; }
        const known = byShape.get(reason);
        if (known) known.count += fix.count ?? 1;
        else byShape.set(reason, { from: fix.from, to: fix.to, count: fix.count ?? 1 });
      }
      return [...byShape.values()].filter(fix => fix.count >= 2).map(({ from, to }) => ({ from, to }));
    } catch (error) { this.input.onError(error); return []; }
  }

  /** A successful retry may confirm a local action, never store the arguments.
   * Both observations must be inside the same recording / memory grant. */
  confirmRepair(provider: string, model: string, action: "fresh-edit", startedAt: number) {
    if (!this.learnable(startedAt)) return;
    try {
      this.input.lessons.put({ provider, model, tool: "edit", reason: "edit-mismatch", advice: action, at: this.now() });
    } catch (error) { this.input.onError(error); }
  }

  // --- settings snapshot ---

  period(range: ExecutionStatsRange): ExecutionStatsInfo["period"] {
    const to = this.now();
    const from = rangeStart(range, to);
    const usageVer = typeof (this.input.usage as { version?: () => number }).version === "function"
      ? (this.input.usage as { version: () => number }).version()
      : -1;
    if (usageVer >= 0) {
      const cached = this.periodCache.get(range);
      // 仅当统计数据未变更、起始边界未跨天且时间未回退到已缓存区间之前时直接复用聚合快照。
      if (cached && cached.version === usageVer && cached.from === from && to >= cached.maxAt) {
        return { ...cached.result, to };
      }
    }
    const byKey = new Map<string, ModelUsageStats>();
    const bySource = new Map<ExecutionSource, Map<string, ModelUsageStats>>();
    const addGrouped = (
      sourceRaw: string,
      provider: string,
      model: string,
      cache: "reported" | "unknown",
      requests: number,
      input: number,
      output: number,
      cacheRead: number,
      cacheWrite: number,
      timedOutput: number,
      durationMs: number,
    ) => {
      const key = `${provider}/${model}`;
      let target = byKey.get(key);
      if (!target) byKey.set(key, target = newStats(provider, model));
      const apply = (dest: ModelUsageStats) => {
        dest.requests += requests;
        dest.inputTokens += input;
        dest.outputTokens += output;
        dest.cacheReadTokens += cacheRead;
        dest.cacheWriteTokens += cacheWrite;
        dest.timedOutputTokens = (dest.timedOutputTokens ?? 0) + timedOutput;
        dest.durationMs = (dest.durationMs ?? 0) + durationMs;
        if (cache === "reported") {
          dest.cacheObservedTokens += input + cacheWrite;
          dest.cacheObservedReadTokens += cacheRead;
          dest.cacheObservedRequests += requests;
        }
      };
      apply(target);
      const source = (SOURCES as string[]).includes(sourceRaw) ? sourceRaw as ExecutionSource : "other";
      let bucket = bySource.get(source);
      if (!bucket) bySource.set(source, bucket = new Map());
      let sourceRow = bucket.get(key);
      if (!sourceRow) bucket.set(key, sourceRow = newStats(provider, model));
      apply(sourceRow);
    };

    try {
      if (typeof this.input.usage.summarize === "function") {
        for (const row of this.input.usage.summarize(from, to + 1)) {
          addGrouped(row.source, row.provider, row.model, row.cache === "reported" ? "reported" : "unknown", row.requests, row.input, row.output, row.cacheRead, row.cacheWrite, row.timedOutput ?? 0, row.durationMs ?? 0);
        }
      } else {
        for (const row of this.input.usage.list(from, to + 1)) {
          const timed = (row.durationMs ?? 0) > 0;
          addGrouped(row.source, row.provider, row.model, row.cache === "reported" ? "reported" : "unknown", 1, row.input, row.output, row.cacheRead, row.cacheWrite, timed ? row.output : 0, timed ? row.durationMs : 0);
        }
      }
    } catch (error) { this.input.onError(error); }
    const order = (a: ModelUsageStats, b: ModelUsageStats) =>
      (b.inputTokens + b.outputTokens + b.cacheReadTokens) - (a.inputTokens + a.outputTokens + a.cacheReadTokens)
      || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model);
    const result: ExecutionStatsInfo["period"] = {
      from, to,
      total: mergeRows([...byKey.values()]),
      rows: [...byKey.values()].map(finishStats).sort(order),
      sources: SOURCES.flatMap((source) => {
        const bucket = [...(bySource.get(source)?.values() ?? [])];
        return bucket.length ? [{ source, total: mergeRows(bucket), rows: bucket.map(finishStats).sort(order) }] : [];
      }),
    };
    if (usageVer >= 0) this.periodCache.set(range, { version: usageVer, from, maxAt: to, result });
    return result;
  }

  /** Everything the statistics page shows for one range; the same range for usage and incidents. */
  state(range: ExecutionStatsRange): ExecutionStatsInfo {
    this.flush();
    return {
      period: this.period(range),
      incidents: this.input.incidents.counts(rangeStart(range, this.now())),
      models: this.input.models(),
      recording: this.recordEnabled(),
      memoryAccess: this.memoryAccess(),
    };
  }

  /** One conversation's timed chat requests, for the speed shown under its latest answer. */
  session(sessionId: string): { outputTokens: number; durationMs: number } {
    this.flush();
    return this.input.usage.sessionSpeed(sessionId);
  }
}

/** Unknown rows contribute totals only; the hit rate comes from the merged counters, never a mean of means. */
function mergeRows(rows: ModelUsageStats[]): ModelUsageStats {
  const total = rows.reduce((sum, row) => {
    sum.requests += row.requests;
    sum.inputTokens += row.inputTokens;
    sum.outputTokens += row.outputTokens;
    sum.cacheReadTokens += row.cacheReadTokens;
    sum.cacheWriteTokens += row.cacheWriteTokens;
    sum.cacheObservedTokens += row.cacheObservedTokens;
    sum.cacheObservedRequests += row.cacheObservedRequests;
    sum.cacheObservedReadTokens += row.cacheObservedReadTokens;
    sum.timedOutputTokens = (sum.timedOutputTokens ?? 0) + (row.timedOutputTokens ?? 0);
    sum.durationMs = (sum.durationMs ?? 0) + (row.durationMs ?? 0);
    return sum;
  }, emptyStats("", ""));
  return finishStats(total);
}

