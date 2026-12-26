import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { ACTIVITY_TITLE_TOOL } from "@qone/protocol";
import { AssistantParts } from "../src/components/assistant-ui/assistant-parts";
import type { PositionedCompaction } from "../src/components/assistant-ui/compaction-ranges";
import { createMessageConverter } from "../src/lib/runtime-message-converter";
import { useStore, type AgentState } from "../src/store";

function Fixture({ message, compactions }: { message: ThreadMessageLike; compactions?: PositionedCompaction[] }) {
  const runtime = useExternalStoreRuntime({ messages: [message], isRunning: message.status?.type === "running",
    convertMessage: (value: ThreadMessageLike) => value, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}><ThreadPrimitive.Messages components={{
    AssistantMessage: () => <MessagePrimitive.Root><AssistantParts compactions={compactions} /></MessagePrimitive.Root>,
  }} /></AssistantRuntimeProvider>;
}

function render(content: ThreadMessageLike["content"] = [], status: ThreadMessageLike["status"] = { type: "running" }, custom?: Record<string, unknown>) {
  return renderToStaticMarkup(<Fixture message={{ id: "streaming", role: "assistant", content, status, metadata: { custom } }} />);
}

function withState(patch: Partial<AgentState>, check: () => void) {
  const state = useStore.getInitialState();
  const previous = { ...state };
  Object.assign(state, patch);
  try { check(); } finally { Object.assign(state, previous); }
}

const read = { type: "tool-call" as const, toolName: "read", toolCallId: "read-file", args: { path: "file.ts" } };
const stage = { type: "tool-call" as const, toolName: ACTIVITY_TITLE_TOOL, toolCallId: "stage", args: { title: "对照诊断日志与源码定位清理超时原因" }, result: "recorded" };

test("submission renders feedback before a run id, model request or first token exists", () => {
  withState({ activeRunId: undefined, modelRequest: undefined, toolCalls: [] }, () => {
    const convert = createMessageConverter();
    const message = convert({ id: "streaming", role: "assistant", content: "", parts: [], createdAt: 1 }, {
      running: true, imageModel: false, imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(),
    });
    const html = renderToStaticMarkup(<Fixture message={message} />);
    expect(html.match(/data-slot="assistant-waiting"/g)).toHaveLength(1);
    expect(html).toContain('data-phase="preparing"');
    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("q-shine-text");
    expect(html).not.toContain('data-slot="assistant-execution"');
  });
});

test("a model request preserves the same label and ignores a stale request from another run", () => {
  withState({ activeRunId: "current", modelRequest: { runId: "current", startedAt: 1 } }, () => {
    const html = render();
    expect(html).toContain('data-phase="waiting"');
    expect(html).toMatch(/(?:正在思考|Thinking)/);
  });
  withState({ activeRunId: "current", modelRequest: { runId: "old", startedAt: 1 } }, () => {
    expect(render()).toContain('data-phase="preparing"');
  });
});

test("provider media processing exposes the phase and the real invocation on the tool row itself", () => {
  withState({
    activeRunId: "current",
    modelRequest: { runId: "current", startedAt: 1 },
    executionPhase: { runId: "current", phase: "provider-processing", startedAt: 2 },
    toolCalls: [{ toolCallId: "media", runId: "current", toolName: "qone_video_use_file", status: "success", args: { path: "clip.mp4" } }],
  }, () => {
    const html = render([{ type: "tool-call", toolCallId: "media", toolName: "qone_video_use_file", args: { path: "clip.mp4" }, result: "done" }]);
    // 目标文件名与光波直接复用在上方工具行，不再渲染下方重复等待行。
    expect(html).toContain('data-slot="file-read-activity"');
    expect(html).not.toContain('data-slot="assistant-waiting"');
    expect(html).toContain("q-shine-text");
    expect(html).toMatch(/clip\.mp4/);
    expect(html).not.toMatch(/(?:最近工具：|Last tool: )/);
  });
  // 工具缺少目标参数时，在同一行用媒体解析阶段文案承接光波。
  withState({
    activeRunId: "current",
    modelRequest: { runId: "current", startedAt: 1 },
    executionPhase: { runId: "current", phase: "provider-processing", startedAt: 2 },
    toolCalls: [{ toolCallId: "media", runId: "current", toolName: "qone_video_use_file", status: "success" }],
  }, () => {
    const html = render([{ type: "tool-call", toolCallId: "media", toolName: "qone_video_use_file", args: {}, result: "done" }]);
    expect(html).toContain('data-slot="file-read-activity"');
    expect(html).not.toContain('data-slot="assistant-waiting"');
    expect(html).toContain("q-shine-text");
    expect(html).toMatch(/(?:正在解析媒体内容|Analyzing media)/);
  });
});

test("empty text and reasoning blocks cannot suppress waiting feedback", () => {
  expect(render([{ type: "text", text: " " }, { type: "reasoning", text: "", status: { type: "running" } }]))
    .toContain('data-slot="assistant-waiting"');
});

test("the screenshot stage replaces the fallback immediately and keeps one shimmer on the latest operation after its tool completes", () => {
  const pendingStage = render([stage]);
  expect(pendingStage).toContain('title="对照诊断日志与源码定位清理超时原因"');
  expect(pendingStage).not.toContain('data-slot="assistant-waiting"');
  expect(pendingStage.match(/class="q-shine-text /g)).toHaveLength(1);

  const html = render([stage, { ...read, result: "done" }]);
  expect(html).toMatch(/<span[^>]+title="(?:读取了 file\.ts|Read file\.ts)"/);
  expect(html).not.toContain('data-slot="assistant-waiting"');
  expect(html.match(/class="q-shine-text /g)).toHaveLength(1);
});

test("an unfinished control title cannot leave an invisible active tool owning feedback", () => {
  const pending = { ...stage, args: {}, result: undefined };
  withState({ toolCalls: [{ toolCallId: "stage", toolName: ACTIVITY_TITLE_TOOL, runId: "run", status: "running", args: {} }] }, () => {
    expect(render([pending])).toContain('data-slot="assistant-waiting"');
  });
});

test("ordinary pending, running and approval tools own feedback without a duplicate indicator", () => {
  withState({ toolCalls: [] }, () => {
    expect(render([read])).not.toContain('data-slot="assistant-waiting"');
  });
  for (const status of ["running", "waiting"] as const) {
    withState({ toolCalls: [{ toolCallId: read.toolCallId, toolName: read.toolName, runId: "run", status, args: read.args }] }, () => {
      expect(render([read])).not.toContain('data-slot="assistant-waiting"');
    });
  }
});

test("completed trailing tool row owns the waiting shimmer instead of rendering a duplicate row below", () => {
  const html = render([{ type: "text", text: "先检查文件" }, { ...read, args: { path: "src/inbound.go" }, result: "done" }]);
  expect(html).toContain("先检查文件");
  expect(html).toContain('data-slot="file-read-activity"');
  expect(html).toContain('data-status="success"');
  expect(html).toContain("inbound.go");
  expect(html).toContain("q-shine-text");
  expect(html).not.toContain('data-slot="assistant-waiting"');

  // 对话结束后，工具行光波应关闭。
  const settled = render(
    [{ type: "text", text: "先检查文件" }, { ...read, args: { path: "src/inbound.go" }, result: "done" }],
    { type: "complete", reason: "stop" },
  );
  expect(settled).not.toContain("q-shine-text");
});

test("completed trailing tool group and command row keep shimmer inline without assistant-waiting", () => {
  const groupHtml = render([
    { ...read, toolCallId: "read-1", args: { path: "src/a.go" }, result: "done" },
    { ...read, toolCallId: "read-2", args: { path: "src/inbound.go" }, result: "done" },
  ]);
  expect(groupHtml).toContain('data-slot="tool-timeline"');
  expect(groupHtml).toContain("inbound.go");
  expect(groupHtml).toContain("q-shine-text");
  expect(groupHtml).not.toContain('data-slot="assistant-waiting"');

  const cmdHtml = render([
    { type: "tool-call", toolName: "powershell", toolCallId: "cmd-1", args: { command: "bun test" }, result: "ok" },
  ]);
  expect(cmdHtml).toContain('data-slot="tool-call"');
  expect(cmdHtml).toContain('data-status="success"');
  expect(cmdHtml).toContain("bun test");
  expect(cmdHtml).toContain("q-shine-text");
  expect(cmdHtml).not.toContain('data-slot="assistant-waiting"');

  // 尾部工具完成后紧跟空白思考块，光波仍稳定留在上方工具行。
  const trailingEmptyReasoning = render([
    { ...read, args: { path: "src/inbound.go" }, result: "done" },
    { type: "reasoning", text: " ", status: { type: "running" } },
  ]);
  expect(trailingEmptyReasoning).toContain("q-shine-text");
  expect(trailingEmptyReasoning).not.toContain('data-slot="assistant-waiting"');
});

test("visible reasoning, answer and media replace the fallback", () => {
  for (const content of [
    [{ type: "reasoning" as const, text: "分析日志", status: { type: "running" as const } }],
    [{ type: "text" as const, text: "结论" }],
    [{ type: "image" as const, image: "data:image/png;base64,AA==" }],
  ]) expect(render(content)).not.toContain('data-slot="assistant-waiting"');
});

test("finished reasoning followed by a model gap still has waiting feedback", () => {
  expect(render([{ type: "reasoning", text: "分析完毕", status: { type: "complete" } }])).toContain('data-slot="assistant-waiting"');
});

test("automatic compaction and image generation use their own feedback", () => {
  const pending = { id: "compact", runId: "run", throughMessageId: "user", partIndex: 0, startedAt: Date.now() };
  withState({ activeRunId: "run", currentSessionId: "session", autoCompactionStatuses: { session: pending } }, () => {
    const html = renderToStaticMarkup(<Fixture message={{ id: "streaming", role: "assistant", content: [], status: { type: "running" } }}
      compactions={[{ ...pending, status: "running", source: "automatic" }]} />);
    expect(html).toContain('data-slot="context-compaction"');
    expect(html).not.toContain('data-slot="assistant-waiting"');
  });
  const image = render([], { type: "running" }, { qoneImageGeneration: { prompt: "一只猫", generating: true } });
  expect(image).not.toContain('data-slot="assistant-waiting"');
  expect(image).toContain('data-slot="image-generation"');
});

test("completion, cancellation and failure remove the waiting indicator", () => {
  for (const status of [
    { type: "complete", reason: "stop" },
    { type: "incomplete", reason: "cancelled" },
    { type: "incomplete", reason: "error", error: "request failed" },
  ] as const) expect(render([], status)).not.toContain('data-slot="assistant-waiting"');
});

test("feedback survives queued tools, hidden controls, empty stage arguments and reasoning warmup", () => {
  const done = { ...read, result: "done" };
  withState({ preparedToolCallIds: [read.toolCallId] }, () => {
    const queued = render([read]);
    expect(queued).toContain('data-status="pending"');
    expect(queued).toContain("q-shine-text");
    expect(queued).not.toContain('data-slot="assistant-waiting"');
  });
  for (const content of [
    [stage, done, { ...stage, toolCallId: "next", args: {}, result: undefined }],
    [done, { ...read, toolName: "finalize_response", toolCallId: "hidden" }],
    [done, { type: "reasoning" as const, text: "Evaluate", status: { type: "running" as const } }],
    [done, { type: "reasoning" as const, text: "Evaluate results", status: { type: "running" as const } }],
  ]) {
    const html = render(content);
    expect(html).toContain("q-shine-text");
    expect(html).not.toContain('data-slot="assistant-waiting"');
  }
});

test("model retries remain visible after progress text and supersede the stage shimmer", () => {
  withState({ activeRunId: "current", modelRequest: { runId: "current", startedAt: 1, errorStatus: 429, retry: { attempt: 1, maxAttempts: 3 } } }, () => {
    const done = { ...read, result: "done" };
    for (const content of [[stage, done], [done, { type: "text" as const, parentId: "pi:phase:commentary:2", text: "Checking" }]]) {
      const html = render(content);
      expect(html).toContain("429");
      expect(html).toContain("1/3");
      expect(html.match(/class="q-shine-text /g)).toHaveLength(1);
      expect(render(content, { type: "complete", reason: "stop" })).not.toContain("429");
    }
  });
});

test("a filtered follow-up cannot swallow a reasoning preview or the child link", () => {
  const child = { id: "child", title: "Inspect worker", parentSessionId: "session", parentRunId: "run", toolCallId: "dispatch", status: "completed" };
  const dispatch = { type: "tool-call" as const, toolName: "dispatch_subagent", toolCallId: "dispatch", args: {}, result: "started" };
  const inspect = { type: "tool-call" as const, toolName: "inspect_subagent", toolCallId: "inspect", args: { runId: "child" }, result: "done" };
  withState({ currentSessionId: "session", activeRunId: "run", subagents: [child as AgentState["subagents"][number]] }, () => {
    const grouped = render([stage, dispatch, { ...read, result: "ok" }]);
    expect(grouped).toContain('data-slot="tool-target-link"');
    expect(grouped).toContain(child.title);
    expect(grouped).not.toContain('data-slot="tool-disclosure-chevron"');
    const thinking = render([dispatch, inspect, { type: "reasoning", text: "Evaluate results", status: { type: "running" } }]);
    expect(thinking).toContain('title="Evaluate results"');
    expect(thinking).toContain("q-shine-text");
    expect(thinking).toContain(child.title);
    const failed = render([stage, { ...read, toolName: "powershell", isError: true, result: "ENOENT" }]);
    expect(failed).toContain("ENOENT");
  });
});
