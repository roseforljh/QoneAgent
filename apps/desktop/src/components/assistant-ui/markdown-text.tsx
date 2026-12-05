import { useLocale } from "../../localization";
import { unstable_memoizeMarkdownComponents as memoizeMarkdownComponents, useIsMarkdownCodeBlock } from "@assistant-ui/react-markdown";
import { memo, useRef, useState, type ComponentProps } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { cn } from "../../lib/utils";
import { MathBlock } from "./elements/math-block";
import { MarkdownText as OfficialMarkdownText, normalizeTableCellProps } from "./elements/markdown-text";
import { MarkdownLink } from "./markdown-link";
import { MarkdownImage, MarkdownParagraph } from "./markdown-local-media";
export { citationSource } from "./markdown-link";
import "katex/dist/katex.min.css";

function useCopyToClipboard() {
  const [isCopied, setIsCopied] = useState(false);
  const copyToClipboard = (value: string) => {
    void navigator.clipboard.writeText(value).then(() => {
      setIsCopied(true);
      setTimeout(() => setIsCopied(false), 2000);
    });
  };
  return { isCopied, copyToClipboard };
}

function MarkdownTable({ className, children, ...props }: ComponentProps<"table">) {
  const { t } = useLocale();
  const ref = useRef<HTMLTableElement>(null);
  const { isCopied, copyToClipboard } = useCopyToClipboard();

  const copy = () => {
    const table = ref.current;
    if (!table) return;
    const rows = [...table.querySelectorAll("tr")].map((row) =>
      [...row.querySelectorAll("th, td")].map((cell) =>
        (cell.textContent ?? "").replace(/\s+/g, " ").trim().replace(/[\\|]/g, "\\$&"),
      ),
    );
    if (rows.length === 0) return;
    const width = Math.max(...rows.map((row) => row.length));
    const pad = (row: string[]) => `| ${Array.from({ length: width }, (_, i) => row[i] ?? "").join(" | ")} |`;
    const [header, ...body] = rows;
    copyToClipboard([pad(header!), `| ${Array.from({ length: width }, () => "---").join(" | ")} |`, ...body.map(pad)].join("\n"));
  };

  return (
    <div className="group/table relative isolate my-3.5 w-fit max-w-full overflow-hidden rounded-lg border border-border/60 dark:border-border/40 bg-card/20 shadow-2xs">
      <button
        type="button"
        onClick={copy}
        aria-label={t("chat.copyTable")}
        className="absolute top-1.5 right-1.5 z-10 grid size-7 place-items-center rounded-md border border-border/50 bg-background/80 text-muted-foreground opacity-0 backdrop-blur-xs transition-opacity duration-150 hover:text-foreground group-hover/table:opacity-100"
      >
        {isCopied ? <CheckIcon className="size-3.5 text-emerald-500" /> : <CopyIcon className="size-3.5" />}
      </button>
      <div className="overflow-x-auto">
        <table ref={ref} className={cn("aui-md-table w-auto border-separate border-spacing-0 tabular-nums [&_tbody_tr:last-child>td]:border-b-0", className)} {...props}>
          {children}
        </table>
      </div>
    </div>
  );
}

export function MathSpan({ className, children, ...props }: ComponentProps<"span">) {
  if (className?.split(/\s+/).includes("katex-display")) return (
    <MathBlock steps={[{ expression: <span className={className} {...props}>{children}</span> }]} visibleSteps={1} className="my-3 max-w-none" />
  );
  return <span className={className} {...props}>{children}</span>;
}

const MarkdownTextImpl = ({ components, ...props }: ComponentProps<typeof OfficialMarkdownText>) => {
  return <OfficialMarkdownText {...props} components={components ? { ...defaultComponents, ...components } : defaultComponents} />;
};

export const MarkdownText = memo(MarkdownTextImpl);

const defaultComponents = memoizeMarkdownComponents({
  h1: ({ className, ...props }) => <h1 className={cn("aui-md-h1 mt-6 mb-2.5 scroll-m-20 text-xl font-bold tracking-tight text-foreground first:mt-0 last:mb-0", className)} {...props} />,
  h2: ({ className, ...props }) => <h2 className={cn("aui-md-h2 mt-5 mb-2 scroll-m-20 text-lg font-semibold tracking-tight text-foreground first:mt-0 last:mb-0", className)} {...props} />,
  h3: ({ className, ...props }) => <h3 className={cn("aui-md-h3 mt-4 mb-1.5 scroll-m-20 text-[15.5px] font-semibold text-foreground first:mt-0 last:mb-0", className)} {...props} />,
  h4: ({ className, ...props }) => <h4 className={cn("aui-md-h4 mt-3.5 mb-1 scroll-m-20 text-[14.5px] font-medium text-foreground first:mt-0 last:mb-0", className)} {...props} />,
  h5: ({ className, ...props }) => <h5 className={cn("aui-md-h5 mt-3 mb-1 text-sm font-semibold first:mt-0 last:mb-0", className)} {...props} />,
  h6: ({ className, ...props }) => <h6 className={cn("aui-md-h6 mt-3 mb-1 text-sm font-medium first:mt-0 last:mb-0", className)} {...props} />,
  p: ({ className, ...props }) => <MarkdownParagraph className={cn("aui-md-p my-2.5 leading-relaxed text-foreground/90 first:mt-0 last:mb-0", className)} {...props} />,
  a: MarkdownLink,
  img: MarkdownImage,
  blockquote: ({ className, ...props }) => <blockquote className={cn("aui-md-blockquote border-s-2 border-primary/50 bg-foreground/[0.02] dark:bg-foreground/[0.04] text-muted-foreground my-3 rounded-r-md py-1.5 ps-3.5 italic", className)} {...props} />,
  ul: ({ className, ...props }) => <ul className={cn("aui-md-ul marker:text-muted-foreground/60 my-2.5 ms-5 list-disc space-y-1 leading-relaxed text-foreground/90 [&>li]:mt-0.5", className)} {...props} />,
  ol: ({ className, ...props }) => <ol className={cn("aui-md-ol marker:text-muted-foreground/60 my-2.5 ms-5 list-decimal space-y-1 leading-relaxed text-foreground/90 [&>li]:mt-0.5", className)} {...props} />,
  hr: ({ className, ...props }) => <hr className={cn("aui-md-hr border-border/40 my-4", className)} {...props} />,
  table: ({ className, ...props }) => <MarkdownTable className={className} {...props} />,
  th: ({ className, ...props }) => {
    const { alignClass, style, rest } = normalizeTableCellProps(props);
    return <th className={cn("aui-md-th bg-muted/40 border-b border-border/50 px-4 py-2 align-top text-start font-semibold text-foreground/85", alignClass, className)} style={style} {...rest} />;
  },
  td: ({ className, ...props }) => {
    const { alignClass, style, rest } = normalizeTableCellProps(props);
    return <td className={cn("aui-md-td border-b border-border/30 px-4 py-2 align-top text-start text-foreground/80", alignClass, className)} style={style} {...rest} />;
  },
  tr: ({ className, ...props }) => <tr className={cn("aui-md-tr m-0 p-0 transition-colors hover:bg-foreground/[0.02]", className)} {...props} />,
  li: ({ className, ...props }) => <li className={cn("aui-md-li leading-relaxed", className)} {...props} />,
  strong: ({ className, ...props }) => <strong className={cn("aui-md-strong font-semibold text-foreground", className)} {...props} />,
  span: MathSpan,
  sup: ({ className, ...props }) => <sup className={cn("aui-md-sup [&>a]:text-xs [&>a]:no-underline", className)} {...props} />,
  pre: ({ className, ...props }) => <pre className={cn("aui-md-pre border-border/50 bg-muted/30 overflow-x-auto rounded-b-xl border border-t-0 p-3.5 text-sm leading-relaxed", className)} {...props} />,
  code: function Code({ className, ...props }) {
    const isCodeBlock = useIsMarkdownCodeBlock();
    return <code className={cn(!isCodeBlock && "aui-md-inline-code bg-foreground/[0.05] dark:bg-foreground/[0.08] text-foreground/90 rounded px-1.5 py-0.5 font-mono text-[12.5px] border border-border/30", className)} {...props} />;
  },
});
