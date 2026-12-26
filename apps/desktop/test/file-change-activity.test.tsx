import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FileChangeActivityRow } from "../src/components/assistant-ui/file-change-activity";
import { failureResult, toolFileActivities } from "../src/components/assistant-ui/file-change-activity-data";

const result = { details: { fileChanges: [{ path: "src/App.tsx", oldContent: "old\n", newContent: "new\n" }] } };

test("execution file evidence becomes one independent row with three independent click targets", () => {
  const activities = toolFileActivities("edit", result, { path: "src/App.tsx" }, "success");
  expect(activities).toHaveLength(1);
  expect(activities[0]?.changeKind).toBe("edited");
  const html = renderToStaticMarkup(<FileChangeActivityRow activity={activities[0]!} onOpenFile={() => {}} />);
  expect(html).toContain('data-slot="file-change-activity"');
  expect(html).toContain('data-slot="tool-target-link"');
  expect(html).toContain('aria-label="Open file: src/App.tsx"');
  expect(html).toContain("Edited");
  expect(html).toContain('data-slot="file-change-counts"');
  expect(html).toContain("+1");
  expect(html).toContain("−1");
  expect(html.match(/<button/g)).toHaveLength(3);
});

test("running edit uses the argument as a preview and completed write needs evidence", () => {
  const running = toolFileActivities("edit", undefined, { path: "src/App.tsx", oldText: "old", newText: "new" }, "running");
  expect(running).toHaveLength(1);
  expect(running[0]?.changeKind).toBeUndefined();
  expect(running[0]?.presentation?.kind).toBe("diff");
  expect(toolFileActivities("write", undefined, { path: "src/App.tsx", content: "new" }, "success")).toEqual([
    { path: "src/App.tsx", presentation: undefined },
  ]);
});

test("failed mutation evidence keeps the failed row without showing an applied diff", () => {
  const activities = toolFileActivities("edit", result, { path: "src/App.tsx" }, "failed");
  const html = renderToStaticMarkup(<FileChangeActivityRow activity={activities[0]!} status="failed" onOpenFile={() => {}} />);
  expect(html).toContain('data-status="failed"');
  expect(html).toContain('data-slot="tool-target-link"');
  expect(html).not.toContain('data-slot="aui-diff-viewer"');
});

test("partially applied batch edit keeps written files' evidence apart from the call's error text", () => {
  const content = [{ type: "text", text: "Partial edit applied (1/2 file(s) written; 1 file(s) failed)" }];
  const partial = { content, isError: true, details: { fileChanges: [{ path: "src/a.ts", oldContent: "a\n", newContent: "b\n" }] } };
  expect(toolFileActivities("mcp_agy-fast_fast_apply_edits", partial, {}, "failed")).toHaveLength(1);
  expect(failureResult(partial)).toEqual({ content });
  expect(failureResult(JSON.stringify(partial))).toEqual({ content });
});

test("successful deletion keeps path actions and diff disclosure without opening the removed file", () => {
  const activity = toolFileActivities("edit", { details: { fileChanges: [{ path: "src/removed.ts", oldContent: "before", newContent: null }] } }, {}, "success")[0]!;
  const deleted = renderToStaticMarkup(<FileChangeActivityRow activity={activity} onOpenFile={() => {}} />);
  expect(deleted).not.toContain('data-slot="tool-target-link"');
  expect(deleted).toContain("data-workspace-path-context-menu-trigger");
  expect(deleted).toContain('data-slot="file-change-name"');
  expect(deleted).toContain('aria-label="Show diff for removed.ts"');
  const failed = renderToStaticMarkup(<FileChangeActivityRow activity={activity} status="failed" onOpenFile={() => {}} />);
  expect(failed).toContain('data-slot="tool-target-link"');
});

test("hover highlight group is scoped strictly to the counts trigger, not the full header row", () => {
  const activities = toolFileActivities("edit", result, { path: "src/App.tsx" }, "success");
  const html = renderToStaticMarkup(<FileChangeActivityRow activity={activities[0]!} onOpenFile={() => {}} />);
  const headerTag = html.match(/<div[^>]*data-slot="file-change-header"[^>]*>/)?.[0] ?? "";
  const countsTag = html.match(/<button[^>]*data-slot="file-change-counts"[^>]*>/)?.[0] ?? "";
  expect(headerTag).not.toContain("group/change-counts");
  expect(countsTag).toContain("group/change-counts");
  expect(html).toContain("group-hover/change-counts:text-emerald-600");
  expect(html).toContain("group-hover/change-counts:text-rose-600");
  expect(html).not.toContain('data-live="true"');
});

test("live edit and write stream colored rolling line counts while coding", () => {
  const liveEdit = toolFileActivities(
    "edit",
    undefined,
    { path: "src/domain-registrar-panel.tsx", oldText: "a\nb\n", newText: "a\nc\nd\ne\n" },
    "generating",
  );
  const editHtml = renderToStaticMarkup(<FileChangeActivityRow activity={liveEdit[0]!} status="generating" onOpenFile={() => {}} />);
  expect(editHtml).not.toContain("aria-expanded");
  expect(editHtml).toContain('data-slot="change-counts"');
  expect(editHtml).toContain('data-live="true"');
  expect(editHtml).toContain('aria-label="+3"');
  expect(editHtml).toContain('aria-label="−1"');
  expect(editHtml).toContain("translateY(-30%)");
  expect(editHtml).toContain("translateY(-10%)");
  expect(editHtml).toContain("text-emerald-600");
  expect(editHtml).toContain("text-rose-600");
  expect(editHtml).not.toContain("group-hover/change-counts:text-emerald-600");

  const liveWrite = toolFileActivities(
    "write",
    undefined,
    { path: "src/NewFile.tsx", content: "line1\nline2\nline3\n" },
    "generating",
  );
  const writeHtml = renderToStaticMarkup(<FileChangeActivityRow activity={liveWrite[0]!} status="generating" operation="write" onOpenFile={() => {}} />);
  expect(writeHtml).not.toContain("aria-expanded");
  expect(writeHtml).toContain('data-live="true"');
  expect(writeHtml).toContain('aria-label="+3"');
  expect(writeHtml).toContain('aria-label="−0"');

  const unchanged = toolFileActivities(
    "edit",
    { details: { fileChanges: [{ path: "src/App.tsx", oldContent: "same\n", newContent: "same\n" }] } },
    { path: "src/App.tsx" },
    "success",
  );
  const unchangedHtml = renderToStaticMarkup(<FileChangeActivityRow activity={unchanged[0]!} onOpenFile={() => {}} />);
  expect(unchangedHtml).not.toContain("aria-expanded");
});
