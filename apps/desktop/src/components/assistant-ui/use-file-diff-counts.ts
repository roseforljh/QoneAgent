import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { diffLines } from "diff";
import { countChanges } from "../../lib/line-diff-stats";
import type { ChatMessage, ToolCall } from "../../store";
import { cacheLineDiffStats, lineDiffKey, toolDiffStats, type ToolPresentation } from "./tool-presentation";
import { collectRunFileChanges } from "./run-file-changes";

type Counts = ReturnType<typeof countChanges>;
type Listener = (counts: Counts) => void;
type Job = { before: string; after: string; listeners: Set<Listener> };
const queue = new Map<string, Job>();
let worker: Worker | undefined;
let workerFailed = false;
let active: Job | undefined;

// One comparison in flight. Live rows and history cards can share the same result.
function drain() {
  if (active) return;
  const next = queue.entries().next().value;
  if (!next) return;
  const [key, job] = next;
  active = job;
  const finish = (counts: Counts) => {
    if (active !== job) return;
    active = undefined;
    queue.delete(key);
    cacheLineDiffStats(key, counts);
    for (const notify of job.listeners) notify(counts);
    drain();
  };
  // diff's callback API yields between passes if a worker cannot be started.
  const fallback = () => {
    worker?.terminate();
    worker = undefined;
    workerFailed = true;
    diffLines(job.before, job.after, changes => finish(countChanges(changes)));
  };
  if (workerFailed || typeof Worker === "undefined") return fallback();
  try {
    worker ??= new Worker(new URL("../../lib/line-diff-worker.ts", import.meta.url), { type: "module" });
    worker.onmessage = ({ data }: MessageEvent<Counts>) => {
      if (worker) worker.onmessage = worker.onerror = worker.onmessageerror = null;
      finish(data);
    };
    worker.onerror = worker.onmessageerror = fallback;
    worker.postMessage([job.before, job.after]);
  } catch { fallback(); }
}

function subscribe(before: string, after: string, notify: Listener, keepActive = false) {
  const key = lineDiffKey(before, after);
  let job = queue.get(key);
  if (!job) queue.set(key, job = { before, after, listeners: new Set() });
  job.listeners.add(notify);
  drain();
  return () => {
    if (keepActive && job === active) return;
    job.listeners.delete(notify);
    if (job !== active && !job.listeners.size && queue.get(key) === job) queue.delete(key);
  };
}

export function useFileDiffCounts(presentation: ToolPresentation | undefined, live: boolean) {
  const diff = presentation?.kind === "diff" ? presentation : undefined;
  const counts = diff && toolDiffStats(diff, typeof window !== "undefined");
  const [previous, setPrevious] = useState<Counts>();
  const stream = useRef<object | undefined>(undefined);
  useEffect(() => {
    if (!live) return;
    stream.current = {};
    return () => { stream.current = undefined; };
  }, [live]);
  const before = diff?.oldFile?.content;
  const after = diff?.newFile?.content;
  useEffect(() => {
    if (counts || before === undefined || after === undefined) return;
    const token = stream.current;
    return subscribe(before, after, value => {
      if (!live || stream.current === token) setPrevious(value);
    }, live);
  }, [before, after, counts, live]);
  // Never label an applied change with counts from the preview.
  return counts ?? (live && diff ? previous : undefined);
}

export function useRunFileChanges(runId: string | undefined, calls: readonly ToolCall[], messages: readonly ChatMessage[]) {
  const plan = useMemo(() => {
    if (!runId) return;
    const pending = new Map<string, { before: string; after: string }>();
    const ready = new Map<string, Counts>();
    const collect = () => collectRunFileChanges(runId, calls, messages, diff => {
      if (diff.patch || typeof window === "undefined") return toolDiffStats(diff);
      const before = diff.oldFile?.content ?? "";
      const after = diff.newFile?.content ?? "";
      const key = lineDiffKey(before, after);
      const counts = ready.get(key) ?? toolDiffStats(diff, true);
      if (counts) ready.set(key, counts);
      else pending.set(key, { before, after });
      return counts;
    });
    const changes = collect();
    return { id: {}, changes, pending, ready, collect };
  }, [runId, calls, messages]);
  const [resolved, setResolved] = useState<{ id: object; changes: ReturnType<typeof collectRunFileChanges> }>();
  const last = useRef<{ runId?: string; changes?: ReturnType<typeof collectRunFileChanges> }>({});
  const current = plan?.pending.size ? (resolved?.id === plan.id ? resolved.changes : undefined) : plan?.changes;
  useLayoutEffect(() => {
    if (current || last.current.runId !== runId) last.current = { runId, changes: current };
  }, [runId, current]);
  useEffect(() => {
    if (!plan?.pending.size) return;
    let remaining = plan.pending.size;
    const cancel = Array.from(plan.pending, ([key, { before, after }]) => subscribe(before, after, counts => {
      plan.ready.set(key, counts);
      if (--remaining === 0) setResolved({ id: plan.id, changes: plan.collect() });
    }));
    return () => cancel.forEach(stop => stop());
  }, [plan]);
  return current ?? (last.current.runId === runId ? last.current.changes : undefined);
}
