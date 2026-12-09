import { expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { AssistantRuntimeProvider, useExternalStoreRuntime, type ThreadMessageLike } from "@assistant-ui/react";
import { Thread } from "../src/components/assistant-ui/Thread";
import { useStore } from "../src/store";
import { RunFileChangesCard } from "../src/components/assistant-ui/elements/run-file-tree";
import { RunFileChangesAttachment } from "../src/components/assistant-ui/run-file-changes-attachment";
import { DeliveredFiles } from "../src/components/assistant-ui/delivered-files";
import { RunChangesPanel } from "../src/components/assistant-ui/run-changes-panel";
import type { RunFileChanges } from "../src/components/assistant-ui/run-file-changes";

const changes: RunFileChanges = { nodes: [{ path: "src/A.ts", name: "A.ts", depth: 0, kind: "file", changeKind: "edited", additions: 18, deletions: 4, presentations: [] }], totalAdditions: 18, totalDeletions: 4 };

test("completed summary is a resource card, not repeated activity disclosures", () => {
  const markup = renderToStaticMarkup(<RunFileChangesCard changes={changes} onReview={() => {}} />);
  expect(markup).toContain('data-slot="run-file-changes"');
  expect(markup).not.toContain("max-w-2xl");
  expect(markup).toContain("Edited A.ts");
  expect(markup).toContain("View changes");
  expect(markup).toContain("+18");
  expect(markup).toContain("−4");
  expect(markup).not.toContain("aria-expanded");
  expect(markup).not.toContain("tool-target-link");
  expect(markup.match(/<button/g)).toHaveLength(2);
});

test("multiple files have review rows and clickable line counts", () => {
  const multiple = { ...changes, nodes: [...changes.nodes, { ...changes.nodes[0]!, path: "src/B.ts", name: "B.ts" }] };
  const markup = renderToStaticMarkup(<RunFileChangesCard changes={multiple} onReview={() => {}} />);
  expect(markup).toContain("Edited 2 files");
  expect(markup).toContain('aria-label="View changes: src/A.ts"');
  expect(markup).toContain('aria-label="View changes: src/B.ts"');
  expect(markup.match(/data-slot="run-file-change"/g)).toHaveLength(2);
  expect(markup).not.toContain("Show diff");
});

test("nine files default to three rows with six more, while totals cover the entire run", () => {
  const multiple: RunFileChanges = { nodes: Array.from({ length: 9 }, (_, index) => ({ ...changes.nodes[0]!, path: `src/File${index}.ts`, name: `File${index}.ts` })), totalAdditions: 162, totalDeletions: 36 };
  const markup = renderToStaticMarkup(<RunFileChangesCard changes={multiple} onReview={() => {}} />);
  expect(markup).toContain("Edited 9 files");
  expect(markup).toContain("Show 6 more files");
  expect(markup).toContain('aria-expanded="false"');
  expect(markup).toContain('aria-controls=');
  expect(markup.match(/data-slot="run-file-change"/g)).toHaveLength(3);
  expect(markup).not.toContain("src/File3.ts");
  expect(markup).toContain("+162");
  expect(markup).toContain("−36");
  expect(markup).not.toContain("overflow-y-auto");
});

test("three files need no expansion and four files report one remaining file", () => {
  const nodes = Array.from({ length: 4 }, (_, index) => ({ ...changes.nodes[0]!, path: `src/File${index}.ts`, name: `File${index}.ts` }));
  const three = renderToStaticMarkup(<RunFileChangesCard changes={{ ...changes, nodes: nodes.slice(0, 3) }} />);
  expect(three.match(/data-slot="run-file-change"/g)).toHaveLength(3);
  expect(three).not.toContain('data-slot="run-file-changes-toggle"');
  const four = renderToStaticMarkup(<RunFileChangesCard changes={{ ...changes, nodes }} />);
  expect(four).toContain("Show 1 more file");
});

test("display paths separate dimmed directories from filenames across path formats", () => {
  for (const path of ["src/deep/folder/A.ts", "C:\\Repo\\deep\\A.ts", "A.ts"]) {
    const multiple = { ...changes, nodes: [...changes.nodes, { ...changes.nodes[0]!, path: "src/B.ts", name: "B.ts" }] };
    const markup = renderToStaticMarkup(<RunFileChangesCard changes={multiple} displayPath={(file) => file.name === "A.ts" ? path : file.path} onReview={() => {}} />);
    expect(markup).toContain('data-slot="file-change-filename" class="max-w-full shrink-0 truncate text-foreground">A.ts</span>');
    expect(markup).toContain('aria-label="View changes: src/A.ts"');
    if (path !== "A.ts") expect(markup).toContain(`truncate text-foreground/50">${path.replaceAll("\\", "/").slice(0, -4)}</span>`);
  }
});

test("no files produces no attachment", () => {
  expect(renderToStaticMarkup(<RunFileChangesCard changes={{ nodes: [], totalAdditions: 0, totalDeletions: 0 }} />)).toBe("");
});

test("saved empty file creation has an explicit panel message", () => {
  const empty: RunFileChanges = { nodes: [{ ...changes.nodes[0]!, changeKind: "created", additions: 0, deletions: 0, presentations: [{ kind: "diff", name: "src/A.ts", oldFile: { content: "" }, newFile: { content: "" } }] }], totalAdditions: 0, totalDeletions: 0 };
  const markup = renderToStaticMarkup(<RunChangesPanel target={{ sessionId: "session", runId: "run", changes: empty, path: "src/A.ts" }} />);
  expect(markup).toContain("Created an empty file");
});

test("opening the summary keeps every file collapsed without mounting a diff", () => {
  const multiple = { ...changes, nodes: [...changes.nodes, { ...changes.nodes[0]!, path: "src/B.ts", name: "B.ts" }] };
  const markup = renderToStaticMarkup(<RunChangesPanel target={{ sessionId: "session", runId: "run", changes: multiple }} />);
  expect(markup.match(/aria-expanded="false"/g)).toHaveLength(2);
  expect(markup).not.toContain("No saved diff content");
});

test("review expands only the requested file in place, others stay collapsed rows", () => {
  const multiple = { ...changes, nodes: [...changes.nodes, { ...changes.nodes[0]!, path: "src/B.ts", name: "B.ts" }] };
  const markup = renderToStaticMarkup(<RunChangesPanel target={{ sessionId: "session", runId: "run", changes: multiple, path: "src/B.ts" }} />);
  expect(markup.match(/aria-expanded="true"/g)).toHaveLength(1);
  expect(markup.match(/aria-expanded="false"/g)).toHaveLength(1);
  expect(markup.match(/No saved diff content/g)).toHaveLength(1);
});

test("attachment only renders on the completed run's last assistant message, never in streaming or another run", () => {
  // Zustand's server rendering reads getInitialState, not the live snapshot.
  const serverState = useStore.getInitialState();
  const original = { ...serverState };
  try {
    Object.assign(serverState, {
      messages: [{ id: "activity", runId: "r1", role: "assistant", content: "Editing" }, { id: "final", runId: "r1", role: "assistant", content: "Done" }],
      runs: [{ id: "r1", sessionId: "session", status: "completed" }],
      activeRunId: undefined,
      toolCalls: [{ toolCallId: "one", runId: "r1", toolName: "custom", status: "success", result: { details: { fileChanges: [{ path: "src/A.ts", oldContent: "old\n", newContent: "new\n" }] } } }],
    });
    expect(renderToStaticMarkup(<RunFileChangesAttachment messageId="final" runId="r1" />)).toContain('data-slot="run-file-changes"');
    expect(renderToStaticMarkup(<RunFileChangesAttachment messageId="activity" runId="r1" />)).toBe("");
    expect(renderToStaticMarkup(<RunFileChangesAttachment messageId="streaming" runId="r1" />)).toBe("");
    expect(renderToStaticMarkup(<RunFileChangesAttachment messageId="final" runId="r2" />)).toBe("");
    serverState.activeRunId = "r1";
    expect(renderToStaticMarkup(<RunFileChangesAttachment messageId="final" runId="r1" />)).toBe("");
  } finally { Object.assign(serverState, original); }
});

function DeliveryThread({ messages, running }: { messages: ThreadMessageLike[]; running: boolean }) {
  const runtime = useExternalStoreRuntime({ messages, isRunning: running, adapters: { threadList: { threadId: "s" } }, convertMessage: (message) => message, onNew: async () => {} });
  return <AssistantRuntimeProvider runtime={runtime}><Thread /></AssistantRuntimeProvider>;
}

test("delivered files stay hidden while answering and appear once below the final reply", () => {
  const serverState = useStore.getInitialState();
  const original = { ...serverState };
  const activity = { id: "activity", role: "assistant" as const, content: "Preparing the file" };
  const final = { id: "final", role: "assistant" as const, content: "Here is the finished file" };
  const slot = 'data-slot="delivered-files"';
  try {
    Object.assign(serverState, {
      currentSessionId: "s", sessionsLoaded: true, workspacesLoaded: true, messagesLoadingSessionId: undefined,
      activeRunId: "r1", running: true, messages: [{ ...activity, runId: "r1" }],
      artifacts: [{ id: "a1", sessionId: "s", runId: "r1", type: "file", name: "report.txt", path: "C:\\report.txt", createdAt: 1 }],
    });
    for (const content of ["", final.content]) {
      const pending = renderToStaticMarkup(<DeliveryThread running messages={[activity, { ...final, id: "streaming", content }]} />);
      expect(pending).toContain('data-message-id="streaming"');
      expect(pending).not.toContain(slot);
    }

    Object.assign(serverState, { activeRunId: undefined, running: false, messages: [{ ...activity, runId: "r1" }, { ...final, runId: "r1" }] });
    const completed = renderToStaticMarkup(<DeliveryThread running={false} messages={[activity, final]} />);
    expect(completed).toContain(final.content);
    expect(completed.match(/data-slot="delivered-files"/g)).toHaveLength(1);
    expect(completed.indexOf(slot)).toBeGreaterThan(completed.lastIndexOf(final.content));

    Object.assign(serverState, { activeRunId: "r2", running: true });
    const next = renderToStaticMarkup(<DeliveryThread running messages={[activity, final, { id: "streaming", role: "assistant", content: "Next answer" }]} />);
    expect(next.match(/data-slot="delivered-files"/g)).toHaveLength(1);
    expect(next).toContain("report.txt");
  } finally { Object.assign(serverState, original); }
});

test("delivered plain files share one mergeable card list while leading media stays separate", () => {
  const serverState = useStore.getInitialState();
  const original = { ...serverState };
  try {
    Object.assign(serverState, {
      artifacts: [
        { id: "a1", sessionId: "s", runId: "r1", type: "file", name: "first.csv", path: "C:\\first.csv", size: 1024, createdAt: 1 },
        { id: "a2", sessionId: "s", runId: "r1", type: "file", name: "second.csv", path: "C:\\second.csv", size: 2048, createdAt: 2 },
        { id: "a3", sessionId: "s", runId: "r2", type: "image", name: "shot.png", path: "C:\\shot.png", size: 4096, createdAt: 3 },
      ],
    });
    const plainMarkup = renderToStaticMarkup(<DeliveredFiles runIds={["r1"]} />);
    expect(plainMarkup).toContain('data-slot="delivered-files" data-mergeable="true"');
    expect(plainMarkup.match(/data-slot="delivered-file-list"/g)).toHaveLength(1);
    expect(plainMarkup.match(/data-slot="delivered-file-row"/g)).toHaveLength(2);

    const mediaMarkup = renderToStaticMarkup(<DeliveredFiles runIds={["r2"]} />);
    expect(mediaMarkup).toContain('data-slot="delivered-files"');
    expect(mediaMarkup).not.toContain('data-mergeable="true"');
  } finally { Object.assign(serverState, original); }
});
