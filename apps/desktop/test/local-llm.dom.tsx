import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import { act } from "react";
import * as actualProtocol from "@qone/protocol";
import type { LocalLlmStatus, ModelConfigInfo, RuntimeCommand } from "@qone/protocol";

const dom = new JSDOM("<body><main></main></body>", { url: "https://qone.local", pretendToBeVisual: true });
const win = dom.window;
for (const key of ["window", "document", "navigator", "HTMLElement", "HTMLInputElement", "Element", "Node", "NodeFilter", "Event", "CustomEvent", "MutationObserver", "getComputedStyle", "IS_REACT_ACT_ENVIRONMENT"]) {
  Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: key === "IS_REACT_ACT_ENVIRONMENT" ? true : win[key] });
}

const { createRoot } = await import("react-dom/client");
const { useStore } = await import("../src/store");
const { ConfigurationSection } = await import("../src/components/settings/configuration-section");
const { ModelsSection } = await import("../src/components/settings/models-section");
const { dispatchLocalLlmStatus, resetLocalLlmRequests } = await import("../src/lib/local-llm");
const { dispatchAntigravityStatus, resetAntigravityRequests } = await import("../src/lib/antigravity");
const { ACTIVE_PROVIDER_STORAGE_KEY, PROVIDERS_STORAGE_KEY } = await import("../src/lib/model-picker-data");
const { getConfirmationRequest, resolveConfirmation } = await import("../src/lib/confirm-action");
const { translateCurrent: t } = await import("../src/localization");

const LOCAL_ID = actualProtocol.LOCAL_LLM_PROVIDER_ID;
const baseStatus: LocalLlmStatus = {
  supported: true,
  ramGB: 16,
  installed: ["qwen3.5-4b"],
  running: "qwen3.5-4b",
};

const existingProviders = [
  { id: "openai", name: "OpenAI", apiType: "openai-compatible", baseUrl: "https://api.openai.com/v1", models: [{ id: "gpt-4o", label: "GPT-4o" }], updatedAt: 1 },
  { id: LOCAL_ID, name: t("localLlm.providerName"), apiType: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1", models: [{ id: "qwen3.5-4b", label: "Qwen3.5 4B" }], updatedAt: 2 },
];
win.localStorage.setItem(PROVIDERS_STORAGE_KEY, JSON.stringify(existingProviders));
win.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, "openai");

const modelConfigs: ModelConfigInfo[] = [
  { id: "openai/gpt-4o", provider: "openai", model: "gpt-4o", enabled: true, updatedAt: 1, config: { apiType: "openai-compatible", baseUrl: "https://api.openai.com/v1", displayName: "GPT-4o" } },
  { id: `${LOCAL_ID}/qwen3.5-4b`, provider: LOCAL_ID, model: "qwen3.5-4b", enabled: true, updatedAt: 2, config: { apiType: "openai-compatible", baseUrl: "http://127.0.0.1:8080/v1", displayName: "Qwen3.5 4B" } },
];

const sent: RuntimeCommand[] = [];
useStore.setState({
  modelConfigs,
  modelConfigsLoaded: true,
  selectedModelId: "openai/gpt-4o",
  send: async (command) => {
    sent.push(command);
    if (command.type === "antigravity.status") {
      dispatchAntigravityStatus({
        requestId: command.requestId,
        status: { installed: false, authenticated: false, updateAvailable: false, authMethods: [], models: [], config: { enabled: false, sandbox: false }, lastCheckedAt: 1 },
      });
    }
    if (command.type === "localLlm.manage" && command.action === "status") {
      dispatchLocalLlmStatus({ requestId: command.requestId, status: baseStatus });
    }
    if (command.type === "localLlm.manage" && command.action === "unload") {
      dispatchLocalLlmStatus({ requestId: command.requestId, status: { ...baseStatus, running: undefined } });
    }
    if (command.type === "localLlm.manage" && command.action === "cancel") {
      dispatchLocalLlmStatus({ requestId: command.requestId, status: { ...baseStatus, progress: undefined } });
    }
    if (command.type === "localLlm.manage" && command.action === "delete") {
      dispatchLocalLlmStatus({ requestId: command.requestId, status: { ...baseStatus, installed: [], running: undefined } });
    }
    return true;
  },
});

const root = createRoot(document.querySelector("main")!);
const findButton = (text: string, scope: ParentNode = document) =>
  [...scope.querySelectorAll("button")].find((btn) => btn.textContent?.trim() === text);

try {
  // 1. 服务商列表只出现一张本地部署卡片，不能重复显示为普通商家卡片。
  await act(async () => root.render(<ConfigurationSection />));
  const cards = [...document.querySelectorAll(".settings-provider-card")];
  assert.equal(cards.length, 3, "应仅渲染 OpenAI、Antigravity 与唯一一张本地部署卡片");
  const localCard = cards.find((card) => card.textContent?.includes(t("localLlm.providerName")));
  assert.ok(localCard, "应渲染本地部署固定卡片");

  // 2. 打开本地模型管理弹窗，按 16GB 硬件优先分组，每组首项标推荐。
  await act(async () => (localCard as HTMLElement).click());
  const groups = [...document.querySelectorAll(".local-llm-group")];
  assert.equal(groups.length, 2);
  assert.equal(document.querySelectorAll(".local-llm-item").length, actualProtocol.localLlmCatalog.length);
  assert.ok(groups[0].getAttribute("aria-label")?.includes("16"));
  assert.ok(groups[0].querySelector(".local-llm-pill.is-rec"));
  assert.ok(groups[1].getAttribute("aria-label")?.includes("8"));
  assert.equal(groups[1].querySelectorAll(".local-llm-item")[0].querySelector(".local-llm-pill.is-rec")?.textContent, t("localLlm.recommended"));
  assert.ok(document.body.textContent?.includes(t("localLlm.engineHint")));

  // 3. 下载模型不得切换用户当前默认服务商或模型。
  const targetRow = document.querySelector('[data-model-id="qwen3-8b"]')!;
  await act(async () => findButton(t("localLlm.download"), targetRow)!.click());
  const installCmd = sent.find((cmd) => cmd.type === "localLlm.manage" && cmd.action === "install");
  assert.deepEqual(installCmd && { action: installCmd.action, modelId: installCmd.modelId }, { action: "install", modelId: "qwen3-8b" });
  assert.equal(win.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY), "openai");
  assert.equal(useStore.getState().selectedModelId, "openai/gpt-4o");

  // 4. 进度展示与取消。
  await act(async () => dispatchLocalLlmStatus({
    status: { ...baseStatus, progress: { modelId: "qwen3-8b", stage: "engine", received: 10_000_000, total: 50_000_000 } },
  }));
  assert.ok(targetRow.textContent?.includes(t("localLlm.stage.engine")));
  assert.equal(targetRow.querySelector('[role="progressbar"]')?.getAttribute("aria-valuenow"), "20");
  await act(async () => findButton(t("localLlm.cancel"), targetRow)!.click());
  assert.ok(sent.some((cmd) => cmd.type === "localLlm.manage" && cmd.action === "cancel"));

  // 5. 后台错误提示。
  await act(async () => dispatchLocalLlmStatus({ status: { ...baseStatus, error: "checksum mismatch" } }));
  assert.equal(document.querySelector('[role="alert"]')?.textContent, "checksum mismatch");

  // 6. 已安装/运行中模型：点击使用、释放、删除确认。
  const installedRow = document.querySelector('[data-model-id="qwen3.5-4b"]')!;
  await act(async () => findButton(t("localLlm.use"), installedRow)!.click());
  assert.equal(win.localStorage.getItem(ACTIVE_PROVIDER_STORAGE_KEY), LOCAL_ID);
  assert.equal(useStore.getState().selectedModelId, `${LOCAL_ID}/qwen3.5-4b`);

  await act(async () => findButton(t("localLlm.unload"), installedRow)!.click());
  assert.ok(sent.some((cmd) => cmd.type === "localLlm.manage" && cmd.action === "unload"));

  const deleteBtn = installedRow.querySelector<HTMLButtonElement>(".local-llm-remove")!;
  await act(async () => deleteBtn.click());
  assert.ok(getConfirmationRequest()?.message.includes("Qwen3.5 4B"));
  await act(async () => resolveConfirmation(false));
  assert.ok(!sent.some((cmd) => cmd.type === "localLlm.manage" && cmd.action === "delete"));
  await act(async () => deleteBtn.click());
  await act(async () => resolveConfirmation(true));
  assert.ok(sent.some((cmd) => cmd.type === "localLlm.manage" && cmd.action === "delete" && cmd.modelId === "qwen3.5-4b"));

  // 7. 不支持平台时提示并禁用下载。
  await act(async () => dispatchLocalLlmStatus({ status: { supported: false, ramGB: 16, installed: [] } }));
  assert.ok(document.body.textContent?.includes(t("localLlm.unsupportedTitle")));
  const downloadBtn = findButton(t("localLlm.download"), document.querySelector('[data-model-id="qwen3-8b"]')!)!;
  assert.equal(downloadBtn.disabled, true);

  // 8. 模型页切换到本地部署服务商时隐藏手动添加且不弹出编辑对话框。
  win.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, LOCAL_ID);
  await act(async () => root.render(<ModelsSection />));
  assert.equal(findButton(t("model.manualAdd")), undefined);
  assert.ok(document.body.textContent?.includes(t("localLlm.managedNotice")));
  await act(async () => document.querySelector<HTMLButtonElement>(".settings-model-edit")!.click());
  assert.equal(document.querySelector(".model-editor-dialog"), null);
} finally {
  resetLocalLlmRequests();
  resetAntigravityRequests();
  await act(async () => root.unmount());
  dom.window.close();
}
