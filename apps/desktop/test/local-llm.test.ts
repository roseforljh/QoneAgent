import { beforeEach, describe, expect, test } from "bun:test";
import { LOCAL_LLM_PROVIDER_ID, type LocalLlmStatus, type ModelConfigInfo } from "@qone/protocol";
import {
  ACTIVE_PROVIDER_STORAGE_KEY,
  PROVIDERS_STORAGE_KEY,
  providerProfilesFromModelConfigs,
  restoreProviderProfilesFromModelConfigs,
} from "../src/lib/model-picker-data";
import {
  dispatchLocalLlmError,
  dispatchLocalLlmStatus,
  formatLocalLlmBytes,
  formatLocalLlmContext,
  getCachedLocalLlmStatus,
  requestLocalLlmAction,
  requestLocalLlmInstall,
  resetLocalLlmRequests,
  subscribeLocalLlmStatus,
  syncLocalSelection,
} from "../src/lib/local-llm";
import { en } from "../src/i18n/en";
import { zh } from "../src/i18n/zh-CN";

test("Local LLM management dialog handles hardware grouping, install, progress/cancel, use, unload, delete confirm, error and unsupported state", async () => {
  const child = Bun.spawn([process.execPath, "local-llm.dom.tsx"], { cwd: import.meta.dir, stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code, stderr).toBe(0);
});

describe("Local LLM frontend state and provider sync", () => {
  const storage = new Map<string, string>();
  let changeEvents = 0;
  let storageWrites = 0;

  beforeEach(() => {
    storage.clear();
    changeEvents = 0;
    storageWrites = 0;
    resetLocalLlmRequests();
    const mockWindow = {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storageWrites++; storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
      Event: class { constructor(public type: string) {} },
      dispatchEvent: () => { changeEvents++; return true; },
    };
    (globalThis as unknown as { window: unknown }).window = mockWindow;
  });

  test("rebuilds qone-local provider with localized name and prunes empty stale entry when removed", () => {
    const configs: ModelConfigInfo[] = [{
      id: `${LOCAL_LLM_PROVIDER_ID}/qwen-test`,
      provider: LOCAL_LLM_PROVIDER_ID,
      model: "qwen-test",
      enabled: true,
      updatedAt: 1000,
      config: {
        providerApiType: "openai-compatible",
        apiType: "openai-compatible",
        baseUrl: "http://127.0.0.1:8080/v1",
        displayName: "Qwen Test",
      },
    }];

    const profiles = providerProfilesFromModelConfigs(configs);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      id: LOCAL_LLM_PROVIDER_ID,
      apiType: "openai-compatible",
      models: [{ id: "qwen-test", label: "Qwen Test" }],
    });
    expect(profiles[0]!.name).not.toBe(LOCAL_LLM_PROVIDER_ID);

    storage.set(PROVIDERS_STORAGE_KEY, JSON.stringify([{ id: "openai", name: "OpenAI", apiType: "openai-compatible", baseUrl: "https://api.openai.com/v1", models: [], updatedAt: 1 }]));
    storage.set(ACTIVE_PROVIDER_STORAGE_KEY, "openai");
    restoreProviderProfilesFromModelConfigs(configs);
    // 下载完成广播 model.list 不得抢占用户当前选中的默认服务商。
    expect(storage.get(ACTIVE_PROVIDER_STORAGE_KEY)).toBe("openai");
    expect(JSON.parse(storage.get(PROVIDERS_STORAGE_KEY)!).some((item: { id: string }) => item.id === LOCAL_LLM_PROVIDER_ID)).toBe(true);

    // 最后一个本地模型被删除后，后端广播不含本地模型的列表时同步清理空条目。
    restoreProviderProfilesFromModelConfigs([]);
    expect(JSON.parse(storage.get(PROVIDERS_STORAGE_KEY)!).some((item: { id: string }) => item.id === LOCAL_LLM_PROVIDER_ID)).toBe(false);
    expect(changeEvents).toBeGreaterThanOrEqual(2);
  });

  test("restores the local selection on connect and clears it on switching to cloud only once", () => {
    const sent: unknown[] = [];
    const local = { connected: true, modelConfigsLoaded: true, sessionsLoaded: true, selectedModelId: "qone.local/qwen3.5-4b",
      send: async (cmd: unknown) => { sent.push(cmd); return true; } };
    const cloud = { ...local, selectedModelId: "cloud/other" };
    syncLocalSelection(local, { ...local, connected: false });
    syncLocalSelection(local, local);
    syncLocalSelection(cloud, local);
    syncLocalSelection({ ...cloud, selectedModelId: "cloud/third" }, cloud);
    syncLocalSelection(local, cloud);
    expect(sent).toHaveLength(3);
    expect(sent[0]).toMatchObject({ action: "select", modelId: "qwen3.5-4b", restore: true });
    expect(sent[1]).toMatchObject({ action: "select", modelId: undefined, restore: false });
    expect(sent[2]).toMatchObject({ action: "select", modelId: "qwen3.5-4b", restore: false });
  });

  test("first session list restores the chat choice even when the model list arrived first", () => {
    const sent: unknown[] = [];
    const cloud = { connected: true, modelConfigsLoaded: true, sessionsLoaded: true, selectedModelId: "cloud/other",
      send: async (cmd: unknown) => { sent.push(cmd); return true; } };
    const local = { ...cloud, selectedModelId: "qone.local/qwen3.5-4b" };
    syncLocalSelection(local, { ...cloud, sessionsLoaded: false });
    syncLocalSelection(cloud, { ...local, sessionsLoaded: false });
    syncLocalSelection(local, { ...local, sessionsLoaded: false });
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatchObject({ action: "select", modelId: "qwen3.5-4b", restore: true });
    expect(sent[1]).toMatchObject({ action: "select", modelId: undefined, restore: true });
  });

  test("caches status without transient progress/error and notifies subscribers", () => {
    const received: LocalLlmStatus[] = [];
    const unsubscribe = subscribeLocalLlmStatus((next) => received.push(next));
    const status: LocalLlmStatus = {
      supported: true,
      ramGB: 16,
      installed: ["m1"],
      running: "m1",
      progress: { modelId: "m2", stage: "model", received: 100, total: 200 },
      error: "network failed",
    };

    dispatchLocalLlmStatus({ status });
    expect(storageWrites).toBe(1);
    dispatchLocalLlmStatus({ status: { ...status, running: undefined, loading: "m1", progress: { modelId: "m2", stage: "model", received: 150, total: 200 } } });
    expect(storageWrites).toBe(1);
    unsubscribe();

    expect(received).toHaveLength(2);
    expect(received[0]).toEqual(status);
    const raw = JSON.parse(storage.get("qone-local-llm-status")!);
    expect(raw.progress).toBeUndefined();
    expect(raw.running).toBeUndefined();
    expect(raw.error).toBeUndefined();
    expect(raw.installed).toEqual(["m1"]);
    expect(getCachedLocalLlmStatus()?.progress?.received).toBe(150);
  });

  test("matches requestId for action replies and errors without affecting install fire-and-forget", async () => {
    const sent: Array<{ type: string; requestId: string; action?: string; modelId?: string }> = [];
    const send = async (command: unknown) => {
      sent.push(command as typeof sent[number]);
      return true;
    };

    const statusPromise = requestLocalLlmAction(send, "unload");
    const statusReq = sent.at(-1)!;
    expect(statusReq).toMatchObject({ type: "localLlm.manage", action: "unload" });
    const next: LocalLlmStatus = { supported: true, ramGB: 16, installed: ["m1"] };
    dispatchLocalLlmStatus({ requestId: statusReq.requestId, status: next });
    expect(await statusPromise).toEqual(next);

    const deletePromise = requestLocalLlmAction(send, "delete", "m1");
    const deleteReq = sent.at(-1)!;
    expect(dispatchLocalLlmError("unrelated", "boom")).toBe(false);
    expect(dispatchLocalLlmError(deleteReq.requestId, "delete failed")).toBe(true);
    await expect(deletePromise).rejects.toThrow("delete failed");

    await requestLocalLlmInstall(send, "m2");
    expect(sent.at(-1)).toMatchObject({ type: "localLlm.manage", action: "install", modelId: "m2" });
  });

  test("formats byte sizes and context lengths cleanly", () => {
    expect(formatLocalLlmBytes(0)).toBe("0 MB");
    expect(formatLocalLlmBytes(680 * 1024 * 1024)).toBe("680.0 MB");
    expect(formatLocalLlmBytes(2.5 * 1024 * 1024 * 1024)).toBe("2.50 GB");
    expect(formatLocalLlmContext(32768)).toBe("32K");
  });

  test("keeps zh-CN and en localLlm i18n key sets in sync", () => {
    const zhKeys = Object.keys(zh).filter((key) => key.startsWith("localLlm.")).sort();
    const enKeys = Object.keys(en).filter((key) => key.startsWith("localLlm.")).sort();
    expect(zhKeys.length).toBeGreaterThan(20);
    expect(zhKeys).toEqual(enKeys);
  });
});
