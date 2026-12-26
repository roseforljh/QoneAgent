




import { preserveServerOperationResult, serverOperationInfo, serverOperationCancelled, assistantPartsFromPiMessage, textBeforeAssistantBlock, applyAssistantToolEvent, applyReasoningDelta, type AssistantMessagePart, type AgentCommunicationInfo, type ArtifactInfo, type CompactionMarkerInfo, type RunInfo } from "@qone/protocol";

import { getQoneMessageQueue } from "../lib/qone-message-queue";
import { lastUserTurn } from "../lib/agent-communication";
import { sessionStore } from "../lib/session-execution-state";
import { dropHeldGoalNotice, notifyAgentTaskFinished } from "../lib/task-notifications";
import { sessionById } from "../lib/store-indexes";


import type { ExecutionPhase, ToolCall } from "../store";


import type { AgentEvent } from "@qone/protocol";

const rid = () => crypto.randomUUID();

function executionPhaseForTool(toolName: string): ExecutionPhase {
  if (toolName === "qone_video_download" || toolName === "qone_video_staging_dir") return "downloading";
  if (toolName.startsWith("qone_video_") || toolName.startsWith("qone_media_")) return "media-attachment";
  return "external-tool";
}

export function handleAgentEvent(ev: AgentEvent, eventStore: ReturnType<typeof sessionStore>, dependencies: ReturnType<typeof import("../store").bridgeDependencies>) {
  const { clearDelta, pendingAgentRuns, stopRequestedSessionIds, forceStopRequestedSessionIds, stopRun, flushNow, queueReasoning, queueDelta, queueToolUpdate, ensureStreamingToolPart, finishStopRequest, requestSessionMessages } = dependencies;

        if (ev.sessionId && ev.runId && ev.type === "context.compaction.started") {
          const p = ev.payload as { id?: unknown; throughMessageId?: unknown; partIndex?: number; startedAt?: unknown; source?: unknown } | null;
          if (p?.source === "automatic" && typeof p.id === "string" && typeof p.throughMessageId === "string" && typeof p.startedAt === "number") {
            const { id, throughMessageId, startedAt } = p;
            const { sessionId, runId } = ev;
            eventStore.setState((state) => ({ autoCompactionStatuses: { ...state.autoCompactionStatuses, [sessionId]: { id, runId, throughMessageId, startedAt, partIndex: p.partIndex } } }));
          }
        } else if (ev.sessionId && ev.runId && (ev.type === "context.compacted" || ev.type === "context.compaction.interrupted")) {
          const p = ev.payload as { id?: unknown; throughMessageId?: unknown; partIndex?: number; createdAt?: unknown; source?: unknown } | null;
          if (p?.source === "automatic" && typeof p.id === "string" && typeof p.throughMessageId === "string" && typeof p.createdAt === "number") {
            const sessionId = ev.sessionId;
            const marker: CompactionMarkerInfo = { id: p.id, runId: ev.runId, partIndex: p.partIndex, throughMessageId: p.throughMessageId, createdAt: p.createdAt, status: ev.type === "context.compacted" ? "completed" : "interrupted", source: "automatic" };
            eventStore.setState((state) => {
              const autoCompactionStatuses = { ...state.autoCompactionStatuses };
              if (autoCompactionStatuses[sessionId]?.runId === ev.runId) delete autoCompactionStatuses[sessionId];
              return {
                autoCompactionStatuses,
                ...(state.currentSessionId === sessionId ? { compactions: [...state.compactions.filter((item) => item.id !== marker.id), marker] } : {}),
              };
            });
          }
        }
        if ((ev.type === "agent.steer.delivered" || ev.type === "agent.steer.undelivered") && ev.sessionId) {
          const queueItemId = (ev.payload as { queueItemId?: unknown } | undefined)?.queueItemId;
          if (typeof queueItemId === "string") getQoneMessageQueue(ev.sessionId)?.settleSteer(queueItemId, ev.type === "agent.steer.delivered");
          if (ev.type === "agent.steer.delivered" && ev.sessionId === eventStore.getState().currentSessionId) {
            clearDelta(ev.sessionId);
            eventStore.setState({ streaming: "", streamingParts: [], activeMessageSequence: undefined, preparedToolCallIds: [] });
          }
        }
        if (ev.runId && ev.type === "agent.started") {
          // A system turn (background wake, goal, schedule) can start while a user
          // send is in flight; bind only the request this run was started for.
          const startedFor = (ev.payload as { requestId?: unknown } | undefined)?.requestId;
          eventStore.setState((st) => {
            const persistedIds = new Set<string>();
            for (const pending of pendingAgentRuns.values()) {
              if (pending.sessionId === ev.sessionId && !pending.completed && (pending.runId ? pending.runId === ev.runId : typeof startedFor !== "string" || startedFor === pending.requestId)) {
                pending.runId = ev.runId;
                persistedIds.add(pending.userMessageId);
                if (pending.queueItemId) getQoneMessageQueue(pending.sessionId)?.settleSend(pending.queueItemId, true);
              }
            }
            // Only rebuild the history when one of its rows actually changes;
            // an unchanged array keeps every downstream selector stable.
            let messages = st.messages;
            if (ev.sessionId === st.currentSessionId && persistedIds.size > 0) {
              let changed = false;
              const next = st.messages.map((message) => {
                if (!persistedIds.has(message.id) || message.persisted !== false) return message;
                changed = true;
                return { ...message, persisted: true };
              });
              if (changed) messages = next;
            }
            return {
              messages,
              activeRunId: ev.runId,
              executionPhase: { runId: ev.runId!, phase: "preparing", startedAt: ev.timestamp },
              running: true,
              runningSessionIds: ev.sessionId && !st.runningSessionIds.includes(ev.sessionId) ? [...st.runningSessionIds, ev.sessionId] : st.runningSessionIds,
              completedSessionIds: ev.sessionId ? st.completedSessionIds.filter((id) => id !== ev.sessionId) : st.completedSessionIds,
              runs: st.runs.some((run) => run.id === ev.runId)
                ? st.runs
                : [{ id: ev.runId!, sessionId: ev.sessionId ?? st.currentSessionId ?? "", status: "running", startedAt: ev.timestamp }, ...st.runs],
            };
          });
          if (ev.sessionId && stopRequestedSessionIds.has(ev.sessionId)) {
            // Stop was pressed before the run id arrived; a further press forces it.
            eventStore.setState({ stoppingRunId: ev.runId });
            stopRun(ev.sessionId, ev.runId, forceStopRequestedSessionIds.has(ev.sessionId));
          }
        }
        const p = ev.payload as Record<string, unknown> | undefined;

        if (ev.type === "agent.waiting_subagents" && ev.runId === eventStore.getState().activeRunId) {
          const children = Array.isArray(p?.subagents) ? p.subagents : [];
          eventStore.setState({ waitingSubagents: children.flatMap((child) => {
            if (!child || typeof child !== "object") return [];
            const item = child as { runId?: unknown; title?: unknown };
            return typeof item.runId === "string" && typeof item.title === "string"
              ? [{ runId: item.runId, title: item.title }]
              : [];
          }) });
        }

        if (ev.type === "context.usage" && ev.sessionId && typeof p?.model === "string"
          && typeof p.tokens === "number" && Number.isFinite(p.tokens) && p.tokens >= 0
          && typeof p.contextWindow === "number" && Number.isFinite(p.contextWindow) && p.contextWindow > 0) {
          const usage = { sessionId: ev.sessionId, model: p.model, tokens: p.tokens, contextWindow: p.contextWindow };
          eventStore.setState((state) => state.currentSessionId === ev.sessionId && state.selectedModelId === usage.model
            && (!ev.runId || ev.runId === state.activeRunId)
            ? { contextUsage: usage, contextUsageRequestId: undefined } : state);
        }

        if (ev.type === "artifact.created" && p && typeof p.id === "string" && ev.sessionId === eventStore.getState().currentSessionId) {
          eventStore.setState((st) => ({ artifacts: st.artifacts.some((artifact) => artifact.id === p.id) ? st.artifacts : [p as unknown as ArtifactInfo, ...st.artifacts] }));
        }

        if (ev.type === "run.status" && ev.runId && typeof p?.status === "string") {
          eventStore.setState((st) => ({ runs: st.runs.map((run) => run.id === ev.runId ? { ...run, status: p.status as RunInfo["status"] } : run) }));
        }

        if (ev.type === "model.request.started" && ev.runId === eventStore.getState().activeRunId) {
          eventStore.setState({
            modelRequest: { runId: ev.runId!, startedAt: ev.timestamp },
            executionPhase: { runId: ev.runId!, phase: "model-generation", startedAt: ev.timestamp },
          });
        }

        if (ev.runId && (ev.type === "model.request.response" || ev.type === "model.request.retry")) {
          eventStore.setState((state) => {
            const request = state.modelRequest;
            if (!request || request.runId !== ev.runId || state.activeRunId !== ev.runId) return state;
            if (ev.type === "model.request.response") {
              if (typeof p?.status !== "number" || !Number.isInteger(p.status)) return state;
              const errorStatus = p.status >= 400 ? p.status : undefined;
              return { modelRequest: { ...request, errorStatus, retry: errorStatus ? request.retry : undefined } };
            }
            const retry = typeof p?.attempt === "number" && typeof p.maxAttempts === "number"
              ? { attempt: p.attempt, maxAttempts: p.maxAttempts } : undefined;
            return { modelRequest: { ...request, retry } };
          });
        }

        if (ev.type === "media.phase" && ev.runId === eventStore.getState().activeRunId) {
          const phase = p?.phase === "provider-processing" && p?.status === "started"
            ? "provider-processing"
            : p?.phase === "provider-processing" && p?.status === "completed"
              ? "model-generation"
              : undefined;
          if (phase) eventStore.setState({ executionPhase: { runId: ev.runId!, phase, startedAt: ev.timestamp } });
        }

        // Product protocol event; Pi event names never cross into this reducer.
        if (ev.type === "message.started" && ev.runId === eventStore.getState().activeRunId && (p?.message as { role?: unknown } | undefined)?.role === "assistant") {
          clearDelta(ev.sessionId);
          eventStore.setState({ activeMessageSequence: ev.sequence, streaming: "", waitingSubagents: [] });
        }

        else if (ev.type === "message.block.started" && ev.runId === eventStore.getState().activeRunId) {
          flushNow(ev.sessionId);
          eventStore.setState((st) => {
            const messageSequence = st.activeMessageSequence;
            if (messageSequence === undefined) return st;
            const priorText = textBeforeAssistantBlock(st.streamingParts, st.streaming, messageSequence, p?.blockType);
            const newTool: AssistantMessagePart[] = p?.blockType === "tool-call"
              ? [{
                  type: "tool-call",
                  toolCallId: typeof p.toolCallId === "string" && p.toolCallId
                    ? p.toolCallId
                    : `pi-${messageSequence}-${p.contentIndex ?? st.streamingParts.length}`,
                  toolName: String(p.toolName ?? "tool"),
                  args: p.args ?? {},
                  messageSequence,
                }]
              : [];
            return { streaming: "", streamingParts: [...st.streamingParts, ...priorText, ...newTool] };
          });
        }

        else if ((ev.type === "message.block.completed" || ev.type === "message.delta") && ev.runId === eventStore.getState().activeRunId && p?.blockType === "tool-call") {
          eventStore.setState((st) => {
            const fallbackId = st.activeMessageSequence !== undefined && typeof p.contentIndex === "number"
              ? `pi-${st.activeMessageSequence}-${p.contentIndex}`
              : undefined;
            const toolCallId = typeof p.toolCallId === "string" && p.toolCallId ? p.toolCallId : fallbackId;
            const parts = st.streamingParts.map((part): AssistantMessagePart =>
              part.type === "tool-call" && part.toolCallId === fallbackId && toolCallId
                ? { ...part, toolCallId }
                : part
            );
            if (!toolCallId) return { streamingParts: parts };
            const hasStartedCall = st.toolCalls.some((call) => call.runId === ev.runId && call.toolCallId === toolCallId);
            return {
              streamingParts: applyAssistantToolEvent(parts, "tool.started", { ...p, toolCallId }),
              preparedToolCallIds: ev.type !== "message.block.completed" || hasStartedCall || st.preparedToolCallIds.includes(toolCallId)
                ? st.preparedToolCallIds
                : [...st.preparedToolCallIds, toolCallId],
            };
          });
        }

        else if (ev.type === "message.block.completed" && p?.blockType === "reasoning" && ev.runId === eventStore.getState().activeRunId) {
          flushNow(ev.sessionId);
          eventStore.setState((st) => ({ streamingParts: applyReasoningDelta(st.streamingParts, { ...p, complete: true }, st.activeMessageSequence ?? ev.sequence) }));
        }

        else if (ev.type === "message.reasoning.delta" && ev.runId === eventStore.getState().activeRunId) {
          if (typeof p?.delta === "string") queueReasoning(p.delta, typeof p.contentIndex === "number" ? p.contentIndex : undefined, ev.sessionId);
        }

        else if (ev.type === "message.delta" && ev.runId === eventStore.getState().activeRunId && typeof p?.delta === "string") {
          queueDelta(p.delta, ev.sessionId);
        }

        else if (ev.type === "message.completed" && ev.runId === eventStore.getState().activeRunId && (p?.message as { role?: unknown } | undefined)?.role === "assistant") {
          clearDelta(ev.sessionId);
          eventStore.setState((st) => {
            const messageSequence = st.activeMessageSequence ?? ev.sequence;
            const completedParts = assistantPartsFromPiMessage(p, messageSequence);
            const activeToolCallIds = new Set(
              st.toolCalls
                .filter((call) => call.runId === ev.runId)
                .map((call) => call.toolCallId),
            );
            const newlyPrepared = completedParts.flatMap((part) =>
              part.type === "tool-call" && !activeToolCallIds.has(part.toolCallId)
                ? [part.toolCallId]
                : [],
            );
            return {
              streaming: "",
              activeMessageSequence: undefined,
              streamingParts: [
                ...st.streamingParts.filter((part) => part.messageSequence !== messageSequence),
                ...completedParts,
              ],
              preparedToolCallIds: [...new Set([...st.preparedToolCallIds, ...newlyPrepared])],
            };
          });
        }

        else if (ev.type === "tool.started") {
          const toolCallId = typeof p?.toolCallId === "string" && p.toolCallId ? p.toolCallId : rid();
          const toolPayload: Record<string, unknown> & { toolCallId: string } = { ...(p ?? {}), toolCallId };
          // A script's nested call (codemode) is listed inside its parent's card,
          // not as a transcript part of its own and not as the run's current phase.
          const nested = typeof p?.parentToolCallId === "string" && p.parentToolCallId.length > 0;
          const activeRun = ev.runId === eventStore.getState().activeRunId && !nested;
          if (activeRun) flushNow(ev.sessionId);
          const tc: ToolCall = {
            toolCallId,
            parentToolCallId: typeof p?.parentToolCallId === "string" ? p.parentToolCallId : undefined,
            sourceSubagentId: ev.sourceSubagentId,
            runId: ev.runId ?? "",
            toolName: String(toolPayload.toolName ?? "tool"),
            status: "running",
            startedAt: ev.timestamp,
            args: toolPayload.input ?? toolPayload.args,
            argsText: (() => {
              const value = toolPayload.input ?? toolPayload.args;
              if (typeof value === "string") return value;
              try { return JSON.stringify(value ?? {}); } catch { return "{}"; }
            })(),
          };
          eventStore.setState((st) => {
            const lastPart = st.streamingParts.at(-1);
            const messageSequence = st.activeMessageSequence
              ?? (lastPart?.type === "tool-call" ? lastPart.messageSequence : ev.sequence);
            const existing = st.toolCalls.find((t) => t.toolCallId === toolCallId);
            return {
              executionPhase: ev.runId === st.activeRunId && !nested
                ? { runId: ev.runId!, phase: executionPhaseForTool(tc.toolName), startedAt: ev.timestamp, toolName: tc.toolName }
                : st.executionPhase,
              toolCalls: existing
                ? st.toolCalls.map((t) => t.toolCallId === toolCallId
                    ? { ...t, ...tc, startedAt: t.startedAt ?? tc.startedAt, completedAt: undefined }
                    : t)
                : [...st.toolCalls, tc],
              preparedToolCallIds: st.preparedToolCallIds.filter((id) => id !== toolCallId),
              ...(ev.runId === st.activeRunId && !nested ? {
                streaming: "",
                streamingParts: ensureStreamingToolPart(
                  st.streaming
                    ? [...st.streamingParts, { type: "text", text: st.streaming, messageSequence: st.activeMessageSequence ?? ev.sequence, phase: "commentary" }]
                    : st.streamingParts,
                  toolPayload,
                  messageSequence,
                ),
              } : {}),
            };
          });
        } else if (ev.type === "tool.updated" && (ev.runId === eventStore.getState().activeRunId || Boolean(ev.sourceSubagentId))) {
          if (typeof p?.toolCallId === "string") queueToolUpdate(p.toolCallId, ev.runId!, p.update, ev.sessionId);
        } else if (ev.type === "tool.completed" || ev.type === "tool.failed") {
          flushNow(ev.sessionId);
          const id = String(p?.toolCallId ?? "");
          const isErr = ev.type === "tool.failed" || Boolean(p?.isError ?? p?.error);
          eventStore.setState((st) => {
            const activeRun = ev.runId === st.activeRunId;
            // 工具执行期间已流出的正文早于该工具结束，不是结论：随工具结束一并归入 commentary，避免先跳成结论再被收回。
            const priorText: AssistantMessagePart[] = activeRun && st.streaming
              && st.streamingParts.some((part) => part.type === "tool-call" && part.toolCallId === id)
              ? [{ type: "text", text: st.streaming, messageSequence: st.activeMessageSequence ?? ev.sequence, phase: "commentary" }]
              : [];
            return {
              ...(priorText.length ? { streaming: "" } : {}),
              toolCalls: st.toolCalls.map((t) =>
                t.toolCallId === id && t.runId === ev.runId
                  ? {
                      ...t,
                      status: t.status === "cancelled" || serverOperationCancelled(p?.result) ? "cancelled" : isErr ? "failed" : "success",
                      serverOperation: serverOperationInfo(p?.result) ?? t.serverOperation,
                      result: t.status === "cancelled" && !serverOperationCancelled(p?.result) ? t.result : preserveServerOperationResult(t.result, p?.result ?? p?.content),
                      summary: undefined,
                      completedAt: ev.timestamp,
                      ...(typeof p?.durationMs === "number" ? { durationMs: p.durationMs } : {}),
                    }
                  : t
              ),
              preparedToolCallIds: st.preparedToolCallIds.filter((preparedId) => preparedId !== id),
              streamingParts: activeRun
                ? applyAssistantToolEvent([...st.streamingParts, ...priorText], ev.type === "tool.failed" ? "tool.failed" : "tool.completed", p)
                : st.streamingParts,
            };
          });
        }

        // Approval requests from the permission layer
        else if (ev.type === "approval.requested") {
          if (ev.runId) {
            eventStore.setState((st) => ({ runs: st.runs.map((run) => run.id === ev.runId ? { ...run, status: "waiting_approval" } : run) }));
          }
          eventStore.setState((st) => ({
            toolCalls: st.toolCalls.map((tool) => tool.runId === ev.runId && (p?.toolCallId ? tool.toolCallId === p.toolCallId : tool.toolName === String(p?.toolName ?? "")) && tool.status === "running" ? { ...tool, status: "waiting" } : tool),
            approvals: [
              ...st.approvals,
              {
                id: String(p?.approvalId ?? ""),
                toolName: String(p?.toolName ?? "tool"),
                args: p?.args,
              },
            ],
          }));
        }

        else if (ev.type === "approval.resolved") {
          const approvalId = String(p?.approvalId ?? "");
          if (approvalId) eventStore.setState((st) => ({
            approvals: st.approvals.filter((approval) => approval.id !== approvalId),
            toolCalls: st.toolCalls.map(tool => tool.runId === ev.runId && tool.toolCallId === p?.toolCallId && tool.status === "waiting" ? { ...tool, status: "running" } : tool),
          }));
        }

        else if (
          ev.type === "agent.completed" ||
          ev.type === "agent.cancelled" ||
          ev.type === "agent.failed"
        ) {
          const isActiveRun = !ev.runId || ev.runId === eventStore.getState().activeRunId;
          if (isActiveRun || ev.sourceSubagentId) flushNow(ev.sessionId);
          if (ev.sourceSubagentId) {
            eventStore.setState((st) => ({
              toolCalls: st.toolCalls.map((call) => call.runId === ev.runId && (call.status === "running" || call.status === "waiting")
                ? { ...call, status: ev.type === "agent.completed" ? "failed" : "cancelled", completedAt: ev.timestamp } : call),
            }));
            return;
          }
          const completedMessage = p?.message;
          const appendedMessage = (
            completedMessage &&
            typeof completedMessage === "object" &&
            typeof (completedMessage as { id?: unknown }).id === "string" &&
            typeof (completedMessage as { content?: unknown }).content === "string"
          ) ? completedMessage as { id: string; role?: string; content: string; parts?: AssistantMessagePart[]; runId?: string; createdAt?: number; communication?: AgentCommunicationInfo } : undefined;
          if (ev.runId && ev.sessionId) finishStopRequest(ev.sessionId, ev.runId);
          const sessionId = ev.sessionId ?? eventStore.getState().currentSessionId;
          if (isActiveRun && sessionId) for (const pending of pendingAgentRuns.values()) {
            if (pending.sessionId === sessionId && (!pending.runId || pending.runId === ev.runId)) pending.completed = true;
          }
          const terminalRunStatus = ev.type === "agent.completed" ? "completed" : ev.type === "agent.cancelled" ? "cancelled" : "failed";
          const completedAt = Date.now();
          const shouldClearRunning = isActiveRun || !eventStore.getState().activeRunId;
          // 合并单次终态更新为一次原子 setState，消除完成时连续多次整树重渲与状态浅拷贝。
          eventStore.setState((st) => {
            const nextToolCalls: ToolCall[] = st.toolCalls.map((call) => call.runId === ev.runId && (call.status === "running" || call.status === "waiting")
              ? { ...call, status: ev.type === "agent.completed" ? "failed" : "cancelled", completedAt: ev.timestamp } : call);
            const nextMessages = appendedMessage && !st.messages.some((item) => item.id === appendedMessage.id)
              ? [...st.messages, {
                  id: appendedMessage.id,
                  role: appendedMessage.role ?? "assistant",
                  content: appendedMessage.content,
                  parts: appendedMessage.parts,
                  runId: appendedMessage.runId,
                  createdAt: appendedMessage.createdAt,
                  communication: appendedMessage.communication,
                }]
              : st.messages;
            let errorPatch: Partial<typeof st> = {};
            if (ev.type === "agent.failed" && isActiveRun) {
              const userMessage = lastUserTurn(nextMessages);
              errorPatch = userMessage && st.currentSessionId ? {
                chatRunError: {
                  sessionId: st.currentSessionId,
                  userMessageId: userMessage.id,
                  detail: typeof p?.message === "string" ? p.message : "",
                },
              } : { lastError: typeof p?.message === "string" ? p.message : "Agent failed" };
            }
            return {
              toolCalls: nextToolCalls,
              messages: nextMessages,
              ...errorPatch,
              ...(ev.runId ? { runs: st.runs.map((run) => run.id === ev.runId ? { ...run, status: terminalRunStatus, completedAt } : run) } : {}),
              ...(isActiveRun ? {
                streaming: "",
                streamingParts: [],
                activeMessageSequence: undefined,
                preparedToolCallIds: [],
                waitingSubagents: [],
                running: false,
                activeRunId: undefined,
                executionPhase: undefined,
                approvals: [],
              } : {}),
              ...(shouldClearRunning && ev.sessionId ? { runningSessionIds: st.runningSessionIds.filter((id) => id !== ev.sessionId) } : {}),
              ...(ev.sessionId && !st.completedSessionIds.includes(ev.sessionId) ? { completedSessionIds: [...st.completedSessionIds, ev.sessionId] } : {}),
              ...(ev.type === "agent.cancelled" ? {
                titleGeneratingSessionIds: st.titleGeneratingSessionIds.filter((id) => id !== (ev.sessionId ?? st.currentSessionId)),
              } : {}),
            };
          });
          if (ev.type === "agent.cancelled" && sessionId) dropHeldGoalNotice(sessionId);
          // 一轮结束不等于任务结束：由运行时标记真正收尾的那一轮；还有排队消息会自动发出时也不算完。
          if (ev.notice && (ev.notice === "failed" || !sessionId || !getQoneMessageQueue(sessionId)?.hasNext())) {
            const state = eventStore.getState();
            const session = sessionId ? (sessionById(state.sessions, sessionId) ?? state.sideChats[sessionId]) : undefined;
            notifyAgentTaskFinished({
              sessionId,
              sessionTitle: session?.title,
              status: ev.notice,
              summary: appendedMessage?.content,
              error: typeof p?.message === "string" ? p.message : undefined,
            });
          }
          if (sessionId) {
            const state = eventStore.getState();
            requestSessionMessages(sessionId);
            if (!state.runtimeCapabilities.includes("session.pages")) {
              state.send({ type: "session.toolCalls", requestId: rid(), sessionId });
              state.send({ type: "session.runs", requestId: rid(), sessionId });
            }
            state.send({ type: "artifact.list", requestId: rid(), sessionId });
          }
        }
}
