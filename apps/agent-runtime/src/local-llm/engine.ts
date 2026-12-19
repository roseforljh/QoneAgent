import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { downloadFileWithProgress, extractArchive } from "../voice/local-whisper.js";

/** llama.cpp 官方稳定版 v1.2.0 的 nightly-tag.txt 对应构建号（2026-12-16 发布）。 */
export const LLAMA_CPP_RELEASE_TAG = "b13368";
export const LLAMA_SERVER_EXE_NAME = "llama-server.exe";

const MANIFEST_FILE_NAME = "install-manifest.json";

export type EngineVariant = "vulkan" | "cpu";

export interface EngineAssetSpec {
  readonly variant: EngineVariant;
  readonly tag: string;
  readonly assetName: string;
  readonly url: string;
  readonly size: number;
  readonly sha256: string;
}

/**
 * Windows x64 官方预编译包清单（SHA-256 来自 GitHub Release asset digest）。
 * Vulkan 包仅约 29.3 MiB，同时内置 ggml-vulkan.dll 与多档 ggml-cpu-*.dll，
 * 可在 NVIDIA/AMD/Intel 独显或纯 CPU 模式下运行且无需用户另装 CUDA。
 */
export const LLAMA_CPP_WIN_X64_ASSETS: Readonly<Record<EngineVariant, EngineAssetSpec>> = {
  vulkan: {
    variant: "vulkan",
    tag: LLAMA_CPP_RELEASE_TAG,
    assetName: `llama-${LLAMA_CPP_RELEASE_TAG}-bin-win-vulkan-x64.zip`,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_CPP_RELEASE_TAG}/llama-${LLAMA_CPP_RELEASE_TAG}-bin-win-vulkan-x64.zip`,
    size: 30_696_248,
    sha256: "77549767d85ad0fa04d8c5823394baad7b24ee032e2f444b065c65d51e125a07",
  },
  cpu: {
    variant: "cpu",
    tag: LLAMA_CPP_RELEASE_TAG,
    assetName: `llama-${LLAMA_CPP_RELEASE_TAG}-bin-win-cpu-x64.zip`,
    url: `https://github.com/ggml-org/llama.cpp/releases/download/${LLAMA_CPP_RELEASE_TAG}/llama-${LLAMA_CPP_RELEASE_TAG}-bin-win-cpu-x64.zip`,
    size: 27_446_602,
    sha256: "6ddc1b22f4d41c191097cb1474e6ccc64d76f006c2b178cb04c61e64cddc103f",
  },
};

interface ManifestFileEntry {
  size: number;
  sha256: string;
}

interface EngineInstallManifest {
  tag: string;
  variant: EngineVariant;
  assetName: string;
  archiveSha256: string;
  archiveSize: number;
  exeRelPath: string;
  files: Record<string, ManifestFileEntry>;
}

export interface EnsureEngineOptions {
  /** 仅用于测试注入，默认使用全局 fetch（运行时已接入 system-proxy）。 */
  fetchImpl?: typeof fetch;
  /** 仅用于测试覆盖平台/架构/Vulkan 探测结果。 */
  platform?: NodeJS.Platform;
  arch?: string;
  hasVulkan?: boolean;
  /** 仅用于测试覆盖资产清单。 */
  assets?: Readonly<Record<EngineVariant, EngineAssetSpec>>;
  /** 为 false 时仅校验本地已安装引擎，缺失或损坏直接报错，不触发网络下载。 */
  allowDownload?: boolean;
}

interface VerifiedEngineEntry {
  assetKey: string;
  files: Record<string, { size: number; mtimeMs: number; ctimeMs: number; ino: number }>;
}

const activeInstalls = new Map<string, Promise<string>>();
// ponytail: 同进程内按资产元数据 + lstat 快照缓存校验结果，跳过每次启动重复哈希 ~65MB 二进制；极端同 size/mtime 原地篡改需重启进程重验。
const verifiedCache = new Map<string, VerifiedEngineEntry>();

function assetCacheKey(asset: EngineAssetSpec): string {
  return `${asset.tag}|${asset.variant}|${asset.assetName}|${asset.size}|${asset.sha256}`;
}

async function snapshotBinaryStats(dir: string, signal: AbortSignal): Promise<VerifiedEngineEntry["files"] | undefined> {
  const files: VerifiedEngineEntry["files"] = {};
  for (const name of await readdir(dir)) {
    signal.throwIfAborted();
    if (name !== LLAMA_SERVER_EXE_NAME && !name.toLowerCase().endsWith(".dll")) continue;
    const info = await lstat(path.join(dir, name));
    if (!info.isFile()) return undefined;
    files[name] = { size: info.size, mtimeMs: info.mtimeMs, ctimeMs: info.ctimeMs, ino: info.ino };
  }
  return files[LLAMA_SERVER_EXE_NAME] ? files : undefined;
}

/** 检查 Windows 系统目录是否存在显卡驱动提供的 Vulkan 加载器 vulkan-1.dll。 */
export function hasSystemVulkanLoader(): boolean {
  if (process.platform !== "win32") return false;
  const sysRoot = process.env.SystemRoot || process.env.windir || "C:\\Windows";
  return existsSync(path.join(sysRoot, "System32", "vulkan-1.dll"));
}

/** 优先选择同时支持 Vulkan 与 CPU 的单包，缺失 vulkan-1.dll 时降级为纯 CPU 包。 */
export function selectEngineVariant(hasVulkan: boolean = hasSystemVulkanLoader()): EngineVariant {
  return hasVulkan ? "vulkan" : "cpu";
}

/** 流式计算文件 SHA-256（小写十六进制），避免大文件占用双倍内存。 */
export async function sha256File(filePath: string, signal?: AbortSignal): Promise<string> {
  signal?.throwIfAborted();
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(filePath, { signal })) hash.update(chunk);
  return hash.digest("hex");
}

/** Both pinned Windows archives put the server and its DLLs at the root. Never execute a path taken from the cache. */
async function engineManifest(dir: string, asset: EngineAssetSpec, signal: AbortSignal): Promise<EngineInstallManifest> {
  const files: Record<string, ManifestFileEntry> = {};
  for (const name of await readdir(dir)) {
    if (name !== LLAMA_SERVER_EXE_NAME && !name.toLowerCase().endsWith(".dll")) continue;
    const file = path.join(dir, name);
    const info = await lstat(file);
    if (!info.isFile()) throw new Error("Invalid llama.cpp binary: " + name);
    files[name] = { size: info.size, sha256: await sha256File(file, signal) };
  }
  if (!files[LLAMA_SERVER_EXE_NAME]) throw new Error("Missing " + LLAMA_SERVER_EXE_NAME);
  return {
    tag: asset.tag, variant: asset.variant, assetName: asset.assetName, archiveSha256: asset.sha256,
    archiveSize: asset.size, exeRelPath: LLAMA_SERVER_EXE_NAME, files,
  };
}

async function installEngine(
  targetDir: string,
  asset: EngineAssetSpec,
  signal: AbortSignal,
  onProgress: (received: number, total: number) => void,
  fetchImpl: typeof fetch,
  allowDownload: boolean,
): Promise<string> {
  signal.throwIfAborted();

  const exe = path.join(targetDir, LLAMA_SERVER_EXE_NAME);
  const cacheKey = assetCacheKey(asset);
  const cached = verifiedCache.get(targetDir);
  if (cached?.assetKey === cacheKey) {
    try {
      const currentStats = await snapshotBinaryStats(targetDir, signal);
      if (currentStats && isDeepStrictEqual(cached.files, currentStats)) return exe;
    } catch { signal.throwIfAborted(); }
    verifiedCache.delete(targetDir);
  }
  try {
    const manifest = JSON.parse(await readFile(path.join(targetDir, MANIFEST_FILE_NAME), "utf8"));
    if (isDeepStrictEqual(manifest, await engineManifest(targetDir, asset, signal))) {
      const stats = await snapshotBinaryStats(targetDir, signal);
      if (stats) verifiedCache.set(targetDir, { assetKey: cacheKey, files: stats });
      return exe;
    }
  } catch { signal.throwIfAborted(); } // Missing or corrupt cache: reinstall from the pinned archive.

  if (!allowDownload) {
    throw new Error(`llama.cpp 引擎未安装或校验失败：${targetDir}`);
  }

  const engineParent = path.dirname(targetDir);
  await mkdir(engineParent, { recursive: true });
  // 暂存目录放在同一卷下，确保后续 rename 原子替换不会跨盘失败
  const stagingDir = await mkdtemp(path.join(engineParent, `.staging-${asset.variant}-`));
  const archivePath = path.join(stagingDir, asset.assetName);
  const unpackedDir = path.join(stagingDir, "unpacked");

  try {
    await downloadFileWithProgress(asset.url, archivePath, fetchImpl, signal, (downloaded, total) => {
      onProgress(downloaded, total && total > 0 ? total : asset.size);
    });
    signal.throwIfAborted();

    const archiveInfo = await lstat(archivePath);
    if (!archiveInfo.isFile() || archiveInfo.size !== asset.size) {
      throw new Error(`引擎压缩包大小校验失败：期望 ${asset.size} 字节，实际 ${archiveInfo.size} 字节`);
    }
    const actualSha256 = await sha256File(archivePath, signal);
    if (actualSha256.toLowerCase() !== asset.sha256.toLowerCase()) {
      throw new Error(`引擎压缩包 SHA-256 校验失败：期望 ${asset.sha256}，实际 ${actualSha256}`);
    }

    await extractArchive(archivePath, unpackedDir);
    signal.throwIfAborted();

    const manifest = await engineManifest(unpackedDir, asset, signal);
    signal.throwIfAborted();
    await writeFile(path.join(unpackedDir, MANIFEST_FILE_NAME), JSON.stringify(manifest, null, 2), "utf8");

    // Windows 下 rename 不能覆盖非空目录，先将旧/损坏目录移至临时备份再原子替换
    let backupDir: string | undefined;
    if (existsSync(targetDir)) {
      backupDir = path.join(engineParent, `.old-${asset.variant}-${randomUUID()}`);
      await rename(targetDir, backupDir);
    }
    try {
      await rename(unpackedDir, targetDir);
    } catch (err) {
      if (backupDir && existsSync(backupDir) && !existsSync(targetDir)) {
        await rename(backupDir, targetDir).catch(() => undefined);
      }
      throw err;
    }
    if (backupDir) {
      await rm(backupDir, { recursive: true, force: true }).catch(() => undefined);
    }

    const stats = await snapshotBinaryStats(targetDir, signal);
    if (stats) verifiedCache.set(targetDir, { assetKey: cacheKey, files: stats });
    return exe;
  } finally {
    await rm(stagingDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * 确保官方 llama.cpp Windows x64 引擎已下载、校验并解压至 `<root>/engine/<variant>`。
 * 已安装且完整性校验通过时直接复用返回 llama-server.exe 绝对路径。
 */
export async function ensureEngine(
  root: string,
  signal: AbortSignal,
  onProgress: (received: number, total: number) => void,
  options?: EnsureEngineOptions,
): Promise<string> {
  signal.throwIfAborted();
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  if (platform !== "win32" || arch !== "x64") {
    throw new Error(`当前平台 (${platform}/${arch}) 暂不支持自动安装 llama.cpp Windows x64 引擎`);
  }

  const assets = options?.assets ?? LLAMA_CPP_WIN_X64_ASSETS;
  const variant = selectEngineVariant(options?.hasVulkan);
  const asset = assets[variant];
  const targetDir = path.join(path.resolve(root), "engine", variant);
  const fetchImpl = options?.fetchImpl ?? fetch;
  const allowDownload = options?.allowDownload ?? true;

  if (!allowDownload) {
    if (activeInstalls.has(targetDir)) throw new Error(`llama.cpp 引擎正在安装中：${targetDir}`);
    return installEngine(targetDir, asset, signal, onProgress, fetchImpl, false);
  }

  const inflight = activeInstalls.get(targetDir);
  if (inflight) return inflight;

  const task = installEngine(targetDir, asset, signal, onProgress, fetchImpl, true).finally(() => {
    activeInstalls.delete(targetDir);
  });
  activeInstalls.set(targetDir, task);
  return task;
}
