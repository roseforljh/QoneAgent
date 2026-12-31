import {
  $createTextNode, $getRoot, $getSelection, $isElementNode, $isRangeSelection, $isTextNode, $nodesOfType, type RangeSelection,
} from "lexical";
import { $createDirectiveNode, $isDirectiveNode, DirectiveNode } from "@assistant-ui/react-lexical";
import { INLINE_QUOTE_TYPE, inlineQuoteLabel, serializeInlineQuote } from "./inline-quote";

export type ComposerToolId = "attachment" | "folder" | "skills" | "mcp" | "web-search" | "goal";
export type ComposerCommand = { kind: "skill"; name: string } | { kind: "mcp"; serverId: string };

function $selectAfterDirective(directive: ReturnType<typeof $createDirectiveNode>) {
  const next = directive.getNextSibling();
  if ($isTextNode(next)) {
    if (!next.getTextContent().startsWith(" ")) next.spliceText(0, 0, " ");
    next.select(1, 1);
  } else {
    const spacer = $createTextNode(" ");
    directive.insertAfter(spacer);
    spacer.select(1, 1);
  }
}

export function $insertComposerCommand(command: ComposerCommand) {
  const id = command.kind === "skill" ? `skill:${command.name}` : `mcp:${encodeURIComponent(command.serverId)}`;
  const directive = $createDirectiveNode({ id, type: "qone-command", label: id });
  $insertChip(directive);
  // Insert first: deleting an earlier command's spacer can shift the target offset.
  for (const child of $nodesOfType(DirectiveNode)) {
    if (child.is(directive) || child.getDirectiveItem().type !== "qone-command") continue;
    const next = child.getNextSibling();
    if ($isTextNode(next) && next.getTextContent().startsWith(" ")) next.spliceText(0, 1, "");
    child.remove();
  }
}

function $insertChip(directive: ReturnType<typeof $createDirectiveNode>) {
  const selection = $getSelection() ?? $getRoot().selectEnd();
  selection.insertNodes([directive]);
  $selectAfterDirective(directive);
}

export function $insertComposerTool(tool: { id: ComposerToolId; label: string }) {
  $insertChip($createDirectiveNode({ id: "qone-" + tool.id, type: "qone-tool", label: tool.label }));
}

export function $createComposerQuote(text: string) {
  return $createDirectiveNode({ id: text, type: INLINE_QUOTE_TYPE, label: inlineQuoteLabel(text) }, serializeInlineQuote(text));
}

/** The caret ends a line that already holds a quote and what the user wrote about it. */
function $endsQuestionAboutQuote(selection: RangeSelection): boolean {
  const { anchor } = selection;
  const node = anchor.getNode();
  const line = node.getTopLevelElement();
  if (!selection.isCollapsed() || !$isElementNode(line)) return false;
  const children = line.getChildren();
  const inText = $isTextNode(node);
  const caret = inText ? node.getIndexWithinParent() : anchor.offset;
  const rest = (inText ? node.getTextContent().slice(anchor.offset) : "") + children.slice(inText ? caret + 1 : caret).map((child) => child.getTextContent()).join("");
  const quote = children.map((child) => $isDirectiveNode(child) && child.getDirectiveItem().type === INLINE_QUOTE_TYPE).lastIndexOf(true);
  return quote >= 0 && !rest.trim() && Boolean(children.slice(quote + 1).map((child) => child.getTextContent()).join("").trim());
}

/** Each quote and its question get their own line, so several of them stay paired. */
export function $insertComposerQuote(text: string) {
  const selection = $getSelection();
  if ($isRangeSelection(selection) && $endsQuestionAboutQuote(selection)) selection.insertParagraph();
  $insertChip($createComposerQuote(text));
}

const ATOMIC_CHIPS = ["qone-tool", "qone-command", INLINE_QUOTE_TYPE];

// Handle only the chip boundary. Leave ordinary text, ranges, and IME to Lexical.
export function $deleteComposerToolBackward(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) return false;
  const { anchor } = selection;
  const node = anchor.getNode();
  const previous = $isTextNode(node)
    ? node.getPreviousSibling()
    : $isElementNode(node) ? node.getChildAtIndex(anchor.offset - 1) : null;
  if (!$isDirectiveNode(previous) || !ATOMIC_CHIPS.includes(previous.getDirectiveItem().type)) return false;
  if ($isTextNode(node) && anchor.offset === 1 && node.getTextContent().startsWith(" ")) {
    node.spliceText(0, 1, "");
    node.select(0, 0);
    return true;
  }
  if ($isElementNode(node) || ($isTextNode(node) && anchor.offset === 0)) {
    previous.remove();
    return true;
  }
  return false;
}
