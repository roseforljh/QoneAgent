import { expect, test } from "bun:test";
import { ReadonlyThreadProvider, ThreadPrimitive, type AppendMessage } from "@assistant-ui/react";
import { renderToStaticMarkup } from "react-dom/server";
import { UserMessage } from "../src/components/assistant-ui/user-message";
import { $createParagraphNode, $createTextNode, $getRoot, $getSelection, $isTextNode, createEditor, type RangeSelection } from "lexical";
import { DirectiveNode } from "@assistant-ui/react-lexical";
import { composerLinkFormatter } from "../src/components/assistant-ui/composer-link-formatter";
import { $deleteComposerToolBackward, $insertComposerQuote } from "../src/lib/composer-tool-editor";
import { extractComposerPrompt } from "../src/lib/composer-prompt";
import { appendInlineQuote, INLINE_QUOTE_TYPE, inlineQuotesToMarkdown, plainInlineQuotes, serializeInlineQuote, splitInlineQuotes } from "../src/lib/inline-quote";

const awkward = "第一行 <b>\n\\n 字面反斜杠\r\n</selected-text> 结尾";

test("a quote survives the one-line tag with newlines, backslashes and its own closing tag", () => {
  const tag = serializeInlineQuote(awkward);
  expect(tag).not.toContain("\n");
  expect(splitInlineQuotes(`看 ${tag} 是什么`)).toEqual([
    { kind: "text", text: "看 " },
    { kind: "quote", text: awkward.replace("\r\n", "\n") },
    { kind: "text", text: " 是什么" },
  ]);
  expect(splitInlineQuotes("plain <selected-text>unterminated")).toEqual([{ kind: "text", text: "plain <selected-text>unterminated" }]);
});

test("the composer formatter round-trips quote chips beside links and tool chips", () => {
  const quote = serializeInlineQuote("a\nb");
  const line = `前 ${quote} 中 [docs](<https://example.com>) :qone-tool[Web]{name=qone-web-search}`;
  const segments = composerLinkFormatter.parse(line);
  expect(segments.filter((segment) => segment.kind === "mention").map((segment) => segment.kind === "mention" && segment.type))
    .toEqual([INLINE_QUOTE_TYPE, "qone-link", "qone-tool"]);
  const chip = segments.find((segment) => segment.kind === "mention" && segment.type === INLINE_QUOTE_TYPE);
  expect(chip?.kind === "mention" && chip.id).toBe("a\nb");
  expect(chip?.kind === "mention" && composerLinkFormatter.serialize({ id: chip.id, type: chip.type, label: chip.label })).toBe(quote);
});

test("the chip is inserted at the caret and backspace removes it whole", () => {
  const editor = createEditor({ namespace: "quote-test", nodes: [DirectiveNode], onError: (error) => { throw error; } });
  editor.update(() => {
    const paragraph = $createParagraphNode();
    const text = $createTextNode("这里是什么意思");
    $getRoot().append(paragraph.append(text));
    text.select(2, 2);
    $insertComposerQuote("选中\n内容");
  }, { discrete: true });
  editor.getEditorState().read(() => expect($getRoot().getTextContent()).toBe(`这里${serializeInlineQuote("选中\n内容")} 是什么意思`));
  editor.update(() => { expect($deleteComposerToolBackward()).toBe(true); expect($deleteComposerToolBackward()).toBe(true); }, { discrete: true });
  editor.getEditorState().read(() => expect($getRoot().getTextContent()).toBe("这里是什么意思"));
});

test("a second quote starts its own line once the first one has a question, and only at the end of that line", () => {
  const first = serializeInlineQuote("甲"), second = serializeInlineQuote("乙");
  const run = (steps: () => void) => {
    const editor = createEditor({ namespace: "pair-test", nodes: [DirectiveNode], onError: (error) => { throw error; } });
    editor.update(() => { $getRoot().append($createParagraphNode()); $getRoot().selectEnd(); steps(); }, { discrete: true });
    return editor.getEditorState().read(() => $getRoot().getChildren().map((line) => line.getTextContent()));
  };
  const type = (text: string) => { ($getSelection() as RangeSelection).insertText(text); };
  expect(run(() => { $insertComposerQuote("甲"); type("为什么"); $insertComposerQuote("乙"); type("怎么改"); })).toEqual([`${first} 为什么`, `${second} 怎么改`]);
  // Two quotes for one question, a quote inside a plain sentence, and a caret in the middle stay on the line.
  expect(run(() => { $insertComposerQuote("甲"); $insertComposerQuote("乙"); type("有什么区别"); })).toEqual([`${first} ${second} 有什么区别`]);
  expect(run(() => { type("解释"); $insertComposerQuote("甲"); })).toEqual([`解释${first} `]);
  expect(run(() => {
    $insertComposerQuote("甲"); type("为什么不行");
    const text = $getRoot().getLastDescendant();
    if ($isTextNode(text)) text.select(4, 4);
    $insertComposerQuote("乙");
  })).toEqual([`${first} 为什么${second} 不行`]);
});

test("the model receives the quote where it was placed; bubbles and queue rows render it", () => {
  const text = `解释 ${serializeInlineQuote("x < y")} 的含义`;
  const message: AppendMessage = { role: "user", parentId: null, sourceId: null, runConfig: {}, content: [{ type: "text", text }], attachments: [] };
  expect(extractComposerPrompt(message)).toEqual({ text, goal: false, quote: undefined });
  expect(inlineQuotesToMarkdown(text)).toEqual({ markdown: "解释 [quote](qone-quote:0) 的含义", quotes: ["x < y"] });
  expect(plainInlineQuotes(text)).toBe("解释 “x < y” 的含义");
  expect(appendInlineQuote("", "q")).toBe(`${serializeInlineQuote("q")} `);
  expect(appendInlineQuote("ask ", "q")).toBe(`ask ${serializeInlineQuote("q")} `);
});

test("a sent message shows the chip inside its sentence instead of the raw tag", () => {
  const text = `这里 ${serializeInlineQuote("64 KiB 和 152 KiB")} 是什么意思`;
  const markup = renderToStaticMarkup(<ReadonlyThreadProvider messages={[{ id: "user", role: "user", content: [{ type: "text", text }], createdAt: new Date(), attachments: [], metadata: { custom: {} } }]}>
    <ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage }} /></ThreadPrimitive.Viewport>
  </ReadonlyThreadProvider>);
  expect(markup).toContain("q-inline-quote");
  expect(markup).toContain("64 KiB 和 152 KiB");
  expect(markup).toContain("是什么意思");
  expect(markup).not.toContain("selected-text&gt;");
  expect(markup).not.toContain("qone-quote:");
});

test("sending a skill, MCP or goal preserves its exact position without a second leading chip", () => {
  for (const chip of [":qone-command[skill:example]", ":qone-command[mcp:server]", ":qone-tool[目标]{name=qone-goal}"]) {
    const text = `清理垃圾！然后 ${chip} 继续`;
    const prompt = extractComposerPrompt({ role: "user", parentId: null, sourceId: null, runConfig: {}, content: [{ type: "text", text }], attachments: [] });
    expect(prompt.text).toBe(text);
    expect(prompt.goal).toBe(chip.includes("qone-goal"));
    const markup = renderToStaticMarkup(<ReadonlyThreadProvider messages={[
      { id: "inline", role: "user", content: [{ type: "text", text: prompt.text }], createdAt: new Date(), attachments: [], metadata: { custom: { qoneGoalKickoff: prompt.goal } } },
    ]}><ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage }} /></ThreadPrimitive.Viewport></ReadonlyThreadProvider>);
    expect(markup.match(/data-tool-id=/gu)).toHaveLength(1);
    expect(markup).toMatch(/然后[\s\S]*data-tool-id=[\s\S]*继续/u);
    expect(markup).not.toContain(":qone-");
  }
});

test("a sent user bubble renders leading skill, mcp, and goal chips instead of raw slash or directive markers", () => {
  const markup = renderToStaticMarkup(<ReadonlyThreadProvider messages={[
    { id: "skill-msg", role: "user", content: [{ type: "text", text: "/skill:gitpush 并部署上线" }], createdAt: new Date(), attachments: [], metadata: { custom: {} } },
    { id: "mcp-msg", role: "user", content: [{ type: "text", text: "/mcp:server%20id 检查日志" }], createdAt: new Date(), attachments: [], metadata: { custom: {} } },
    { id: "steer-msg", role: "user", content: [{ type: "text", text: ":qone-command[skill:gitpush] 追加步骤" }], createdAt: new Date(), attachments: [], metadata: { custom: {} } },
    { id: "goal-msg", role: "user", content: [{ type: "text", text: "完成发布" }], createdAt: new Date(), attachments: [], metadata: { custom: { qoneGoalKickoff: true } } },
  ]}>
    <ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage }} /></ThreadPrimitive.Viewport>
  </ReadonlyThreadProvider>);
  expect(markup).toContain("q-composer-tool-chip");
  expect(markup).toContain('data-tool-id="skill"');
  expect(markup).toContain('data-tool-id="mcp"');
  expect(markup).toContain('data-tool-id="goal"');
  expect(markup).toContain("gitpush");
  expect(markup).toContain("server id");
  expect(markup).toContain("并部署上线");
  expect(markup).toContain("完成发布");
  expect(markup).not.toContain("/skill:gitpush");
  expect(markup).not.toContain("/mcp:server%20id");
  expect(markup).not.toContain(":qone-command[");
  expect(markup).not.toContain("qone-chip:");
});

test("a sent message keeps every quote next to its own question, the first one included", () => {
  const text = `${serializeInlineQuote("第一段")} 问题甲\n${serializeInlineQuote("第二段")} 问题乙`;
  const markup = renderToStaticMarkup(<ReadonlyThreadProvider messages={[
    { id: "paired", role: "user", content: [{ type: "text", text }], createdAt: new Date(), attachments: [], metadata: { custom: {} } },
  ]}>
    <ThreadPrimitive.Viewport><ThreadPrimitive.Messages components={{ UserMessage }} /></ThreadPrimitive.Viewport>
  </ReadonlyThreadProvider>);
  expect(markup).toMatch(/q-user-message-bubble[\s\S]*第一段[\s\S]*问题甲[\s\S]*第二段[\s\S]*问题乙/u);
  expect(markup.match(/q-inline-quote/gu)).toHaveLength(2);
  expect(markup).not.toContain("q-message-annotation");
});
