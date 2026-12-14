import { createHash } from "node:crypto";
import type { MemoryObservationEvidence, MemoryObservationInfo } from "@qone/protocol";
import { chars, redactMemory, takeChars, validateMemory } from "./memory-store.js";

const MAX_OBSERVATIONS = 48;
const MAX_OBSERVATION_LENGTH = 320;
const MAX_TOPIC_LENGTH = 48;
const MAX_EVIDENCE_PER_OBSERVATION = 6;
const MAX_QUOTE_LENGTH = 200;

export interface ObservationSourceRef {
  id: string;
  workspaceId?: string;
  at: number;
}

const clean = (text: string) => text.replace(/\s+/gu, " ").trim();

function observationId(topic: string, content: string, workspaceId?: string): string {
  return createHash("sha256")
    .update(JSON.stringify([workspaceId ?? "", clean(topic).toLocaleLowerCase(), clean(content).toLocaleLowerCase()]))
    .digest("hex")
    .slice(0, 16);
}

function normalizeTopic(raw: unknown): string {
  if (typeof raw !== "string") return "general";
  const value = takeChars(redactMemory(clean(raw)), MAX_TOPIC_LENGTH);
  return value || "general";
}

function parseEvidence(
  raw: unknown,
  sources: ReadonlyMap<string, ObservationSourceRef>,
): { list: MemoryObservationEvidence[]; workspaces: Set<string | undefined> } {
  const list: MemoryObservationEvidence[] = [];
  const workspaces = new Set<string | undefined>();
  if (!Array.isArray(raw)) return { list, workspaces };
  const seen = new Set<string>();
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const { id, quote } = entry as Record<string, unknown>;
    if (typeof id !== "string" || seen.has(id)) continue;
    const source = sources.get(id);
    if (!source) continue;
    const text = typeof quote === "string" ? takeChars(redactMemory(clean(quote)), MAX_QUOTE_LENGTH) : "";
    if (!text || text.includes("[REDACTED]")) continue;
    seen.add(id);
    workspaces.add(source.workspaceId);
    list.push({ id: source.id, quote: text, at: source.at });
    if (list.length >= MAX_EVIDENCE_PER_OBSERVATION) break;
  }
  return { list, workspaces };
}

function mergeEvidence(
  existing: readonly MemoryObservationEvidence[],
  incoming: readonly MemoryObservationEvidence[],
): { evidence: MemoryObservationEvidence[]; added: number } {
  const map = new Map<string, MemoryObservationEvidence>();
  for (const item of existing) map.set(item.id, item);
  let added = 0;
  for (const item of incoming) {
    if (!map.has(item.id)) added += 1;
    map.set(item.id, item);
  }
  const merged = [...map.values()]
    .sort((a, b) => b.at - a.at || a.id.localeCompare(b.id))
    .slice(0, MAX_EVIDENCE_PER_OBSERVATION);
  return { evidence: merged, added };
}

/**
 * 将 Phase 2 模型输出的增量观察操作合并到现有观察集合：
 * - reinforce：保留或细化结论，合并新证据并递增 proofCount（同一来源幂等不重复加倍）；
 * - refine：根据新证据修正已有结论，保留 firstSeenAt；
 * - add：新增观察，若与已有观察 id 相同则转为 reinforce；
 * - retire：退役被推翻或过期的旧观察。
 */
export function applyObservationUpdates(
  existing: readonly MemoryObservationInfo[],
  updates: unknown,
  sources: ReadonlyMap<string, ObservationSourceRef>,
  now: number,
): MemoryObservationInfo[] {
  const byId = new Map<string, MemoryObservationInfo>(
    existing.map((item) => [item.id, { ...item, evidence: [...item.evidence] }]),
  );

  if (!Array.isArray(updates)) return [...byId.values()];

  for (const raw of updates) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const op = typeof item.op === "string" ? item.op.trim().toLowerCase() : "add";
    const targetId = typeof item.id === "string" ? item.id.trim() : "";

    if (op === "retire") {
      if (targetId) byId.delete(targetId);
      continue;
    }

    const { list: evidence, workspaces } = parseEvidence(item.evidence, sources);
    const prev = targetId ? byId.get(targetId) : undefined;

    if ((op === "reinforce" || op === "refine") && prev) {
      let nextContent = prev.content;
      if (typeof item.content === "string" && item.content.trim()) {
        try {
          const validated = validateMemory(clean(item.content));
          if (chars(validated) <= MAX_OBSERVATION_LENGTH) nextContent = validated;
        } catch {
          // 忽略非法更新文本，保留原安全内容
        }
      }
      const nextTopic = typeof item.topic === "string" && item.topic.trim() ? normalizeTopic(item.topic) : prev.topic;
      const merged = mergeEvidence(prev.evidence, evidence);
      const scope = typeof item.scope === "string" ? item.scope : undefined;
      // 合并既有证据与新证据的项目归属：一旦横跨多个项目或显式标为 global，自动升级为跨项目观察。
      const allWorkspaces = new Set<string>();
      if (prev.workspaceId) allWorkspaces.add(prev.workspaceId);
      for (const ev of merged.evidence) {
        const ws = sources.get(ev.id)?.workspaceId;
        if (ws) allWorkspaces.add(ws);
      }
      for (const ws of workspaces) if (ws) allWorkspaces.add(ws);
      const nextWorkspace = scope === "global" || allWorkspaces.size > 1
        ? undefined
        : allWorkspaces.size === 1 ? [...allWorkspaces][0] : prev.workspaceId;
      byId.set(prev.id, {
        ...prev,
        topic: nextTopic,
        content: nextContent,
        ...(nextWorkspace ? { workspaceId: nextWorkspace } : { workspaceId: undefined }),
        evidence: merged.evidence,
        proofCount: Math.max(prev.proofCount + merged.added, merged.evidence.length),
        updatedAt: Math.max(prev.updatedAt, now),
      });
      continue;
    }

    // add（或 reinforce/refine 目标不存在时作为新增处理）
    if (typeof item.content !== "string" || !evidence.length) continue;
    let content: string;
    try { content = validateMemory(clean(item.content)); } catch { continue; }
    if (chars(content) > MAX_OBSERVATION_LENGTH) continue;
    const topic = normalizeTopic(item.topic);
    const scope = typeof item.scope === "string" ? item.scope : undefined;
    const inferredWorkspace = workspaces.size === 1 ? [...workspaces][0] : undefined;
    const workspaceId = scope === "global" ? undefined : inferredWorkspace;
    const id = observationId(topic, content, workspaceId);
    const existingSame = byId.get(id);
    if (existingSame) {
      const merged = mergeEvidence(existingSame.evidence, evidence);
      byId.set(id, {
        ...existingSame,
        evidence: merged.evidence,
        proofCount: Math.max(existingSame.proofCount + merged.added, merged.evidence.length),
        updatedAt: Math.max(existingSame.updatedAt, now),
      });
    } else {
      byId.set(id, {
        id,
        topic,
        content,
        ...(workspaceId ? { workspaceId } : {}),
        proofCount: evidence.length,
        evidence,
        firstSeenAt: now,
        updatedAt: now,
      });
    }
  }

  return [...byId.values()]
    .sort((a, b) => b.proofCount - a.proofCount || b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
    .slice(0, MAX_OBSERVATIONS);
}

/** 清理已删除会话/笔记对应的观察证据；证据全部失效时移除该观察。 */
export function pruneObservations(
  observations: readonly MemoryObservationInfo[],
  liveSourceIds: ReadonlySet<string>,
): { observations: MemoryObservationInfo[]; changed: boolean } {
  let changed = false;
  const kept: MemoryObservationInfo[] = [];
  for (const item of observations) {
    const validEvidence = item.evidence.filter((ev) => liveSourceIds.has(ev.id));
    if (!validEvidence.length) {
      changed = true;
      continue;
    }
    if (validEvidence.length !== item.evidence.length) {
      changed = true;
      kept.push({ ...item, evidence: validEvidence, proofCount: Math.min(item.proofCount, validEvidence.length) });
    } else {
      kept.push(item);
    }
  }
  return { observations: kept, changed };
}

/** 序列化现有观察供 Phase 2 增量提示词读取。 */
export function formatObservationsForConsolidation(observations: readonly MemoryObservationInfo[]): string {
  if (!observations.length) return "(none)";
  return JSON.stringify(observations.slice(0, 32).map((item) => ({
    id: item.id,
    topic: item.topic,
    content: item.content,
    proofCount: item.proofCount,
    workspaceId: item.workspaceId,
    sources: item.evidence.map((ev) => ev.id),
  })));
}
