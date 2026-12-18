// Memory entries that MemoryStateInfo carries; kept out of index.ts, which must not grow.
/** 观察条目的一条来源证据，指向会话或笔记。 */
export interface MemoryObservationEvidence { id: string; quote: string; at: number }
/** 带证据计数的增量观察，支持随新对话不断强化或修正。 */
export interface MemoryObservationInfo {
  id: string;
  topic: string;
  content: string;
  workspaceId?: string;
  proofCount: number;
  evidence: MemoryObservationEvidence[];
  firstSeenAt: number;
  updatedAt: number;
}
/** 按主题拆分的常驻记忆页面，读取无需调用模型。 */
export interface MemoryPageInfo {
  slug: string;
  title: string;
  content: string;
  workspaceId?: string;
  sourceIds: string[];
  updatedAt: number;
}
/** An on-demand skill learned from failed-then-fixed attempts in one workspace. */
export interface MemoryExperienceInfo {
  slug: string;
  workspaceId: string;
  /** When to read it. */
  description: string;
  skill: string;
  lesson: string;
  evidence: string[];
  confidence?: string;
  stage?: "candidate" | "active" | "archived";
  /** Outcome of the first related action after a read; not proof of causation. */
  feedback?: { offered: number; read: number; succeeded: number; failed: number; lastUsedAt?: number };
  sourceIds: string[];
  createdAt: number;
  updatedAt: number;
}
