import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { TextMessagePartProvider } from "@assistant-ui/react";
import { MarkdownDocument } from "../src/components/assistant-ui/markdown-document";
import { MarkdownText } from "../src/components/assistant-ui/markdown-text";
import { normalizeTableCellProps } from "../src/components/assistant-ui/elements/markdown-text";
import { FileReferenceContext } from "../src/lib/file-reference-context";
import { markdownUrlTransform } from "../src/lib/markdown-file-reference";

test("the reader renders full Markdown with GFM, math and stable document anchors", () => {
  const markup = renderToStaticMarkup(<FileReferenceContext.Provider value={{ directory: "C:\\Repo\\docs", root: "C:\\Repo", sessionId: "session", workspaceId: "workspace" }}>
    <MarkdownDocument text={"# 文档标题\n\n[目录](#文档标题)\n\n## Repeat\n\n## Repeat\n\n| Name | Value |\n| --- | --- |\n| Demo | 12 |\n\n- [x] Finished\n\n~~Removed~~\n\n$E=mc^2$\n\n[下一篇](next.md)\n"} />
  </FileReferenceContext.Provider>);
  expect(markup).toContain('id="文档标题"');
  expect(markup).toContain('id="repeat"');
  expect(markup).toContain('id="repeat-1"');
  expect(markup).toContain('<table');
  expect(markup).toContain('type="checkbox"');
  expect(markup).toContain('<del');
  expect(markup).toContain('katex');
  expect(markup).toContain(`href="#${encodeURIComponent("文档标题")}"`);
  expect(markup).toContain('data-file-reference="next.md"');
  expect(markup).toContain('tabindex="0"');
});

test("document resources retain local paths without allowing executable protocols", () => {
  expect(markdownUrlTransform("images/plot.png", "src", { type: "element", tagName: "img", properties: {}, children: [] })).toBe("images/plot.png");
  expect(markdownUrlTransform("file:///C:/Docs/plot.png", "src", { type: "element", tagName: "img", properties: {}, children: [] })).toBe("file:///C:/Docs/plot.png");
  expect(markdownUrlTransform("javascript:alert(1)", "href", { type: "element", tagName: "a", properties: {}, children: [] })).toBe("");
});

test("right-aligned GFM tables keep the first column start-aligned while preserving other alignments", () => {
  const tableMd = "| 每条线路的备用数 | 居中列 | 线路数 |\n|---:|:---:|---:|\n| 1 个 | A | 19 条 |\n";
  const chatMarkup = renderToStaticMarkup(<TextMessagePartProvider text={tableMd}><MarkdownText /></TextMessagePartProvider>);
  const docMarkup = renderToStaticMarkup(<MarkdownDocument text={tableMd} />);

  for (const markup of [chatMarkup, docMarkup]) {
    expect(markup).not.toContain("text-align:right");
    expect(markup).not.toContain("text-align:center");
    expect(markup).toContain("w-fit max-w-full");
    expect(markup).toContain("aui-md-table w-auto");
    expect(markup).toContain("not-first:text-right");
    expect(markup).toContain("text-center");
    expect(markup).toContain("tabular-nums");
    expect(markup).toContain("align-top");
  }

  const normalized = normalizeTableCellProps({ style: { textAlign: "right", color: "red" }, align: undefined });
  expect(normalized.alignClass).toBe("not-first:text-right");
  expect(normalized.style).toEqual({ color: "red" });
});
