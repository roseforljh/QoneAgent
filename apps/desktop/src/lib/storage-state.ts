import { create } from "zustand";
import type { RemovableStorageArea, RuntimeCommand, RuntimeEvent, StorageAreaId } from "@qone/protocol";
import { invoke, isDesktop } from "./desktop-bridge";

export type StorageBusy = "load" | StorageAreaId;
export const useStorageState = create<{
  areas?: Partial<Record<StorageAreaId, number>>;
  /** Bytes per conversation; filled after the page is already usable. */
  sessions: Record<string, number>;
  busy?: StorageBusy;
}>(() => ({ sessions: {} }));

type Send = (command: RuntimeCommand) => Promise<boolean>;
let latest: string | undefined;

function request(command: { type: "storage.get" } | { type: "storage.remove"; area: RemovableStorageArea }, send: Send, busy: StorageBusy) {
  const requestId = latest = crypto.randomUUID();
  useStorageState.setState({ busy });
  void send({ ...command, requestId }).then((sent) => { if (!sent) finishStorageRequest(requestId); }, () => finishStorageRequest(requestId));
}

const measureBrowser = () => {
  if (!isDesktop()) return;
  void invoke<number>("browser_cache_size").then((browser) => useStorageState.setState((state) => ({ areas: { ...state.areas, browser } })), () => {});
};

export function loadStorage(send: Send): void {
  request({ type: "storage.get" }, send, "load");
  measureBrowser();
}

export const removeStorage = (area: RemovableStorageArea, send: Send) => request({ type: "storage.remove", area }, send, area);

export async function clearBrowserCache(): Promise<void> {
  useStorageState.setState({ busy: "browser" });
  try { await invoke("browser_cache_clear"); }
  finally { useStorageState.setState({ busy: undefined }); measureBrowser(); }
}

export function dispatchStorageState(message: Extract<RuntimeEvent, { type: "storage.state" }>): void {
  if (message.requestId !== latest) return;
  useStorageState.setState((state) => ({ areas: { ...state.areas, ...message.areas }, sessions: message.sessions, busy: undefined }));
}

/** A failed or unsent request must not leave the page loading; the error itself is shown by the caller's usual path. */
export function finishStorageRequest(requestId: string | undefined): void {
  if (requestId && requestId === latest) useStorageState.setState({ busy: undefined });
}

export function formatBytes(bytes: number): string {
  const units = ["B", "KB", "MB", "GB", "TB"];
  let value = bytes, unit = 0;
  while (value >= 1024 && unit < units.length - 1) { value /= 1024; unit++; }
  return `${unit < 2 || value >= 100 ? Math.round(value) : value.toFixed(1)} ${units[unit]}`;
}
