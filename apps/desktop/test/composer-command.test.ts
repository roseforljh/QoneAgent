import { expect, test } from "bun:test";
import { composerRuntimePrompt, parseMcpCommand } from "@qone/protocol";
import { expandComposerCommand, plainPromptText, promptChipsToMarkdown, splitPromptChips } from "../src/lib/composer-command";
import { serializeInlineQuote } from "../src/lib/inline-quote";

test("MCP selection decodes the server ID and leaves the task text", () => {
  expect(parseMcpCommand("  /mcp:server%20id  analyze this"))
    .toEqual({ serverId: "server id", text: "analyze this" });
});

test("ordinary message text and malformed commands are left alone", () => {
  expect(parseMcpCommand("use /mcp:server in this example")).toBeUndefined();
  expect(parseMcpCommand("/mcp:bad% input")).toBeUndefined();
});

test("runtime routing ignores directive examples in code, quotes and ordinary slash text", () => {
  const example = ":qone-command[mcp:example] :qone-tool[目标]{name=qone-goal}";
  const text = `plain /skill:example \`${example}\`\n\`\`\`md\n${example}\n\`\`\`\n${serializeInlineQuote(example)}\n> ${example}`;
  expect(composerRuntimePrompt(text)).toEqual({ text, goal: false });
  expect(composerRuntimePrompt(`${text}\n然后 :qone-command[skill:review]`)).toEqual({ text: `/skill:review ${text}\n然后`, goal: false });
});

test("serialized command chips become leading runtime commands", () => {
  expect(expandComposerCommand(":qone-command[skill:example-skill] review this"))
    .toBe("/skill:example-skill review this");
  expect(expandComposerCommand(":qone-command[mcp:server%20id] analyze this"))
    .toBe("/mcp:server%20id analyze this");
  expect(expandComposerCommand("quote :qone-command[mcp:server%20id]"))
    .toBe("quote :qone-command[mcp:server%20id]");
});

test("splitPromptChips and plainPromptText parse command, tool, and quote chips consistently", () => {
  const queued = `:qone-command[skill:gitpush] 并部署上线 ${serializeInlineQuote("a < b")}`;
  expect(splitPromptChips(queued)).toEqual([
    { kind: "directive", directiveId: "skill:gitpush", directiveType: "qone-command", label: "skill:gitpush" },
    { kind: "text", text: " 并部署上线 " },
    { kind: "quote", text: "a < b" },
  ]);
  expect(plainPromptText(queued)).toBe("gitpush 并部署上线 “a < b”");

  expect(splitPromptChips("/skill:gitpush 并部署上线")).toEqual([
    { kind: "directive", directiveId: "skill:gitpush", directiveType: "qone-command", label: "skill:gitpush" },
    { kind: "text", text: " 并部署上线" },
  ]);
  expect(splitPromptChips("/mcp:server%20id analyze")).toEqual([
    { kind: "directive", directiveId: "mcp:server%20id", directiveType: "qone-command", label: "mcp:server%20id" },
    { kind: "text", text: " analyze" },
  ]);
  expect(splitPromptChips(":qone-tool[目标]{name=qone-goal} 完成重构")).toEqual([
    { kind: "directive", directiveId: "qone-goal", directiveType: "qone-tool", label: "目标" },
    { kind: "text", text: " 完成重构" },
  ]);
  expect(plainPromptText(":qone-command[mcp:server%20id] analyze")).toBe("server id analyze");
  expect(plainPromptText(":qone-tool[目标]{name=qone-goal} 完成重构")).toBe("目标 完成重构");
});

test("promptChipsToMarkdown leaves ordinary text and code blocks untouched", () => {
  expect(promptChipsToMarkdown("plain text with /skill:gitpush in the middle")).toBeUndefined();
  expect(promptChipsToMarkdown("```md\n:qone-command[skill:gitpush]\n```")).toBeUndefined();
  expect(promptChipsToMarkdown("inline `:qone-command[skill:gitpush]` example")).toBeUndefined();
  expect(promptChipsToMarkdown("/skill:gitpush 并部署上线")).toEqual({
    markdown: "[chip](qone-chip:0) 并部署上线",
    chips: [{ kind: "directive", directiveId: "skill:gitpush", directiveType: "qone-command", label: "skill:gitpush" }],
  });
});
