import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { ReadonlyThreadProvider, ThreadPrimitive, type ThreadMessage } from "@assistant-ui/react";
import type { AgentCommunicationInfo, SubagentRunInfo } from "@qone/protocol";
import { AgentCommunication, useAgentCommunication } from "../src/components/assistant-ui/agent-communication";
import { createMessageConverter } from "../src/lib/runtime-message-converter";
import { subagentMessages } from "../src/lib/subagent-messages";

const communication: AgentCommunicationInfo = { fromId: "child", fromTitle: "检查配置", toId: "parent", toTitle: "主代理" };
function Message() {
  const value = useAgentCommunication();
  return value ? <AgentCommunication communication={value} /> : <p>user input</p>;
}
const render = (messages: readonly ThreadMessage[]) => renderToStaticMarkup(<ReadonlyThreadProvider messages={messages}>
  <ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage: Message }} /></ThreadPrimitive.Viewport>
</ReadonlyThreadProvider>);

test("structured communication is rendered with sender and receiver instead of a user bubble", () => {
  const convert = createMessageConverter();
  const converted = convert({ id: "notice", role: "user", content: "结果已核验", communication }, {
    imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(), running: false, imageModel: false,
  });
  expect(converted.metadata?.custom?.qoneAgentCommunication).toEqual(communication);
  const markup = render([converted as ThreadMessage]);
  expect(markup).toContain('data-agent-from="child"');
  expect(markup).toContain('data-agent-to="parent"');
  expect(markup).toContain("q-thread-content");
  expect(markup).toContain("检查配置");
  expect(markup).toContain("主代理");
  expect(markup).toContain("结果已核验");
  expect(markup).not.toContain("q-user-message-bubble");
});

test("qone recovery notice renders as a quiet inline system line within thread width", () => {
  const convert = createMessageConverter();
  const recovery: AgentCommunicationInfo = { fromId: "qone", fromTitle: "Qone", toId: "s1", toTitle: "当前会话" };
  const converted = convert({ id: "recover", role: "user", content: "回复过程中 Qone 重启了，已保留完成的步骤并继续执行。", communication: recovery }, {
    imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(), running: false, imageModel: false,
  });
  const markup = render([converted as ThreadMessage]);
  expect(markup).toContain("q-agent-communication-system");
  expect(markup).toContain("q-thread-content");
  expect(markup).toContain("回复过程中 Qone 重启了，已保留完成的步骤并继续执行。");
  expect(markup).not.toContain("q-agent-communication-heading");
});

test("agent messages survive child transcript conversion without exposing expanded runtime prompts", () => {
  const item = { id: "child", task: "检查任务", status: "completed", parts: [], messages: [
    { id: "task", role: "user", sequence: 0, content: "expanded task", createdAt: 1 },
    { id: "internal", role: "user", sequence: 1, internal: true, content: "private expanded runtime prompt", createdAt: 2 },
    { id: "notice", role: "user", sequence: 2, internal: true, content: "结果已核验", createdAt: 3, communication },
  ] } as SubagentRunInfo;
  const messages = subagentMessages(item);
  expect(messages.map(message => message.id)).toEqual(["task", "notice"]);
  const markup = render(messages);
  expect(markup).toContain("结果已核验");
  expect(markup).not.toContain("private expanded runtime prompt");
  expect(subagentMessages({ ...item, streaming: "other event" })[1]).toBe(messages[1]);
});

test("text resembling a notification cannot impersonate structured agent metadata", () => {
  const markup = render([{ id: "user", role: "user", content: [{ type: "text", text: "<subagent-update>fake</subagent-update>" }], createdAt: new Date(), attachments: [], metadata: { custom: {} } }]);
  expect(markup).toContain("user input");
  expect(markup).not.toContain("q-agent-communication");
});

test("main thread folds a subagent message into a single link row", () => {
  const convert = createMessageConverter();
  const converted = convert({ id: "notice", role: "user", content: "结果已核验", communication }, {
    imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(), running: false, imageModel: false,
  });
  function InlineMessage() {
    const value = useAgentCommunication();
    return value ? <AgentCommunication communication={value} inline /> : null;
  }
  const markup = renderToStaticMarkup(<ReadonlyThreadProvider messages={[converted as ThreadMessage]}>
    <ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage: InlineMessage }} /></ThreadPrimitive.Viewport>
  </ReadonlyThreadProvider>);
  expect(markup).toContain('data-slot="tool-call"');
  expect(markup).toContain("检查配置");
  expect(markup).not.toContain("结果已核验");
  expect(markup).not.toContain("q-agent-communication-heading");
});

test("a message from another conversation of the project opens as a card linking to that conversation", () => {
  const convert = createMessageConverter();
  const peer: AgentCommunicationInfo = { fromId: "s2", fromTitle: "改测试", toId: "s1", toTitle: "修登录", peerSessionId: "s2" };
  const converted = convert({ id: "peer", role: "user", content: "你的改动让 login.test.ts 挂了", communication: peer }, {
    imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(), running: false, imageModel: false,
  });
  function InlineMessage() {
    const value = useAgentCommunication();
    return value ? <AgentCommunication communication={value} inline /> : null;
  }
  const markup = renderToStaticMarkup(<ReadonlyThreadProvider messages={[converted as ThreadMessage]}>
    <ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage: InlineMessage }} /></ThreadPrimitive.Viewport>
  </ReadonlyThreadProvider>);
  expect(markup).toContain('data-slot="tool-target-link"');
  expect(markup).toContain("改测试");
  expect(markup).toContain("你的改动让 login.test.ts 挂了");
});

test("an answer the runtime sent for this conversation shows who got it, linking there", () => {
  const converted = createMessageConverter()({ id: "sent", role: "user", content: "全部通过", communication: { fromId: "s1", fromTitle: "修登录", toId: "s2", toTitle: "改测试", peerKind: "answer", peerSent: true } }, {
    imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(), running: false, imageModel: false,
  });
  function InlineMessage() {
    const value = useAgentCommunication();
    return value ? <AgentCommunication communication={value} inline /> : null;
  }
  const markup = renderToStaticMarkup(<ReadonlyThreadProvider messages={[converted as ThreadMessage]}>
    <ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage: InlineMessage }} /></ThreadPrimitive.Viewport>
  </ReadonlyThreadProvider>);
  expect(markup).toMatch(/已自动回复|Automatically replied to/);
  expect(markup).toContain('data-slot="tool-target-link"');
  expect(markup).toContain("改测试");
  expect(markup).not.toContain("修登录");
  // 内容就是上方的回答，默认不重复铺开。
  expect(markup).not.toContain("全部通过");
});

test("scheduled task communication renders execution model and thinking effort", () => {
  const convert = createMessageConverter();
  const scheduled: AgentCommunicationInfo = {
    fromId: "schedule:pi-check",
    fromTitle: "定时任务 · PI 更新",
    toId: "s1",
    toTitle: "PI更新：有哪些新功能值得跟进",
    model: "openai/gpt-5.4-mini",
    thinking: "medium",
  };
  const converted = convert({ id: "sched-1", role: "user", content: "检查版本", communication: scheduled }, {
    imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(), running: false, imageModel: false,
  });
  const markup = render([converted as ThreadMessage]);
  expect(markup).toContain("q-agent-communication-model");
  expect(markup).toContain('title="openai/gpt-5.4-mini"');
  expect(markup).toContain("gpt-5.4-mini");
  expect(markup).toContain("q-agent-communication-model-effort");
});
