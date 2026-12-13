import { runtimeError } from "./runtime-localization";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { RunPermissionMode } from "@qone/protocol";
import type { PiAdapter } from "./pi-adapter.js";
import type { SubagentController } from "./subagent-runner.js";
import { subagentResultForModel } from "./subagent-result.js";
import { delegationGuidance, type DelegationTurn } from "./subagent-delegation.js";
import { subagentProfileSchema, subagentTargetSchema, type SubagentSelection, type SubagentWorkflowStep } from "./subagent-selection.js";

interface SubagentToolOptions {
  controller: () => SubagentController | undefined;
  delegate?: Parameters<PiAdapter["setSubagentDispatcher"]>[0];
  eventSessionId: string;
  subagentRunId?: string;
  subagentDepth: number;
  modelName?: string;
  policy: DelegationTurn["policy"];
  turn: () => DelegationTurn | undefined;
  runId: () => string | undefined;
  permissionMode: () => RunPermissionMode;
  serverIds?: string[];
  mediaMimeType: (runId: string, mediaPath: string) => string | undefined;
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
    description: "Read a subagent's actual status, latest turn summary, generated images and child IDs by run ID. Returns a compact result, not the full transcript.",
    promptSnippet: "Use inspect_subagent before following up with an existing agent. After reading, briefly tell the user what was actually returned and how you will use it before calling other tools. An active status or empty summary does not establish completion or verification; do not defer this acknowledgement to the end of the final answer.",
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
    description: 'Run dependent or independent subagent steps, such as scout → implement → review. Choose capability="temporary" for ordinary steps, a media capability for media steps, or subagentId for a saved profile. Independent steps run in parallel; dependent steps wait for their prerequisites.',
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
    promptSnippet: "Use wait_subagent when you need a background child's final result. After it returns, briefly acknowledge the actual returned status and summary before continuing; a timeout or empty summary is not a completed result.",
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
    promptSnippet: policy.level === "off" ? undefined : "For follow-up questions about the same task or media, reuse the existing runId with follow_up, including after completion and in later user turns. Use steer to correct an active task. This retains the child conversation; do not dispatch a new agent merely because the previous turn completed. If this call returns a finished turn's result, briefly acknowledge that result before continuing other tools; if the child remains active, only report that the control request was accepted, not that the task finished.",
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
    description: "List existing agent sessions and available delegation targets. The temporary target is the default for ordinary code review, file analysis, research, and other tasks without a special media ability. Capability targets are only for their named media ability.",
    parameters: Type.Object({}),
    execute: async () => {
      const result = { ...controller.catalog(), existing: controller.list(eventSessionId, subagentRunId) };
      return { content: [{ type: "text", text: JSON.stringify(result) }], details: result };
    },
  }] : [];
  const delegateTool: ToolDefinition[] = canDelegate ? [{
    name: "dispatch_subagent",
    label: "Delegate to subagent",
    description: `${delegationGuidance[policy.level]} Respect explicit user instructions for this turn. Assign distinct work, explain its benefit and specify a compact deliverable. For ordinary code review, file analysis, research, or read-only work, explicitly choose capability="temporary" to use the configured temporary general agent. Choose a media capability only for a task that explicitly needs that named media ability. To select a saved profile, supply subagentId and omit capability or set it to null. Do not combine targets. Omitted/null capability with no profile also uses the temporary agent for legacy calls. ${policy.backgroundEnabled ? "Ordinary tasks run in the background by default." : "Background is disabled; use background=false."} Process every child's result or failure before finalizing. Media tasks with a temporary attachment remain foreground. For follow-up questions and recoverable failures, reuse the existing runId with control_subagent follow_up. The user's original attachments are forwarded by reference; do not download them before delegation. Background children remain attached to this parent conversation: their completion or failure is delivered at the next assistant-turn boundary after the current generation and tool batch, and the persistent ledger is restored after compaction or on the next run. Do not assume a background child was forgotten; use list_subagents or inspect_subagent to process it. The configured maximum of ${policy.maxConcurrent} is a simultaneous running limit.`,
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
  return [...inspectTools, ...workflowTool, ...controlTools, ...listTool, ...delegateTool, ...messageTool];
}
