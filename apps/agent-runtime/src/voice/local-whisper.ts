import { execFile, spawn } from "node:child_process";
import { createWriteStream } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, readdir, rename, rm, stat, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  LOCAL_WHISPER_BACKENDS,
  LOCAL_WHISPER_BACKEND_SPECS,
  LOCAL_WHISPER_MODELS,
  type LocalWhisperBackend,
  type LocalWhisperGpuInfo,
  type LocalWhisperMirror,
  type LocalWhisperModelId,
  type VoiceLocalConfig,
  type VoiceLocalStatusInfo,
  type VoiceProgressInfo,
} from "@qone/protocol";
import { qoneDataDir, qoneTemporaryDir } from "@qone/shared";
import {
  disposeWhisperWarmServer,
  disposeWhisperWarmServerIfMatches,
  tryTranscribeWithWhisperWarmWorker,
  warmLocalWhisperSpec,
} from "./local-whisper-warm.js";

export { disposeWhisperWarmServer };

const execFileAsync = promisify(execFile);

const FALLBACK_RELEASE_TAG = "b5907";
const MIN_VALID_MODEL_BYTES = 1_000_000;
const BACKEND_DIR_SET = new Set<string>(LOCAL_WHISPER_BACKENDS);

let cachedGpuInfo: LocalWhisperGpuInfo | null | undefined;

export function voiceWhisperRootDir(): string {
  return path.join(qoneDataDir(), "voice", "whisper");
}

export function voiceWhisperBinDir(): string {
  return path.join(voiceWhisperRootDir(), "bin");
}

/** 按计算后端隔离引擎目录，切换 CPU / OpenBLAS / CUDA 时互不覆盖。 */
export function voiceWhisperBackendBinDir(backend: LocalWhisperBackend): string {
  return path.join(voiceWhisperBinDir(), backend);
}

export function voiceWhisperModelsDir(): string {
  return path.join(voiceWhisperRootDir(), "models");
}

export function normalizeComputeBackend(backend?: LocalWhisperBackend): LocalWhisperBackend {
  return backend && BACKEND_DIR_SET.has(backend) ? backend : "cpu";
}

export function localModelSpec(modelId: LocalWhisperModelId) {
  return LOCAL_WHISPER_MODELS.find((m) => m.id === modelId) ?? LOCAL_WHISPER_MODELS[1]!;
}

export function localModelFilePath(modelId: LocalWhisperModelId): string {
  return path.join(voiceWhisperModelsDir(), localModelSpec(modelId).fileName);
}

/** 解析 nvidia-smi CSV 输出并按驱动版本推荐 CUDA 后端（驱动 >= 550 推荐 CUDA 12.4，否则 CUDA 11.8）。 */
export function parseNvidiaSmiOutput(stdout: string): LocalWhisperGpuInfo | undefined {
  const firstLine = stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean);
  if (!firstLine) return undefined;
  const parts = firstLine.split(",").map((part) => part.trim());
  const name = parts[0];
  if (!name) return undefined;
  const rawVram = parts[1] ? Number.parseFloat(parts[1]) : Number.NaN;
  const vramMB = Number.isFinite(rawVram) && rawVram > 0 ? Math.round(rawVram) : undefined;
  const driverVersion = parts[2] || undefined;
  const driverMajor = driverVersion ? Number.parseInt(driverVersion.split(".")[0] ?? "", 10) : Number.NaN;
  const recommendedBackend: LocalWhisperBackend = Number.isFinite(driverMajor) && driverMajor < 550 ? "cuda-11" : "cuda-12";
  return {
    vendor: "nvidia",
    name,
    ...(vramMB ? { vramMB } : {}),
    ...(driverVersion ? { driverVersion } : {}),
    recommendedBackend,
  };
}

/** 轻量探测本机 NVIDIA 独立显卡（结果缓存在当前进程生命周期内，静默降级）。 */
export async function detectLocalGpu(): Promise<LocalWhisperGpuInfo | undefined> {
  if (cachedGpuInfo !== undefined) return cachedGpuInfo ?? undefined;
  try {
    const { stdout } = await execFileAsync(
      "nvidia-smi",
      ["--query-gpu=name,memory.total,driver_version", "--format=csv,noheader,nounits"],
      { windowsHide: true, timeout: 1_500 },
    );
    const parsed = parseNvidiaSmiOutput(stdout);
    cachedGpuInfo = parsed ?? null;
    return parsed;
  } catch {
    cachedGpuInfo = null;
    return undefined;
  }
}

/** 根据当前平台、架构与所选计算后端选择 whisper.cpp 官方预编译压缩包名称。 */
export function whisperAssetName(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  backend: LocalWhisperBackend = "cpu",
): string | undefined {
  if (platform === "win32") {
    if (arch === "x64") {
      if (backend === "cuda-12") return "whisper-bin-win-cuda-12.4.0-x64.zip";
      if (backend === "cuda-11") return "whisper-bin-win-cuda-11.8.0-x64.zip";
      if (backend === "blas") return "whisper-blas-bin-x64.zip";
      return "whisper-bin-x64.zip";
    }
    if (arch === "arm64") {
      return backend === "cpu" ? "whisper-bin-win-cpu-arm64.zip" : undefined;
    }
    if (arch === "ia32") {
      if (backend === "blas") return "whisper-blas-bin-Win32.zip";
      return backend === "cpu" ? "whisper-bin-Win32.zip" : undefined;
    }
    return undefined;
  }
  if (platform === "linux") {
    if (backend !== "cpu") return undefined;
    if (arch === "x64") return "whisper-bin-ubuntu-x64.tar.gz";
    if (arch === "arm64") return "whisper-bin-ubuntu-arm64.tar.gz";
    return undefined;
  }
  return undefined;
}

/** 当前系统支持自动下载预编译包的计算后端列表。 */
export function supportedLocalBackends(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): LocalWhisperBackend[] {
  return LOCAL_WHISPER_BACKENDS.filter((backend) => Boolean(whisperAssetName(platform, arch, backend)));
}

async function isExecutable(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function findBinaryRecursive(
  dir: string,
  names: readonly string[],
  depth = 0,
  skipTopLevelDirs?: ReadonlySet<string>,
): Promise<string | undefined> {
  if (depth > 3) return undefined;
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
  if (!entries) return undefined;
  // 严格按 names 优先级查找，避免字母序靠前的废弃包装程序 main.exe 抢占 whisper-cli.exe
  for (const name of names) {
    const match = entries.find((entry) => entry.isFile() && entry.name === name);
    if (match) {
      const full = path.join(dir, match.name);
      if (await isExecutable(full)) return full;
    }
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (depth === 0 && skipTopLevelDirs?.has(entry.name)) continue;
      const nested = await findBinaryRecursive(path.join(dir, entry.name), names, depth + 1);
      if (nested) return nested;
    }
  }
  return undefined;
}

/** 查找 Qone 内置安装目录中指定计算后端对应的 whisper-cli。 */
async function resolveBundledWhisperBinary(backend: LocalWhisperBackend): Promise<string | undefined> {
  const names = process.platform === "win32" ? ["whisper-cli.exe", "main.exe"] : ["whisper-cli", "whisper-cpp"];
  for (const name of names) {
    const dedicated = await findBinaryRecursive(voiceWhisperBackendBinDir(backend), [name]);
    if (dedicated) return dedicated;
  }
  // 兼容旧版未分目录直接解压到 voice/whisper/bin/ 的 CPU 引擎
  if (backend === "cpu") {
    for (const name of names) {
      const legacy = await findBinaryRecursive(voiceWhisperBinDir(), [name], 0, BACKEND_DIR_SET);
      if (legacy) return legacy;
    }
  }
  return undefined;
}

/** 按优先级定位 whisper-cli：用户自定义路径 -> 对应后端内置目录 -> 系统 PATH（仅 CPU 后端）。 */
export async function resolveWhisperBinary(
  customPath?: string,
  backend: LocalWhisperBackend = "cpu",
): Promise<string | undefined> {
  if (customPath?.trim()) {
    const resolved = path.resolve(customPath.trim());
    if (await isExecutable(resolved)) return resolved;
  }
  const bundled = await resolveBundledWhisperBinary(backend);
  if (bundled) return bundled;

  if (backend === "cpu") {
    const names = process.platform === "win32" ? ["whisper-cli.exe", "main.exe"] : ["whisper-cli", "whisper-cpp"];
    const pathEnv = process.env.PATH ?? process.env.Path ?? "";
    for (const name of names) {
      for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
        const candidate = path.join(dir, name);
        if (await isExecutable(candidate)) return candidate;
      }
    }
  }
  return undefined;
}

export async function listInstalledLocalBackends(): Promise<LocalWhisperBackend[]> {
  const installed: LocalWhisperBackend[] = [];
  for (const backend of LOCAL_WHISPER_BACKENDS) {
    if (await resolveBundledWhisperBinary(backend)) installed.push(backend);
  }
  return installed;
}

export async function directorySizeBytes(targetPath: string): Promise<number> {
  const info = await stat(targetPath).catch(() => undefined);
  if (!info) return 0;
  if (info.isFile()) return info.size;
  if (!info.isDirectory()) return 0;
  const entries = await readdir(targetPath, { withFileTypes: true }).catch(() => []);
  let total = 0;
  for (const entry of entries) {
    total += await directorySizeBytes(path.join(targetPath, entry.name));
  }
  return total;
}

export async function listInstalledLocalModels(): Promise<LocalWhisperModelId[]> {
  const installed: LocalWhisperModelId[] = [];
  for (const spec of LOCAL_WHISPER_MODELS) {
    if (spec.engine !== "whisper") continue;
    const file = path.join(voiceWhisperModelsDir(), spec.fileName);
    try {
      const info = await stat(file);
      if (info.isFile() && info.size >= MIN_VALID_MODEL_BYTES) installed.push(spec.id);
    } catch { /* 未下载 */ }
  }
  return installed;
}

export async function listInstalledWhisperModelItems(): Promise<Array<{ id: LocalWhisperModelId; sizeBytes: number }>> {
  const items: Array<{ id: LocalWhisperModelId; sizeBytes: number }> = [];
  for (const spec of LOCAL_WHISPER_MODELS) {
    if (spec.engine !== "whisper") continue;
    const file = path.join(voiceWhisperModelsDir(), spec.fileName);
    const info = await stat(file).catch(() => undefined);
    if (info?.isFile() && info.size >= MIN_VALID_MODEL_BYTES) {
      items.push({ id: spec.id, sizeBytes: info.size });
    }
  }
  return items;
}

export async function listInstalledWhisperEngineItems(): Promise<Array<{ backend: LocalWhisperBackend; sizeBytes: number }>> {
  const items: Array<{ backend: LocalWhisperBackend; sizeBytes: number }> = [];
  for (const backend of LOCAL_WHISPER_BACKENDS) {
    const bin = await resolveBundledWhisperBinary(backend);
    if (!bin) continue;
    const dir = voiceWhisperBackendBinDir(backend);
    let sizeBytes = await directorySizeBytes(dir);
    if (sizeBytes === 0 && backend === "cpu") {
      // 兼容旧版直接放在 bin/ 根目录的 CPU 文件
      const entries = await readdir(voiceWhisperBinDir(), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (BACKEND_DIR_SET.has(entry.name)) continue;
        sizeBytes += await directorySizeBytes(path.join(voiceWhisperBinDir(), entry.name));
      }
    }
    items.push({ backend, sizeBytes });
  }
  return items;
}

export async function deleteLocalWhisperEngine(backend: LocalWhisperBackend): Promise<void> {
  disposeWhisperWarmServerIfMatches({ binaryDir: voiceWhisperBackendBinDir(backend) });
  await rm(voiceWhisperBackendBinDir(backend), { recursive: true, force: true }).catch(() => undefined);
  if (backend === "cpu") {
    disposeWhisperWarmServerIfMatches({ binaryDir: voiceWhisperBinDir() });
    // 清理旧版未分目录解压在 bin/ 根目录的 CPU 引擎文件
    const entries = await readdir(voiceWhisperBinDir(), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (BACKEND_DIR_SET.has(entry.name)) continue;
      await rm(path.join(voiceWhisperBinDir(), entry.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

export async function resolveLocalModelPath(config: VoiceLocalConfig): Promise<string | undefined> {
  if (config.modelPath?.trim()) {
    const custom = path.resolve(config.modelPath.trim());
    try {
      const info = await stat(custom);
      if (info.isFile() && info.size >= MIN_VALID_MODEL_BYTES) return custom;
    } catch { /* ignore */ }
  }
  const candidate = localModelFilePath(config.modelId);
  try {
    const info = await stat(candidate);
    if (info.isFile() && info.size >= MIN_VALID_MODEL_BYTES) return candidate;
  } catch { /* ignore */ }
  return undefined;
}

export async function getLocalWhisperStatus(config: VoiceLocalConfig, downloading: boolean): Promise<VoiceLocalStatusInfo> {
  const activeBackend = normalizeComputeBackend(config.computeBackend);
  const [binaryPath, installedBackends, installedModels, activeModelPath, gpu] = await Promise.all([
    resolveWhisperBinary(config.binaryPath, activeBackend),
    listInstalledLocalBackends(),
    listInstalledLocalModels(),
    resolveLocalModelPath(config),
    detectLocalGpu(),
  ]);
  const supportedBackends = supportedLocalBackends();
  const supported = Boolean(whisperAssetName(process.platform, process.arch, activeBackend) || binaryPath);
  return {
    supported,
    activeBackend,
    installedBackends,
    supportedBackends,
    ...(gpu ? { gpu } : {}),
    binaryInstalled: Boolean(binaryPath),
    binaryPath,
    activeModelInstalled: Boolean(activeModelPath),
    activeModelPath,
    installedModels,
    modelsDir: voiceWhisperModelsDir(),
    downloading,
  };
}

export async function deleteLocalWhisperModel(modelId: LocalWhisperModelId): Promise<void> {
  const file = localModelFilePath(modelId);
  disposeWhisperWarmServerIfMatches({ modelPath: file });
  await unlink(file).catch(() => undefined);
  await unlink(`${file}.part`).catch(() => undefined);
}

async function resolveEngineDownloadUrl(assetName: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string> {
  try {
    const response = await fetchImpl("https://api.github.com/repos/ggml-org/whisper.cpp/releases?per_page=10", {
      headers: { "User-Agent": "QoneAgent", Accept: "application/vnd.github+json" },
      signal: signal ?? AbortSignal.timeout(12_000),
    });
    if (response.ok) {
      const releases = await response.json() as Array<{ assets?: Array<{ name?: string; browser_download_url?: string }> }>;
      for (const release of releases) {
        const asset = release.assets?.find((item) => item.name === assetName && typeof item.browser_download_url === "string");
        if (asset?.browser_download_url) return asset.browser_download_url;
      }
    }
  } catch { /* API 限流或网络波动时回退至已验证的稳定版本 */ }
  return `https://github.com/ggml-org/whisper.cpp/releases/download/${FALLBACK_RELEASE_TAG}/${assetName}`;
}

export function modelDownloadCandidates(modelId: LocalWhisperModelId, mirror: LocalWhisperMirror): string[] {
  const fileName = localModelSpec(modelId).fileName;
  const hfMirror = `https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/${fileName}`;
  const huggingface = `https://huggingface.co/ggerganov/whisper.cpp/resolve/main/${fileName}`;
  if (mirror === "hf-mirror") return [hfMirror];
  if (mirror === "huggingface") return [huggingface];
  return [hfMirror, huggingface];
}

export async function downloadFileWithProgress(
  url: string,
  destination: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  onChunk: (downloaded: number, total?: number) => void,
): Promise<void> {
  const partFile = `${destination}.part`;
  await mkdir(path.dirname(destination), { recursive: true });
  const response = await fetchImpl(url, {
    headers: { "User-Agent": "QoneAgent" },
    redirect: "follow",
    signal,
  });
  if (!response.ok || !response.body) {
    throw new Error(`HTTP ${response.status} (${url})`);
  }
  const contentLength = Number(response.headers.get("content-length") || "0");
  const total = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : undefined;
  let downloaded = 0;
  let lastReport = 0;
  const reader = response.body.getReader();
  // 流式写入临时文件，避免下载 500MB+ 大模型时占用双倍内存
  const fileStream = createWriteStream(partFile);
  const streamError = new Promise<never>((_, reject) => {
    fileStream.once("error", reject);
  });
  const writeChunk = (chunk: Uint8Array) => new Promise<void>((resolve, reject) => {
    if (fileStream.write(chunk)) {
      resolve();
      return;
    }
    const onDrain = () => {
      fileStream.off("error", onErr);
      resolve();
    };
    const onErr = (err: Error) => {
      fileStream.off("drain", onDrain);
      reject(err);
    };
    fileStream.once("drain", onDrain);
    fileStream.once("error", onErr);
  });
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), streamError]);
      if (done) break;
      if (value && value.byteLength > 0) {
        await writeChunk(value);
        downloaded += value.byteLength;
        const now = Date.now();
        if (now - lastReport >= 120) {
          lastReport = now;
          onChunk(downloaded, total);
        }
      }
    }
    onChunk(downloaded, total);
    await new Promise<void>((resolve, reject) => {
      fileStream.once("error", reject);
      fileStream.end(() => resolve());
    });
    await rename(partFile, destination);
  } catch (error) {
    reader.cancel().catch(() => undefined);
    fileStream.destroy();
    await unlink(partFile).catch(() => undefined);
    throw error;
  }
}

export async function extractArchive(archivePath: string, targetDir: string): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  try {
    // Windows 10/11 与 Linux/macOS 均内置 bsdtar/tar，可直接解压 .zip 与 .tar.gz
    await execFileAsync("tar", ["-xf", archivePath, "-C", targetDir], { windowsHide: true, timeout: 60_000 });
    return;
  } catch {
    if (process.platform === "win32" && archivePath.endsWith(".zip")) {
      await execFileAsync(
        "powershell.exe",
        ["-NoProfile", "-Command", `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${targetDir.replace(/'/g, "''")}' -Force`],
        { windowsHide: true, timeout: 60_000 },
      );
      return;
    }
    throw new Error("解压本地语音引擎压缩包失败，请检查磁盘权限");
  }
}

export interface InstallLocalWhisperOptions {
  requestId: string;
  modelId: LocalWhisperModelId;
  computeBackend?: LocalWhisperBackend;
  mirror: LocalWhisperMirror;
  customBinaryPath?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: VoiceProgressInfo) => void;
}

/** 一键下载并就绪内置 whisper.cpp 引擎与指定 GGML 模型。 */
export async function installLocalWhisper(options: InstallLocalWhisperOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const backend = normalizeComputeBackend(options.computeBackend);
  const backendSpec = LOCAL_WHISPER_BACKEND_SPECS.find((item) => item.id === backend);
  const emit = (patch: Omit<VoiceProgressInfo, "requestId" | "modelId">) => {
    options.onProgress?.({ requestId: options.requestId, modelId: options.modelId, ...patch });
  };

  let binaryPath = await resolveWhisperBinary(options.customBinaryPath, backend);
  if (!binaryPath) {
    const assetName = whisperAssetName(process.platform, process.arch, backend);
    if (!assetName) {
      throw new Error(`当前平台 (${process.platform}/${process.arch}) 暂不支持自动下载 ${backendSpec?.labelZh ?? backend}，请改选 CPU 或手动填写 whisper-cli 路径`);
    }
    emit({ stage: "manifest", message: "正在获取本地语音引擎版本信息…", percent: 2 });
    const url = await resolveEngineDownloadUrl(assetName, fetchImpl, options.signal);
    const tmpDir = await mkdtemp(path.join(qoneTemporaryDir(), "qone-whisper-bin-"));
    const archivePath = path.join(tmpDir, assetName);
    const engineLabel = backendSpec ? `${backendSpec.labelZh} 引擎（仅首次下载，后续换模型复用）` : "whisper.cpp 本地引擎";
    try {
      emit({ stage: "downloading-engine", message: `1/2 正在下载 ${engineLabel}…`, percent: 0 });
      await downloadFileWithProgress(url, archivePath, fetchImpl, options.signal, (downloaded, total) => {
        const pct = total ? Math.min(99, Math.round((downloaded / total) * 100)) : undefined;
        emit({
          stage: "downloading-engine",
          message: `1/2 正在下载 ${engineLabel}…`,
          percent: pct,
          downloadedBytes: downloaded,
          totalBytes: total,
        });
      });
      emit({ stage: "extracting", message: "正在解压语音引擎…", percent: 99 });
      const binDir = voiceWhisperBackendBinDir(backend);
      await rm(binDir, { recursive: true, force: true });
      await extractArchive(archivePath, binDir);
      binaryPath = await resolveWhisperBinary(options.customBinaryPath, backend);
      if (!binaryPath) throw new Error("解压完成后未找到 whisper-cli 可执行文件");
      if (process.platform !== "win32") await chmod(binaryPath, 0o755).catch(() => undefined);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  const modelDestination = localModelFilePath(options.modelId);
  const existing = await stat(modelDestination).catch(() => undefined);
  if (!existing?.isFile() || existing.size < MIN_VALID_MODEL_BYTES) {
    const urls = modelDownloadCandidates(options.modelId, options.mirror);
    const spec = localModelSpec(options.modelId);
    let lastError: unknown;
    for (let i = 0; i < urls.length; i++) {
      const url = urls[i]!;
      try {
        emit({ stage: "downloading-model", message: `正在下载模型 ${spec.labelZh}（约 ${spec.sizeMB} MB）…`, percent: 0 });
        await downloadFileWithProgress(url, modelDestination, fetchImpl, options.signal, (downloaded, total) => {
          const pct = total ? Math.min(99, Math.round((downloaded / total) * 100)) : undefined;
          emit({
            stage: "downloading-model",
            message: `正在下载模型 ${spec.labelZh}…`,
            percent: pct,
            downloadedBytes: downloaded,
            totalBytes: total,
          });
        });
        lastError = undefined;
        break;
      } catch (error) {
        if (options.signal?.aborted) throw error;
        lastError = error;
      }
    }
    if (lastError) {
      throw new Error(`下载本地模型失败：${lastError instanceof Error ? lastError.message : String(lastError)}`);
    }
  }

  emit({ stage: "done", message: "本地语音模型已就绪", percent: 100 });
}

const CJK_HALFWIDTH_PUNCT: Record<string, string> = {
  ",": "，",
  "?": "？",
  "!": "！",
  ":": "：",
  ";": "；",
};

/**
 * 清理 whisper-cli 输出中的静音标记、多余空白，并将紧贴中文的半角标点规范为全角中文标点。
 * 不改动英文、数字（如 1,000）与 URL（如 https://）中的半角符号。
 */
export function cleanWhisperOutput(raw: string): string {
  return raw
    .replace(/\[(?:BLANK_AUDIO|MUSIC|NOISE|SILENCE|INAUDIBLE|\s*音乐\s*|\s*掌声\s*)\]/gi, " ")
    .replace(/\((?:music|silence|inaudible|applause)\)/gi, " ")
    .replace(/\s+/g, " ")
    .replace(/([\u4e00-\u9fff])\s*([,?!:;])(?=\s*[\u4e00-\u9fff]|$|\s)/g, (_, ch: string, p: string) => `${ch}${CJK_HALFWIDTH_PUNCT[p] ?? p}`)
    .replace(/([，。？！：；])\s+(?=[\u4e00-\u9fff])/g, "$1")
    .trim();
}

/**
 * 规范化传给 whisper-cli --prompt 的热词参数。
 * Windows 版 whisper-cli.exe 使用 ANSI main(int, char**)，通过命令行传入非 ASCII 字符会被 CP936/ANSI 编码转换，
 * 被 whisper.cpp 按 UTF-8 误解码为乱码字节 token，进而破坏 Whisper 标点生成与中文准确率；
 * 因此 Windows 上仅保留纯 ASCII 术语，彻底避免向解码器注入乱码上下文。
 */
export function sanitizeWhisperCliPrompt(prompt: string | undefined, platform: NodeJS.Platform = process.platform): string | undefined {
  const trimmed = prompt?.trim();
  if (!trimmed) return undefined;
  if (platform !== "win32") return trimmed;
  if (/^[\x20-\x7e]+$/.test(trimmed)) return trimmed;
  const asciiTerms = trimmed
    .split(/[,，、;；\n]+/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && /^[\x20-\x7e]+$/.test(part));
  return asciiTerms.length > 0 ? asciiTerms.join(", ") : undefined;
}

export interface LocalTranscribeOptions {
  audioBuffer: Buffer;
  config: VoiceLocalConfig;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
}

export type LocalWhisperTranscribeOptions = LocalTranscribeOptions;

function resolveEffectiveLanguage(language?: string): string {
  const lang = language?.trim();
  return lang && lang !== "auto" ? lang.split("-")[0]!.toLowerCase() : "auto";
}

function resolveEffectiveThreads(threads?: number): number {
  return threads ?? Math.min(8, Math.max(2, Math.floor(os.cpus().length / 2) || 2));
}

/** 静默预热已安装的本地 Whisper 模型；DLL 热服务不可用时限速预读权重缓存，不下载不改配置。 */
export async function prewarmLocalWhisper(options: Omit<LocalWhisperTranscribeOptions, "audioBuffer">): Promise<void> {
  if (options.signal?.aborted) return;
  const backend = normalizeComputeBackend(options.config.computeBackend);
  const isGpuBackend = backend === "cuda-12" || backend === "cuda-11";
  const binaryPath = await resolveWhisperBinary(options.config.binaryPath, backend);
  if (!binaryPath || options.signal?.aborted) return;
  const modelPath = await resolveLocalModelPath(options.config);
  if (!modelPath || options.signal?.aborted) return;
  await warmLocalWhisperSpec({ binaryPath, modelPath, useGpu: isGpuBackend }, options.signal);
}

/** 调用本地 whisper（优先复用常驻 DLL stdio 热进程，否则回退 whisper-cli）对 16kHz WAV 音频执行离线转写。 */
export async function transcribeWithLocalWhisper(options: LocalTranscribeOptions): Promise<string> {
  const backend = normalizeComputeBackend(options.config.computeBackend);
  const isGpuBackend = backend === "cuda-12" || backend === "cuda-11";
  const binaryPath = await resolveWhisperBinary(options.config.binaryPath, backend);
  if (!binaryPath) throw new Error("尚未安装所选加速模式的本地语音引擎，请先在「设置 › 语音」中点击下载");
  const modelPath = await resolveLocalModelPath(options.config);
  if (!modelPath) throw new Error("尚未下载选中的本地语音模型，请先在「设置 › 语音」中下载");

  const effectiveLang = resolveEffectiveLanguage(options.language);
  const threads = resolveEffectiveThreads(options.config.threads);

  const warmText = await tryTranscribeWithWhisperWarmWorker({
    binaryPath,
    modelPath,
    useGpu: isGpuBackend,
    audioBuffer: options.audioBuffer,
    language: effectiveLang,
    prompt: options.prompt,
    threads,
    signal: options.signal,
  });
  if (warmText !== undefined) return cleanWhisperOutput(warmText);

  const tmpDir = await mkdtemp(path.join(qoneTemporaryDir(), "qone-whisper-run-"));
  const wavPath = path.join(tmpDir, "input.wav");
  try {
    await writeFile(wavPath, options.audioBuffer);
    const args = ["-m", modelPath, "-f", wavPath, "-nt", "-np"];
    if (!isGpuBackend) args.push("-ng");
    args.push("-l", effectiveLang);
    args.push("-t", String(threads));

    // 仅在用户主动填写热词时传 --prompt，且在 Windows 上规避 ANSI argv 非 ASCII 乱码毒化标点与识别率。
    const effectivePrompt = sanitizeWhisperCliPrompt(options.prompt);
    if (effectivePrompt) args.push("--prompt", effectivePrompt);

    const stdout = await new Promise<string>((resolve, reject) => {
      const child = spawn(binaryPath, args, {
        cwd: path.dirname(binaryPath),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      let errText = "";
      child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => { errText = (errText + chunk.toString("utf8")).slice(-1200); });
      const onAbort = () => {
        try { child.kill(); } catch { /* ignore */ }
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error("本地语音识别超时"));
      }, 120_000);

      child.once("error", (error) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        if (options.signal?.aborted) {
          reject(new Error("语音转写已取消"));
          return;
        }
        if (code !== 0) {
          const detail = errText.trim() || Buffer.concat(outChunks).toString("utf8").trim().slice(-600);
          const gpuHint = isGpuBackend ? "（若提示 CUDA 驱动不兼容或显存不足，可在设置中改选 CUDA 11.8、较小模型或 CPU 模式）" : "";
          reject(new Error(`本地语音识别失败 (exit ${code})${gpuHint}: ${detail || "请检查模型与引擎是否完整"}`));
          return;
        }
        resolve(Buffer.concat(outChunks).toString("utf8"));
      });
    });

    return cleanWhisperOutput(stdout);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
