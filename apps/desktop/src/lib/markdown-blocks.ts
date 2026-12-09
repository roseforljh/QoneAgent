import { fromMarkdown } from "mdast-util-from-markdown";

/** Blocks already split off a growing markdown text; they never change again. */
export type MarkdownBlockState = {
  prefix: string;
  frozen: string[];
  definitions: string;
  lastText?: string;
  lastBlocks?: string[];
  singleChild?: boolean;
};

const EMPTY: MarkdownBlockState = { prefix: "", frozen: [], definitions: "" };
const displayMathFences = (text: string) => {
  if (!text.includes("$$")) return 0;
  return text.match(/(?<!\\)\$\$/g)?.length ?? 0;
};

/**
 * Splits markdown into top-level blocks so a streaming message re-parses only
 * its last block. Only the unfrozen tail is parsed, so appending text costs
 * O(tail) instead of O(message). A block is frozen once a following block has
 * started and it does not leave a `$$` display-math fence open.
 * ponytail: GFM footnotes are not shared across blocks; a footnote referenced
 * from two blocks renders its section twice. Fix in the block renderer if it shows up.
 */
export function splitMarkdownBlocks(text: string, previous: MarkdownBlockState = EMPTY): { state: MarkdownBlockState; blocks: string[] } {
  // 流式单行追加快路径：未出现换行且上一次尾块为单块时，新字符必然归属当前尾块，跳过 AST 重建。
  if (
    previous.singleChild
    && previous.lastText !== undefined
    && text.length > previous.lastText.length
    && previous.lastText.length > previous.prefix.length
    && previous.lastText.charCodeAt(previous.lastText.length - 1) !== 10
    && text.startsWith(previous.lastText)
    && text.indexOf("\n", previous.lastText.length) === -1
  ) {
    const tail = text.slice(previous.prefix.length);
    const definitions = previous.definitions;
    let blocks: string[];
    if (definitions) {
      blocks = previous.lastBlocks ? previous.lastBlocks.slice(0, previous.frozen.length) : previous.frozen.map((block) => block + definitions);
      blocks.push(tail + definitions);
    } else {
      blocks = [...previous.frozen, tail];
    }
    return {
      state: { prefix: previous.prefix, frozen: previous.frozen, definitions, lastText: text, lastBlocks: blocks, singleChild: true },
      blocks,
    };
  }

  const base = text.startsWith(previous.prefix) ? previous : EMPTY;
  const tail = text.slice(base.prefix.length);
  const children = fromMarkdown(tail).children;
  let cursor = 0;
  let frozen = base.frozen;
  let definitions = base.definitions;
  let brokeEarly = false;
  for (let index = 0; index < children.length - 1; index += 1) {
    const next = children[index + 1]!.position?.start.offset;
    if (next === undefined) { brokeEarly = true; break; }
    const chunk = tail.slice(cursor, next);
    if (displayMathFences(chunk) % 2 === 1) { brokeEarly = true; break; }
    if (frozen === base.frozen) frozen = [...frozen];
    frozen.push(chunk);
    // Reference definitions resolve links in every block, wherever they appear.
    if (children[index]!.type === "definition") definitions += `\n\n${chunk.trim()}`;
    cursor = next;
  }
  const nextPrefix = cursor === 0 ? base.prefix : base.prefix + tail.slice(0, cursor);
  const tailBlock = tail.slice(cursor);
  const definitionsChanged = definitions !== base.definitions;
  let blocks: string[];
  if (definitions) {
    if (!definitionsChanged && base.lastBlocks && base.lastBlocks.length >= base.frozen.length) {
      blocks = base.lastBlocks.slice(0, base.frozen.length);
      for (let i = base.frozen.length; i < frozen.length; i++) blocks.push(frozen[i]! + definitions);
      blocks.push(tailBlock + definitions);
    } else {
      blocks = [...frozen, tailBlock].map((block) => block + definitions);
    }
  } else {
    blocks = [...frozen, tailBlock];
  }
  const state: MarkdownBlockState = {
    prefix: nextPrefix,
    frozen,
    definitions,
    lastText: text,
    lastBlocks: blocks,
    singleChild: !brokeEarly && (children.length <= 1 || cursor > 0),
  };
  return { state, blocks };
}
