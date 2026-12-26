import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import type { ChatMessage, ToolCall } from "../src/store";
import { lineDiffStats } from "../src/lib/line-diff-stats";
import { toolDiffStats } from "../src/components/assistant-ui/tool-presentation";
import { useFileDiffCounts, useRunFileChanges } from "../src/components/assistant-ui/use-file-diff-counts";

const messages: ChatMessage[] = [];
function Summary({ runId, calls }: { runId: string; calls: ToolCall[] }) {
  const value = useRunFileChanges(runId, calls, messages);
  return <span>{value && `${value.nodes.length}: +${value.totalAdditions} -${value.totalDeletions}`}</span>;
}
function Row({ text, live = true }: { text: string; live?: boolean }) {
  const stat = useFileDiffCounts({ kind: "diff", oldFile: { content: "preview-base" }, newFile: { content: text } }, live);
  return <span>{stat?.added}</span>;
}

test("worker coalesces edits, keeps the last complete summary and handles cache eviction, run changes and failure", async () => {
  const dom = new JSDOM("<!doctype html><body></body>");
  const saved = new Map<string, PropertyDescriptor | undefined>();
  const work: Array<() => void> = [];
  let fail = false;
  class FakeWorker {
    onmessage!: (event: { data: ReturnType<typeof lineDiffStats> }) => void;
    onerror!: () => void;
    terminate() {}
    postMessage([before, after]: [string, string]) {
      work.push(() => fail ? this.onerror() : this.onmessage({ data: lineDiffStats(before, after) }));
    }
  }
  for (const [key, value] of Object.entries({ Worker: FakeWorker, window: dom.window, document: dom.window.document, IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const { createRoot } = await import("react-dom/client");
  const host = document.createElement("div");
  const root = createRoot(host);
  const complete = () => act(async () => { work.shift()!(); });
  try {
    for (const text of ["one", "one\ntwo", "one\ntwo\nthree"]) await act(async () => root.render(<Row text={text} />));
    expect(work).toHaveLength(1);
    await complete();
    expect(host.textContent).toBe("1");
    await complete();
    expect(host.textContent).toBe("3");
    await act(async () => root.render(<Row text="saved" live={false} />));
    expect(host.textContent).toBe("");
    await complete();
    expect(host.textContent).toBe("1");

    const calls = Array.from({ length: 130 }, (_, i): ToolCall => ({
      toolCallId: `c${i}`, runId: "first", toolName: "edit", status: "success",
      result: { details: { fileChanges: [{ path: `${i}.ts`, oldContent: `old-${i}`, newContent: `new-${i}` }] } },
    }));
    toolDiffStats({ kind: "diff", oldFile: { content: "old-0" }, newFile: { content: "new-0" } });
    await act(async () => root.render(<Summary runId="first" calls={calls.slice(0, 1)} />));
    expect(host.textContent).toBe("1: +1 -1");
    await act(async () => root.render(<Summary runId="first" calls={calls} />));
    expect(host.textContent).toBe("1: +1 -1");
    await act(async () => { for (let i = 1; i < calls.length; i++) work.shift()!(); });
    expect(work).toHaveLength(0);
    expect(host.textContent).toBe("130: +130 -130");
    const next = [{ ...calls[0]!, runId: "second" }];
    await act(async () => root.render(<Summary runId="second" calls={next} />));
    expect(host.textContent).toBe("");
    fail = true;
    await act(async () => {
      work.shift()!();
      // Wait for diff's asynchronous fallback rather than assuming a timer duration.
      const { diffLines } = await import("diff");
      await new Promise<void>(resolve => diffLines("old-0", "new-0", () => resolve()));
    });
    expect(host.textContent).toBe("1: +1 -1");
  } finally {
    await act(async () => root.unmount());
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
    dom.window.close();
  }
});
