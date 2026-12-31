import { localizeError } from "../lib/error-localization";
import { create } from "zustand";
import type { FilePreviewInfo, RuntimeCommand, RuntimeEvent } from "@qone/protocol";

interface FilePreviewState {
  requestId: string;
  path: string;
  file?: FilePreviewInfo;
  revision?: string;
  waiting?: "missing" | "busy";
  loading: boolean;
  error?: string;
}

export const useFilePreviewStore = create<{ views: Record<string, FilePreviewState> }>(() => ({ views: {} }));
const requests = new Map<string, string | null>();

/** Consume late responses without loading new media in a hidden reader. */
export function pauseFilePreview(ownerId: string): void {
  const view = useFilePreviewStore.getState().views[ownerId];
  if (view?.loading && requests.has(view.requestId)) requests.set(view.requestId, null);
}

function updateRequest(requestId: string, change: (view: FilePreviewState) => FilePreviewState): boolean {
  const ownerId = requests.get(requestId);
  if (ownerId === undefined) return false;
  requests.delete(requestId);
  if (ownerId === null) return true;
  useFilePreviewStore.setState((state) => {
    const view = state.views[ownerId];
    return view?.requestId === requestId ? { views: { ...state.views, [ownerId]: change(view) } } : state;
  });
  return true;
}

export async function requestFilePreview(ownerId: string, target: { path: string; workspaceId?: string; full?: boolean; ifVersion?: string }, send: (command: RuntimeCommand) => Promise<boolean>): Promise<void> {
  const requestId = crypto.randomUUID();
  requests.set(requestId, ownerId);
  useFilePreviewStore.setState((state) => ({ views: { ...state.views, [ownerId]: {
    ...(state.views[ownerId]?.path === target.path ? state.views[ownerId] : undefined),
    requestId, path: target.path, loading: true, error: undefined,
  } } }));
  try {
    if (!await send({ type: "file.preview", requestId, ...target })) dispatchFilePreviewError(requestId, "disconnected");
  } catch (error) { dispatchFilePreviewError(requestId, localizeError(error)); }
}

export function dispatchFilePreview(message: Extract<RuntimeEvent, { type: "file.preview" }>): void {
  updateRequest(message.requestId, (view) => {
    if (message.path !== view.path) return { ...view, loading: false, error: "mismatched-path" };
    const { file } = message;
    // Only a new snapshot remounts media and document viewers, never a version check.
    if (typeof file === "string") return { ...view, loading: false, waiting: file === "unchanged" ? undefined : file };
    return { ...view, file, revision: message.requestId, loading: false, waiting: undefined };
  });
}

export function dispatchFilePreviewError(requestId: string | undefined, error: string): boolean {
  return Boolean(requestId && updateRequest(requestId, (view) => ({ ...view, loading: false, error })));
}

export function removeFilePreview(ownerId: string): void {
  // Retain pending request ownership until the response arrives, so a closed
  // tab's late error never becomes a conversation error.
  useFilePreviewStore.setState((state) => {
    const views = { ...state.views };
    delete views[ownerId];
    return { views };
  });
}

export function disconnectFilePreviews(): void {
  requests.clear();
  useFilePreviewStore.setState((state) => ({ views: Object.fromEntries(Object.entries(state.views).map(([id, view]) => [id, { ...view, loading: false, error: "disconnected" }])) }));
}
