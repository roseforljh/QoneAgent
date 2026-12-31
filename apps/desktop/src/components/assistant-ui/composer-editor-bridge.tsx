import { useCallback, useEffect, useRef } from "react";
import { useAui, useAuiState } from "@assistant-ui/react";
import { $isDirectiveNode, type DirectiveNode } from "@assistant-ui/react-lexical";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createRangeSelectionFromDom, $getNodeByKey, $getRoot, $getSelection, $isElementNode, $isRangeSelection, $isTextNode, $setSelection,
  CLICK_COMMAND, COMMAND_PRIORITY_HIGH, COMMAND_PRIORITY_LOW, DELETE_CHARACTER_COMMAND, HISTORY_PUSH_TAG,
  KEY_BACKSPACE_COMMAND, SELECTION_CHANGE_COMMAND,
  type LexicalEditor, type PointType, type RangeSelection,
} from "lexical";
import { $deleteComposerToolBackward, $insertComposerCommand, $insertComposerQuote, $insertComposerTool, type ComposerCommand, type ComposerToolId } from "../../lib/composer-tool-editor";

export type InsertComposerToolOptions = { atOffset?: number };
export type InsertComposerTool = (tool: { id: ComposerToolId; label: string }, options?: InsertComposerToolOptions) => void;
export type InsertComposerCommand = (command: ComposerCommand, options?: InsertComposerToolOptions) => void;
export type ComposerSelectionActions = {
  /** 读取当前光标之前指定触发符（如 `@`）在纯文本中的起始偏移，用于删除触发符后原地插入。 */
  readTriggerOffset: (char: string) => number | undefined;
  /** 在外部同步重建文本后将光标恢复到指定逻辑偏移。 */
  restoreOffset: (offset: number) => void;
  /** 在当前光标处插入纯文本（如语音转写结果），保留撤销历史与焦点。 */
  insertText: (text: string) => void;
};

type SavedCaret = { selection: RangeSelection; offset?: number };

function $getPointRuntimeOffset(point: PointType): number | undefined {
  let offset = 0;
  const paragraphs = $getRoot().getChildren();
  for (let i = 0; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i];
    if (!$isElementNode(paragraph)) continue;
    if (point.type === "element" && point.key === paragraph.getKey()) {
      const children = paragraph.getChildren();
      const childIndex = Math.min(point.offset, children.length);
      for (let c = 0; c < childIndex; c++) {
        offset += children[c]!.getTextContent().length;
      }
      return offset;
    }
    for (const child of paragraph.getChildren()) {
      if (point.key === child.getKey()) {
        return offset + (point.type === "text" ? point.offset : 0);
      }
      offset += child.getTextContent().length;
    }
    if (i < paragraphs.length - 1) offset += 1;
  }
  return undefined;
}

function $getSelectionEndOffset(selection: RangeSelection): number | undefined {
  const end = selection.isCollapsed()
    ? selection.anchor
    : selection.isBackward() ? selection.anchor : selection.focus;
  return $getPointRuntimeOffset(end);
}

function $selectRuntimeOffset(offset: number) {
  let remaining = Math.max(0, offset);
  const paragraphs = $getRoot().getChildren();
  for (let i = 0; i < paragraphs.length; i++) {
    const paragraph = paragraphs[i];
    if (!$isElementNode(paragraph)) continue;
    const children = paragraph.getChildren();
    if (children.length === 0 && remaining === 0) {
      paragraph.select(0, 0);
      return;
    }
    for (const child of children) {
      const length = child.getTextContent().length;
      if ($isDirectiveNode(child)) {
        if (remaining === 0) {
          paragraph.select(child.getIndexWithinParent(), child.getIndexWithinParent());
          return;
        }
        if (remaining < length) {
          const index = child.getIndexWithinParent();
          paragraph.select(remaining * 2 <= length ? index : index + 1, remaining * 2 <= length ? index : index + 1);
          return;
        }
        remaining -= length;
        continue;
      }
      if ($isTextNode(child)) {
        if (remaining <= length) {
          child.select(remaining, remaining);
          return;
        }
        remaining -= length;
        continue;
      }
      if (remaining === 0 || remaining < length) {
        const index = child.getIndexWithinParent();
        paragraph.select(index, index);
        return;
      }
      remaining -= length;
    }
    if (i < paragraphs.length - 1) {
      if (remaining === 0) {
        paragraph.selectEnd();
        return;
      }
      remaining -= 1;
    } else if (remaining === 0) {
      paragraph.selectEnd();
      return;
    }
  }
  $getRoot().selectEnd();
}

function $getRuntimeText(): string {
  let fullText = "";
  let lineIndex = 0;
  for (const paragraph of $getRoot().getChildren()) {
    if (!$isElementNode(paragraph)) continue;
    if (lineIndex > 0) fullText += "\n";
    lineIndex++;
    for (const child of paragraph.getChildren()) fullText += child.getTextContent();
  }
  return fullText;
}

function findTriggerOffsetBeforeCaret(text: string, caret: number, trigger: string): number | undefined {
  const before = text.slice(0, Math.min(caret, text.length));
  for (let i = before.length - 1; i >= 0; i--) {
    const char = before[i]!;
    if (/\s/u.test(char)) return undefined;
    if (before.startsWith(trigger, i)) {
      if (i > 0 && !/\s/u.test(before[i - 1]!)) continue;
      return i;
    }
  }
  return undefined;
}

function $captureLiveSelection(editor: LexicalEditor, readDom = false): SavedCaret | null {
  const root = editor.getRootElement();
  if (readDom && root) {
    const domSelection = root.ownerDocument.defaultView?.getSelection() ?? null;
    if (domSelection && domSelection.anchorNode && domSelection.focusNode &&
        root.contains(domSelection.anchorNode) && root.contains(domSelection.focusNode)) {
      const fromDom = $createRangeSelectionFromDom(domSelection, editor);
      if ($isRangeSelection(fromDom)) {
        return { selection: fromDom.clone(), offset: $getSelectionEndOffset(fromDom) };
      }
    }
    if (root.ownerDocument.activeElement !== root) return null;
  }
  const current = $getSelection();
  if ($isRangeSelection(current)) {
    return { selection: current.clone(), offset: $getSelectionEndOffset(current) };
  }
  return null;
}

function $restoreOrSelectEnd(saved: SavedCaret | null) {
  if (saved && $getNodeByKey(saved.selection.anchor.key)?.isAttached() && $getNodeByKey(saved.selection.focus.key)?.isAttached()) {
    $setSelection(saved.selection.clone());
  } else if (saved?.offset !== undefined) {
    // 节点被 SyncPlugin 或 transform 重建后 key 会失效，按逻辑偏移恢复而非回退到文本末尾。
    $selectRuntimeOffset(saved.offset);
  } else {
    $getRoot().selectEnd();
  }
}

function $leadingDirectiveAtCaret(selection: RangeSelection): DirectiveNode | null {
  if (!selection.isCollapsed()) return null;
  const { anchor } = selection;
  const node = anchor.getNode();
  const candidate = $isElementNode(node)
    ? node.getChildAtIndex(anchor.offset)
    : $isTextNode(node) && anchor.offset === node.getTextContentSize()
      ? node.getNextSibling()
      : null;
  return $isDirectiveNode(candidate) && candidate.isInline() ? candidate : null;
}

function getDecoratorRect(dom: HTMLElement): DOMRect {
  const rect = dom.getBoundingClientRect();
  const childRect = dom.firstElementChild?.getBoundingClientRect();
  return childRect && childRect.width > rect.width ? childRect : rect;
}

/** Chromium/Lexical 点击内联 DecoratorNode 右侧或其同空白行区域时可能误回退到标签左侧，按点击坐标修正到标签右侧。 */
function $moveSelectionAfterClickedDirective(editor: LexicalEditor, click: { x: number; y: number }): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection)) return false;
  const directive = $leadingDirectiveAtCaret(selection);
  if (!directive) return false;
  const dom = editor.getElementByKey(directive.getKey());
  if (!dom) return false;
  const rect = getDecoratorRect(dom);
  if (rect.width <= 0 || click.y < rect.top - 6) {
    return false;
  }
  const parent = directive.getParent();
  if (click.y > rect.bottom + 6) {
    if ($isElementNode(parent)) {
      parent.selectEnd();
      return true;
    }
    return false;
  }
  if (click.x * 2 <= rect.left + rect.right) {
    return false;
  }
  const next = directive.getNextSibling();
  if ($isTextNode(next)) {
    const nextDom = editor.getElementByKey(next.getKey());
    const nextRect = nextDom?.getBoundingClientRect();
    if (nextRect && nextRect.width > 0 && click.x >= nextRect.right) {
      if ($isElementNode(parent)) parent.selectEnd();
      else next.select(next.getTextContentSize(), next.getTextContentSize());
      return true;
    }
    const offset = click.x >= rect.right && next.getTextContent().startsWith(" ") ? 1 : 0;
    next.select(offset, offset);
  } else {
    directive.selectNext(0, 0);
  }
  return true;
}

export function ComposerEditorBridge({
  onReady,
  onCommandReady,
  onSelectionReady,
}: {
  onReady?: (insert: InsertComposerTool | null) => void;
  onCommandReady?: (insert: InsertComposerCommand | null) => void;
  onSelectionReady?: (actions: ComposerSelectionActions | null) => void;
}) {
  const [editor] = useLexicalComposerContext();
  const aui = useAui();
  const quote = useAuiState((state) => state.composer.quote);
  const savedSelection = useRef<SavedCaret | null>(null);
  const selectionVersion = useRef(0);
  const focusingFromBridge = useRef(false);
  const pendingClick = useRef<{ x: number; y: number } | null>(null);
  useEffect(() => editor.registerUpdateListener(({ editorState, tags }) => {
    if (focusingFromBridge.current) return;
    editorState.read(() => {
      const selection = $getSelection();
      if (!$isRangeSelection(selection)) return;
      const offset = $getSelectionEndOffset(selection);
      // SyncPlugin 的纯解析器重建不应把用户已保存的逻辑光标冲掉。
      if (tags.has("aui-sync") && tags.has("history-merge") && savedSelection.current?.offset !== undefined) {
        return;
      }
      savedSelection.current = { selection: selection.clone(), offset };
      selectionVersion.current += 1;
    });
  }), [editor]);

  /** 聚焦输入框并同步恢复目标选区，避免原生 contenteditable.focus() 把光标重置到行首标签左侧。 */
  const focusWithSelection = useCallback((target: SavedCaret | null) => {
    const root = editor.getRootElement();
    if (!root || !editor.isEditable()) return;
    if (root.ownerDocument.activeElement !== root) {
      focusingFromBridge.current = true;
      try {
        root.focus({ preventScroll: true });
      } finally {
        focusingFromBridge.current = false;
      }
    }
    editor.update(() => $restoreOrSelectEnd(target), { discrete: true });
  }, [editor]);

  /** Menus and selection actions steal focus; insert at the caret the user left, after any selected text. */
  const insertAtCaret = useCallback((insert: () => void, options?: InsertComposerToolOptions) => {
    if (!editor.isEditable()) return;
    let nextSelection: SavedCaret | null = null;
    // Chromium 在 setBaseAndExtent 写入新选区时会同步触发 root 的 focus（早于 updateListener），
    // 需在插入提交期间屏蔽 onRootFocus，并直接记录插入后的目标选区。
    focusingFromBridge.current = true;
    try {
      editor.update(() => {
        if (options?.atOffset !== undefined) {
          $selectRuntimeOffset(options.atOffset);
        } else {
          // 优先使用编辑器当前存活的实时选区，避免异步 selectionchange 尚未落入缓存时回退到旧位置。
          const target = $captureLiveSelection(editor, true) ?? savedSelection.current;
          $restoreOrSelectEnd(target);
        }
        const selection = $getSelection();
        if ($isRangeSelection(selection) && !selection.isCollapsed()) {
          const [start, end] = selection.isBackward() ? [selection.focus, selection.anchor] : [selection.anchor, selection.focus];
          start.set(end.key, end.offset, end.type);
        }
        insert();
        const after = $getSelection();
        if ($isRangeSelection(after)) nextSelection = { selection: after.clone(), offset: $getSelectionEndOffset(after) };
      }, { discrete: true, tag: HISTORY_PUSH_TAG });
      if (nextSelection) {
        savedSelection.current = nextSelection;
        selectionVersion.current += 1;
      }
    } finally {
      focusingFromBridge.current = false;
    }
    focusWithSelection(nextSelection ?? savedSelection.current);
  }, [editor, focusWithSelection]);

  const insertTool = useCallback<InsertComposerTool>((tool, options) => insertAtCaret(() => $insertComposerTool(tool), options), [insertAtCaret]);

  const selectionActions = useCallback((): ComposerSelectionActions => ({
    readTriggerOffset: (char: string) => editor.getEditorState().read(() => {
      const live = $captureLiveSelection(editor) ?? savedSelection.current;
      const offset = live?.offset;
      if (offset === undefined) return undefined;
      return findTriggerOffsetBeforeCaret($getRuntimeText(), offset, char);
    }),
    restoreOffset: (offset: number) => {
      if (!editor.isEditable()) return;
      let nextSelection: SavedCaret | null = null;
      focusingFromBridge.current = true;
      try {
        editor.update(() => {
          $selectRuntimeOffset(offset);
          const after = $getSelection();
          if ($isRangeSelection(after)) nextSelection = { selection: after.clone(), offset: $getSelectionEndOffset(after) };
        }, { discrete: true });
        if (nextSelection) {
          savedSelection.current = nextSelection;
          selectionVersion.current += 1;
        }
      } finally {
        focusingFromBridge.current = false;
      }
      focusWithSelection(nextSelection ?? savedSelection.current);
    },
    insertText: (text: string) => {
      const clean = text.trim();
      if (!clean) return;
      insertAtCaret(() => {
        const selection = $getSelection();
        if ($isRangeSelection(selection)) {
          const before = $getRuntimeText();
          const offset = $getSelectionEndOffset(selection) ?? before.length;
          const prevChar = offset > 0 ? before[offset - 1] : "";
          const needsSpace = Boolean(prevChar && /[A-Za-z0-9]$/.test(prevChar) && /^[A-Za-z0-9]/.test(clean));
          selection.insertText(needsSpace ? ` ${clean}` : clean);
        }
      });
    },
  }), [editor, focusWithSelection, insertAtCaret]);

  // "Add to chat" sets assistant-ui's composer quote; it becomes a chip where the caret was.
  useEffect(() => {
    if (!quote?.text.trim()) return;
    const insert = () => {
      aui.composer().setQuote(undefined);
      insertAtCaret(() => $insertComposerQuote(quote.text));
    };
    if (editor.isEditable()) return insert();
    // A chat that is still loading cannot be edited yet; the quote waits for it. Lexical drops updates made inside the listener itself.
    return editor.registerEditableListener((editable) => { if (editable) queueMicrotask(insert); });
  }, [aui, editor, quote, insertAtCaret]);

  const insertCommand = useCallback<InsertComposerCommand>((command, options) => insertAtCaret(() => $insertComposerCommand(command), options), [insertAtCaret]);

  useEffect(() => {
    const unregisterKey = editor.registerCommand(KEY_BACKSPACE_COMMAND, (event) => {
      if (editor.isComposing() || event?.isComposing || event?.ctrlKey || event?.altKey || event?.metaKey) return false;
      if (!$deleteComposerToolBackward()) return false;
      event?.preventDefault();
      return true;
    }, COMMAND_PRIORITY_HIGH);
    const unregisterDelete = editor.registerCommand(DELETE_CHARACTER_COMMAND, (backward) =>
      !editor.isComposing() && backward && $deleteComposerToolBackward(), COMMAND_PRIORITY_HIGH);
    const unregisterSelection = editor.registerCommand(SELECTION_CHANGE_COMMAND, () => {
      if (pendingClick.current && $moveSelectionAfterClickedDirective(editor, pendingClick.current)) {
        pendingClick.current = null;
      }
      return false;
    }, COMMAND_PRIORITY_LOW);
    const unregisterClick = editor.registerCommand(CLICK_COMMAND, () => {
      if (pendingClick.current) {
        $moveSelectionAfterClickedDirective(editor, pendingClick.current);
        pendingClick.current = null;
      }
      return false;
    }, COMMAND_PRIORITY_LOW);
    onReady?.(insertTool);
    onCommandReady?.(insertCommand);
    onSelectionReady?.(selectionActions());
    return () => {
      unregisterKey();
      unregisterDelete();
      unregisterSelection();
      unregisterClick();
      onReady?.(null);
      onCommandReady?.(null);
      onSelectionReady?.(null);
    };
  }, [editor, insertTool, insertCommand, selectionActions, onReady, onCommandReady, onSelectionReady]);

  // assistant-ui's composer root focuses the input with a plain DOM focus when
  // its blank area (padding, the space below a short draft, gaps between
  // actions) is clicked; a contenteditable then puts the caret at the start.
  // Handle both blank clicks and non-pointer focus (Tab, programmatic focus,
  // window reactivation) so the last caret, or the end of the draft, is kept.
  useEffect(() => editor.registerRootListener((root) => {
    const composer = root?.closest<HTMLElement>(".aui-composer-root");
    if (!root || !composer) return;
    const ownerDoc = root.ownerDocument;
    let pointerInsideRoot = false;
    const onRootPointerDown = () => { pointerInsideRoot = true; };
    const clearPointerInsideRoot = () => { pointerInsideRoot = false; };
    const onRootMouseDown = (event: MouseEvent) => {
      if (!editor.isEditable() || event.button !== 0 || event.shiftKey || event.defaultPrevented) {
        pendingClick.current = null;
        return;
      }
      pendingClick.current = { x: event.clientX, y: event.clientY };
    };
    const clearPendingClick = () => { pendingClick.current = null; };
    const onRootBlur = () => {
      clearPendingClick();
      pointerInsideRoot = false;
      if (focusingFromBridge.current) return;
      // 失焦前同步捕获仍残留在 root 内的 DOM 选区，防止异步 selectionchange 丢光标。
      editor.getEditorState().read(() => {
        const live = $captureLiveSelection(editor);
        if (live) savedSelection.current = live;
      });
    };
    const onRootFocus = () => {
      if (!editor.isEditable() || focusingFromBridge.current || pointerInsideRoot) return;
      const versionAtFocus = selectionVersion.current;
      const target = editor.getEditorState().read(() => {
        const current = $getSelection();
        return $isRangeSelection(current) ? { selection: current.clone(), offset: $getSelectionEndOffset(current) } : null;
      }) ?? savedSelection.current;
      queueMicrotask(() => {
        // 若 focus 之后用户或代码已主动更新选区，不再用旧选区覆盖；但若只是 Chromium 把选区重置到行首标签左侧，则仍需恢复。
        if (!editor.isEditable() || pointerInsideRoot || ownerDoc.activeElement !== root) return;
        if (selectionVersion.current !== versionAtFocus) {
          const resetBeforeLeadingChip = Boolean(target?.offset) && editor.getEditorState().read(() => {
            const current = $getSelection();
            return $isRangeSelection(current) && $getSelectionEndOffset(current) === 0 && Boolean($leadingDirectiveAtCaret(current));
          });
          if (!resetBeforeLeadingChip) return;
        }
        editor.update(() => $restoreOrSelectEnd(target), { discrete: true });
      });
    };
    const onMouseDown = (event: MouseEvent) => {
      const target = event.target;
      if (!editor.isEditable() || event.button !== 0 || !(target instanceof Element) || root.contains(target)) return;
      const interactive = target.closest(INTERACTIVE);
      if (interactive && composer.contains(interactive)) return;
      // Cancel the default focus, but let popovers observe the outside press.
      event.preventDefault();
      // 点在文本区周围（行的左右、略高或略低）按 textarea 惯例落到最近一行的对应位置；点在下方操作栏空白则保持上次光标。
      const inputBottom = (root.closest(".aui-composer-input") ?? root).getBoundingClientRect().bottom;
      if (event.clientY <= inputBottom && placeCaretNear(root, event.clientX, event.clientY)) return;
      const rootRect = root.getBoundingClientRect();
      if (target.classList.contains("aui-composer-input") && rootRect.width > 0 &&
          event.clientX <= rootRect.left && event.clientY >= rootRect.top && event.clientY <= rootRect.bottom) {
        selectionActions().restoreOffset(0);
        return;
      }
      focusWithSelection(savedSelection.current);
    };
    /** Caret at the text position nearest to a point outside the editor box; false without layout. */
    const placeCaretNear = (element: HTMLElement, x: number, y: number) => {
      const box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0 || typeof ownerDoc.caretRangeFromPoint !== "function") return false;
      const range = ownerDoc.caretRangeFromPoint(Math.min(Math.max(x, box.left + 1), box.right - 1), Math.min(Math.max(y, box.top + 1), box.bottom - 1));
      const node = range?.startContainer;
      const host = node && (node instanceof Element ? node : node.parentElement);
      if (!range || !host || !element.contains(host) || host.closest('[contenteditable="false"]')) return false;
      // 点击标签右侧或下方空白时，若 Chromium caretRangeFromPoint 退回到行首不可编辑标签之前，拒绝把光标落到最左侧。
      if (node instanceof Element) {
        const child = node.childNodes[range.startOffset];
        if (child instanceof HTMLElement && child.matches('[data-lexical-decorator="true"]')) {
          const rect = getDecoratorRect(child);
          if (rect.width > 0 && (y > rect.bottom + 6 || x * 2 > rect.left + rect.right)) {
            focusingFromBridge.current = true;
            try {
              element.focus({ preventScroll: true });
            } finally {
              focusingFromBridge.current = false;
            }
            editor.update(() => {
              const target = $getRoot().getLastDescendant();
              if ($isTextNode(target)) target.select(target.getTextContentSize(), target.getTextContentSize());
              else $getRoot().selectEnd();
            }, { discrete: true });
            return true;
          }
        }
      }
      focusingFromBridge.current = true;
      try {
        element.focus({ preventScroll: true });
      } finally {
        focusingFromBridge.current = false;
      }
      ownerDoc.getSelection()?.collapse(range.startContainer, range.startOffset);
      return true;
    };
    const ownerWin = ownerDoc.defaultView;
    composer.addEventListener("mousedown", onMouseDown);
    root.addEventListener("pointerdown", onRootPointerDown, true);
    root.addEventListener("mousedown", onRootMouseDown);
    root.addEventListener("focus", onRootFocus);
    root.addEventListener("keydown", clearPendingClick);
    root.addEventListener("blur", onRootBlur);
    ownerDoc.addEventListener("pointerup", clearPointerInsideRoot, true);
    ownerDoc.addEventListener("pointercancel", clearPointerInsideRoot, true);
    ownerWin?.addEventListener("blur", clearPointerInsideRoot);
    return () => {
      composer.removeEventListener("mousedown", onMouseDown);
      root.removeEventListener("pointerdown", onRootPointerDown, true);
      root.removeEventListener("mousedown", onRootMouseDown);
      root.removeEventListener("focus", onRootFocus);
      root.removeEventListener("keydown", clearPendingClick);
      root.removeEventListener("blur", onRootBlur);
      ownerDoc.removeEventListener("pointerup", clearPointerInsideRoot, true);
      ownerDoc.removeEventListener("pointercancel", clearPointerInsideRoot, true);
      ownerWin?.removeEventListener("blur", clearPointerInsideRoot);
    };
  }), [editor, focusWithSelection, selectionActions]);
  return null;
}

const INTERACTIVE = "a, button, input, textarea, select, label, summary, [tabindex], [contenteditable]";
