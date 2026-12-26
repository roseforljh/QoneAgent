import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantRuntimeProvider, MessagePrimitive, ThreadPrimitive, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { AssistantParts } from "../src/components/assistant-ui/assistant-parts";
import { ACTIVITY_TITLE_TOOL } from "@qone/protocol";
import { useStore } from "../src/store";
import { assistantMessageContent } from "../src/lib/assistant-message-parts";

function Fixture({ content, running = false }: { content: ThreadMessageLike["content"]; running?: boolean }) {
  const messages: ThreadMessageLike[] = [{ id: "activity-phases", role: "assistant", status: running ? { type: "running" } : { type: "complete", reason: "stop" }, content }];
  const runtime = useExternalStoreRuntime({ messages, isRunning: running, convertMessage: (message: ThreadMessageLike) => message, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}><ThreadPrimitive.Messages components={{
    AssistantMessage: () => <MessagePrimitive.Root><AssistantParts /></MessagePrimitive.Root>,
  }} /></AssistantRuntimeProvider>;
}

const read = (id: string) => ({ type: "tool-call" as const, toolName: "read", toolCallId: id, args: { path: `src/${id}.ts` }, result: "done" });
const stage = (id: string, title: string) => ({ type: "tool-call" as const, toolName: ACTIVITY_TITLE_TOOL, toolCallId: id, args: { title }, result: { title } });

test("authored stages start collapsed and keep the latest operation while running before settling on purpose", () => {
  const content: ThreadMessageLike["content"] = [stage("inspect", "排查生命周期为何被覆盖"), read("source"),
    { type: "tool-call", toolName: "powershell", toolCallId: "verify", args: { command: "bun test" }, result: "passed" }];
  const active = renderToStaticMarkup(<Fixture running content={content} />);
  expect(active).toMatch(/<button[^>]+title="(?:运行了 bun test|Ran bun test)"/);
  expect(active).not.toContain('title="排查生命周期为何被覆盖"');
  expect(active).not.toContain("src/source.ts");
  expect(active).not.toContain(ACTIVITY_TITLE_TOOL);
  expect(active).toContain('aria-expanded="false"');
  const completed = renderToStaticMarkup(<Fixture content={content} />);
  expect(completed).toContain('title="排查生命周期为何被覆盖"');
  expect(completed).not.toContain("已读取文件，运行了一个命令");
});

test("a running authored stage shows the latest operation during and right after commands, then settles on its purpose", () => {
  const content: ThreadMessageLike["content"] = [
    stage("inspect", "排查命令执行安全"),
    read("source"),
    { type: "tool-call", toolName: "powershell", toolCallId: "verify", args: { command: "bun test" } },
  ];
  const serverState = useStore.getInitialState();
  const previous = serverState.toolCalls;
  try {
    serverState.toolCalls = [{ toolCallId: "verify", toolName: "powershell", runId: "run", status: "running", args: { command: "bun test" } }];
    const running = renderToStaticMarkup(<Fixture running content={content} />);
    expect(running).toMatch(/<button[^>]+title="[^"]*bun test/);

    serverState.toolCalls = [{ toolCallId: "verify", toolName: "powershell", runId: "run", status: "success", args: { command: "bun test" } }];
    const finishedContent: ThreadMessageLike["content"] = [...content.slice(0, 2), { ...content[2]!, result: "passed" }];
    const betweenTools = renderToStaticMarkup(<Fixture running content={finishedContent} />);
    expect(betweenTools).toMatch(/<button[^>]+title="(?:运行了 bun test|Ran bun test)"/);
    expect(betweenTools).not.toContain('title="排查命令执行安全"');

    const withBlankTrailingText = renderToStaticMarkup(<Fixture running content={[...finishedContent, { type: "text", text: " \n " }]} />);
    expect(withBlankTrailingText).toMatch(/<button[^>]+title="(?:运行了 bun test|Ran bun test)"/);
    expect(withBlankTrailingText).not.toContain('title="排查命令执行安全"');

    const warmingReasoning = renderToStaticMarkup(<Fixture running content={[...finishedContent, { type: "reasoning", text: "我", status: { type: "running" } }]} />);
    expect(warmingReasoning).toMatch(/<button[^>]+title="(?:运行了 bun test|Ran bun test)"/);
    expect(warmingReasoning).not.toContain('title="排查命令执行安全"');

    const completed = renderToStaticMarkup(<Fixture content={finishedContent} />);
    expect(completed).toContain('title="排查命令执行安全"');
  } finally {
    serverState.toolCalls = previous;
  }
});

test("a running tool takes priority over earlier reasoning and restores the stage purpose when idle", () => {
  const content: ThreadMessageLike["content"] = [
    stage("inspect", "排查启动配置为何被覆盖"),
    { type: "reasoning", text: "Inspecting activeNode and resolvedTag variables" },
    { type: "tool-call", toolName: "read", toolCallId: "active-read", args: { path: "ConfigRepository.kt" } },
  ];
  const serverState = useStore.getInitialState();
  const previous = serverState.toolCalls;
  try {
    serverState.toolCalls = [{ toolCallId: "active-read", toolName: "read", runId: "run", status: "running", args: { path: "ConfigRepository.kt" } }];
    const running = renderToStaticMarkup(<Fixture running content={content} />);
    expect(running).toMatch(/title="(?:正在读取|Reading) ConfigRepository\.kt"/);
    expect(running).not.toContain('title="Inspecting activeNode and resolvedTag variables"');
    expect(running).not.toContain('title="排查启动配置为何被覆盖"');

    serverState.toolCalls = [{ toolCallId: "active-read", toolName: "read", runId: "run", status: "success", args: { path: "ConfigRepository.kt" } }];
    const completed = renderToStaticMarkup(<Fixture content={[...content.slice(0, 2), { ...content[2]!, result: "done" }]} />);
    expect(completed).toContain('title="排查启动配置为何被覆盖"');
  } finally {
    serverState.toolCalls = previous;
  }
});

test("a purpose is visible immediately and the next declaration creates the next stage", () => {
  const pending = renderToStaticMarkup(<Fixture running content={[stage("inspect", "排查生命周期状态")]}/>);
  expect(pending).toContain('title="排查生命周期状态"');
  expect(pending).not.toContain("aria-expanded");
  expect(pending).not.toContain('data-slot="tool-disclosure-chevron"');
  expect(pending).not.toContain(ACTIVITY_TITLE_TOOL);
  const historyContent: ThreadMessageLike["content"] = [
    stage("inspect", "排查生命周期状态"), read("source"),
    stage("verify", "验证清理后的状态"), read("tests"),
  ];
  const history = renderToStaticMarkup(<Fixture content={historyContent}/>);
  expect(history.match(/data-slot="tool-timeline"/g)).toHaveLength(2);
  expect(history.indexOf('title="排查生命周期状态"')).toBeLessThan(history.indexOf('title="验证清理后的状态"'));
  const final = renderToStaticMarkup(<Fixture content={[...historyContent, { type: "text", text: "Final answer" }]}/>);
  expect(final).toContain("Final answer");
  expect(final).toMatch(/(?:完成了 2 步|Completed 2 steps)/);
});

test("failures remain visible in collapsed stages during and after work", () => {
  const content: ThreadMessageLike["content"] = [stage("inspect", "验证生命周期清理"), read("source"),
    { type: "tool-call", toolName: "powershell", toolCallId: "failed", args: { command: "bun test" }, result: "failed", isError: true }];
  const collapsed = renderToStaticMarkup(<Fixture content={content} />);
  expect(collapsed).toContain('data-status="failed"');
  expect(collapsed).toMatch(/aria-label="(?:1 步出错|1 step failed)"/);
  expect(collapsed).toContain('title="验证生命周期清理"');
  const active = renderToStaticMarkup(<Fixture running content={content} />);
  expect(active).toMatch(/aria-label="(?:1 步出错|1 step failed)"/);
  expect(active.match(/data-slot="tool-timeline"/g)).toHaveLength(1);
});

test("model-authored captions are rendered as escaped plain text", () => {
  const html = renderToStaticMarkup(<Fixture content={[stage("markup", "Inspect <img src=x onerror=alert(1)>"), read("source")]}/>);
  expect(html).toContain("Inspect &lt;img");
  expect(html).not.toContain("<img src=x");
});

test("the real message renderer shows one phase header across reasoning and multiple reads", () => {
  const content: ThreadMessageLike["content"] = [
    { type: "reasoning", text: "Inspect first" }, read("first"),
    { type: "reasoning", text: "Inspect second" }, read("second"),
  ];
  const html = renderToStaticMarkup(<Fixture content={content} />);
  expect(html.match(/data-slot="tool-timeline"/g)).toHaveLength(1);
  expect(html).toMatch(/title="(?:读取了 src\/second\.ts|Read src\/second\.ts)"/);
  const active = renderToStaticMarkup(<Fixture running content={[
    ...content, { type: "reasoning", text: "Evaluate", status: { type: "running" } },
  ]} />);
  // A single word isn't enough context to replace the latest operation yet.
  expect(active).toMatch(/title="(?:读取了 src\/second\.ts|Read src\/second\.ts)"/);
  expect(active).not.toContain('title="Evaluate"');
  expect(active).not.toContain('data-slot="reasoning"');
  expect(active).toContain('aria-expanded="false"');
});

test("the phase title switches to thinking after its tools complete", () => {
  const html = renderToStaticMarkup(<Fixture running content={[
    read("first"), read("second"), { type: "reasoning", text: "Evaluate results", status: { type: "running" } },
  ]} />);
  expect(html).toContain('title="Evaluate results"');
  expect(html).toMatch(/data-slot="tool-timeline"[^>]*data-state="closed"|data-state="closed"[^>]*data-slot="tool-timeline"/);
  expect(html).toContain('q-reasoning-preview');
  expect(html).toContain('q-shine-text');
  expect(html).not.toContain('data-slot="reasoning"');
});

test("a failed command stays between the preceding and following phase summaries", () => {
  const html = renderToStaticMarkup(<Fixture content={[
    read("before-a"), read("before-b"),
    { type: "tool-call", toolName: "powershell", toolCallId: "failed-command", args: { command: "bun test" }, result: "failed", isError: true },
    { type: "reasoning", text: "Investigate failure" }, read("after-a"), read("after-b"),
  ]} />);
  expect(html.match(/data-slot="tool-timeline"/g)).toHaveLength(2);
  expect(html.match(/data-status="failed"/g)).toHaveLength(1);
  const firstPhase = html.indexOf('data-slot="tool-timeline"');
  const failedRow = html.indexOf('data-status="failed"');
  const secondPhase = html.lastIndexOf('data-slot="tool-timeline"');
  expect(firstPhase).toBeGreaterThan(-1);
  expect(firstPhase).toBeLessThan(failedRow);
  expect(failedRow).toBeLessThan(secondPhase);
});

test("mixed tools have one semantic summary and final content remains outside execution", () => {
  const html = renderToStaticMarkup(<Fixture content={[
    read("source"),
    { type: "tool-call", toolName: "powershell", toolCallId: "test-command", args: { command: "bun test" }, result: "passed" },
    { type: "text", text: "Phase result" },
    read("followup-a"), read("followup-b"),
  ]} />);
  expect(html.match(/data-slot="tool-timeline"/g)).toHaveLength(2);
  expect(html).toMatch(/title="(?:运行了 bun test|Ran bun test)"/);
  expect(html).toContain("Phase result");
  const final = renderToStaticMarkup(<Fixture content={[read("a"), read("b"), { type: "text", text: "Final answer" }]} />);
  expect(final).toContain("Final answer");
  expect(final.indexOf('data-slot="assistant-execution"')).toBeLessThan(final.indexOf("Final answer"));
});

test("a model-authored child acknowledgement stays between the returned child call and subsequent work", () => {
  const receipt = "已读取配置检查的最后总结，接下来核对改动。";
  const content = assistantMessageContent({ content: "", parts: [
    { type: "tool-call", toolName: "inspect_subagent", toolCallId: "inspect-child", args: { runId: "child" }, result: { status: "completed", result: "配置已核验" }, messageSequence: 1 },
    { type: "text", text: receipt, phase: "commentary", messageSequence: 2 },
    { type: "tool-call", toolName: "read", toolCallId: "after-receipt", args: { path: "src/after-receipt.ts" }, messageSequence: 2 },
  ] }, [], false);
  const html = renderToStaticMarkup(<Fixture running content={content} />);
  const childCall = html.indexOf('data-slot="tool-call"');
  const confirmation = html.indexOf(receipt);
  const nextTool = html.indexOf("after-receipt.ts");
  expect(confirmation).toBeGreaterThan(childCall);
  expect(nextTool).toBeGreaterThan(confirmation);
  expect(html).not.toContain('data-slot="tool-result-panel"');
  const withoutReceipt = renderToStaticMarkup(<Fixture running content={assistantMessageContent({ content: "", parts: [
    { type: "tool-call", toolName: "inspect_subagent", toolCallId: "inspect-child", args: { runId: "child" }, result: { status: "completed" }, messageSequence: 1 },
  ] }, [], false)} />);
  expect(withoutReceipt).not.toContain(receipt);
  expect(withoutReceipt).not.toContain("已收到");
});

test("messages sent to another conversation stay in view when the finished turn folds", () => {
  const sent = (id: string, message: string) => ({ type: "tool-call" as const, toolName: "message_session", toolCallId: id, args: { sessionId: "s2", message, kind: "result" }, result: { details: { title: "入口方案讨论", delivery: "live" } } });
  const status = /(?:完成了|Completed) \d+/g;
  const html = renderToStaticMarkup(<Fixture content={[read("source"), sent("first", "三条建议都赞成"), read("after"), sent("second", "补充一处"), { type: "text", text: "Final answer" }]} />);
  const order = ["三条建议都赞成", "补充一处", "Final answer"].map((text) => html.indexOf(text));
  expect(order.every((at) => at >= 0)).toBe(true);
  expect(order).toEqual([...order].sort((a, b) => a - b));
  expect(html.match(/data-slot="tool-target-link"[^>]*>/g)).toHaveLength(2);
  expect(html).toContain("入口方案讨论");
  // 其余步骤照常折叠，整轮只有一行状态。
  expect(html).not.toContain("src/source.ts");
  expect(html).not.toContain("src/after.ts");
  expect(html.match(status)).toHaveLength(1);
  // 这一轮以发消息开头时，状态行也不能丢。
  const first = renderToStaticMarkup(<Fixture content={[sent("first", "先发出去"), read("source"), { type: "text", text: "Final answer" }]} />);
  expect(first).toContain("先发出去");
  expect(first.match(status)).toHaveLength(1);
});

test("drafting or no-op edits stay non-expandable while regular tools such as server_exec remain expandable", () => {
  const drafting = renderToStaticMarkup(<Fixture running content={[
    { type: "tool-call", toolName: "edit", toolCallId: "draft", args: {} },
  ]} />);
  expect(drafting).not.toContain("aria-expanded");
  expect(drafting).toContain("q-shine-text");

  const noopEdit = renderToStaticMarkup(<Fixture content={[
    { type: "tool-call", toolName: "edit", toolCallId: "noop", args: { path: "file.ts", oldText: "old", newText: "old" }, result: { details: { fileChanges: [{ path: "file.ts", oldContent: "old", newContent: "old" }] } } },
  ]} />);
  expect(noopEdit).not.toContain("aria-expanded");

  const appliedEdit = renderToStaticMarkup(<Fixture content={[
    { type: "tool-call", toolName: "edit", toolCallId: "applied", args: { path: "file.ts", oldText: "old", newText: "new" }, result: { details: { fileChanges: [{ path: "file.ts", oldContent: "old", newContent: "new" }] } } },
  ]} />);
  expect(appliedEdit).toContain('aria-expanded="false"');

  const serverExec = renderToStaticMarkup(<Fixture content={[
    { type: "tool-call", toolName: "server_exec", toolCallId: "sql", args: { command: "docker compose exec -T postgres psql -c 'SELECT 1'" }, result: { stdout: "1\n" } },
  ]} />);
  expect(serverExec).toContain('aria-expanded="false"');
});
