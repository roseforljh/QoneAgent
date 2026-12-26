import { LOCAL_LLM_PROVIDER_ID, localLlmCatalog, type LocalLlmCommand, type LocalLlmStatus, type RuntimeCommand } from "@qone/protocol";
import type { AgentState } from "../store";
import { translateCurrent as t } from "../localization";

type PendingRequest = {
  resolve: (status: LocalLlmStatus) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

const STATUS_CACHE_KEY = "qone-local-llm-status";
const MANAGE_TIMEOUT_MS = 30_000;

const pending = new Map<string, PendingRequest>();
const statusListeners = new Set<(status: LocalLlmStatus) => void>();
let cachedStatus: LocalLlmStatus | undefined;

type ModelSelection = Pick<AgentState, "connected" | "modelConfigsLoaded" | "sessionsLoaded" | "selectedModelId" | "send">;

/** The selected chat model belongs to the desktop, not to settings.json. Re-send on reconnect. */
export function syncLocalSelection(state: ModelSelection, previous: ModelSelection) {
  if (!state.connected || !state.modelConfigsLoaded) return;
  const reconnect = !previous.connected || !previous.modelConfigsLoaded;
  if (!reconnect && state.selectedModelId === previous.selectedModelId) return;
  const localId = (fullId?: string) => localLlmCatalog.find(m => `${LOCAL_LLM_PROVIDER_ID}/${m.id}` === fullId)?.id;
  const modelId = localId(state.selectedModelId);
  if (!modelId && (reconnect || !localId(previous.selectedModelId))) return;
  // The first session page can restore a different chat model after model.list.
  const restore = reconnect || (state.sessionsLoaded && !previous.sessionsLoaded);
  void state.send({ type: "localLlm.manage", action: "select", modelId, restore, requestId: crypto.randomUUID() });
}

function stripTransient(status: LocalLlmStatus): LocalLlmStatus {
  const { progress: _progress, error: _error, loading: _loading, running: _running, ...snapshot } = status;
  return snapshot;
}

export function getCachedLocalLlmStatus(): LocalLlmStatus | null {
  if (cachedStatus) return cachedStatus;
  try {
    const raw = window.localStorage.getItem(STATUS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as LocalLlmStatus;
    if (parsed && typeof parsed.supported === "boolean" && Array.isArray(parsed.installed)) {
      const snapshot = stripTransient(parsed);
      cachedStatus = snapshot;
      return snapshot;
    }
  } catch { /* ignore */ }
  return null;
}

export function subscribeLocalLlmStatus(listener: (status: LocalLlmStatus) => void): () => void {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

export function dispatchLocalLlmStatus(message: { requestId?: string; status: LocalLlmStatus }): void {
  cachedStatus = message.status;
  try {
    const serialized = JSON.stringify(stripTransient(message.status));
    if (window.localStorage.getItem(STATUS_CACHE_KEY) !== serialized) {
      window.localStorage.setItem(STATUS_CACHE_KEY, serialized);
    }
  } catch { /* ignore */ }
  if (message.requestId) {
    const entry = pending.get(message.requestId);
    if (entry) {
      clearTimeout(entry.timer);
      pending.delete(message.requestId);
      entry.resolve(message.status);
    }
  }
  for (const listener of statusListeners) listener(message.status);
}

export function dispatchLocalLlmError(requestId: string | undefined, message: string): boolean {
  if (!requestId) return false;
  const entry = pending.get(requestId);
  if (!entry) return false;
  clearTimeout(entry.timer);
  pending.delete(requestId);
  entry.reject(new Error(message));
  return true;
}

export function resetLocalLlmRequests(): void {
  for (const entry of [...pending.values()]) {
    clearTimeout(entry.timer);
    entry.reject(new Error(t("error.runtimeExited")));
  }
  pending.clear();
}

export function requestLocalLlmStatus(
  send: (command: RuntimeCommand) => Promise<boolean>,
): Promise<LocalLlmStatus> {
  return requestLocalLlmAction(send, "status");
}

/**
 * 发送本地模型管理命令。
 * install 在后台下载，进度与失败均通过 localLlm.status 事件回传，因此仅确认命令发出即可，避免大文件下载触发假超时。
 */
export async function requestLocalLlmInstall(
  send: (command: RuntimeCommand) => Promise<boolean>,
  modelId: string,
): Promise<void> {
  const command: LocalLlmCommand = {
    type: "localLlm.manage",
    requestId: crypto.randomUUID(),
    action: "install",
    modelId,
  };
  const ok = await send(command).catch(() => false);
  if (!ok) throw new Error(t("error.runtimeUnavailable"));
}

export function requestLocalLlmAction(
  send: (command: RuntimeCommand) => Promise<boolean>,
  action: Exclude<LocalLlmCommand["action"], "install" | "select">,
  modelId?: string,
): Promise<LocalLlmStatus> {
  const requestId = crypto.randomUUID();
  const command: LocalLlmCommand = {
    type: "localLlm.manage",
    requestId,
    action,
    ...(modelId ? { modelId } : {}),
  };
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dispatchLocalLlmError(requestId, t("localLlm.timeout"));
    }, MANAGE_TIMEOUT_MS);
    pending.set(requestId, { resolve, reject, timer });
    void send(command).then(
      (ok) => { if (!ok) dispatchLocalLlmError(requestId, t("error.runtimeUnavailable")); },
      () => dispatchLocalLlmError(requestId, t("error.runtimeUnavailable")),
    );
  });
}

export function formatLocalLlmBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return "0 MB";
  if (bytes >= 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

export function formatLocalLlmContext(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return "";
  if (tokens >= 1024) return `${Math.round(tokens / 1024)}K`;
  return String(tokens);
}
