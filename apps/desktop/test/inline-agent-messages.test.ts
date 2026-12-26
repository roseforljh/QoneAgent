import { expect, test } from "bun:test";
import type { AgentCommunicationInfo } from "@qone/protocol";
import type { ChatMessage } from "../src/store";
import { inlineAgentMessageIds, inlineAgentMessages } from "../src/lib/agent-communication";
import { positionedAssistantRanges } from "../src/components/assistant-ui/compaction-ranges";
import { assistantRangeSections, executionDisplayBlocks } from "../src/components/assistant-ui/assistant-part-ranges";

const from = (partIndex?: number): AgentCommunicationInfo => ({ fromId: "child", fromTitle: "复核图纸", toId: "run", toTitle: "主会话", ...(partIndex === undefined ? {} : { partIndex }) });

test("a delivered child message belongs to the reply segment it arrived in", () => {
  const messages: ChatMessage[] = [
    { id: "prompt", role: "user", content: "看看行不行", runId: "run" },
    { id: "notice", role: "user", content: "比例 1:1066", runId: "run", createdAt: 5, communication: from(2) },
    { id: "legacy", role: "user", content: "旧消息", runId: "run", createdAt: 6, communication: from() },
    { id: "reply", role: "assistant", content: "", runId: "run" },
  ];
  const placed = inlineAgentMessages(messages);
  expect(placed.get("reply")?.[0]).toEqual({ id: "notice", partIndex: 2, startedAt: 5, communication: from(2), content: "比例 1:1066" });
  // An older record without a position still joins its saved reply.
  expect([...inlineAgentMessageIds(placed)]).toEqual(["notice", "legacy"]);
  // While the reply is still streaming it is the live segment.
  expect(inlineAgentMessages(messages.slice(0, 2), "run").get("streaming")?.[0]?.id).toBe("notice");
  expect(inlineAgentMessages(messages.slice(0, 2)).size).toBe(0);
});

test("older records without a position join the reply after the last tool started before them", () => {
  const tool = (toolCallId: string) => ({ type: "tool-call" as const, toolCallId, toolName: "powershell", args: {}, messageSequence: 1 });
  const messages: ChatMessage[] = [
    { id: "notice", role: "user", content: "进度", runId: "run", createdAt: 150, communication: from() },
    { id: "reply", role: "assistant", content: "", runId: "run", parts: [
      tool("a"), { type: "reasoning", text: "", messageSequence: 1 }, tool("b"), tool("c"),
    ] },
  ];
  const placed = inlineAgentMessages(messages, undefined, [{ toolCallId: "a", startedAt: 100 }, { toolCallId: "b", startedAt: 140 }, { toolCallId: "c", startedAt: 200 }]);
  expect(placed.get("reply")?.[0]?.partIndex).toBe(2);
  // Restart notices, schedules and background commands are not child messages.
  expect(inlineAgentMessages([{ ...messages[0]!, communication: { ...from(), fromId: "qone" } }, messages[1]!]).size).toBe(0);
});

test("the message is an execution step at its part position, not part of the answer", () => {
  const [entry] = inlineAgentMessages([
    { id: "notice", role: "user", content: "进度", runId: "run", communication: from(1) },
    { id: "reply", role: "assistant", content: "", runId: "run" },
  ]).get("reply")!;
  const ranges = positionedAssistantRanges([
    { type: "tools", startIndex: 0, endIndex: 2 },
    { type: "text", index: 2, phase: "final_answer" },
  ], [entry!]);
  expect(ranges.map((range) => range.type)).toEqual(["tools", "agent-message", "tools", "text"]);
  const sections = assistantRangeSections(ranges);
  expect(sections.activity.map((range) => range.type)).toEqual(["tools", "agent-message", "tools"]);
  expect(sections.answer.map((range) => range.type)).toEqual(["text"]);
  // What another conversation of the project said stays in view when the execution folds.
  const peer = positionedAssistantRanges([{ type: "tools", startIndex: 0, endIndex: 2 }, { type: "text", index: 2, phase: "final_answer" }],
    [{ ...entry!, communication: { ...entry!.communication, peerSessionId: "s2" } }]);
  expect(executionDisplayBlocks(assistantRangeSections(peer).process).map((block) => block.kind)).toEqual(["activity", "persistent", "activity"]);
});
