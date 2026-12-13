import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { SubagentRunInfo } from "@qone/protocol";
import { SubagentPanel } from "../src/components/assistant-ui/subagent-view";
import { useStore } from "../src/store";

const tools = [1, 2, 3].map(sequence => ({
  type: "tool-call" as const, toolName: "powershell", toolCallId: `cmd-${sequence}`,
  args: { command: `check-${sequence}` }, messageSequence: sequence, result: "ok",
}));
const child: SubagentRunInfo = {
  id: "child", parentSessionId: "session", parentRunId: "parent", toolCallId: "delegate", depth: 1,
  title: "Review", task: "Check files", status: "running", startedAt: Date.now() - 5000,
  content: "", parts: tools, turnCount: 1, retryCount: 0, requiredBeforeFinal: true,
  dependencyState: "running", completionAcknowledged: false,
  messages: [
    { id: "task", role: "user", sequence: 0, content: "task", createdAt: Date.now() - 5000 },
    ...tools.map(part => ({ id: part.toolCallId, role: "assistant" as const, sequence: part.messageSequence,
      content: "", createdAt: Date.now(), parts: [part] })),
  ],
};

function render(item: SubagentRunInfo) {
  const state = useStore.getInitialState();
  const { subagents, waitingSubagents } = state;
  try {
    state.subagents = [item];
    state.waitingSubagents = [{ runId: item.id, title: "parent-only-wait" }];
    return renderToStaticMarkup(<SubagentPanel selectedId={item.id} onSelect={() => {}} onClose={() => {}} />);
  } finally {
    Object.assign(state, { subagents, waitingSubagents });
  }
}

test("child tool messages share one live execution header and the main timeline's latest operation", () => {
  for (const item of [child, { ...child, messages: undefined }]) {
    const html = render(item);
    expect(html.match(/data-slot="assistant-execution"/g)).toHaveLength(1);
    expect(html.match(/data-slot="tool-timeline"/g)).toHaveLength(1);
    expect(html).toMatch(/进行中 · |Working · /);
    expect(html).toContain("check-3");
    expect(html).not.toContain("check-1");
    expect(html).not.toContain("parent-only-wait");
    expect(html).not.toMatch(/完成了 1 步|Completed 1 steps/);
  }
});

test("the child timeline keeps the last operation during warmup, then switches to the main reasoning preview", () => {
  const preview = (text: string) => render({ ...child, parts: [...tools, { type: "reasoning", text, messageSequence: 4 }] });
  const warmup = preview("Evaluate");
  expect(warmup).toContain("check-3");
  expect(warmup).not.toContain('title="Evaluate"');
  const thinking = preview("Evaluate results");
  expect(thinking).toContain('title="Evaluate results"');
  expect(thinking).toContain("q-reasoning-preview");
  expect(thinking).not.toContain("q-shine-text");
  const next = render({ ...child, parts: [...tools,
    { type: "reasoning", text: "Evaluate results", messageSequence: 4, complete: true },
    { ...tools[0]!, toolCallId: "next", args: { command: "check-4" }, result: undefined, messageSequence: 4 },
  ] });
  expect(next).toContain("check-4");
  expect(next).not.toContain('title="Evaluate results"');
});

test("the final child answer remains visible below a single collapsed execution with its own duration", () => {
  const html = render({ ...child, status: "completed", completedAt: child.startedAt + 5000, messages: [
    ...child.messages!, { id: "answer", role: "assistant", sequence: 4, content: "Review complete", createdAt: Date.now() },
  ] });
  expect(html.match(/data-slot="assistant-execution"/g)).toHaveLength(1);
  expect(html).toMatch(/耗时 5秒|Done in 5s/);
  expect(html).toContain('aria-expanded="false"');
  expect(html).not.toContain("check-3");
  expect(html).toContain("Review complete");
});
