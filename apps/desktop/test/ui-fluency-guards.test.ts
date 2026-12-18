import { describe, expect, test } from "bun:test";
import { needsToolCallsForMessages } from "../src/lib/use-conversation-messages";
import { alignToolCallIds } from "../src/lib/tool-call-alignment";
import type { ChatMessage, ToolCall } from "../src/store";

describe("needsToolCallsForMessages", () => {
  test("现代带 parts 的普通会话无需订阅 toolCalls", () => {
    const messages: ChatMessage[] = [
      { id: "u1", role: "user", content: "hello", createdAt: 1 },
      { id: "a1", role: "assistant", content: "hi", runId: "r1", parts: [{ type: "text", text: "hi" }], createdAt: 2 },
    ];
    expect(needsToolCallsForMessages(messages)).toBe(false);
  });

  test("无 parts 的旧历史助手消息需要回退订阅 toolCalls", () => {
    const messages: ChatMessage[] = [
      { id: "a1", role: "assistant", content: "legacy", runId: "r1", createdAt: 2 },
    ];
    expect(needsToolCallsForMessages(messages)).toBe(true);
  });

  test("背景任务通知或缺失 partIndex 的旧子代理消息需要订阅 toolCalls", () => {
    const withBgJob: ChatMessage[] = [
      { id: "u1", role: "user", content: "done", communication: { kind: "notification", fromId: "qone", fromName: "Qone", backgroundJobId: "job-1" } },
    ];
    const withLegacySubagent: ChatMessage[] = [
      { id: "u2", role: "user", content: "report", runId: "r1", communication: { kind: "report", fromId: "sub-1", fromName: "Worker" } },
    ];
    const withIndexedSubagent: ChatMessage[] = [
      { id: "u3", role: "user", content: "report", runId: "r1", communication: { kind: "report", fromId: "sub-1", fromName: "Worker", partIndex: 1 } },
    ];
    expect(needsToolCallsForMessages(withBgJob)).toBe(true);
    expect(needsToolCallsForMessages(withLegacySubagent)).toBe(true);
    expect(needsToolCallsForMessages(withIndexedSubagent)).toBe(false);
  });
});

describe("alignToolCallIds 零拷贝复用 part 工具载荷", () => {
  test("后端省略已被 parts 覆盖的 args/result 时，前端对齐直接复用同一对象引用", () => {
    const sharedArgs = { command: "ls -la" };
    const sharedResult = { content: [{ type: "text", text: "huge output" }] };
    const messages: ChatMessage[] = [{
      id: "a1", role: "assistant", content: "", runId: "r1", createdAt: 1,
      parts: [{ type: "tool-call", toolCallId: "tc-1", toolName: "bash", args: sharedArgs, result: sharedResult, messageSequence: 1 }],
    }];
    const calls: ToolCall[] = [{ toolCallId: "tc-1", runId: "r1", toolName: "bash", status: "success", startedAt: 10 }];
    const aligned = alignToolCallIds(calls, messages);
    expect(aligned[0]?.args).toBe(sharedArgs);
    expect(aligned[0]?.result).toBe(sharedResult);
  });
});
