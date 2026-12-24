import { runtimeError } from "./runtime-localization";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RunPermissionMode } from "@qone/protocol";
import type { PiAdapter } from "./pi-adapter.js";
import type { SubagentController } from "./subagent-runner.js";
import { subagentResultForModel } from "./subagent-result.js";
import { delegationGuidance, type DelegationTurn } from "./subagent-delegation.js";
import { subagentProfileSchema, subagentTargetSchema, type SubagentSelection, type SubagentWorkflowStep } from "./subagent-selection.js";
import { createSelectTool } from "./subagent-select.js";

interface SubagentToolOptions {
  controller: () => SubagentController | undefined;
  delegate?: Parameters<PiAdapter["setSubagentDispatcher"]>[0];
  eventSessionId: string;
  subagentRunId?: string;
  subagentDepth: number;
  modelName?: string;
  policy: DelegationTurn["policy"];
  /** Enabled specialists and media capabilities, from subagentRoster(). */
  roster?: string;
  turn: () => DelegationTurn | undefined;
  runId: () => string | undefined;
  permissionMode: () => RunPermissionMode;
  serverIds?: string[];
  mediaMimeType: (runId: string, mediaPath: string) => string | undefined;
  /** One text completion on the parent's model; enables anonymous best-of-N selection. */
  completeText?: (preferredModel: string | undefined, system: string, user: string, maxTokens: number, signal: AbortSignal) => Promise<{ text: string }>;
}

/** Model-facing delegation contract; routing and task execution stay in the runner. */
export function createSubagentTools(options: SubagentToolOptions): ToolDefinition[] {
  const { eventSessionId, subagentRunId, subagentDepth, modelName, policy } = options;
  const controller = options.controller();
  const canDelegate = Boolean(options.delegate && policy.level !== "off");
  const required = canDelegate && policy.level === "required";
  const checkChild = (id: string) => {
    const target = controller!.query(id);
    const owner = subagentRunId ? controller!.query(subagentRunId) : undefined;
    if (!target || target.parentSessionId !== (owner?.parentSessionId ?? eventSessionId)) throw new Error("Subagent is outside this conversation");
    if (subagentRunId) {
      let ancestor = target.parentSubagentId;
      while (ancestor && ancestor !== subagentRunId) ancestor = controller!.query(ancestor)?.parentSubagentId;
      if (ancestor !== subagentRunId) throw new Error("Only descendant subagents can be inspected or controlled");
    }
  };
  const inspectTools: ToolDefinition[] = controller ? [{
    name: "finalize_response",
    label: "Finalize response",
    description: "Authorize the final answer only after every required subagent has ended and its result or failure has been processed. If it reports missing dependencies, continue the required child work first.",
    parameters: Type.Object({
      resolvedSubagentRunIds: Type.Array(Type.String({ minLength: 1, maxLength: 128 }), { maxItems: 256 }),
      ...(required ? { userOptOut: Type.Optional(Type.String({ description: "Only if this user explicitly forbids delegation: quote their exact instruction. Otherwise omit or leave empty." })) } : {}),
    }),
    executionMode: "sequential",
    execute: async (_toolCallId, params) => {
      const parentRunId = options.runId();
      if (!parentRunId) throw new Error("No active parent run");
      const { resolvedSubagentRunIds, userOptOut } = params as { resolvedSubagentRunIds: string[]; userOptOut?: string };
      if (required && userOptOut?.trim()) {
        const turn = options.turn();
        if (!turn?.request.includes(userOptOut.trim())) throw new Error("Quote the user's current instruction verbatim.");
        turn.optedOut = true;
      }
      const result = controller.finalize(parentRunId, resolvedSubagentRunIds);
      return { content: [{ type: "text" as const, text: JSON.stringify(result) }], details: result };
    },
  }, {
    name: "inspect_subagent",
    label: "Inspect subagent",
    description: "Read a subagent's compact result: status, latest summary, images and child IDs.",
    promptSnippet: "Inspect before follow-up. After reading, briefly tell the user what was actually returned and how you'll use it before other tools. Active or empty results don't verify completion.",
    parameters: Type.Object({ runId: Type.String({ minLength: 1, maxLength: 128 }) }),
    execute: async (_toolCallId, params) => {
      const runId = (params as { runId: string }).runId;
      checkChild(runId);
      const result = controller.query(runId);
      if (!result) throw new Error(`Unknown subagent ${runId}`);
      controller.acknowledge(runId);
      return subagentResultForModel(result);
    },
  }] : [];
  const workflowTool: ToolDefinition[] = canDelegate && controller && policy.backgroundEnabled ? [{
    name: "run_subagent_workflow",
    label: "Run subagent workflow",
    description: 'Run independent steps in parallel; dependsOn waits for prerequisites. Pick each step\'s target as in dispatch_subagent: the saved specialist that fits (subagentId), a matching media capability, or capability="temporary" only when no specialist fits.',
    parameters: Type.Object({
      steps: Type.Array(Type.Object({
        id: Type.String({ minLength: 1, maxLength: 64 }),
        title: Type.String({ minLength: 1, maxLength: 120 }),
        task: Type.String({ minLength: 1, maxLength: 32_000 }),
        capability: subagentTargetSchema,
        subagentId: subagentProfileSchema,
        dependsOn: Type.Optional(Type.Array(Type.String({ maxLength: 64 }), { maxItems: 32 })),
      }), { minItems: 1, maxItems: 128 }),
    }),
    executionMode: "sequential",
    execute: async (_toolCallId, params, signal) => {
      const input = params as { steps: SubagentWorkflowStep[] };
      const parentRunId = options.runId();
      if (!parentRunId) throw new Error("No active parent run");
      void controller.workflow(eventSessionId, parentRunId, input.steps, {
        model: modelName, permissionMode: options.permissionMode(), serverIds: options.serverIds, signal, background: true,
      }).catch(() => undefined);
      return { content: [{ type: "text" as const, text: "Subagent workflow started in background. Use list_subagents or inspect_subagent when you want to process a result." }], details: { background: true } };
    },
  }] : [];
  const controlTools: ToolDefinition[] = controller ? [{
    name: "wait_subagent",
    label: "Wait for subagent",
    description: "Wait for a subagent to finish and return its current result.",
    promptSnippet: "Briefly report the returned status and summary before continuing. Timeouts and empty summaries are not completed results.",
    parameters: Type.Object({ runId: Type.String({ minLength: 1, maxLength: 128 }), timeoutMs: Type.Optional(Type.Number({ minimum: 1000, maximum: 86_400_000 })) }),
    executionMode: "sequential",
    execute: async (_toolCallId, params, signal) => {
      const input = params as { runId: string; timeoutMs?: number };
      checkChild(input.runId);
      const result = await controller.wait(input.runId, input.timeoutMs, signal, subagentRunId);
      controller.acknowledge(input.runId);
      return subagentResultForModel(result);
    },
  }, {
    name: "control_subagent",
    label: "Control subagent",
    description: policy.level === "off" ? "Stop an existing subagent. Delegation is disabled." : "Stop, resume, retry, steer or send a follow-up to an existing subagent session.",
    promptSnippet: policy.level === "off" ? undefined : "Reuse the runId for the same task or media, even in later turns: steer active work, follow_up after completion. Before other tools, briefly report a finished result or just acceptance if still active.",
    parameters: Type.Object({
      runId: Type.String({ minLength: 1, maxLength: 128 }),
      action: policy.level === "off" ? Type.Literal("stop") : Type.Union([Type.Literal("stop"), Type.Literal("resume"), Type.Literal("retry"), Type.Literal("steer"), Type.Literal("follow_up")]),
      message: Type.Optional(Type.String({ maxLength: 32_000 })),
    }),
    executionMode: "sequential",
    execute: async (_toolCallId, params, signal) => {
      const input = params as { runId: string; action: "stop" | "resume" | "retry" | "steer" | "follow_up"; message?: string };
      checkChild(input.runId);
      if (signal?.aborted) throw signal.reason ?? new Error("aborted");
      if ((policy.level === "off" || options.turn()?.optedOut) && input.action !== "stop") throw new Error("Subagent delegation is disabled for this turn");
      const result = await controller.control(input.runId, input.action, input.message, signal, subagentRunId);
      const turn = options.turn();
      if (turn && ["follow_up", "resume", "retry"].includes(input.action)) turn.reusedChild = true;
      return subagentResultForModel(result);
    },
  }] : [];
  const listTool: ToolDefinition[] = canDelegate && controller ? [{
    name: "list_subagents",
    label: "List subagents",
    description: "List existing sessions and delegation targets. The temporary target is only for work no saved specialist fits; media targets only handle their named capability.",
    parameters: Type.Object({}),
    execute: async () => {
      const result = { ...controller.catalog(), existing: controller.list(eventSessionId, subagentRunId) };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  }] : [];
  const delegateTool: ToolDefinition[] = canDelegate ? [{
    name: "dispatch_subagent",
    label: "Delegate to subagent",
    description: `${delegationGuidance[policy.level]} Respect this turn's user instructions. Assign distinct work with a reason and compact deliverable. Match every task to a target before dispatching: when a saved specialist's description covers it, you must use that subagentId with capability omitted/null. Choose a media capability only for its named task. Use capability="temporary" (temporary general agent) only when no specialist fits. ${policy.backgroundEnabled ? "Ordinary tasks default to background." : "Use background=false."} Temporary media attachments require foreground. Originals are forwarded by reference; don't download first. Reuse runId for follow-ups and recoverable failures. Background results arrive after the current turn's tool batch; the ledger survives compaction and later turns. List or inspect children and process every result or failure before finalizing. Limit: ${policy.maxConcurrent} concurrent.${options.roster ? `\n\n${options.roster}` : ""}`,
    parameters: Type.Object({
      title: Type.String({ minLength: 1, maxLength: 120 }),
      task: Type.String({ minLength: 1, maxLength: 32_000 }),
      reason: Type.String({ minLength: 1, maxLength: 4_000 }),
      expectedResult: Type.String({ minLength: 1, maxLength: 8_000 }),
      capability: subagentTargetSchema,
      subagentId: subagentProfileSchema,
      mediaPath: Type.Optional(Type.String()),
      background: Type.Optional(Type.Boolean()),
    }),
    executionMode: "parallel",
    execute: async (toolCallId, params, signal) => {
      const input = params as SubagentSelection & { title: string; task: string; reason: string; expectedResult: string; mediaPath?: string; background?: boolean };
      if (!input.reason?.trim() || !input.expectedResult?.trim()) throw new Error("Subagent reason and expectedResult are required");
      const parentRunId = options.runId();
      if (!parentRunId || !options.delegate) throw new Error("No active parent run");
      const background = input.background ?? (policy.backgroundEnabled && !input.mediaPath);
      if (input.mediaPath && background) throw runtimeError("subagent-tools.a_subagent_receiving_a_temporary_video_file_must_wait", {});
      const mediaMimeType = input.mediaPath ? options.mediaMimeType(parentRunId, input.mediaPath) : undefined;
      if (input.mediaPath && !mediaMimeType) throw runtimeError("subagent-tools.mediapath_must_be_a_media_path_just_retrieved_by", {});
      const result = await options.delegate({
        parentSessionId: eventSessionId, parentRunId, parentSubagentId: subagentRunId, depth: subagentDepth + 1, toolCallId,
        title: input.title.trim(), task: input.task.trim(), subagentId: input.subagentId, capability: input.capability,
        mediaAttachment: input.mediaPath ? { type: "file", name: input.mediaPath.split(/[\\/]/).at(-1) ?? "video", mimeType: mediaMimeType!, data: "", localPath: input.mediaPath, temporary: true } : undefined,
        fallbackModel: modelName, permissionMode: options.permissionMode(), serverIds: options.serverIds, background, signal,
        reason: input.reason.trim(), expectedResult: input.expectedResult.trim(),
      });
      const completed = (() => {
        try { return JSON.parse(result) as { runId?: string }; } catch { return undefined; }
      })();
      const info = completed?.runId ? controller?.query(completed.runId) : undefined;
      return info ? subagentResultForModel(info) : { content: [{ type: "text", text: result }], details: {} };
    },
  }] : [];
  // Only a child has a parent to talk to; the root conversation has no target.
  const messageTool: ToolDefinition[] = controller && subagentRunId ? [{
    name: "message_parent",
    label: "Message parent",
    description: "Send a short status, question or blocker to the parent agent that delegated this task. Delivery is asynchronous: keep working on the independent parts of the task and do not block waiting for a reply. Do not use it for the final result, which belongs in your last assistant message.",
    parameters: Type.Object({ message: Type.String({ minLength: 1, maxLength: 8_000 }) }),
    executionMode: "sequential",
    execute: async (_toolCallId, params) => {
      const result = controller.messageParent(subagentRunId, (params as { message: string }).message);
      return {
        content: [{ type: "text" as const, text: result.delivered
          ? "Message delivered to the parent agent."
          : "Message recorded for the parent agent; it will be read on the parent's next turn." }],
        details: result,
      };
    },
  }] : [];
  const completeText = options.completeText;
  const selectTool: ToolDefinition[] = canDelegate && controller && completeText ? [createSelectTool({
    query: (runId) => controller.query(runId),
    check: checkChild,
    complete: (system, user, maxTokens, signal) => completeText(modelName, system, user, maxTokens, signal),
  })] : [];
  return [...inspectTools, ...workflowTool, ...controlTools, ...listTool, ...delegateTool, ...messageTool, ...selectTool];
}
