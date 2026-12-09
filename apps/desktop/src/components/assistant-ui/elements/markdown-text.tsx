"use client";

import {
  type CodeHeaderProps,
  MarkdownTextPrimitive,
  type MarkdownTextPrimitiveProps,
  unstable_memoizeMarkdownComponents as memoizeMarkdownComponents,
  useIsMarkdownCodeBlock,
} from "@assistant-ui/react-markdown";
import { BARE_URL_PATTERN, remarkQoneGfm } from "../../../lib/markdown-gfm";
import remarkMath from "remark-math";
import rehypeKatex from "rehype-katex";
import { normalizeMathDelimiters, escapeCurrencyDollars } from "@assistant-ui/react-markdown";
import { type ComponentProps, type FC, forwardRef, memo, type ReactNode, useMemo, useRef, useState } from "react";
import { TextMessagePartProvider, useMessagePartText, type TextMessagePartProps } from "@assistant-ui/react";
import { splitMarkdownBlocks, type MarkdownBlockState } from "../../../lib/markdown-blocks";
import { useSmoothText } from "../../../lib/use-smooth-text";
import { CheckIcon, CopyIcon, EyeIcon } from "lucide-react";

import { TooltipIconButton } from "../tooltip-icon-button";
import { useCopyToClipboard } from "../../../hooks/use-copy-to-clipboard";
import { cn } from "../../../lib/utils";
import { normalizeMultilineDisplayMath } from "../../../lib/normalize-display-math";
import { ShikiCode, PrismCode, MermaidCode, GenerativeUICode } from "../code-renderers";
import { canPreviewCode, createCodePreviewHtml } from "../../../lib/code-preview";
import { openCodePreviewInDock } from "../../../lib/browser-dock";
import { useStore } from "../../../store";
import { useLocale } from "../../../localization";
import { markdownUrlTransform, remarkMarkdownFileReferences } from "../../../lib/markdown-file-reference";
import { MarkdownLink } from "../markdown-link";

/** 规范化 GFM 表格单元格对齐：全宽表格首列保持起始对齐，避免 |---:| 造成左侧大片留白。 */
export function normalizeTableCellProps<T extends ComponentProps<"th"> | ComponentProps<"td">>(props: T) {
  const { align, style, ...rest } = props;
  const resolvedAlign = align ?? style?.textAlign;
  const alignClass = resolvedAlign === "center"
    ? "text-center"
    : resolvedAlign === "right" || resolvedAlign === "end"
      ? "not-first:text-right"
      : undefined;
  let nextStyle = style;
  if (style && "textAlign" in style) {
    const { textAlign: _textAlign, ...otherStyles } = style;
    nextStyle = Object.keys(otherStyles).length > 0 ? otherStyles : undefined;
  }
  return { alignClass, style: nextStyle, rest };
}

type MarkdownNode = { type?: string; value?: string; children?: MarkdownNode[] };

// Some model responses contain a bare URL instead of Markdown link syntax.
// Turn those URLs into links so they use Qone's browser Dock as well.
function remarkQoneAutolink() {
  return (tree: MarkdownNode) => {
    const visit = (node: MarkdownNode) => {
      if (node.type === "code" || node.type === "inlineCode" || node.type === "link") return;
      if (!node.children) return;
      const children: MarkdownNode[] = [];
      for (const child of node.children) {
        if (child.type === "text" && child.value) {
          let cursor = 0;
          for (const match of child.value.matchAll(BARE_URL_PATTERN)) {
            const start = match.index ?? 0;
            const raw = match[0];
            const url = raw.replace(/[.,!?;:，。！？；：）》】]+$/u, "");
            if (start > cursor) children.push({ type: "text", value: child.value.slice(cursor, start) });
            if (url) {
              children.push({ type: "link", url, children: [{ type: "text", value: url }] } as MarkdownNode);
              const punctuation = raw.slice(url.length);
              if (punctuation) children.push({ type: "text", value: punctuation });
            } else {
              children.push({ type: "text", value: raw });
            }
            cursor = start + raw.length;
          }
          if (cursor < child.value.length) children.push({ type: "text", value: child.value.slice(cursor) });
        } else {
          visit(child);
          children.push(child);
        }
      }
      node.children = children;
    };
    visit(tree);
  };
}

type MarkdownTextProps = Partial<TextMessagePartProps> & Pick<MarkdownTextPrimitiveProps, "urlTransform" | "remarkPlugins"> & {
  components?: Parameters<typeof memoizeMarkdownComponents>[0];
  /** Static documents whose plugins need the whole tree (heading slugs) render as one block. */
  wholeDocument?: boolean;
};

const useShallowStable = <T extends Record<string, unknown> | undefined>(
  value: T,
): T => {
  const ref = useRef(value);
  if (value !== ref.current) {
    const prev = ref.current;
    const stable =
      value !== undefined &&
      prev !== undefined &&
      Object.keys(prev).length === Object.keys(value).length &&
      Object.keys(value).every((key) => prev[key] === value[key]);
    if (!stable) ref.current = value;
  }
  return ref.current;
};

const BlockContainer = forwardRef<HTMLDivElement, { children?: ReactNode }>(({ children }, _ref) => <>{children}</>);
BlockContainer.displayName = "MarkdownBlockContainer";
const rehypePlugins = [rehypeKatex];
const componentsByLanguage = {
  mermaid: { SyntaxHighlighter: MermaidCode },
  "generative-ui": { SyntaxHighlighter: GenerativeUICode },
  js: { SyntaxHighlighter: PrismCode },
  jsx: { SyntaxHighlighter: PrismCode },
  ts: { SyntaxHighlighter: PrismCode },
  tsx: { SyntaxHighlighter: PrismCode },
  python: { SyntaxHighlighter: PrismCode },
};
const preprocessMarkdown = (text: string) => {
  if (!text.includes("$") && !text.includes("\\") && !text.includes("[/math]")) return text;
  const step1 = text.includes("\\") || text.includes("[/math]") ? normalizeMathDelimiters(text) : text;
  const step2 = step1.includes("$$") ? normalizeMultilineDisplayMath(step1) : step1;
  return step2.includes("$") ? escapeCurrencyDollars(step2) : step2;
};

type MarkdownBlockProps = Pick<MarkdownTextPrimitiveProps, "urlTransform" | "remarkPlugins" | "components"> & { text: string };

// One block renders through the stock primitive; frozen blocks bail out here.
const MarkdownBlock = memo(({ text, ...props }: MarkdownBlockProps) => (
  <TextMessagePartProvider text={text}>
    <MarkdownTextPrimitive {...props} smooth={false} containerComponent={BlockContainer} rehypePlugins={rehypePlugins} componentsByLanguage={componentsByLanguage} />
  </TextMessagePartProvider>
));
MarkdownBlock.displayName = "MarkdownBlock";

const MarkdownTextImpl: FC<MarkdownTextProps> = ({ components, urlTransform = markdownUrlTransform, remarkPlugins, wholeDocument = false }) => {
  const stableComponents = useShallowStable(components);
  const stableRemarkPlugins = useShallowStable(remarkPlugins as Record<string, unknown> | undefined) as MarkdownTextProps["remarkPlugins"];
  const markdownComponents = useMemo(() => {
    if (!stableComponents) return defaultComponents;
    return {
      ...defaultComponents,
      ...memoizeMarkdownComponents(stableComponents),
    };
  }, [stableComponents]);
  const plugins = useMemo(() => [remarkQoneGfm, remarkMath, remarkQoneAutolink, remarkMarkdownFileReferences, ...(stableRemarkPlugins ?? [])], [stableRemarkPlugins]);

  // Reveal newly streamed text per frame, then re-parse only the block still growing.
  const part = useMessagePartText();
  const status = part.status.type;
  const text = useSmoothText(part.text, status === "running");
  const splitState = useRef<MarkdownBlockState | undefined>(undefined);
  const processedBlockCache = useRef<Map<string, string>>(new Map());
  const blocks = useMemo(() => {
    if (wholeDocument) return [preprocessMarkdown(text)];
    // 若文本含跨块 LaTeX 括号定界符，保持整篇预处理后再切分；否则先切分再按块缓存预处理，避免流式每帧 O(全文) 扫描。
    if (text.includes("\\[") || text.includes("[/math]")) {
      const source = preprocessMarkdown(text);
      const result = splitMarkdownBlocks(source, splitState.current);
      splitState.current = result.state;
      return result.blocks;
    }
    const result = splitMarkdownBlocks(text, splitState.current);
    splitState.current = result.state;
    const cache = processedBlockCache.current;
    if (cache.size > result.blocks.length + 64) cache.clear();
    return result.blocks.map((block, index) => {
      // 仅缓存已冻结块；尾块仍在流式增长，直接轻量预处理。
      if (index < result.blocks.length - 1) {
        let cached = cache.get(block);
        if (cached === undefined) {
          cached = preprocessMarkdown(block);
          cache.set(block, cached);
        }
        return cached;
      }
      return preprocessMarkdown(block);
    });
  }, [text, wholeDocument]);

  return (
    <div className="aui-md" data-status={status}>
      {blocks.map((block, index) => (
        <MarkdownBlock key={index} text={block} urlTransform={urlTransform} remarkPlugins={plugins} components={markdownComponents} />
      ))}
    </div>
  );
};

export const MarkdownText = memo(MarkdownTextImpl);

const CodeHeader: FC<CodeHeaderProps> = ({ language, code }) => {
  const { t } = useLocale();
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const previewSourceId = useRef<string | undefined>(undefined);
  const sourceId = previewSourceId.current ?? (previewSourceId.current = crypto.randomUUID());
  const previewable = canPreviewCode(language, code);
  const [previewing, setPreviewing] = useState(false);
  const [previewError, setPreviewError] = useState<string>();
  const onPreview = async () => {
    if (previewing) return;
    setPreviewing(true);
    setPreviewError(undefined);
    try {
      const html = await createCodePreviewHtml(language, code);
      if (html) openCodePreviewInDock(html, sourceId, useStore.getState().currentSessionId);
    } catch (error) {
      setPreviewError(String(error));
    } finally {
      setPreviewing(false);
    }
  };
  const onCopy = () => {
    if (!code || isCopied) return;
    copyToClipboard(code);
  };

  return (
    <div className="aui-code-header-root border-border/50 bg-muted/50 mt-3 flex items-center justify-between rounded-t-xl border border-b-0 px-3.5 py-1.5 text-xs">
      <span className="aui-code-header-language text-muted-foreground font-medium lowercase">
        {language}
      </span>
      <div className="flex items-center gap-0.5">
        {previewError && <span role="alert" title={previewError} className="max-w-40 truncate text-destructive">{t("chat.previewCodeFailed")}: {previewError}</span>}
        {previewable && (
          <TooltipIconButton tooltip={t("chat.previewCode")} onClick={() => void onPreview()} disabled={previewing}>
            <EyeIcon className={previewing ? "animate-pulse" : undefined} />
          </TooltipIconButton>
        )}
        <TooltipIconButton tooltip={t("chat.copyMessage")} onClick={onCopy}>
          {!isCopied && (
            <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
          )}
          {isCopied && (
            <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
          )}
        </TooltipIconButton>
      </div>
    </div>
  );
};

const defaultComponents = memoizeMarkdownComponents({
  SyntaxHighlighter: ShikiCode,
  h1: ({ className, ...props }) => (
    <h1
      className={cn(
        "aui-md-h1 mt-5 mb-2 scroll-m-20 text-xl font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h2: ({ className, ...props }) => (
    <h2
      className={cn(
        "aui-md-h2 mt-5 mb-2 scroll-m-20 text-lg font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h3: ({ className, ...props }) => (
    <h3
      className={cn(
        "aui-md-h3 mt-4 mb-1.5 scroll-m-20 text-base font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h4: ({ className, ...props }) => (
    <h4
      className={cn(
        "aui-md-h4 mt-3.5 mb-1 scroll-m-20 text-base font-medium first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h5: ({ className, ...props }) => (
    <h5
      className={cn(
        "aui-md-h5 mt-3 mb-1 text-sm font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h6: ({ className, ...props }) => (
    <h6
      className={cn(
        "aui-md-h6 mt-3 mb-1 text-sm font-medium first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  p: ({ className, ...props }) => (
    <p
      className={cn(
        "aui-md-p my-3 leading-relaxed first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  a: MarkdownLink,
  blockquote: ({ className, ...props }) => (
    <blockquote
      className={cn(
        "aui-md-blockquote border-muted-foreground/30 text-muted-foreground my-3 border-s-2 ps-4",
        className,
      )}
      {...props}
    />
  ),
  ul: ({ className, ...props }) => (
    <ul
      className={cn(
        "aui-md-ul marker:text-muted-foreground my-3 ms-5 list-disc [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  ol: ({ className, ...props }) => (
    <ol
      className={cn(
        "aui-md-ol marker:text-muted-foreground my-3 ms-5 list-decimal [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  hr: ({ className, ...props }) => (
    <hr
      className={cn("aui-md-hr border-muted-foreground/20 my-3", className)}
      {...props}
    />
  ),
  table: ({ className, ...props }) => (
    <div className="aui-md-table-wrapper my-3 w-fit max-w-full overflow-x-auto">
      <table
        className={cn(
          "aui-md-table w-auto border-separate border-spacing-0 tabular-nums",
          className,
        )}
        {...props}
      />
    </div>
  ),
  th: ({ className, ...props }) => {
    const { alignClass, style, rest } = normalizeTableCellProps(props);
    return (
      <th
        className={cn(
          "aui-md-th bg-muted px-3 py-1.5 align-top text-start font-medium first:rounded-ss-lg last:rounded-se-lg",
          alignClass,
          className,
        )}
        style={style}
        {...rest}
      />
    );
  },
  td: ({ className, ...props }) => {
    const { alignClass, style, rest } = normalizeTableCellProps(props);
    return (
      <td
        className={cn(
          "aui-md-td border-muted-foreground/20 border-s border-b px-3 py-1.5 align-top text-start last:border-e",
          alignClass,
          className,
        )}
        style={style}
        {...rest}
      />
    );
  },
  tr: ({ className, ...props }) => (
    <tr
      className={cn(
        "aui-md-tr m-0 border-b p-0 first:border-t [&:last-child>td:first-child]:rounded-es-lg [&:last-child>td:last-child]:rounded-ee-lg",
        className,
      )}
      {...props}
    />
  ),
  li: ({ className, ...props }) => (
    <li className={cn("aui-md-li leading-relaxed", className)} {...props} />
  ),
  strong: ({ className, ...props }) => (
    <strong
      className={cn("aui-md-strong font-semibold", className)}
      {...props}
    />
  ),
  sup: ({ className, ...props }) => (
    <sup
      className={cn("aui-md-sup [&>a]:text-xs [&>a]:no-underline", className)}
      {...props}
    />
  ),
  pre: ({ className, ...props }) => (
    <pre
      className={cn(
        "aui-md-pre border-border/50 bg-muted/30 overflow-x-auto rounded-t-none rounded-b-xl border border-t-0 p-3.5 text-sm leading-relaxed",
        className,
      )}
      {...props}
    />
  ),
  code: function Code({ className, ...props }) {
    const isCodeBlock = useIsMarkdownCodeBlock();
    return (
      <code
        className={cn(
          !isCodeBlock &&
            "aui-md-inline-code bg-muted rounded-md px-1.5 py-0.5 font-mono text-[0.85em]",
          className,
        )}
        {...props}
      />
    );
  },
  CodeHeader,
});
