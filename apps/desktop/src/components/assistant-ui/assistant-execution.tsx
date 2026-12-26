import { useConversationStore } from "../../lib/conversation-context";
import { CodexChevronRightIcon as ChevronRightIcon } from "./execution-icons";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useAuiState } from "@assistant-ui/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FC, type ReactNode } from "react";
import { Collapsible, CollapsibleTrigger } from "../ui/collapsible";
import { useLocale } from "../../localization";
import { formatDuration } from "../../lib/utils";
import { ACTIVITY_TITLE_TOOL, type RunInfo } from "@qone/protocol";
import type { AssistantPartRange } from "./assistant-part-ranges";
import { clearCollapseHandoff, executionCollapsed, saveCollapseHandoff, takeCollapseHandoff, useExecutionDisclosureState } from "./execution-disclosure-state";
import "./assistant-execution.css";
import { createPartToolsSelector, messageById, runById } from "../../lib/store-indexes";

interface AssistantExecutionProps {
  subagentRun?: RunInfo;
  ranges: readonly AssistantPartRange[];
  statusRanges?: readonly AssistantPartRange[];
  finalAnswerStarted: boolean;
  disclosureStartIndex?: number;
  showStatus?: boolean;
  statusAtStart?: boolean;
  children: ReactNode;
}

interface ExecutionStatusProps {
  run?: RunInfo;
  messageRunning: boolean;
  waitingSubagents: readonly { runId: string; title: string }[];
  startedAt: number;
  completedAt: number;
  activeToolIndex: number;
  reasoningRunning: boolean;
  toolCount: number;
}

const ExecutionStatus: FC<ExecutionStatusProps> = ({ run, messageRunning, waitingSubagents, startedAt, completedAt, activeToolIndex, reasoningRunning, toolCount }) => {
  const { locale, t } = useLocale();
  const working = run ? run.status === "created" || run.status === "running" : messageRunning;
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    if (!working || !Number.isFinite(startedAt)) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [working, startedAt]);

  const end = working ? now : completedAt;
  const duration = Number.isFinite(startedAt) && end > startedAt
    ? formatDuration((end - startedAt) / 1000, locale) : undefined;
  const waitingForSubagents = waitingSubagents.length > 0;
  const status = waitingForSubagents
    ? t("chat.executionWaitingForSubagents", { subagents: waitingSubagents.map((child) => child.title).join("、") })
    : run?.status === "paused" ? t("chat.executionPaused")
    : run?.status === "waiting_approval" ? t("chat.executionAwaitingApproval")
      : run?.status === "cancelled" || run?.status === "interrupted"
        ? duration ? t("chat.executionStoppedAfter", { duration }) : t("chat.executionStopped")
        : run?.status === "failed"
          ? duration ? t("chat.executionFailedAfter", { duration }) : t("chat.executionFailed")
          : working
            ? duration ? t("chat.executionWorkingFor", { duration })
              : activeToolIndex >= 0 ? t("chat.executionRunning", { current: activeToolIndex + 1 })
                : reasoningRunning ? t("chat.reasoningActive") : t("chat.executionFinishing")
            : duration ? t("chat.executionWorkedFor", { duration })
              : toolCount ? t("chat.executionCompleted", { count: toolCount }) : t("chat.reasoning");
  const finishing = working && !duration && activeToolIndex < 0;
  return <span className={working && waitingForSubagents ? "q-shine-pulse" : undefined}>{status}{finishing && <span className="q-execution-dots text-primary/70" aria-hidden="true"><span>.</span><span>.</span><span>.</span></span>}</span>;
};

export const AssistantExecution: FC<AssistantExecutionProps> = ({ subagentRun, ranges, statusRanges = ranges, finalAnswerStarted, disclosureStartIndex, showStatus = true, statusAtStart = false, children }) => {
  const { t } = useLocale();
  const reduceMotion = useReducedMotion();
  const messageId = useAuiState((state) => state.message.id);
  const messageRunning = useAuiState((state) => state.message.status?.type === "running");
  const parts = useAuiState((state) => state.message.parts);
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const activeRunId = useConversationStore((state) => state.activeRunId);
  const waitingSubagents = useConversationStore((state) => subagentRun ? undefined : state.waitingSubagents);
  const messageRunId = useConversationStore((state) => messageById(state.messages, messageId)?.runId);

  const toolParts = useMemo(() => {
    const visibleParts: Extract<typeof parts[number], { type: "tool-call" }>[] = [];
    for (const range of statusRanges) {
      if (range.type !== "tools") continue;
      for (const part of parts.slice(range.startIndex, range.endIndex)) {
        if (part.type === "tool-call" && part.toolName !== ACTIVITY_TITLE_TOOL) visibleParts.push(part);
      }
    }
    return visibleParts;
  }, [parts, statusRanges]);

  const selectTools = useMemo(() => createPartToolsSelector((a, b) => a.toolCallId === b.toolCallId
    && a.status === b.status && a.startedAt === b.startedAt && a.completedAt === b.completedAt), []);
  const toolCalls = useConversationStore((state) => selectTools(state.toolCalls, toolParts));

  const toolCallsById = useMemo(
    () => new Map(toolCalls.map((call) => [call.toolCallId, call] as const)),
    [toolCalls],
  );
  const liveRunIdRef = useRef<string | undefined>(undefined);
  if (messageId === "streaming" && activeRunId) liveRunIdRef.current = activeRunId;
  const runId = messageId === "streaming" ? (activeRunId ?? liveRunIdRef.current) : messageRunId;
  const run = useConversationStore((state) => subagentRun ?? runById(state.runs, runId));
  const reasoningRunning = messageRunning && statusRanges.some((range) => {
    if (range.type !== "reasoning") return false;
    const part = parts[range.index];
    return part?.type === "reasoning" && part.status.type === "running";
  });
  const activeToolIndex = useMemo(() => toolParts.findIndex((part) => {
    const call = toolCallsById.get(part.toolCallId);
    return call?.status === "running"
      || call?.status === "waiting"
      || (!call && part.result === undefined && !part.isError);
  }), [toolCallsById, toolParts]);
  let firstToolStartedAt = Infinity;
  let lastToolCompletedAt = 0;
  for (const part of toolParts) {
    const call = toolCallsById.get(part.toolCallId);
    if (call?.startedAt !== undefined) firstToolStartedAt = Math.min(firstToolStartedAt, call.startedAt);
    if (call?.completedAt !== undefined) lastToolCompletedAt = Math.max(lastToolCompletedAt, call.completedAt);
  }
  const completedAt = run?.completedAt ?? lastToolCompletedAt;
  const startedAt = run?.startedAt ?? firstToolStartedAt;

  const firstRange = ranges[0];
  const firstIndex = firstRange && ("index" in firstRange ? firstRange.index : firstRange.startIndex);
  // A delivered steer starts another reply in the same run. Its user row stays
  // stable across the streaming → saved ID change; agent notices don't start a reply.
  const promptId = useAuiState((state) => {
    for (let i = state.message.index - 1; i >= 0; i--) {
      const previous = state.thread.messages[i];
      if (previous?.role === "user" && !previous.metadata?.custom?.qoneAgentCommunication) return previous.id;
    }
    return undefined;
  });
  const disclosureKey = JSON.stringify([sessionId, runId ?? messageId, promptId, disclosureStartIndex ?? firstIndex]);
  const override = useExecutionDisclosureState((state) => state.overrides[disclosureKey]);
  const setCollapsed = useExecutionDisclosureState((state) => state.setCollapsed);

  const cancelled = run?.status === "cancelled" || run?.status === "interrupted";
  const canCollapse = !cancelled && (finalAnswerStarted || (messageRunning && override !== undefined));
  // A tool finishing or a model stop can be followed by more work in the same reply.
  const collapsed = executionCollapsed(override, finalAnswerStarted, !messageRunning, cancelled);
  const visibleOpen = !canCollapse || !collapsed;
  const disclosureRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const lastHeightRef = useRef(0);
  const exitCompletedRef = useRef(false);
  const handoffKey = `${disclosureKey}:${firstIndex ?? 0}`;
  const [handoffHeight, setHandoffHeight] = useState<number | null>(null);
  const latestRef = useRef({ messageId, handoffKey, reduceMotion, visibleOpen });
  latestRef.current = { messageId, handoffKey, reduceMotion, visibleOpen };
  if (visibleOpen) exitCompletedRef.current = false;

  useLayoutEffect(() => {
    if (messageId !== "streaming") {
      if (!visibleOpen && ranges.length > 0 && !reduceMotion) {
        const height = takeCollapseHandoff(handoffKey);
        if (height !== null) setHandoffHeight(height);
      }
      return;
    }
    const element = bodyRef.current;
    if (!element) return;
    const measure = () => {
      const height = element.getBoundingClientRect().height;
      if (height > 0) lastHeightRef.current = height;
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [messageId, visibleOpen, ranges.length, reduceMotion, handoffKey]);

  useLayoutEffect(() => () => {
    const latest = latestRef.current;
    if (latest.messageId === "streaming" && !latest.reduceMotion && lastHeightRef.current > 1 && !exitCompletedRef.current) {
      saveCollapseHandoff(latest.handoffKey, lastHeightRef.current);
    }
  }, []);

  useEffect(() => {
    if ((visibleOpen || reduceMotion) && handoffHeight !== null) setHandoffHeight(null);
  }, [visibleOpen, reduceMotion, handoffHeight]);
  const statusLabel = <ExecutionStatus run={run} messageRunning={messageRunning} waitingSubagents={waitingSubagents ?? []} startedAt={startedAt} completedAt={completedAt} activeToolIndex={activeToolIndex} reasoningRunning={reasoningRunning} toolCount={toolParts.length} />;
  const statusOnTop = canCollapse || statusAtStart;
  // 顶部状态行贴齐视口顶部并保留上留白，避免滚过的内容从上方缝隙露出或被嵌套标题遮挡。
  const statusRow = showStatus && <div className={statusOnTop
    ? "q-disclosure-sticky q-execution-status-row flex h-[var(--q-execution-status-height)] items-end border-b border-border/50 pb-2"
    : "border-b border-border/50 pb-2"}>
    {canCollapse ? <CollapsibleTrigger
      aria-label={t("chat.executionToggle")}
      className="group/execution-trigger text-muted-foreground/75 hover:text-foreground inline-flex items-center gap-1.5 py-0.5 text-start text-[13px] font-medium tabular-nums transition-colors outline-none bg-transparent"
    >
      <span className={messageRunning && !visibleOpen ? "q-shine-pulse" : undefined}>{statusLabel}</span>
      <ChevronRightIcon className="size-3.5 shrink-0 opacity-50 transition-transform duration-200 group-data-[state=open]/execution-trigger:rotate-90 group-hover/execution-trigger:opacity-80 motion-reduce:transition-none" />
    </CollapsibleTrigger> : <div className="text-muted-foreground/75 py-0.5 text-[13px] font-medium tabular-nums">
      {statusLabel}
    </div>}
  </div>;

  return (
    <div data-slot="assistant-execution" className="q-assistant-execution w-full pb-1">
      <Collapsible ref={disclosureRef} open={visibleOpen} onOpenChange={(nextOpen) => { setCollapsed(disclosureKey, !nextOpen); }} className="w-full">
        {statusOnTop && statusRow}
        <AnimatePresence
          initial={false}
          onExitComplete={() => {
            if (latestRef.current.visibleOpen) return;
            exitCompletedRef.current = true;
            lastHeightRef.current = 0;
            clearCollapseHandoff(latestRef.current.handoffKey);
          }}
        >
          {visibleOpen && ranges.length > 0 && (
            <motion.div
              ref={bodyRef}
              // Clip only while the height animates; a settled clip would stop
              // nested disclosure titles from sticking to the viewport top.
              initial={{ height: 0, opacity: 0, y: reduceMotion ? 0 : -6, overflow: "hidden" }}
              animate={{ height: "auto", opacity: 1, y: 0, overflow: "hidden", transitionEnd: { overflow: "visible" } }}
              exit={{ height: 0, opacity: 0, y: reduceMotion ? 0 : -6, overflow: "hidden", transition: { duration: reduceMotion ? 0 : 0.22, ease: [0.32, 0.72, 0, 1] } }}
              transition={{ duration: reduceMotion ? 0 : 0.22, ease: [0.32, 0.72, 0, 1] }}
              className={showStatus && statusOnTop ? "q-execution-sticky-status outline-none" : "outline-none"}
            >
              <div className="flex flex-col gap-2">{children}</div>
            </motion.div>
          )}
        </AnimatePresence>
        {!visibleOpen && handoffHeight !== null && ranges.length > 0 && (
          <motion.div
            initial={{ height: handoffHeight, opacity: 1, y: 0, overflow: "hidden" }}
            animate={{ height: 0, opacity: 0, y: reduceMotion ? 0 : -6, overflow: "hidden" }}
            transition={{ duration: reduceMotion ? 0 : 0.22, ease: [0.32, 0.72, 0, 1] }}
            onAnimationComplete={() => setHandoffHeight(null)}
            className={showStatus && statusOnTop ? "q-execution-sticky-status outline-none" : "outline-none"}
          >
            <div className="flex flex-col gap-2">{children}</div>
          </motion.div>
        )}
        {!statusOnTop && statusRow}
      </Collapsible>
    </div>
  );
};
