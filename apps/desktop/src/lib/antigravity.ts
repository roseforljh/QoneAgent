import {
  ANTIGRAVITY_PROVIDER_ID,
  antigravityContextWindow,
  googleVerificationUrl,
  type AntigravityProgressInfo,
  type AntigravityQuotaInfo,
  type AntigravityStatusInfo,
  type RuntimeCommand,
} from "@qone/protocol";
import { translateCurrent as t } from "../localization";
import {
  ACTIVE_PROVIDER_STORAGE_KEY,
  MODEL_CONFIG_CHANGE_EVENT,
  PROVIDERS_STORAGE_KEY,
} from "./model-picker-data";
import { defaultModelSettings, type ProviderProfile } from "./model-settings";

type PendingRequest = {
  resolve: (status: AntigravityStatusInfo) => void;
  reject: (error: Error) => void;
};

const pending = new Map<string, PendingRequest>();
const pendingQuota = new Map<string, { resolve: (quota: AntigravityQuotaInfo) => void; reject: (error: Error) => void }>();
const progressListeners = new Set<(progress: AntigravityProgressInfo) => void>();
const statusListeners = new Set<(status: AntigravityStatusInfo) => void>();
const quotaListeners = new Set<(quota: AntigravityQuotaInfo) => void>();
const STATUS_CACHE_KEY = "qone-antigravity-status";
const QUOTA_CACHE_KEY = "qone-antigravity-quota";
let cachedStatus: AntigravityStatusInfo | undefined;
let cachedQuota: AntigravityQuotaInfo | undefined;

export function getCachedAntigravityStatus(): AntigravityStatusInfo | null {
  if (cachedStatus) return cachedStatus;
  try {
    const raw = window.localStorage.getItem(STATUS_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as AntigravityStatusInfo;
    if (parsed && typeof parsed.installed === "boolean") {
      const { verificationUrl, authError, ...snapshot } = parsed;
      if (verificationUrl || authError) window.localStorage.setItem(STATUS_CACHE_KEY, JSON.stringify(snapshot));
      cachedStatus = snapshot;
      return snapshot;
    }
  } catch { /* ignore */ }
  return null;
}

function sendAntigravityCommand(
  send: (command: RuntimeCommand) => Promise<boolean>,
  build: (requestId: string) => RuntimeCommand,
  timeoutMs: number,
  requestId: string = crypto.randomUUID(),
): Promise<AntigravityStatusInfo> {
  const command = build(requestId);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (command.type === "antigravity.login") void send({ type: "antigravity.login.cancel", requestId });
      dispatchAntigravityError(requestId, t("antigravity.timeout"));
    }, timeoutMs);
    pending.set(requestId, {
      resolve: (status) => { clearTimeout(timer); pending.delete(requestId); resolve(status); },
      reject: (error) => { clearTimeout(timer); pending.delete(requestId); reject(error); },
    });
    void send(command).then(
      (ok) => { if (!ok) dispatchAntigravityError(requestId, t("error.runtimeUnavailable")); },
      () => dispatchAntigravityError(requestId, t("error.runtimeUnavailable")),
    );
  });
}

export function requestAntigravityStatus(
  send: (command: RuntimeCommand) => Promise<boolean>,
  options: { checkUpdate?: boolean; probeModels?: boolean; force?: boolean } = {},
): Promise<AntigravityStatusInfo> {
  return sendAntigravityCommand(
    send,
    (requestId) => ({
      type: "antigravity.status",
      requestId,
      checkUpdate: options.checkUpdate,
      probeModels: options.probeModels,
      ...(options.force ? { force: true } : {}),
    }),
    35_000,
  );
}

export function requestAntigravityInstall(send: (command: RuntimeCommand) => Promise<boolean>): Promise<AntigravityStatusInfo> {
  return sendAntigravityCommand(send, (requestId) => ({ type: "antigravity.install", requestId }), 300_000);
}

/** agy accepts one line per sign-in. Reject a scrubbed address or an old tab before spending that attempt. */
export function parseAntigravityLoginInput(input: string, loginUrl: string): { code: string } | { error: string } {
  const value = input.trim();
  const invalid = { error: t("antigravity.copyPageCode") };
  if (URL.canParse(value)) {
    const callback = new URL(value);
    const params = new URL(loginUrl).searchParams;
    const redirect = params.get("redirect_uri");
    if (!redirect || !URL.canParse(redirect)) return invalid;
    const target = new URL(redirect);
    if (callback.origin !== target.origin || callback.pathname !== target.pathname || !callback.searchParams.get("code")?.trim()) return invalid;
    if (!params.get("state") || callback.searchParams.get("state") !== params.get("state")) {
      return { error: t("antigravity.wrongLoginTab") };
    }
    // Keep the URL intact for the CLI's own state check.
    return { code: value };
  }
  try {
    const code = decodeURIComponent(value);
    return code && !/[\s\0?&#:]/.test(code) ? { code } : invalid;
  } catch {
    return invalid;
  }
}

export function requestAntigravityLogin(send: (command: RuntimeCommand) => Promise<boolean>, requestId: string): Promise<AntigravityStatusInfo> {
  // Allow for the CLI sign-in, the manual account verification and the final ACP probe.
  return sendAntigravityCommand(send, (id) => ({ type: "antigravity.login", requestId: id }), 550_000, requestId);
}

export function requestAntigravityLogout(send: (command: RuntimeCommand) => Promise<boolean>): Promise<AntigravityStatusInfo> {
  cachedQuota = undefined;
  return sendAntigravityCommand(send, (requestId) => ({ type: "antigravity.logout", requestId }), 30_000);
}

export function requestAntigravitySwitchAccount(send: (command: RuntimeCommand) => Promise<boolean>, email: string): Promise<AntigravityStatusInfo> {
  cachedQuota = undefined;
  return sendAntigravityCommand(send, (requestId) => ({ type: "antigravity.account.switch", requestId, email }), 45_000);
}

export function requestAntigravityRemoveAccount(send: (command: RuntimeCommand) => Promise<boolean>, email: string): Promise<AntigravityStatusInfo> {
  return sendAntigravityCommand(send, (requestId) => ({ type: "antigravity.account.remove", requestId, email }), 30_000);
}

export function requestAntigravitySync(send: (command: RuntimeCommand) => Promise<boolean>): Promise<AntigravityStatusInfo> {
  return sendAntigravityCommand(send, (requestId) => ({ type: "antigravity.sync", requestId }), 45_000);
}

export function requestAntigravityConfigure(
  send: (command: RuntimeCommand) => Promise<boolean>,
  patch: { enabled?: boolean; binaryPath?: string | null; sandbox?: boolean },
): Promise<AntigravityStatusInfo> {
  return sendAntigravityCommand(send, (requestId) => ({ type: "antigravity.configure", requestId, ...patch }), 45_000);
}

export function getCachedAntigravityQuota(): AntigravityQuotaInfo | undefined {
  if (cachedQuota) return cachedQuota;
  try {
    const raw = window.localStorage.getItem(QUOTA_CACHE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as AntigravityQuotaInfo;
    if (parsed && Array.isArray(parsed.buckets)) {
      if (parsed.verificationUrl || googleVerificationUrl(parsed.error ?? parsed.rawText ?? "")) {
        window.localStorage.removeItem(QUOTA_CACHE_KEY);
        return undefined;
      }
      cachedQuota = parsed;
      return parsed;
    }
  } catch { /* ignore */ }
  return undefined;
}

export function requestAntigravityQuota(
  send: (command: RuntimeCommand) => Promise<boolean>,
  force = false,
): Promise<AntigravityQuotaInfo> {
  const requestId = crypto.randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      dispatchAntigravityError(requestId, t("antigravity.timeout"));
    }, 25_000);
    pendingQuota.set(requestId, {
      resolve: (quota) => { clearTimeout(timer); pendingQuota.delete(requestId); resolve(quota); },
      reject: (error) => { clearTimeout(timer); pendingQuota.delete(requestId); reject(error); },
    });
    void send({ type: "antigravity.quota", requestId, ...(force ? { force: true } : {}) }).then(
      (ok) => { if (!ok) dispatchAntigravityError(requestId, t("error.runtimeUnavailable")); },
      () => dispatchAntigravityError(requestId, t("error.runtimeUnavailable")),
    );
  });
}

export function subscribeAntigravityQuota(listener: (quota: AntigravityQuotaInfo) => void): () => void {
  quotaListeners.add(listener);
  return () => { quotaListeners.delete(listener); };
}

export function dispatchAntigravityQuota(message: { requestId?: string; quota: AntigravityQuotaInfo }): void {
  const { quota } = message;
  // A running CLI bridge may still return the challenge inline in the error text.
  const verificationUrl = quota.verificationUrl ?? googleVerificationUrl(quota.error ?? quota.rawText ?? "", quota.email);
  const result = verificationUrl ? { ...quota, verificationUrl, error: undefined, rawText: undefined } : quota;
  cachedQuota = result;
  if (!verificationUrl && result.buckets.length) {
    try {
      window.localStorage.setItem(QUOTA_CACHE_KEY, JSON.stringify(result));
    } catch { /* ignore */ }
  }
  if (message.requestId) pendingQuota.get(message.requestId)?.resolve(result);
  for (const listener of quotaListeners) listener(result);
}

export function subscribeAntigravityProgress(listener: (progress: AntigravityProgressInfo) => void): () => void {
  progressListeners.add(listener);
  return () => { progressListeners.delete(listener); };
}

export function subscribeAntigravityStatus(listener: (status: AntigravityStatusInfo) => void): () => void {
  statusListeners.add(listener);
  return () => { statusListeners.delete(listener); };
}

export function dispatchAntigravityStatus(message: { requestId?: string; status: AntigravityStatusInfo }): void {
  const { verificationUrl, authError, ...snapshot } = message.status;
  const challenge = verificationUrl ?? googleVerificationUrl(authError ?? "", snapshot.email);
  const status = challenge ? { ...snapshot, verificationUrl: challenge } : message.status;
  cachedStatus = status;
  try {
    window.localStorage.setItem(STATUS_CACHE_KEY, JSON.stringify(snapshot));
  } catch { /* ignore */ }
  syncAntigravityProviderProfile(status);
  if (message.requestId) pending.get(message.requestId)?.resolve(status);
  for (const listener of statusListeners) listener(status);
}

export function dispatchAntigravityProgress(progress: AntigravityProgressInfo): void {
  for (const listener of progressListeners) listener(progress);
}

export function dispatchAntigravityError(requestId: string | undefined, message: string): boolean {
  const entry = requestId ? pending.get(requestId) : undefined;
  if (entry) {
    entry.reject(new Error(message));
    return true;
  }
  const quotaEntry = requestId ? pendingQuota.get(requestId) : undefined;
  if (quotaEntry) {
    quotaEntry.reject(new Error(message));
    return true;
  }
  return false;
}

export function resetAntigravityRequests(): void {
  for (const entry of [...pending.values()]) entry.reject(new Error(t("error.runtimeExited")));
  pending.clear();
  for (const entry of [...pendingQuota.values()]) entry.reject(new Error(t("error.runtimeExited")));
  pendingQuota.clear();
}

/** 将 Antigravity 同步状态同步到本地服务商列表，使 ModelPicker 与模型设置页按统一交互呈现。 */
export function syncAntigravityProviderProfile(status: AntigravityStatusInfo): void {
  try {
    const raw = JSON.parse(window.localStorage.getItem(PROVIDERS_STORAGE_KEY) ?? "[]") as ProviderProfile[];
    const existing = Array.isArray(raw) ? raw.filter((item) => item && typeof item.id === "string" && typeof item.name === "string") : [];
    const others = existing.filter((item) => item.id !== ANTIGRAVITY_PROVIDER_ID);

    let next: ProviderProfile[];
    if (status.config.enabled && status.authenticated && status.models.length > 0) {
      const profile: ProviderProfile = {
        id: ANTIGRAVITY_PROVIDER_ID,
        name: "Google Antigravity",
        apiType: "antigravity-acp",
        baseUrl: "",
        updatedAt: status.lastCheckedAt || Date.now(),
        models: status.models.map((model) => ({
          id: model.id,
          label: model.label || model.id,
          settings: {
            ...defaultModelSettings("antigravity-acp"),
            apiType: "antigravity-acp",
            maxContext: antigravityContextWindow(model.id),
            maxOutput: 65_536,
            thinking: model.thinkingLevels?.includes("high") ? "high" : model.thinkingLevels?.[0] ?? "medium",
            ...(model.thinkingLevels?.length ? { supportedThinkingLevels: model.thinkingLevels } : {}),
          },
        })),
      };
      next = [...others, profile];
    } else {
      next = others;
    }

    const serialized = JSON.stringify(next);
    if (serialized !== window.localStorage.getItem(PROVIDERS_STORAGE_KEY)) {
      window.localStorage.setItem(PROVIDERS_STORAGE_KEY, serialized);
      const active = window.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY);
      if (active === ANTIGRAVITY_PROVIDER_ID && !next.some((item) => item.id === ANTIGRAVITY_PROVIDER_ID)) {
        if (next[0]) window.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, next[0].id);
        else window.localStorage.removeItem(ACTIVE_PROVIDER_STORAGE_KEY);
      } else if (!active && next.some((item) => item.id === ANTIGRAVITY_PROVIDER_ID)) {
        window.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, ANTIGRAVITY_PROVIDER_ID);
      }
      window.dispatchEvent(new window.Event(MODEL_CONFIG_CHANGE_EVENT));
    }
  } catch { /* ignore storage errors */ }
}
