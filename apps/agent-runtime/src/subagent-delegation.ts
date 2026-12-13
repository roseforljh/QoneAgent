import { DEFAULT_SUBAGENT_RUNTIME, type DelegationLevel, type SubagentRuntimeConfig } from "@qone/protocol";

// Keep only stable policy in the tool definitions. Never capture a user's request in a cached session.
export function delegationPolicy(
  config: SubagentRuntimeConfig = DEFAULT_SUBAGENT_RUNTIME,
  scope: { subagentDepth?: number; subagentRunId?: string; internalTurn?: boolean } = {},
) {
  const child = Boolean(scope.subagentRunId || scope.subagentDepth);
  const blocked = config.delegationLevel === "off" || (child && !config.allowNested) || (scope.subagentDepth ?? 0) >= config.maxDepth;
  const level: DelegationLevel = blocked ? "off" : child || scope.internalTurn ? "conservative" : config.delegationLevel;
  return { level, maxConcurrent: config.maxConcurrent, backgroundEnabled: config.backgroundEnabled };
}

export interface DelegationTurn {
  policy: ReturnType<typeof delegationPolicy>;
  request: string;
  optedOut?: boolean;
  reusedChild?: boolean;
  missedDelegations?: number;
}

export const delegationGuidance: Record<DelegationLevel, string> = {
  off: "Do not delegate.",
  conservative: "Prefer working solo. Delegate only complex work with a clear benefit or a required specialist capability.",
  balanced: "Delegate when parallel work, context isolation, specialist skills or independent review outweigh the overhead. Handle simple work directly.",
  proactive: "Actively split independent research, investigation, implementation or validation early. Work in parallel; keep trivial tasks local.",
  required: "Delegate at least one real part of this task before answering, even if only an independent check. A follow-up with an existing child counts. If the user explicitly forbids delegation, quote that instruction in finalize_response.userOptOut instead.",
};
