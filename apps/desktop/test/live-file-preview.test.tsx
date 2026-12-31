import { expect, test } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { decodeCommand, type RuntimeCommand } from "@qone/protocol";
import { useStore } from "../src/store";
import { dispatchFilePreview, useFilePreviewStore } from "../src/lib/file-preview-state";
import { liveFileDraft } from "../src/components/assistant-ui/live-file-draft";

const write = (content?: string) => ({ type: "tool-call" as const, toolCallId: "w", toolName: "write", messageSequence: 1,
  args: { path: "c:\\repo\\docs\\test.txt", content } });
const target = { path: "docs/test.txt", requestId: "open" };
const session = { currentSessionId: "s", currentWorkspaceId: "project", running: true, activeRunId: "r" };

test("a draft belongs to a live writer, not a basename or a different conversation", () => {
  const state = { ...useStore.getState(), ...session, streamingParts: [write("live")] };
  expect(liveFileDraft(state, "s", target.path, "C:/Repo")).toBe("live");
  expect(liveFileDraft(state, "other", target.path, "C:/Repo")).toBeUndefined();
  const nested = { ...write("nested"), parentToolCallId: "script", runId: "r", status: "waiting" as const };
  expect(liveFileDraft({ ...state, streamingParts: [], toolCalls: [nested] }, "s", target.path, "C:/Repo")).toBe("nested");
  expect(liveFileDraft({ ...state, streamingParts: [], toolCalls: [{ ...nested, runId: "old" }] }, "s", target.path, "C:/Repo")).toBeUndefined();
  expect(liveFileDraft(state, "s", "other/test.txt", "C:/Repo")).toBeUndefined();
  expect(liveFileDraft({ ...state, streamingParts: [{ ...write("failed"), isError: true }] }, "s", target.path, "C:/Repo")).toBeUndefined();
  expect(liveFileDraft({ ...state, running: false, subagents: [{ parentSessionId: "s", status: "running", parts: [write("child")] } as never] }, "s", target.path, "C:/Repo")).toBe("child");
});

test("visible reader follows unsaved text, waits for disk and keeps a stable revision between changes", async () => {
  const dom = new JSDOM("<!doctype html><body><div></div></body>", { pretendToBeVisual: true });
  const win = dom.window;
  const saved = new Map<string, PropertyDescriptor | undefined>();
  for (const [key, value] of Object.entries({ window: win, document: win.document, navigator: win.navigator, HTMLElement: win.HTMLElement,
    Node: win.Node, Element: win.Element, MutationObserver: win.MutationObserver, ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: win.requestAnimationFrame.bind(win), cancelAnimationFrame: win.cancelAnimationFrame.bind(win), IS_REACT_ACT_ENVIRONMENT: true })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
  }
  const previous = useStore.getState();
  const commands: Extract<RuntimeCommand, { type: "file.preview" }>[] = [];
  const { createRoot } = await import("react-dom/client");
  const host = win.document.querySelector("div")!;
  const root = createRoot(host);
  try {
    const { default: FileReader } = await import("../src/components/assistant-ui/file-reader");
    const reader = (active: boolean) => <FileReader tabId="reader" sessionId="s" workspaceId="project" target={target} active={active} refreshNonce={0} />;
    useStore.setState({ ...session, connected: true, runtimeCapabilities: ["file.preview"], workspaces: [{ id: "project", path: "C:/Repo" } as never],
      streamingParts: [write()], send: async (cmd) => { if (cmd.type === "file.preview") commands.push(cmd); return true; } });
    await act(async () => root.render(reader(true)));
    await act(async () => useStore.setState({ streamingParts: [write("<script>draft</script>")] }));
    expect(host.querySelector("pre")?.textContent).toBe("<script>draft</script>");
    expect(host.querySelector("script, iframe")).toBeNull();
    expect(commands).toHaveLength(0);
    await act(async () => useStore.setState({ streamingParts: [] }));
    expect(commands).toHaveLength(1);
    await act(async () => dispatchFilePreview({ ...commands[0]!, file: "missing" }));
    expect(host.querySelector('[role="alert"]')).toBeNull();
    expect(host.querySelector('[role="status"]')).not.toBeNull();
    await act(async () => { await Bun.sleep(600); });
    expect(commands).toHaveLength(2);
    const file = { absolutePath: "C:/Repo/docs/test.txt", version: "v1", kind: "text" as const, mimeType: "text/plain", content: "saved", size: 5, truncated: false };
    await act(async () => dispatchFilePreview({ ...commands[1]!, file }));
    expect(host.textContent).toContain("saved");
    await act(async () => { await Bun.sleep(600); });
    expect(decodeCommand(JSON.stringify(commands[2]))).toMatchObject({ ifVersion: "v1" });
    await act(async () => dispatchFilePreview({ ...commands[2]!, file: "unchanged" }));
    expect(useFilePreviewStore.getState().views.reader?.revision).toBe(commands[1]!.requestId);
    await act(async () => root.render(reader(false)));
    await act(async () => { await Bun.sleep(600); });
    expect(commands).toHaveLength(3);
    await act(async () => root.render(reader(true)));
    await act(async () => dispatchFilePreview({ ...commands[3]!, file: "busy" }));
    expect(host.textContent).toContain("saved");
    expect(host.querySelector('[role="alert"]')).toBeNull();
    await act(async () => { await Bun.sleep(600); });
    await act(async () => dispatchFilePreview({ ...commands[4]!, file: { ...file, version: "v2", content: "updated" } }));
    expect(host.textContent).toContain("updated");
    expect(host.querySelector('[role="status"]')).toBeNull();
    await act(async () => useStore.setState({ streamingParts: [write("rewrite")] }));
    await act(async () => root.render(reader(false)));
    expect(host.textContent).not.toContain("updated");
    await act(async () => root.render(reader(true)));
    await act(async () => useStore.setState({ streamingParts: [] }));
    expect(host.textContent).not.toContain("updated");
    await act(async () => root.render(reader(false)));
    await act(async () => dispatchFilePreview({ ...commands[5]!, file: { ...file, kind: "html" } }));
    expect(useFilePreviewStore.getState().views.reader?.file).toBeUndefined();
    expect(host.querySelector("iframe")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    useStore.setState(previous, true);
    win.close();
    for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
  }
});
