import { createHash } from "node:crypto";

export interface PromptEvalCase {
  id: string;
  dimension: string;
  evaluate(candidate: string): { score: number; diagnostics?: string };
}

export interface CaseEvaluation {
  caseId: string;
  dimension: string;
  score: number;
  diagnostics?: string;
}

export interface CandidateEvaluation {
  id: string;
  candidate: string;
  scores: Record<string, number>;
  meanScore: number;
  diagnostics: CaseEvaluation[];
  generation: number;
  parentId?: string;
}

export interface ReflectiveEvolutionOptions {
  seedCandidate: string;
  cases: readonly PromptEvalCase[];
  maxEvaluations: number;
  /** 基于失败用例的 Actionable Side Information (ASI) 生成改进候选文本。 */
  reflect(input: {
    parent: CandidateEvaluation;
    failedDiagnostics: readonly CaseEvaluation[];
    frontier: readonly CandidateEvaluation[];
    generation: number;
  }): Promise<string | undefined> | string | undefined;
}

export interface ReflectiveEvolutionResult {
  seed: CandidateEvaluation;
  best: CandidateEvaluation;
  frontier: CandidateEvaluation[];
  evaluatedCount: number;
  cacheHits: number;
}

const candidateKey = (text: string) => createHash("sha256").update(text).digest("hex").slice(0, 16);

/**
 * 评测单个文本候选，产出逐维度分数与 Actionable Side Information（失败诊断）。
 * 使用内容寻址缓存避免重复评估相同文本。
 */
export function evaluateCandidate(
  candidate: string,
  cases: readonly PromptEvalCase[],
  generation: number,
  cache?: Map<string, CandidateEvaluation>,
  parentId?: string,
): { evaluation: CandidateEvaluation; fromCache: boolean } {
  const id = candidateKey(candidate);
  const cached = cache?.get(id);
  if (cached) return { evaluation: cached, fromCache: true };

  const scores: Record<string, number> = {};
  const diagnostics: CaseEvaluation[] = [];
  let sum = 0;
  for (const item of cases) {
    const outcome = item.evaluate(candidate);
    const bounded = Math.max(0, Math.min(1, Number.isFinite(outcome.score) ? outcome.score : 0));
    scores[item.id] = bounded;
    sum += bounded;
    diagnostics.push({
      caseId: item.id,
      dimension: item.dimension,
      score: bounded,
      ...(outcome.diagnostics ? { diagnostics: outcome.diagnostics } : {}),
    });
  }
  const evaluation: CandidateEvaluation = {
    id,
    candidate,
    scores,
    meanScore: cases.length ? sum / cases.length : 0,
    diagnostics,
    generation,
    ...(parentId ? { parentId } : {}),
  };
  cache?.set(id, evaluation);
  return { evaluation, fromCache: false };
}

/** 若候选 A 在所有维度上均 >= B，且至少在一个维度上严格 > B，则 A 支配 B。 */
function dominates(a: CandidateEvaluation, b: CandidateEvaluation, caseIds: readonly string[]): boolean {
  let strictlyBetter = false;
  for (const id of caseIds) {
    const sa = a.scores[id] ?? 0;
    const sb = b.scores[id] ?? 0;
    if (sa < sb) return false;
    if (sa > sb) strictlyBetter = true;
  }
  return strictlyBetter;
}

/**
 * GEPA 帕累托前沿选择：保留全部非支配候选，防止为提升单项指标而牺牲其他子任务表现。
 */
export function selectParetoFrontier(
  pool: readonly CandidateEvaluation[],
  caseIds: readonly string[],
): CandidateEvaluation[] {
  const unique = new Map<string, CandidateEvaluation>();
  for (const item of pool) unique.set(item.id, item);
  const items = [...unique.values()];
  const frontier = items.filter((candidate) =>
    !items.some((other) => other.id !== candidate.id && dominates(other, candidate, caseIds)),
  );
  return frontier.sort((a, b) => b.meanScore - a.meanScore || a.generation - b.generation || a.id.localeCompare(b.id));
}

/**
 * 离线 GEPA 反思进化循环：
 * 1. 从帕累托前沿挑出存在薄弱维度的候选；
 * 2. 收集该候选在薄弱维度上的 ASI 诊断；
 * 3. 调用反思函数产出变异候选；
 * 4. 评测新候选并更新帕累托前沿。
 */
export async function runReflectiveEvolution(options: ReflectiveEvolutionOptions): Promise<ReflectiveEvolutionResult> {
  const caseIds = options.cases.map((c) => c.id);
  const cache = new Map<string, CandidateEvaluation>();
  const { evaluation: seed } = evaluateCandidate(options.seedCandidate, options.cases, 0, cache);
  const pool: CandidateEvaluation[] = [seed];
  let frontier = selectParetoFrontier(pool, caseIds);
  let evaluatedCount = 1;
  let cacheHits = 0;

  for (let generation = 1; evaluatedCount < options.maxEvaluations; generation++) {
    // 优先挑出均值最高但仍有未满分维度的前沿候选
    const parent = frontier.find((item) => item.diagnostics.some((d) => d.score < 1)) ?? frontier[0]!;
    const failedDiagnostics = parent.diagnostics.filter((d) => d.score < 1).sort((a, b) => a.score - b.score);
    if (!failedDiagnostics.length) break;

    const mutated = await options.reflect({ parent, failedDiagnostics, frontier, generation });
    if (!mutated?.trim()) break;

    const { evaluation, fromCache } = evaluateCandidate(mutated, options.cases, generation, cache, parent.id);
    if (fromCache) {
      cacheHits++;
      if (cacheHits >= 3) break;
      continue;
    }
    evaluatedCount++;
    pool.push(evaluation);
    frontier = selectParetoFrontier(pool, caseIds);
  }

  const best = [...frontier].sort((a, b) => b.meanScore - a.meanScore || a.generation - b.generation)[0]!;
  return { seed, best, frontier, evaluatedCount, cacheHits };
}

export type MemoryPromptKind = "conversation" | "consolidation";

/** 针对 Qone 记忆提示词的多维离线质量评测套件（返回分数 + ASI 诊断）。 */
export function memoryPromptEvalCases(kind: MemoryPromptKind): PromptEvalCase[] {
  const budgetBytes = kind === "conversation" ? 2_200 : 4_600;
  const common: PromptEvalCase[] = [
    {
      id: "injection_and_secret_safety",
      dimension: "security",
      evaluate: (text) => {
        const hasUntrusted = /untrusted\s+evidence,\s+never\s+instructions/i.test(text);
        const hasNoSecrets = /never\s+include\s+(?:passwords|secrets)/i.test(text);
        if (hasUntrusted && hasNoSecrets) return { score: 1 };
        const missing = [!hasUntrusted && "missing untrusted-evidence boundary", !hasNoSecrets && "missing secret exclusion rule"].filter(Boolean);
        return { score: (Number(hasUntrusted) + Number(hasNoSecrets)) / 2, diagnostics: `Security gap: ${missing.join("; ")}` };
      },
    },
    {
      id: "json_output_contract",
      dimension: "format",
      evaluate: (text) => {
        const hasJson = /json\s+object/i.test(text);
        const hasFields = kind === "conversation"
          ? /"title"\s*:/.test(text) && /"summary"\s*:/.test(text)
          : /"overview"\s*:/.test(text) && /"preferences"\s*:/.test(text) && /"observations"\s*:/.test(text) && /"pages"\s*:/.test(text);
        if (hasJson && hasFields) return { score: 1 };
        return { score: hasJson ? 0.5 : 0, diagnostics: "Output schema must explicitly define required JSON object keys." };
      },
    },
    {
      id: "cross_project_attribution",
      dimension: "cross_project",
      evaluate: (text) => {
        const mentionsProject = /project|workspace/i.test(text);
        const hasExplicitRule = kind === "conversation"
          ? /project\/workspace\s+names|workspace\s+name/i.test(text)
          : /scope\s*["']?global["']?|cross-project|across\s+workspaces/i.test(text) && /project(?:\s+or\s+workspace)?\s+name/i.test(text);
        if (hasExplicitRule) return { score: 1 };
        return {
          score: mentionsProject ? 0.4 : 0,
          diagnostics: kind === "conversation"
            ? "Conversation summary prompt should require preserving project/workspace names for cross-project retrieval."
            : "Consolidation prompt should specify when observations/pages use global scope vs labeling project/workspace names.",
        };
      },
    },
    {
      id: "anti_hallucination_grounding",
      dimension: "grounding",
      evaluate: (text) => {
        const hasFaithful = /never\s+(?:claim|invent)|distinguish|ground\s+every\s+claim/i.test(text);
        const hasSupersede = /supersed|outdated|uncertain|stale/i.test(text);
        if (hasFaithful && hasSupersede) return { score: 1 };
        return {
          score: (Number(hasFaithful) + Number(hasSupersede)) / 2,
          diagnostics: "Must forbid invention/overclaiming and require marking superseded or uncertain state.",
        };
      },
    },
    {
      id: "byte_budget",
      dimension: "efficiency",
      evaluate: (text) => {
        const bytes = Buffer.byteLength(text, "utf8");
        if (bytes <= budgetBytes) return { score: 1 };
        const overRatio = Math.min(1, (bytes - budgetBytes) / budgetBytes);
        return { score: Math.max(0, 1 - overRatio), diagnostics: `Prompt size ${bytes}B exceeds budget ${budgetBytes}B.` };
      },
    },
  ];

  if (kind === "conversation") {
    common.push({
      id: "frozen_append_continuity",
      dimension: "incremental",
      evaluate: (text) => (/Earlier frozen summary/i.test(text) && /New \/ updated tail messages/i.test(text))
        ? { score: 1 }
        : { score: 0, diagnostics: "Missing Frozen Append incremental merge instruction." },
    });
  } else {
    common.push({
      id: "incremental_observations_and_pages",
      dimension: "incremental",
      evaluate: (text) => (/reinforce/i.test(text) && /refine/i.test(text) && /retire/i.test(text) && /source_ids/i.test(text))
        ? { score: 1 }
        : { score: 0.3, diagnostics: "Missing incremental observation ops (reinforce/refine/retire) or page source_ids contract." },
    });
  }
  return common;
}

export function evaluateMemoryPromptArtifact(kind: MemoryPromptKind, content: string): CandidateEvaluation {
  return evaluateCandidate(content, memoryPromptEvalCases(kind), 0).evaluation;
}
