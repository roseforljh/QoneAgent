import { afterAll, expect, test } from "bun:test";
import type { AppendMessage } from "@assistant-ui/react";
import type { QueueBundle } from "../src/lib/qone-message-queue";
import { JSDOM } from "jsdom";
import { act } from "react";

const dom = new JSDOM("<!doctype html><body></body>", { pretendToBeVisual: true, url: "https://qone.local" });
const saved = new Map<string, PropertyDescriptor | undefined>();
for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
  HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node, Event: dom.window.Event,
  MutationObserver: dom.window.MutationObserver, getComputedStyle: dom.window.getComputedStyle.bind(dom.window), IS_REACT_ACT_ENVIRONMENT: true })) {
  saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
}
const { createRoot } = await import("react-dom/client");
const { AssistantRuntimeProvider, ThreadPrimitive, MessagePrimitive, useAui, useExternalStoreRuntime } = await import("@assistant-ui/react");
const { createQoneMessageQueue } = await import("../src/lib/qone-message-queue");
const { getDraftComposer } = await import("../src/lib/composer-draft-runtime");
const { beginQueueComposerEdit } = await import("../src/lib/queue-composer-edit");
const { useMessageQueueAdapter } = await import("../src/lib/use-message-queue-adapter");
afterAll(() => {
  dom.window.close();
  for (const [key, descriptor] of saved) if (descriptor) Object.defineProperty(globalThis, key, descriptor); else Reflect.deleteProperty(globalThis, key);
});

// Like dropped screenshots, the image is only prepared when the message is sent.
const createImageAdapter = (image = "data:image/png;base64,AA==") => ({
  accept: "image/*",
  add: async ({ file }: { file: File }) => ({ id: "shot", type: "image" as const, name: file.name, contentType: file.type, file, status: { type: "requires-action" as const, reason: "composer-send" as const } }),
  send: async (attachment: { id: string; name: string; contentType: string }) => ({ ...attachment, type: "image" as const, status: { type: "complete" as const }, content: [{ type: "image" as const, image }] }),
  remove: async () => {},
});

function mountView(queue: QueueBundle, options: { isRunning?: boolean; image?: string } = {}) {
  let aui!: ReturnType<typeof useAui>;
  let runtimeRef!: ReturnType<typeof useExternalStoreRuntime>;
  const imageAdapter = createImageAdapter(options.image);
  function Capture() { aui = useAui(); return null; }
  function User() { return <div data-user><MessagePrimitive.Parts /></div>; }
  function View() {
    const adapter = useMessageQueueAdapter(queue);
    const runtime = useExternalStoreRuntime({
      messages: [{ id: "a", role: "assistant", content: [{ type: "text", text: "working" }] }],
      convertMessage: (message) => message, isRunning: options.isRunning ?? true, onNew: async () => {}, queue: adapter, adapters: { attachments: imageAdapter },
    });
    runtimeRef = runtime;
    return <AssistantRuntimeProvider runtime={runtime}><Capture /><ThreadPrimitive.Messages components={{ UserMessage: User, AssistantMessage: () => null }} /></AssistantRuntimeProvider>;
  }
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  return {
    host,
    mount: () => act(async () => root.render(<View />)),
    unmount: () => act(async () => { root.unmount(); host.remove(); }),
    aui: () => aui,
    runtime: () => runtimeRef,
  };
}

test("a message with a screenshot sent to the queue during a run is not also shown in the conversation", async () => {
  const queue = createQoneMessageQueue({ sessionId: "transit", isRunning: () => true, send: () => {}, steer: async () => true, sync: () => {} });
  queue.controller.notifyBusy();
  const view = mountView(queue);
  await view.mount();
  await act(async () => { await view.aui().composer().addAttachment(new dom.window.File(["png"], "shot.png", { type: "image/png" }) as unknown as File); });
  await act(async () => { view.aui().composer().setText("queued while running"); view.aui().composer().send(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(queue.adapter.items.map((item) => item.prompt)).toEqual(["queued while running"]);
  expect(view.host.querySelectorAll("[data-user]")).toHaveLength(0);
  await view.unmount();
});

test("saving an edited queue item with a newly uploaded image stays in the queue instead of appearing in the conversation", async () => {
  let editingId: string | undefined;
  let queue!: QueueBundle;
  queue = createQoneMessageQueue({
    sessionId: "edit-transit",
    isRunning: () => true,
    editPending: (message: AppendMessage) => {
      if (!editingId) return false;
      const localId = queue.getLocalId(editingId);
      if (!localId) return false;
      void queue.edit(localId, message).then((saved) => { if (saved) editingId = undefined; });
      return true;
    },
    send: () => { throw new Error("must remain queued"); },
    steer: async () => true,
    sync: () => {},
  });
  queue.controller.notifyBusy();
  queue.restore([{ id: "q1", sessionId: "edit-transit", text: "original", lane: "queue", status: "queued", position: 0, createdAt: 1, updatedAt: 1 }]);
  const view = mountView(queue);
  await view.mount();
  let item: ReturnType<typeof beginQueueComposerEdit>;
  await act(async () => { item = beginQueueComposerEdit(queue, queue.getLocalId("q1")!, getDraftComposer(view.runtime())); });
  expect(item?.id).toBe("q1");
  editingId = item?.id;
  await act(async () => { await view.aui().composer().addAttachment(new dom.window.File(["png"], "shot.png", { type: "image/png" }) as unknown as File); });
  await act(async () => { view.aui().composer().setText("edited with image"); view.aui().composer().send(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(editingId).toBeUndefined();
  expect(queue.adapter.items.map((entry) => entry.prompt)).toEqual(["edited with image"]);
  expect(queue.getItem("q1")?.attachments).toHaveLength(1);
  expect(view.host.querySelectorAll("[data-user]")).toHaveLength(0);
  await view.unmount();
});

test("saving an edited paused queue item with a newly uploaded image while idle stays in the queue", async () => {
  let editingId: string | undefined;
  let queue!: QueueBundle;
  queue = createQoneMessageQueue({
    sessionId: "edit-paused-transit",
    isRunning: () => false,
    editPending: (message: AppendMessage) => {
      if (!editingId) return false;
      const localId = queue.getLocalId(editingId);
      if (!localId) return false;
      void queue.edit(localId, message).then((saved) => { if (saved) editingId = undefined; });
      return true;
    },
    send: () => { throw new Error("must remain paused in queue"); },
    steer: async () => true,
    sync: () => {},
  });
  queue.pauseAfterStop();
  queue.restore([{ id: "q2", sessionId: "edit-paused-transit", text: "paused", lane: "queue", status: "queued", position: 0, createdAt: 1, updatedAt: 1 }]);
  const view = mountView(queue, { isRunning: false });
  await view.mount();
  let item: ReturnType<typeof beginQueueComposerEdit>;
  await act(async () => { item = beginQueueComposerEdit(queue, queue.getLocalId("q2")!, getDraftComposer(view.runtime())); });
  expect(item?.id).toBe("q2");
  editingId = item?.id;
  await act(async () => { await view.aui().composer().addAttachment(new dom.window.File(["png"], "shot.png", { type: "image/png" }) as unknown as File); });
  await act(async () => { view.aui().composer().setText("edited paused"); view.aui().composer().send(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(editingId).toBeUndefined();
  expect(queue.adapter.items.map((entry) => entry.prompt)).toEqual(["edited paused"]);
  expect(view.host.querySelectorAll("[data-user]")).toHaveLength(0);
  await view.unmount();
});

test("a failed queue edit with an invalid image does not leave a user bubble in the conversation", async () => {
  let editingId: string | undefined;
  let failed = false;
  let queue!: QueueBundle;
  queue = createQoneMessageQueue({
    sessionId: "edit-invalid-transit",
    isRunning: () => true,
    editPending: (message: AppendMessage) => {
      if (!editingId) return false;
      const localId = queue.getLocalId(editingId);
      if (!localId) return false;
      void queue.edit(localId, message).catch(() => { failed = true; });
      return true;
    },
    send: () => { throw new Error("must remain queued"); },
    steer: async () => true,
    sync: () => {},
  });
  queue.controller.notifyBusy();
  queue.restore([{ id: "q3", sessionId: "edit-invalid-transit", text: "original", lane: "queue", status: "queued", position: 0, createdAt: 1, updatedAt: 1 }]);
  const view = mountView(queue, { image: "data:image/bmp;base64,AA==" });
  await view.mount();
  let item: ReturnType<typeof beginQueueComposerEdit>;
  await act(async () => { item = beginQueueComposerEdit(queue, queue.getLocalId("q3")!, getDraftComposer(view.runtime())); });
  editingId = item?.id;
  await act(async () => { await view.aui().composer().addAttachment(new dom.window.File(["bmp"], "bad.bmp", { type: "image/bmp" }) as unknown as File); });
  await act(async () => { view.aui().composer().setText("bad image"); view.aui().composer().send(); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 50)); });
  expect(failed).toBe(true);
  expect(view.host.querySelectorAll("[data-user]")).toHaveLength(0);
  await view.unmount();
});
