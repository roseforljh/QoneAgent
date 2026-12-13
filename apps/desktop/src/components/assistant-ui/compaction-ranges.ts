import { assistantRangeSections, type AssistantPartRange } from "./assistant-part-ranges";
import type { ChatMessage } from "../../store";
import type { PositionedAgentMessage } from "../../lib/agent-communication";

/** A part index belongs to one reply segment, not to every assistant row in the run. */
export function compactionAssistantId(messages: readonly ChatMessage[], anchorIndex: number, runId: string, streamingRunId?: string): string | undefined {
  if (anchorIndex < 0) return;
  for (let index = anchorIndex + 1; index < messages.length; index++) {
    const message = messages[index]!;
    if (message.runId !== runId) continue;
    if (message.role === "assistant") return message.id;
    if (message.role === "user" && !message.communication) return;
  }
  return streamingRunId === runId ? "streaming" : undefined;
}

export interface PositionedCompaction {
  id: string;
  partIndex: number;
  startedAt: number;
  status: "running" | "completed" | "interrupted";
  source: "manual" | "automatic";
}

/** Anything placed between reply parts by its recorded position. */
export type PositionedMarker = PositionedCompaction | PositionedAgentMessage;

/** Persisted boundaries count non-reasoning parts regardless of display policy. */
export function compactionDisplayIndex(parts: readonly { type: string }[], partIndex: number): number {
  if (partIndex === 0) return 0;
  let count = 0;
  for (let index = 0; index < parts.length; index++) {
    if (parts[index]?.type !== "reasoning" && ++count === partIndex) return index + 1;
  }
  return parts.length;
}

/** Split grouped tools/images at actual event boundaries, preserving part indices. */
export function compactionRangeSegments(ranges: readonly AssistantPartRange[], markers: readonly PositionedMarker[]) {
  let remaining = [...ranges];
  const segments: { ranges: AssistantPartRange[]; marker?: PositionedMarker }[] = [];
  for (const marker of [...markers].sort((a, b) => a.partIndex - b.partIndex || a.startedAt - b.startedAt)) {
    const before: AssistantPartRange[] = [];
    const after: AssistantPartRange[] = [];
    for (const range of remaining) {
      if ("index" in range) {
        (range.index < marker.partIndex ? before : after).push(range);
      } else if (range.endIndex <= marker.partIndex) before.push(range);
      else if (range.startIndex >= marker.partIndex) after.push(range);
      else {
        before.push({ ...range, endIndex: marker.partIndex });
        after.push({ ...range, startIndex: marker.partIndex });
      }
    }
    segments.push({ ranges: before, marker });
    remaining = after;
  }
  segments.push({ ranges: remaining });
  return segments;
}

/** Restore markers to the part stream so the execution disclosure owns their position. */
export function positionedAssistantRanges(ranges: readonly AssistantPartRange[], markers: readonly PositionedMarker[]): AssistantPartRange[] {
  return compactionRangeSegments(ranges, markers).flatMap((segment) => {
    const marker = segment.marker;
    if (!marker) return segment.ranges;
    return [...segment.ranges, "communication" in marker
      ? { type: "agent-message" as const, index: marker.partIndex, message: marker }
      : { type: "compaction" as const, index: marker.partIndex, marker }];
  });
}

/** Compaction markers split the view, but disclosure and elapsed status belong to the whole reply. */
export function executionSegmentLayout(segments: ReturnType<typeof compactionRangeSegments>) {
  const groups = segments.map((segment) => assistantRangeSections(segment.ranges));
  const firstActivitySegment = groups.findIndex((group) => group.activity.length > 0);
  let lastActivitySegment = -1;
  for (let index = 0; index < groups.length; index++) {
    if (groups[index]?.activity.length) lastActivitySegment = index;
  }
  const firstActivityRange = groups.find((group) => group.activity.length > 0)?.activity[0];
  const disclosureStartIndex = firstActivityRange && ("index" in firstActivityRange ? firstActivityRange.index : firstActivityRange.startIndex);
  const answerSegment = groups.findIndex((group) => group.answer.length > 0);
  const statusSegmentIndex = answerSegment > lastActivitySegment ? answerSegment : lastActivitySegment;
  return { groups, firstActivitySegment, lastActivitySegment, statusSegmentIndex, disclosureStartIndex };
}
