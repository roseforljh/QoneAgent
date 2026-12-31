import { useConversationStore } from "../../lib/conversation-context";
import { CodexBoltIcon as BoltIcon, CodexBrowserIcon as BrowserIcon, CodexChatBubblesIcon as ChatBubblesIcon, CodexFileSearchIcon as FileSearchIcon, CodexPenLineIcon as PenLineIcon, CodexSearchIcon as SearchIcon, CodexTerminalIcon as TerminalIcon, CodexWrenchIcon as WrenchIcon, type ExecutionIcon } from "./execution-icons";
import { lazy, memo, Suspense, useDeferredValue, useEffect, useMemo, useState, type FC } from "react";
import { MessagePrimitive, useAuiState, type PartState } from "@assistant-ui/react";
import {
  ToolTimeline,
  ToolTimelineRow,
  type TimelineStep,
} from "./elements/tool-timeline";
import { ToolCall } from "./elements/tool-call";
import { ToolResultView } from "./elements/tool-result";
import { formatToolPayload, toolActivity, toolCallStatus, toolResultText } from "./tool-call-display";
import { detectToolPreview } from "./tool-preview";
import { toolActionSummary, toolFullTarget, toolOperationLabels, toolPreparationLabel, toolTarget } from "./tool-action-summary";
import { detectToolPresentation, toolDiffStats, toolPresentationSummary, type ToolPresentation } from "./tool-presentation";
import { useLocale, type Locale } from "../../localization";
import { latestSummaryStep, toolGroupSummary } from "./tool-group-summary";
import type { ToolCall as StoreToolCall } from "../../store";
import { toolActivityCategory } from "./tool-activity-category";
import { ACTIVITY_TITLE_TOOL, toolFileChanges, type McpServerInfo, type SubagentRunInfo } from "@qone/protocol";
import { selectActiveToolIndex } from "./tool-timeline-state";
import { isSubagentTool, shouldRenderSubagentTool, subagentForTool } from "./subagent-navigation";
import { SubagentToolCall } from "./subagent-tool-call";
import { PeerSessionToolCall } from "./peer-session-tool-call";
import { failureResult, hasAppliedChange, toolFileActivities } from "./file-change-activity-data";
import { FileChangeActivityRow } from "./file-change-activity";
import { integrationIcon, toolIntegration, type ToolIntegration } from "./tool-integration";
import { isIntegrationTool } from "./tool-activity-category";
import type { AssistantPartRange } from "./assistant-part-ranges";
import { Reasoning } from "./reasoning";
import { useReasoningPreview } from "./reasoning-preview";
import { ContextCompactionMarker } from "./context-compaction-marker";
import { InlineAgentMessage } from "./agent-communication";
import { createPartToolsSelector, messageById, toolCallById } from "../../lib/store-indexes";
import { backgroundJobLink, backgroundJobLinks } from "../../lib/background-job-links";
import { BackgroundJobRow } from "./background-job-view";
import { isBuiltInBrowserTool, nestedBrowserActivitiesByParent } from "../../lib/browser-navigation";
import { BrowserToolCall, NestedBrowserRow } from "./browser-tool-call";
import { extractFileReadTarget, FileReadActivityRow, isFileReadTool } from "./file-read-activity";

type ToolMeta = { verb: { zh: string; en: string }; icon: ExecutionIcon };
type ToolPartState = Extract<PartState, { type: "tool-call" }>;
type SessionTimelineStep = TimelineStep & { toolName?: string; target: string; fullTarget?: string; filePaths?: string[]; failed?: boolean; integration?: ToolIntegration };
const GenerativeUISurface = lazy(async () => ({ default: (await import("./generative-ui-block")).GenerativeUISurface }));

function mediaDetails(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const details = (value as { details?: unknown }).details;
  return details && typeof details === "object" && !Array.isArray(details) ? details as Record<string, unknown> : undefined;
}

/** 仅当展开面板内确有实际结果、预览或输出可查看时才允许展开，避免展开后只重复显示状态标题。 */
function hasExpandablePresentation(presentation: ToolPresentation | undefined): boolean {
  if (!presentation) return false;
  switch (presentation.kind) {
    case "diff":
      return Boolean(presentation.patch?.trim() || presentation.oldFile?.content !== presentation.newFile?.content);
    case "file":
      return Boolean(presentation.content);
    case "terminal":
      return Boolean(presentation.output.trim() || presentation.stderr?.trim() || presentation.command?.trim() || presentation.exitCode !== undefined || presentation.timedOut || presentation.truncated);
    case "search":
      return Boolean(presentation.items.length || presentation.text?.trim());
    case "image":
      return Boolean(presentation.src);
    case "script":
      return Boolean(presentation.code.trim() || presentation.calls.length || presentation.output.trim() || presentation.images.length);
    case "text":
      return Boolean(presentation.text.trim());
    case "unknown": {
      if (presentation.text?.trim()) return true;
      const json = presentation.debugJson.trim();
      if (!json || json === '""' || json === "null" || json === "{}" || json === "[]") return false;
      try {
        const parsed = JSON.parse(json) as { content?: unknown };
        if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && Object.keys(parsed).length === 1 && Array.isArray(parsed.content)
          && parsed.content.every((block) => !block || (typeof block === "object" && (block as { type?: unknown }).type === "text" && !String((block as { text?: unknown }).text ?? "").trim()))) {
          return false;
        }
      } catch { /* 非 JSON 原文保持可展开 */ }
      return true;
    }
  }
}

function MediaExecutionInfo({ toolName, result, call, locale }: { toolName: string; result: unknown; call?: StoreToolCall; locale: Locale }) {
  if (!toolName.startsWith("qone_video_") && !toolName.startsWith("qone_media_")) return null;
  const details = mediaDetails(result);
  if (!details?.transport) return null;
  const duration = call?.startedAt !== undefined && call.completedAt !== undefined ? `${Math.max(0, call.completedAt - call.startedAt)} ms` : undefined;
  const values = [
    locale === "en" ? `route=${String(details.transport)}` : `链路=${String(details.transport)}`,
    locale === "en" ? `fullVideo=${String(details.fullVideoAttached)}` : `完整视频=${String(details.fullVideoAttached)}`,
    locale === "en" ? `frames=${String(details.framesExtracted)}` : `帧数=${String(details.framesExtracted)}`,
    locale === "en" ? `audio=${String(details.audioExtracted)}` : `音频=${String(details.audioExtracted)}`,
    locale === "en" ? `timestamps=${String(details.timestampsApplied)}` : `时间点=${String(details.timestampsApplied)}`,
    duration ? (locale === "en" ? `time=${duration}` : `耗时=${duration}`) : undefined,
  ].filter(Boolean);
  return <div className="mb-2 flex flex-wrap gap-x-3 gap-y-1 px-1 font-mono text-[11px] text-foreground/50">{values.map((value) => <span key={value}>{value}</span>)}</div>;
}

const TOOL_META: Record<string, ToolMeta> = {
  dispatch_subagent: { verb: { zh: "创建子代理", en: "Create subagent" }, icon: WrenchIcon },
  run_subagent_workflow: { verb: { zh: "运行子代理工作流", en: "Run subagent workflow" }, icon: WrenchIcon },
  inspect_subagent: { verb: { zh: "读取子代理结果", en: "Read subagent result" }, icon: FileSearchIcon },
  control_subagent: { verb: { zh: "操作子代理", en: "Control subagent" }, icon: WrenchIcon },
  wait_subagent: { verb: { zh: "等待子代理", en: "Wait for subagent" }, icon: WrenchIcon },
  project_sessions: { verb: { zh: "查看其他会话", en: "Check conversations" }, icon: ChatBubblesIcon },
  message_session: { verb: { zh: "给会话发消息", en: "Message conversation" }, icon: ChatBubblesIcon },
  [ACTIVITY_TITLE_TOOL]: { verb: { zh: "更新执行阶段", en: "Update execution stage" }, icon: WrenchIcon },
  read: { verb: { zh: "读取", en: "Read" }, icon: FileSearchIcon },
  write: { verb: { zh: "写入", en: "Write" }, icon: PenLineIcon },
  edit: { verb: { zh: "编辑", en: "Edit" }, icon: PenLineIcon },
  apply_patch: { verb: { zh: "补丁", en: "Patch" }, icon: PenLineIcon },
  grep: { verb: { zh: "搜索", en: "Search" }, icon: SearchIcon },
  find: { verb: { zh: "查找", en: "Find" }, icon: SearchIcon },
  glob: { verb: { zh: "查找", en: "Find" }, icon: SearchIcon },
  ls: { verb: { zh: "查看", en: "List" }, icon: FileSearchIcon },
  bash: { verb: { zh: "运行", en: "Run" }, icon: TerminalIcon },
  powershell: { verb: { zh: "运行", en: "Run" }, icon: TerminalIcon },
  shell: { verb: { zh: "运行", en: "Run" }, icon: TerminalIcon },
  exec: { verb: { zh: "运行", en: "Run" }, icon: TerminalIcon },
  run_command: { verb: { zh: "运行", en: "Run" }, icon: TerminalIcon },
  shell_job: { verb: { zh: "查看后台命令", en: "Check background command" }, icon: TerminalIcon },
  invoke_subagent: { verb: { zh: "调用子代理", en: "Invoke subagent" }, icon: WrenchIcon },
  update_steps: { verb: { zh: "更新步骤清单", en: "Update steps" }, icon: WrenchIcon },
  manage_task: { verb: { zh: "管理后台任务", en: "Manage task" }, icon: TerminalIcon },
  web_search: { verb: { zh: "搜索网页", en: "Search the web" }, icon: SearchIcon },
  qone_browser_open: { verb: { zh: "打开页面", en: "Open page" }, icon: BrowserIcon },
  qone_browser_state: { verb: { zh: "读取页面状态", en: "Read page state" }, icon: BrowserIcon },
  qone_browser_get: { verb: { zh: "读取页面信息", en: "Read page info" }, icon: BrowserIcon },
  qone_browser_tabs: { verb: { zh: "查看标签页", en: "List browser tabs" }, icon: BrowserIcon },
  qone_browser_extract: { verb: { zh: "提取页面内容", en: "Extract page content" }, icon: BrowserIcon },
  qone_browser_click: { verb: { zh: "点击页面元素", en: "Click page element" }, icon: BrowserIcon },
  qone_browser_fill: { verb: { zh: "填写页面表单", en: "Fill page input" }, icon: BrowserIcon },
  qone_browser_type: { verb: { zh: "输入页面内容", en: "Type in page" }, icon: BrowserIcon },
  qone_browser_keys: { verb: { zh: "发送页面按键", en: "Press key in page" }, icon: BrowserIcon },
  qone_browser_wait: { verb: { zh: "等待页面响应", en: "Wait for page" }, icon: BrowserIcon },
  qone_browser_scroll: { verb: { zh: "滚动页面", en: "Scroll page" }, icon: BrowserIcon },
  qone_browser_find: { verb: { zh: "查找页面元素", en: "Find page elements" }, icon: BrowserIcon },
  qone_browser_hover: { verb: { zh: "悬停页面元素", en: "Hover page element" }, icon: BrowserIcon },
  qone_browser_select: { verb: { zh: "选择下拉选项", en: "Select option" }, icon: BrowserIcon },
  qone_browser_upload: { verb: { zh: "上传文件到页面", en: "Upload file to page" }, icon: BrowserIcon },
  qone_browser_eval: { verb: { zh: "读取页面数据", en: "Read page data" }, icon: BrowserIcon },
  qone_browser_back: { verb: { zh: "返回上一页", en: "Go back" }, icon: BrowserIcon },
  qone_browser_screenshot: { verb: { zh: "截取页面", en: "Capture page screenshot" }, icon: BrowserIcon },
  qone_browser_close: { verb: { zh: "关闭内置浏览器", en: "Close built-in browser" }, icon: BrowserIcon },
  qone_opencli_run: { verb: { zh: "浏览页面", en: "Browse page" }, icon: BrowserIcon },
  qone_twitter_search: { verb: { zh: "浏览页面", en: "Browse page" }, icon: BrowserIcon },
  qone_twitter_tweets: { verb: { zh: "浏览页面", en: "Browse page" }, icon: BrowserIcon },
  qone_twitter_profile: { verb: { zh: "浏览页面", en: "Browse page" }, icon: BrowserIcon },
  qone_twitter_timeline: { verb: { zh: "浏览页面", en: "Browse page" }, icon: BrowserIcon },
  qone_twitter_trending: { verb: { zh: "浏览页面", en: "Browse page" }, icon: BrowserIcon },
  qone_video_use_file: { verb: { zh: "读取", en: "Read" }, icon: FileSearchIcon },
  qone_video_download: { verb: { zh: "拉取视频", en: "Download video" }, icon: WrenchIcon },
  qone_media_extract_audio: { verb: { zh: "提取音频", en: "Extract audio" }, icon: FileSearchIcon },
  qone_media_extract_frames: { verb: { zh: "截取视频帧", en: "Extract frames" }, icon: FileSearchIcon },
  qone_video_staging_dir: { verb: { zh: "准备暂存目录", en: "Prepare staging dir" }, icon: WrenchIcon },
};

function toStep(part: ToolPartState, locale: Locale, call: StoreToolCall | undefined, servers: readonly McpServerInfo[]): SessionTimelineStep {
  const meta = Object.hasOwn(TOOL_META, part.toolName) ? TOOL_META[part.toolName] : undefined;
  const integration = toolIntegration(part.toolName, servers, locale);
  const verb = meta?.verb[locale === "en" ? "en" : "zh"] ?? integration?.name ?? part.toolName;
  const target = toolTarget(part, call);
  const fullTarget = toolFullTarget(part, call);
  const done = call?.status === "success" || (call === undefined && part.result !== undefined && !part.isError);
  const result = call?.result ?? part.result;
  const status = toolCallStatus(part, call);
  const filePaths = status === "success" || status === "failed"
    ? toolFileActivities(part.toolName, result, call?.args ?? part.args, status).filter(hasAppliedChange).map((item) => item.path)
    : [];
  const baseCategory = filePaths.length ? "file-change" : toolActivityCategory(part.toolName);
  const category = baseCategory === "tool" && isIntegrationTool(part.toolName) ? "integration" : baseCategory;
  return { id: part.toolCallId, toolName: part.toolName, verb, target, chip: target, fullTarget, icon: integration ? integrationIcon(integration) : part.toolName === "codemode" ? BoltIcon : category === "file-change" ? PenLineIcon : meta?.icon ?? WrenchIcon, done, category, integration, filePaths, failed: status === "failed" };
}

/** 筛选出时间线中实际渲染的工具调用，供 SessionTimeline 与 AssistantParts 共用。 */
export function visibleTimelineToolParts(
  parts: readonly PartState[],
  startIndex: number,
  endIndex: number,
  liveCallsById: ReadonlyMap<string, Pick<StoreToolCall, "status" | "args">>,
  subagents: readonly SubagentRunInfo[],
  conversationMessages: readonly { runId?: string; parts?: readonly { type: string; toolCallId?: string; toolName?: string }[] }[],
  sessionId: string | undefined,
  parentRunId: string | undefined,
): ToolPartState[] {
  const toolParts = parts.slice(startIndex, endIndex).filter(
    (part): part is ToolPartState =>
      part.type === "tool-call"
      && part.toolName !== "finalize_response"
      && (part.toolName !== "present" || Boolean(part.isError)),
  );
  return toolParts.filter((part) => {
    if (part.toolName === ACTIVITY_TITLE_TOOL && toolCallStatus(part, liveCallsById.get(part.toolCallId)) !== "failed") {
      return false;
    }
    if (!isSubagentTool(part.toolName)) return true;
    const call = liveCallsById.get(part.toolCallId);
    const child = subagentForTool(part, call?.args, subagents, sessionId, parentRunId);
    return shouldRenderSubagentTool(part, child, conversationMessages, toolParts);
  });
}

type ToolCallEntryProps = { part: ToolPartState; step: SessionTimelineStep; prepared?: boolean; showIcon?: boolean; messageRunning: boolean; shimmer?: boolean; awaitingLabel?: string };
const ToolCallEntry: FC<ToolCallEntryProps> = (props) => {
  const { part, showIcon } = props;
  const call = useConversationStore((state) => toolCallById(state.toolCalls, part.toolCallId));
  const nestedJobs = useConversationStore((state) => backgroundJobLinks(state.toolCalls).byParentCallId.get(part.toolCallId));
  const nestedBrowser = useConversationStore((state) => nestedBrowserActivitiesByParent(state.toolCalls).get(part.toolCallId));
  const job = backgroundJobLink(call?.args, call?.result) ?? backgroundJobLink(part.args, part.result);
  if (part.toolName === "finalize_response") return null;
  if (isSubagentTool(part.toolName)) return <SubagentToolCall {...props} />;
  // Failed lookups describe the error rather than linking to a missing conversation.
  if (part.toolName === "message_session" || (part.toolName === "project_sessions" && !props.step.failed)) return <PeerSessionToolCall {...props} />;
  if (isBuiltInBrowserTool(part.toolName)) return <BrowserToolCall {...props} />;
  if (job) return <BackgroundJobRow jobId={job.id} command={job.command} showIcon={showIcon} shimmer={props.shimmer} />;
  if (isFileReadTool(part.toolName) || (part.toolName === "qone_media_extract_audio" && extractFileReadTarget(part.toolName, call?.args ?? part.args, call?.result ?? part.result))) {
    return <FileReadActivityRow {...props} call={call} />;
  }
  if (!nestedJobs?.length && !nestedBrowser) return <GenericToolCallEntry {...props} call={call} />;
  const shimmerTarget = nestedBrowser ? "browser" : nestedJobs?.length ? "job" : "self";
  return <div className="flex min-w-0 flex-1 flex-col gap-0.5">
    <GenericToolCallEntry {...props} shimmer={shimmerTarget === "self" ? props.shimmer : false} call={call} />
    {nestedJobs?.map((item, index) => <BackgroundJobRow key={item.id} jobId={item.id} command={item.command} showIcon shimmer={shimmerTarget === "job" && index === nestedJobs.length - 1 ? props.shimmer : false} />)}
    {nestedBrowser && <NestedBrowserRow activity={nestedBrowser} showIcon shimmer={shimmerTarget === "browser" ? props.shimmer : false} />}
  </div>;
};

const GenericToolCallEntry: FC<ToolCallEntryProps & { call?: StoreToolCall }> = ({ part, step, prepared = false, showIcon = false, messageRunning, shimmer = false, awaitingLabel, call }) => {
  const { locale, t } = useLocale();
  const [open, setOpen] = useState(false);
  const status = toolActivity(part, call, prepared, messageRunning);
  const failed = status === "failed";
  const result = call?.result !== undefined ? call.result : part.result !== undefined ? part.result : call?.summary;
  const args = useDeferredValue(call?.args ?? part.args);
  const fileActivities = useMemo(() => toolFileActivities(part.toolName, result, args, status), [part.toolName, result, args, status]);
  // A failed batch edit may still have written some files: disk evidence shows those as applied,
  // and the call row below reports the error for the files that were not written.
  const partiallyApplied = failed && fileActivities.length > 0 && toolFileChanges(result).length > 0;
  const normalizedResult = useMemo(() => result !== undefined
    ? detectToolPresentation(part.toolName, partiallyApplied ? failureResult(result) : result, failed ? undefined : args)
    : undefined, [part.toolName, result, args, failed, partiallyApplied]);
  const livePresentation = useMemo(() => detectToolPreview(part.toolName, args), [part.toolName, args]);
  const presentation = normalizedResult ?? (status !== "success" && status !== "failed" ? livePresentation : undefined);
  const editing = livePresentation?.kind === "diff" || livePresentation?.kind === "file" || step.category === "file-change" || step.icon === PenLineIcon;
  const operationLabels = toolOperationLabels(part, step.verb, locale);
  const activeLabel = status === "generating"
    ? editing ? t("chat.toolGeneratingEdit") : toolPreparationLabel(part, step, locale)
    : status === "queued" ? t("chat.toolQueued")
      : status === "waiting" ? t("chat.toolApprovalPending")
        : editing ? t("chat.toolApplyingEdit")
          : step.integration ? t("chat.toolUsingIntegration", { name: step.integration.name })
            : operationLabels.active;
  const preview = editing && status !== "success" && status !== "failed";
  const presentationText = presentation ? toolPresentationSummary(presentation, locale) : undefined;
  const resultText = toolResultText(
    presentationText,
    result,
    status === "waiting" ? t("chat.toolApprovalPending")
      : status === "failed" ? t("chat.toolFailed")
        : status === "success" ? t("chat.toolNoResult") : t("chat.toolResultPending"),
  );
  const stat = useMemo(() => presentation && status === "success" ? toolDiffStats(presentation) : undefined, [presentation, status]);
  const visiblePresentation = failed && presentation?.kind === "diff" ? undefined : presentation;
  const visibleResultText = failed && !visiblePresentation && presentation?.kind === "diff"
    ? t("chat.toolFailed") : resultText;
  const rawResult = partiallyApplied ? failureResult(result) : result;
  const hasRawResult = Boolean((status === "success" || failed) && !visiblePresentation && formatToolPayload(rawResult).trim());
  const fileRows = fileActivities.map((activity, index) => <FileChangeActivityRow key={`${part.toolCallId}-${activity.path}-${index}`} activity={activity}
    status={partiallyApplied ? "success" : status} operation={part.toolName} activeLabel={activeLabel} fallbackText={failed && formatToolPayload(rawResult).trim() ? resultText : undefined} showIcon={showIcon}
    shimmer={shimmer && index === fileActivities.length - 1} />);
  if (fileActivities.length && !partiallyApplied) return <div className="flex min-w-0 flex-1 flex-col gap-2">{fileRows}</div>;

  const running = status === "running" || status === "generating";
  const baseLabel = status === "cancelled" ? t("servers.view.cancelled") : status === "queued" || status === "waiting" ? activeLabel : failed ? t("chat.toolActionFailed", { operation: step.integration?.name ?? step.verb })
    : step.integration ? (step.integration.id === "web" ? t("chat.toolReadWeb") : t("chat.toolGroupSource", { sources: step.integration.name })) : operationLabels.completed;
  const label = !failed && !running && shimmer && !step.chip && awaitingLabel ? awaitingLabel : baseLabel;
  const hasMediaInfo = Boolean((part.toolName.startsWith("qone_video_") || part.toolName.startsWith("qone_media_")) && mediaDetails(result)?.transport);
  const hasResultBody = hasMediaInfo || hasExpandablePresentation(visiblePresentation) || hasRawResult;
  // 构思改动、无实际变更的编辑以及尚无任何可展示内容的运行中/空结果工具行均不提供展开。
  const canExpand = editing
    ? (failed && hasResultBody) || (status === "success" && Boolean(stat && (stat.added > 0 || stat.removed > 0)))
    : hasResultBody;

  const toolCall = (
    <ToolCall
      icon={showIcon ? step.icon : undefined}
      label={label}
      activeLabel={activeLabel}
      query={partiallyApplied ? "" : step.chip}
      fullTarget={partiallyApplied ? undefined : step.fullTarget}
      stat={stat && (stat.added > 0 || stat.removed > 0) ? stat : undefined}
      request={formatToolPayload(call?.argsText || call?.args || part.argsText || part.args)}
      resultHasOwnFrame={visiblePresentation !== undefined && visiblePresentation.kind !== "text"}
      canExpand={canExpand}
      result={<>
        <MediaExecutionInfo toolName={part.toolName} result={result} call={call} locale={locale} />
        {preview && <p className="mb-2 text-xs text-foreground/50">{t("chat.toolPreview")}</p>}
        {visiblePresentation ? <ToolResultView presentation={visiblePresentation} running={running} emptyText={status === "success" ? t("chat.toolNoResult") : failed ? t("chat.toolFailed") : status === "waiting" ? t("chat.toolApprovalPending") : t("chat.toolResultPending")} /> : <span className="px-1 py-1 text-xs text-foreground/70">{status === "success" || failed ? visibleResultText : activeLabel}</span>}
      </>}
      running={running}
      shimmer={shimmer}
      pending={status === "queued" || status === "generating"}
      waiting={status === "waiting"}
      cancelled={status === "cancelled"}
      failed={failed}
      requestLabel={t("chat.toolRequest")}
      resultLabel={t("chat.toolResult")}
      open={open}
      onOpenChange={setOpen}
      className="min-w-0 max-w-none flex-1"
    />
  );
  return partiallyApplied ? <div className="flex min-w-0 flex-1 flex-col gap-2">{fileRows}{toolCall}</div> : toolCall;
};

const EMPTY_TIMELINE_MESSAGES: readonly { runId?: string; parts?: readonly { type: string; toolCallId?: string; toolName?: string }[] }[] = [];
const EMPTY_TIMELINE_SUBAGENTS: readonly SubagentRunInfo[] = [];
const EMPTY_PREPARED_IDS: readonly string[] = [];
const EMPTY_PREPARED_SET: ReadonlySet<string> = new Set();

const SessionTimelineImpl: FC<{ startIndex: number; endIndex: number; activityRanges?: readonly AssistantPartRange[]; title?: string; awaitingNext?: boolean; awaitingLabel?: string }> = ({ startIndex, endIndex, activityRanges, title, awaitingNext = false, awaitingLabel }) => {
  const { locale, t } = useLocale();
  // Running and completed keep separate choices, but the lane must follow the
  // turn, not the momentary tool state. Switching lanes whenever one tool
  // finished reopened and re-closed the panel on every tool boundary.
  const [runningOpen, setRunningOpen] = useState(false);
  const [completedOpen, setCompletedOpen] = useState(false);
  // `useAuiState` compares selected values by reference. Select the stable
  // parts array first, then derive the filtered list during render; filtering
  // inside the selector would return a new array forever and trigger React's
  // maximum update depth guard.
  const parts = useAuiState((state) => state.message.parts);
  const messageId = useAuiState((state) => state.message.id);
  const messageRunning = useAuiState((state) => state.message.status?.type === "running");
  const rangeParts = useMemo(() => parts.slice(startIndex, endIndex), [parts, startIndex, endIndex]);
  const hasSubagentPart = useMemo(
    () => rangeParts.some((part) => part.type === "tool-call" && isSubagentTool(part.toolName)),
    [rangeParts],
  );
  const selectRangeTools = useMemo(createPartToolsSelector, []);
  // 仅订阅当前工具区间内的工具记录，避免流式 tool.updated 触发全部历史工具组雪崩重渲染。
  const liveToolCalls = useConversationStore((state) => selectRangeTools(state.toolCalls, rangeParts));
  const conversationMessages = useConversationStore((state) => hasSubagentPart ? state.messages : EMPTY_TIMELINE_MESSAGES);
  const subagents = useConversationStore((state) => hasSubagentPart ? state.subagents : EMPTY_TIMELINE_SUBAGENTS);
  const sessionId = useConversationStore((state) => hasSubagentPart ? state.currentSessionId : undefined);
  const parentRunId = useConversationStore((state) => messageId === "streaming" ? state.activeRunId : messageById(state.messages, messageId)?.runId);
  const mcpServers = useConversationStore((state) => state.mcpServers);
  const preparedToolCallIds = useConversationStore((state) => messageRunning ? state.preparedToolCallIds : EMPTY_PREPARED_IDS);
  const preparedIds = useMemo(() => preparedToolCallIds.length ? new Set(preparedToolCallIds) : EMPTY_PREPARED_SET, [preparedToolCallIds]);
  const liveCallsById = useMemo(
    () => new Map(liveToolCalls.map((call) => [call.toolCallId, call])),
    [liveToolCalls],
  );
  // Show the row from block start, including while arguments are generated.
  const executedToolParts = useMemo(
    () => visibleTimelineToolParts(parts, startIndex, endIndex, liveCallsById, subagents, conversationMessages, sessionId, parentRunId),
    [conversationMessages, endIndex, liveCallsById, parentRunId, parts, sessionId, startIndex, subagents],
  );
  const steps = useMemo(
    () => executedToolParts.map((part) => toStep(part, locale, liveCallsById.get(part.toolCallId), mcpServers)),
    [executedToolParts, liveCallsById, locale, mcpServers],
  );
  const activeIndex = useMemo(
    () => selectActiveToolIndex(executedToolParts, liveCallsById, preparedIds, messageRunning),
    [executedToolParts, liveCallsById, preparedIds, messageRunning],
  );
  const toolWorking = activeIndex >= 0;
  const lastRange = activityRanges?.at(-1);
  const reasoningIndex = lastRange?.type === "reasoning" ? lastRange.index : undefined;
  const lastPart = reasoningIndex === undefined ? undefined : parts[reasoningIndex];
  const thinking = !toolWorking && messageRunning && lastPart?.type === "reasoning" && Boolean(lastPart.text.trim()) && lastPart.status.type === "running";
  const reasoningPreview = useReasoningPreview(thinking ? lastPart.text : "", thinking, reasoningIndex);
  const stageCompacting = Boolean(title) && activityRanges?.some((range) => range.type === "compaction" && range.marker.status === "running");
  const working = toolWorking || thinking || awaitingNext || Boolean(stageCompacting);
  // Own the lane by turn state, not by the momentary tool state: a finished tool
  // followed by the next one must not reset what the user just expanded.
  const open = messageRunning ? runningOpen : completedOpen;
  const setOpen = (nextOpen: boolean) => {
    if (messageRunning) setRunningOpen(nextOpen);
    else setCompletedOpen(nextOpen);
  };
  const activePart = activeIndex >= 0 ? executedToolParts[activeIndex] : undefined;
  const activeStep = activeIndex >= 0 ? steps[activeIndex] : undefined;
  const activeCall = activePart ? liveCallsById.get(activePart.toolCallId) : undefined;
  const summaryStep = latestSummaryStep(steps);
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!activeCall || activeCall.status !== "running" || activeCall.startedAt === undefined) return undefined;
    const update = () => setNow(Date.now());
    update();
    const timer = setInterval(update, 1000);
    return () => clearInterval(timer);
  }, [activeCall?.startedAt, activeCall?.status, activeCall?.toolCallId]);

  const restingLabel = toolGroupSummary(steps, locale);
  const fullSummary = toolGroupSummary(steps, locale, { fullTargets: true });
  const failedCount = steps.filter((step) => step.failed).length;
  const activity = activePart ? toolActivity(activePart, activeCall, preparedIds.has(activePart.toolCallId), messageRunning) : undefined;
  const describeActive = (part: ToolPartState, step: SessionTimelineStep) => activity === "generating"
    ? [step.category === "file-change" ? t("chat.toolGeneratingEdit") : toolPreparationLabel(part, step, locale), step.target].filter(Boolean).join(" · ")
    : activity === "queued" ? [t("chat.toolQueued"), step.target].filter(Boolean).join(" · ")
      : activity === "waiting" ? [t("chat.toolApprovalPending"), step.target].filter(Boolean).join(" · ")
        : toolActionSummary(part, step, activeCall, true, now, locale);
  // 进行中若已有已完成操作，在工具间隙与思考预热期保留最新操作，避免命令一结束就跳回初始阶段标题。
  const activeLabel = activePart && activeStep ? describeActive(activePart, activeStep)
    : thinking ? (restingLabel || title || t("chat.reasoningActive")) : "";
  const fullActiveLabel = activePart && activeStep
    ? describeActive(activePart, { ...activeStep, target: activeStep.fullTarget ?? activeStep.target })
    : thinking ? (fullSummary || title || t("chat.reasoningActive")) : "";

  const stepsById = useMemo(() => new Map(steps.map((step, index) => [step.id, index])), [steps]);
  const details = activityRanges?.flatMap((range) => {
    if (range.type === "reasoning") return [<MessagePrimitive.PartByIndex key={`reasoning-${range.index}`} index={range.index} components={{ Reasoning }} />];
    if (range.type === "compaction") return [<ContextCompactionMarker key={range.marker.id} {...range.marker} />];
    if (range.type === "agent-message") return [<InlineAgentMessage key={range.message.id} message={range.message} />];
    if (range.type !== "tools") return [];
    return parts.slice(range.startIndex, range.endIndex).flatMap((part) => {
      if (part.type !== "tool-call") return [];
      const index = stepsById.get(part.toolCallId);
      if (index === undefined) return [];
      return [<ToolTimelineRow key={part.toolCallId} step={steps[index]}>
        <ToolCallEntry part={part} step={steps[index]} prepared={preparedIds.has(part.toolCallId)} messageRunning={messageRunning} />
      </ToolTimelineRow>];
    });
  });

  if (steps.length === 0 && !title) return thinking && reasoningIndex !== undefined
    ? <MessagePrimitive.PartByIndex index={reasoningIndex} components={{ Reasoning }} /> : null;

  if (steps.length === 1 && !title && !thinking) {
    const part = executedToolParts[0];
    return <ToolCallEntry showIcon part={part} step={steps[0]} prepared={preparedIds.has(part.toolCallId)} messageRunning={messageRunning} shimmer={awaitingNext} awaitingLabel={awaitingNext ? awaitingLabel : undefined} />;
  }

  const showingReasoningPreview = thinking && Boolean(reasoningPreview.text);
  const awaitingFallbackLabel = !activePart && !thinking && awaitingNext && awaitingLabel && !title && !summaryStep?.target && !summaryStep?.chip
    ? awaitingLabel
    : undefined;
  const liveActiveLabel = activeLabel || awaitingFallbackLabel || restingLabel || title || "";
  const liveFullActiveLabel = fullActiveLabel || awaitingFallbackLabel || fullSummary || title || "";
  const showSummaryIcon = working ? Boolean(restingLabel) : !title;
  const canExpand = steps.length > 0 || Boolean(details?.length);

  return (
    <ToolTimeline
      steps={steps}
      visibleSteps={steps.length}
      streaming={working}
      open={open}
      onOpenChange={setOpen}
      restingLabel={title ?? restingLabel}
      fullSummary={title ?? fullSummary}
      headerIcon={showingReasoningPreview ? undefined : (toolWorking ? activeStep : undefined)?.icon ?? (showSummaryIcon ? summaryStep?.icon : undefined)}
      canExpand={canExpand}
      stats={[]}
      renderStep={(_, index) => <ToolCallEntry part={executedToolParts[index]} step={steps[index]} prepared={preparedIds.has(executedToolParts[index]?.toolCallId ?? "")} messageRunning={messageRunning} />}
      children={details}
      className="q-tool-timeline"
      fullActiveLabel={liveFullActiveLabel}
      activeLabel={liveActiveLabel}
      reasoningPreview={showingReasoningPreview ? reasoningPreview : undefined}
      failureLabel={title && failedCount ? t(failedCount === 1 ? "chat.toolGroupFailedOne" : "chat.toolGroupFailedMany", { count: failedCount }) : undefined}
    />
  );
};

export const SessionTimeline = memo(SessionTimelineImpl);

export const GenerativeUIPresentation: FC<{ index: number }> = ({ index }) => {
  const part = useAuiState((state) => state.message.parts[index]);
  if (part?.type !== "tool-call" || part.toolName !== "present" || part.isError) return null;
  return <Suspense fallback={null}><GenerativeUISurface spec={part.args} running={part.status.type === "running"} /></Suspense>;
};
