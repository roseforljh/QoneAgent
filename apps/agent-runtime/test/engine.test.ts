import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  ensureEngine,
  LLAMA_CPP_WIN_X64_ASSETS,
  LLAMA_SERVER_EXE_NAME,
  selectEngineVariant,
  type EngineAssetSpec,
  type EngineVariant,
} from "../src/local-llm/engine";

const execFileAsync = promisify(execFile);
const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/** 用系统内置 tar 制作测试用 zip 包并返回字节与 SHA-256。 */
async function createMockEngineZip(files: Record<string, string>): Promise<{ bytes: Buffer; sha256: string }> {
  const workDir = await makeTempDir("qone-llama-zip-");
  const zipPath = path.join(workDir, "mock.zip");
  const entries = Object.keys(files);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(workDir, rel);
    await writeFile(full, content, "utf8");
  }
  await execFileAsync("tar", ["-a", "-cf", zipPath, "-C", workDir, ...entries], { windowsHide: true });
  const bytes = await readFile(zipPath);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  return { bytes, sha256 };
}

function makeMockAssets(variant: EngineVariant, bytes: Buffer, sha256: string): Record<EngineVariant, EngineAssetSpec> {
  return {
    vulkan: {
      variant: "vulkan",
      tag: "test-b1",
      assetName: "mock-vulkan.zip",
      url: "https://example.invalid/mock-vulkan.zip",
      size: bytes.byteLength,
      sha256,
    },
    cpu: {
      variant: "cpu",
      tag: "test-b1",
      assetName: "mock-cpu.zip",
      url: "https://example.invalid/mock-cpu.zip",
      size: bytes.byteLength,
      sha256,
    },
    [variant]: {
      variant,
      tag: "test-b1",
      assetName: `mock-${variant}.zip`,
      url: `https://example.invalid/mock-${variant}.zip`,
      size: bytes.byteLength,
      sha256,
    },
  };
}

function makeZipFetch(bytes: Buffer, counter?: { calls: number }): typeof fetch {
  return (async () => {
    if (counter) counter.calls += 1;
    const chunk = new Uint8Array(bytes);
    return new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(chunk);
          controller.close();
        },
      }),
      {
        status: 200,
        headers: { "content-length": String(bytes.byteLength) },
      },
    );
  }) as typeof fetch;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

describe("local-llm engine installer", () => {
  test("selects vulkan when available and falls back to cpu", () => {
    expect(selectEngineVariant(true)).toBe("vulkan");
    expect(selectEngineVariant(false)).toBe("cpu");
    expect(LLAMA_CPP_WIN_X64_ASSETS.vulkan.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(LLAMA_CPP_WIN_X64_ASSETS.cpu.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(LLAMA_CPP_WIN_X64_ASSETS.vulkan.url).toContain("ggml-org/llama.cpp/releases/download/");
  });

  test("downloads, verifies sha256, extracts, reports progress, and reuses installed engine", async () => {
    const root = await makeTempDir("qone-llama-root-");
    const zip = await createMockEngineZip({
      [LLAMA_SERVER_EXE_NAME]: "fake-llama-server-exe",
      "ggml-vulkan.dll": "fake-vulkan-dll",
      "ggml-cpu-x64.dll": "fake-cpu-dll",
    });
    const assets = makeMockAssets("vulkan", zip.bytes, zip.sha256);
    const counter = { calls: 0 };
    const progressEvents: Array<[number, number]> = [];
    const controller = new AbortController();

    const firstExe = await ensureEngine(
      root,
      controller.signal,
      (received, total) => progressEvents.push([received, total]),
      { platform: "win32", arch: "x64", hasVulkan: true, assets, fetchImpl: makeZipFetch(zip.bytes, counter) },
    );

    expect(path.isAbsolute(firstExe)).toBe(true);
    expect(path.basename(firstExe)).toBe(LLAMA_SERVER_EXE_NAME);
    expect(existsSync(firstExe)).toBe(true);
    expect(existsSync(path.join(path.dirname(firstExe), "ggml-vulkan.dll"))).toBe(true);
    expect(existsSync(path.join(path.dirname(firstExe), "install-manifest.json"))).toBe(true);
    expect(counter.calls).toBe(1);
    expect(progressEvents.length).toBeGreaterThan(0);
    expect(progressEvents.at(-1)).toEqual([zip.bytes.byteLength, zip.bytes.byteLength]);

    // 二次调用应直接复用，不发起网络请求
    const secondExe = await ensureEngine(
      root,
      controller.signal,
      () => undefined,
      { platform: "win32", arch: "x64", hasVulkan: true, assets, fetchImpl: makeZipFetch(zip.bytes, counter) },
    );
    expect(secondExe).toBe(firstExe);
    expect(counter.calls).toBe(1);
  });

  test("rejects sha256 mismatch without installing broken binary", async () => {
    const root = await makeTempDir("qone-llama-badsha-");
    const zip = await createMockEngineZip({ [LLAMA_SERVER_EXE_NAME]: "tampered-exe" });
    const badAssets = makeMockAssets("cpu", zip.bytes, "0".repeat(64));
    const controller = new AbortController();

    await expect(
      ensureEngine(root, controller.signal, () => undefined, {
        platform: "win32",
        arch: "x64",
        hasVulkan: false,
        assets: badAssets,
        fetchImpl: makeZipFetch(zip.bytes),
      }),
    ).rejects.toThrow("SHA-256");

    expect(existsSync(path.join(root, "engine", "cpu", LLAMA_SERVER_EXE_NAME))).toBe(false);
  });

  test("re-downloads when an installed dll is missing or tampered", async () => {
    const root = await makeTempDir("qone-llama-repair-");
    const zip = await createMockEngineZip({
      [LLAMA_SERVER_EXE_NAME]: "server-v1",
      "ggml-base.dll": "dll-v1",
    });
    const assets = makeMockAssets("cpu", zip.bytes, zip.sha256);
    const counter = { calls: 0 };
    const controller = new AbortController();

    const exe = await ensureEngine(root, controller.signal, () => undefined, {
      platform: "win32",
      arch: "x64",
      hasVulkan: false,
      assets,
      fetchImpl: makeZipFetch(zip.bytes, counter),
    });
    expect(counter.calls).toBe(1);

    // 破坏 DLL 并再次调用，应触发重新下载修复
    await unlink(path.join(path.dirname(exe), "ggml-base.dll"));
    const repaired = await ensureEngine(root, controller.signal, () => undefined, {
      platform: "win32",
      arch: "x64",
      hasVulkan: false,
      assets,
      fetchImpl: makeZipFetch(zip.bytes, counter),
    });
    expect(repaired).toBe(exe);
    expect(counter.calls).toBe(2);
    expect(existsSync(path.join(path.dirname(repaired), "ggml-base.dll"))).toBe(true);

    // 篡改主程序内容也应触发修复
    await writeFile(repaired, "corrupted", "utf8");
    await ensureEngine(root, controller.signal, () => undefined, {
      platform: "win32",
      arch: "x64",
      hasVulkan: false,
      assets,
      fetchImpl: makeZipFetch(zip.bytes, counter),
    });
    expect(counter.calls).toBe(3);
    expect(await readFile(repaired, "utf8")).toBe("server-v1");
  });

  test("honors aborted signal before starting download", async () => {
    const root = await makeTempDir("qone-llama-abort-");
    const controller = new AbortController();
    controller.abort(new Error("user cancelled"));
    let called = false;
    const fetchSpy = (async () => {
      called = true;
      return new Response("");
    }) as typeof fetch;

    await expect(
      ensureEngine(root, controller.signal, () => undefined, {
        platform: "win32",
        arch: "x64",
        hasVulkan: true,
        fetchImpl: fetchSpy,
      }),
    ).rejects.toThrow("user cancelled");
    expect(called).toBe(false);
  });

  test("rejects unsupported platform or arch", async () => {
    const root = await makeTempDir("qone-llama-plat-");
    const controller = new AbortController();
    await expect(
      ensureEngine(root, controller.signal, () => undefined, {
        platform: "darwin",
        arch: "arm64",
      }),
    ).rejects.toThrow("darwin/arm64");
  });
});
