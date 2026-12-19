import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decodeCommand, LOCAL_LLM_PROVIDER_ID, localLlmCatalog } from "@qone/protocol";
import { localBackgroundOptions, localModelConfig, localProvider } from "../src/local-llm/provider";
import { runningModel, withLocalServer } from "../src/local-llm/server";
import { downloadModel } from "../src/local-llm/weights";
import { warmTarget } from "../src/local-llm/service";
import { createConfiguredModelStream } from "../src/pi-provider-stream";
import { PiAdapter } from "../src/pi-adapter";
import { handleRuntimeCommand } from "../src/runtime-commands";

const fixture = { repo: "test/model", revision: "commit", file: "test.gguf", bytes: 6, sha256: createHash("sha256").update("abcdef").digest("hex") };
async function withFile(run: (target: string) => Promise<void>) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qone-local-model-"));
  try { await run(path.join(dir, fixture.file)); }
  finally { await rm(dir, { recursive: true, force: true }); }
}

test("only selected installed weights warm up, with chat before the memory/title model", () => {
  const installed = ["a", "b"];
  expect(warmTarget(undefined, undefined, installed)).toBeUndefined();
  expect(warmTarget(undefined, "cloud/a", installed)).toBeUndefined();
  expect(warmTarget("a", "qone.local/b", installed)).toBe("a");
  expect(warmTarget(undefined, "qone.local/b", installed)).toBe("b");
  expect(warmTarget("deleted", "qone.local/b", installed)).toBe("b");
  expect(warmTarget("a", "qone.local/b", [])).toBeUndefined();
});

test("credential restoration only wakes memory for its selected provider or automatic selection", async () => {
  let refreshes = 0;
  const modelSelection: { modelId?: string } = { modelId: `${LOCAL_LLM_PROVIDER_ID}/local` };
  const services = { runtimeSecrets: new Map(), mcpServerRepo: { list: () => [] }, send() {}, adapter: { async setSecret() {} },
    memory: { modelSelection, refresh() { refreshes++; } } };
  const restore = (provider: string) => handleRuntimeCommand({ type: "secret.set", requestId: provider, key: `model.apiKey:${provider}`, value: "fixture" }, services as never);
  await restore("chat");
  expect(refreshes).toBe(0);
  modelSelection.modelId = "cloud/model";
  await restore("cloud");
  await restore("cloud");
  expect(refreshes).toBe(1);
  delete modelSelection.modelId;
  await restore("other");
  expect(refreshes).toBe(2);
});

test("local model IPC only accepts catalog ids and requires a target for file operations", () => {
  const command = (action: string, modelId?: string) => decodeCommand(JSON.stringify({ type: "localLlm.manage", action, requestId: "test", modelId }));
  for (const model of localLlmCatalog) {
    expect(command("install", model.id)?.type).toBe("localLlm.manage");
    expect(model.sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(model.revision).toMatch(/^[0-9a-f]{40}$/);
    expect(model.file).toMatch(/^[\w.-]+\.gguf$/);
  }
  expect(command("status")).not.toBeNull();
  expect(command("select")).not.toBeNull();
  expect(command("select", localLlmCatalog[0].id)).not.toBeNull();
  expect(command("select", "not-installed-model")).toBeNull();
  expect(command("delete", "../../settings.json")).toBeNull();
  expect(command("delete")).toBeNull();
  expect(command("install")).toBeNull();
});

test("local provider is available immediately without a stored credential or model startup", async () => {
  const adapter = new PiAdapter(() => {});
  await adapter.configureModels(localLlmCatalog.map(localModelConfig));
  const runtime = (adapter as unknown as { modelRuntime: { hasConfiguredAuth(id: string): boolean } }).modelRuntime;
  expect(runtime.hasConfiguredAuth(LOCAL_LLM_PROVIDER_ID)).toBe(true);
  expect(runningModel()).toBeUndefined();
});

test("only supported local models advertise thinking; even a full overview leaves room for the answer", () => {
  const models = localProvider(localLlmCatalog.map(localModelConfig), createConfiguredModelStream()).getModels();
  for (const model of models) {
    const config = localModelConfig(localLlmCatalog.find(spec => spec.id === model.id)!);
    expect(config.config.thinking).toBe("none");
    expect(config.config.supportedThinkingLevels).toEqual(model.reasoning ? ["none", "low", "medium", "high"] : ["none"]);
    if (!model.reasoning) continue;
    const title = localBackgroundOptions(model, 1024, "low", true);
    expect(title.maxTokens! - title.thinkingBudgets!.low!).toBe(1024);
    const overview = localBackgroundOptions(model, 4500, "high", false);
    const { low, medium, high } = overview.thinkingBudgets!;
    expect(low!).toBeGreaterThan(0);
    expect(medium!).toBeGreaterThan(low!);
    expect(high!).toBeGreaterThan(medium!);
    expect(overview.maxTokens!).toBeLessThanOrEqual(model.maxTokens);
    expect(overview.maxTokens! - high!).toBeGreaterThanOrEqual(model.maxTokens / 2);
  }
});

test("missing pinned model cannot dispatch titles or memory to the available chat model", async () => {
  const adapter = new PiAdapter(() => {});
  const config = localModelConfig(localLlmCatalog[0]);
  await adapter.configureModels([config]);
  const modelId = `${LOCAL_LLM_PROVIDER_ID}/removed`;
  const signal = new AbortController().signal;
  await expect(adapter.generateTitle("title", config.id, signal, { modelId })).rejects.toThrow("unavailable");
  await expect(adapter.completeText(modelId, config.id, "memory", "content", 1024, signal, { task: "memory" })).rejects.toThrow("unavailable");
  expect(runningModel()).toBeUndefined();
});

test("resumes the verified GGUF revision and only publishes it after verification", () => withFile(async target => {
  await writeFile(`${target}.part`, "abc");
  const stages: string[] = [];
  const source = (async (url, init) => {
    expect(String(url)).toEndWith("/test/model/resolve/commit/test.gguf");
    expect(new Headers(init?.headers).get("range")).toBe("bytes=3-");
    return new Response("def", { status: 206, headers: { "Content-Range": "bytes 3-5/6" } });
  }) as typeof fetch;
  await downloadModel(fixture, target, new AbortController().signal, stage => {
    expect(existsSync(target)).toBe(false);
    stages.push(stage);
  }, source);
  expect(stages.at(-1)).toBe("verify");
  expect(await readFile(target, "utf8")).toBe("abcdef");
  expect(existsSync(`${target}.part`)).toBe(false);
}));

test("mirror returning 200 restarts instead of appending; damaged bytes never replace a good file", () => withFile(async target => {
  await writeFile(`${target}.part`, "abc");
  const source = (async url => String(url).includes("huggingface.co") ? new Response(null, { status: 503 }) : new Response("abcdef")) as typeof fetch;
  await downloadModel(fixture, target, new AbortController().signal, () => {}, source);
  await expect(downloadModel(fixture, target, new AbortController().signal, () => {}, (async () => new Response("broken")) as typeof fetch)).rejects.toThrow();
  expect(await readFile(target, "utf8")).toBe("abcdef");
  expect(existsSync(`${target}.part`)).toBe(false);
}));

test("cancelled verification preserves partial data; local model registration stays offline and lazy", () => withFile(async target => {
  const controller = new AbortController();
  await writeFile(`${target}.part`, "abcdef");
  await expect(downloadModel(fixture, target, controller.signal, () => controller.abort())).rejects.toThrow();
  expect(existsSync(target)).toBe(false);
  expect(await readFile(`${target}.part`, "utf8")).toBe("abcdef");
  const config = localModelConfig(localLlmCatalog[0]);
  const provider = localProvider([config], createConfiguredModelStream());
  expect(provider.id).toBe(LOCAL_LLM_PROVIDER_ID);
  expect(provider.getModels()).toHaveLength(1);
  expect(provider.getModels()[0]).toMatchObject({ id: config.model, contextWindow: config.config.maxContext, input: ["text"] });
  await expect(withLocalServer(config.model, controller.signal, async () => {})).rejects.toThrow();
  expect(runningModel()).toBeUndefined();
}));
