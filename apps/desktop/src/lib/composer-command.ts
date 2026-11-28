import { inlineQuoteLabel, splitInlineQuotes } from "./inline-quote";

// The composer stores commands as directive nodes. Expand their serialized
// form only when a message is submitted so Pi and the MCP router receive the
// same leading commands they already understand.
const COMMAND_DIRECTIVE = /^:qone-command\[((?:skill|mcp):[^\]\n]+)\](?=\s|$)/u;
const LEADING_EXPANDED_COMMAND = /^\/((?:skill|mcp):[^\]\s]+)(?=\s|$)/u;
const INLINE_DIRECTIVE = /:(qone-command|qone-tool)\[([^\]\r\n]+)\](?:\{name=([^}\r\n]+)\})?/gu;
const MARKDOWN_CODE = /```[\s\S]*?(?:```|$)|`[^`\r\n]+`/gu;

export const PROMPT_CHIP_HREF = "qone-chip:";

export type PromptDirectiveChip = {
  kind: "directive";
  directiveId: string;
  directiveType: "qone-command" | "qone-tool";
  label: string;
};

export type PromptChip = { kind: "quote"; text: string } | PromptDirectiveChip;
export type PromptSegment = { kind: "text"; text: string } | PromptChip;

export function decodeMcpServerId(encoded: string): string {
  try { return decodeURIComponent(encoded); }
  catch { return encoded; }
}

export function expandComposerCommand(text: string): string {
  const match = COMMAND_DIRECTIVE.exec(text);
  return match ? `/${match[1]}${text.slice(match[0].length)}` : text;
}

function pushDirectives(segments: PromptSegment[], text: string) {
  let offset = 0;
  for (const match of text.matchAll(INLINE_DIRECTIVE)) {
    if (match.index > offset) segments.push({ kind: "text", text: text.slice(offset, match.index) });
    const directiveType = match[1] as "qone-command" | "qone-tool";
    const label = match[2]!;
    const directiveId = match[3] || label;
    segments.push({ kind: "directive", directiveId, directiveType, label });
    offset = match.index + match[0].length;
  }
  if (offset < text.length) segments.push({ kind: "text", text: text.slice(offset) });
}

function pushTextWithDirectives(segments: PromptSegment[], text: string, skipCode: boolean) {
  if (!text.includes(":qone-")) {
    if (text) segments.push({ kind: "text", text });
    return;
  }
  if (!skipCode || !text.includes("`")) {
    pushDirectives(segments, text);
    return;
  }
  let offset = 0;
  for (const code of text.matchAll(MARKDOWN_CODE)) {
    if (code.index > offset) pushDirectives(segments, text.slice(offset, code.index));
    segments.push({ kind: "text", text: code[0] });
    offset = code.index + code[0].length;
  }
  if (offset < text.length) pushDirectives(segments, text.slice(offset));
}

/** 将输入框草稿、队列文本或已发送消息拆分为纯文本与标签芯片，保持三处展示一致。 */
export function splitPromptChips(text: string, options?: { skipCode?: boolean }): PromptSegment[] {
  if (!text) return [];
  const skipCode = options?.skipCode ?? false;
  const segments: PromptSegment[] = [];
  let rest = text;
  const leading = LEADING_EXPANDED_COMMAND.exec(rest);
  if (leading) {
    const id = leading[1]!;
    segments.push({ kind: "directive", directiveId: id, directiveType: "qone-command", label: id });
    rest = rest.slice(leading[0].length);
  }
  for (const part of splitInlineQuotes(rest)) {
    if (part.kind === "quote") segments.push(part);
    else pushTextWithDirectives(segments, part.text, skipCode);
  }
  return segments;
}

/** 提取适合 tooltip 等纯文本场景展示的标签可读文案。 */
export function plainPromptText(text: string, resolveLabel?: (chip: PromptDirectiveChip) => string | undefined): string {
  return splitPromptChips(text).map((segment) => {
    if (segment.kind === "text") return segment.text;
    if (segment.kind === "quote") return `“${inlineQuoteLabel(segment.text)}”`;
    const custom = resolveLabel?.(segment);
    if (custom) return custom;
    if (segment.directiveType === "qone-command") {
      if (segment.directiveId.startsWith("skill:")) return segment.directiveId.slice(6);
      if (segment.directiveId.startsWith("mcp:")) return decodeMcpServerId(segment.directiveId.slice(4));
    }
    return segment.label;
  }).join("");
}

/** 将用户气泡中的标签芯片转为受控 Markdown 占位链接，由气泡自定义链接组件还原为芯片。 */
export function promptChipsToMarkdown(text: string, leadingChips?: readonly PromptChip[]): { markdown: string; chips: PromptChip[] } | undefined {
  const hasLeading = Boolean(leadingChips?.length);
  if (!hasLeading && !LEADING_EXPANDED_COMMAND.test(text) && !text.includes("<selected-text>") && !text.includes(":qone-")) {
    return undefined;
  }
  const segments = splitPromptChips(text, { skipCode: true });
  const chips: PromptChip[] = [];
  const parts: string[] = [];
  if (leadingChips?.length) {
    for (const chip of leadingChips) {
      chips.push(chip);
      parts.push(`[chip](${PROMPT_CHIP_HREF}${chips.length - 1})`);
    }
    if (segments.length > 0) {
      const first = segments[0]!;
      if (first.kind !== "text" || !/^\s/u.test(first.text)) parts.push(" ");
    }
  }
  for (const segment of segments) {
    if (segment.kind === "text") {
      parts.push(segment.text);
    } else {
      chips.push(segment);
      parts.push(`[chip](${PROMPT_CHIP_HREF}${chips.length - 1})`);
    }
  }
  if (chips.length === 0) return undefined;
  return { markdown: parts.join(""), chips };
}
