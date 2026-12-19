import { spawn, type ChildProcess } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, chmod, copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import {
  LOCAL_WHISPER_MODELS,
  localModelSpecById,
  voiceTranscriptionTimeoutMs,
  type LocalWhisperBackend,
  type LocalWhisperMirror,
  type LocalWhisperModelId,
  type LocalWhisperModelSpec,
  type VoiceLocalConfig,
  type VoiceProgressInfo,
} from "@qone/protocol";
import { qoneDataDir, qoneTemporaryDir } from "@qone/shared";
import { runSherpaProcess, stopSherpaProcess } from "./sherpa-process.js";
import {
  cleanWhisperOutput,
  directorySizeBytes,
  downloadFileWithProgress,
  extractArchive,
  sanitizeWhisperCliPrompt,
} from "./local-whisper.js";

const FALLBACK_SHERPA_TAG = "v2.0.4";
const MIN_VALID_ONNX_BYTES = 1_000_000;
export type SherpaComputeBackend = "cpu" | "cuda-12";
const SHERPA_BACKEND_DIRS = new Set<string>(["cpu", "cuda-12"]);

export function normalizeSherpaBackend(backend?: LocalWhisperBackend): SherpaComputeBackend {
  return backend === "cuda-12" || backend === "cuda-11" ? "cuda-12" : "cpu";
}

export function voiceSherpaRootDir(): string {
  return path.join(qoneDataDir(), "voice", "sherpa");
}

export function voiceSherpaBinDir(): string {
  return path.join(voiceSherpaRootDir(), "bin");
}

export function voiceSherpaBackendBinDir(backend: SherpaComputeBackend): string {
  return path.join(voiceSherpaBinDir(), backend);
}

export function voiceSherpaModelsDir(): string {
  return path.join(voiceSherpaRootDir(), "models");
}

export function localSherpaModelDir(modelId: LocalWhisperModelId): string {
  return path.join(voiceSherpaModelsDir(), modelId);
}

/** 根据操作系统与计算后端返回 sherpa-onnx 官方预编译资产匹配规则（支持 CPU 26MB 与 Win64 CUDA 12 GPU）。 */
export function sherpaAssetPattern(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
  backend: SherpaComputeBackend = "cpu",
): { suffix: string; matchRegex?: RegExp; sizeMB: number } | undefined {
  if (platform === "win32" && arch === "x64") {
    if (backend === "cuda-12") {
      return {
        suffix: "cuda-12.x-cudnn-9.x-onnxruntime1.28.2-win-x64-cuda.tar.bz2",
        matchRegex: /cuda-12\.x-cudnn-9\.x.*win-x64-cuda\.tar\.bz2$/i,
        sizeMB: 579,
      };
    }
    return { suffix: "win-x64-shared-MD-Release-no-tts.tar.bz2", sizeMB: 26 };
  }
  if (backend !== "cpu") return undefined;
  if (platform === "linux" && arch === "x64") {
    return { suffix: "linux-x64-shared-no-tts.tar.bz2", sizeMB: 40 };
  }
  if (platform === "darwin") {
    return { suffix: "osx-universal2-shared-no-tts.tar.bz2", sizeMB: 61 };
  }
  return undefined;
}

export function supportedSherpaBackends(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): SherpaComputeBackend[] {
  const list: SherpaComputeBackend[] = [];
  if (sherpaAssetPattern(platform, arch, "cpu")) list.push("cpu");
  if (sherpaAssetPattern(platform, arch, "cuda-12")) list.push("cuda-12");
  return list;
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    const info = await stat(filePath);
    return info.isFile();
  } catch {
    return false;
  }
}

async function walkFiles(dir: string, depth = 0, maxDepth = 4, skipTopDirs?: ReadonlySet<string>): Promise<string[]> {
  if (depth > maxDepth) return [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => undefined);
  if (!entries) return [];
  const results: string[] = [];
  for (const entry of entries) {
    if (depth === 0 && skipTopDirs?.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isFile()) results.push(full);
    else if (entry.isDirectory()) results.push(...await walkFiles(full, depth + 1, maxDepth));
  }
  return results;
}

export async function resolveSherpaBinary(
  customPath?: string,
  backend: SherpaComputeBackend = "cpu",
): Promise<string | undefined> {
  if (customPath?.trim()) {
    const resolved = path.resolve(customPath.trim());
    if (path.basename(resolved).toLowerCase().includes("sherpa") && await isExecutableFile(resolved)) {
      return resolved;
    }
  }
  const targetName = process.platform === "win32" ? "sherpa-onnx-offline.exe" : "sherpa-onnx-offline";
  const dedicatedFiles = await walkFiles(voiceSherpaBackendBinDir(backend), 0, 3);
  for (const file of dedicatedFiles) {
    if (path.basename(file) === targetName && await isExecutableFile(file)) {
      return file;
    }
  }
  // 兼容旧版直接解压在 voice/sherpa/bin/ 根目录的 CPU 引擎
  if (backend === "cpu") {
    const legacyFiles = await walkFiles(voiceSherpaBinDir(), 0, 3, SHERPA_BACKEND_DIRS);
    for (const file of legacyFiles) {
      if (path.basename(file) === targetName && await isExecutableFile(file)) {
        return file;
      }
    }
  }
  return undefined;
}

interface ResolvedSherpaModelFiles {
  rootDir: string;
  modelFile?: string;
  tokensFile?: string;
  convFrontendFile?: string;
  encoderFile?: string;
  decoderFile?: string;
  joinerFile?: string;
  tokenizerDir?: string;
  encoderAdaptorFile?: string;
  embeddingFile?: string;
  llmFile?: string;
}

/** 扫描解压后的 sherpa-onnx 模型目录，定位推理所需的 ONNX 与词表文件。 */
export async function resolveSherpaModelFiles(
  modelId: LocalWhisperModelId,
): Promise<ResolvedSherpaModelFiles | undefined> {
  const spec = localModelSpecById(modelId);
  if (spec.engine !== "sherpa") return undefined;
  const rootDir = localSherpaModelDir(modelId);
  const files = await walkFiles(rootDir, 0, 3);
  if (files.length === 0) return undefined;

  const findByPattern = (re: RegExp) => files.find((f) => re.test(path.basename(f).toLowerCase()));
  const checkBig = async (file?: string) => {
    if (!file) return undefined;
    const info = await stat(file).catch(() => undefined);
    return info?.isFile() && info.size >= MIN_VALID_ONNX_BYTES ? file : undefined;
  };

  if (spec.sherpaKind === "sense-voice") {
    const modelFile = await checkBig(findByPattern(/^model\.int8\.onnx$/) ?? findByPattern(/^model\.onnx$/));
    const tokensFile = findByPattern(/^tokens\.txt$/);
    if (!modelFile || !tokensFile) return undefined;
    return { rootDir, modelFile, tokensFile };
  }

  if (spec.sherpaKind === "qwen3-asr") {
    const convFrontendFile = await checkBig(findByPattern(/^conv_frontend.*\.onnx$/));
    const encoderFile = await checkBig(findByPattern(/^encoder.*\.onnx$/));
    const decoderFile = await checkBig(findByPattern(/^decoder.*\.onnx$/));
    const vocabFile = findByPattern(/^(?:vocab\.json|tokenizer\.json|merges\.txt)$/);
    const tokenizerDir = vocabFile ? path.dirname(vocabFile) : undefined;
    if (!convFrontendFile || !encoderFile || !decoderFile || !tokenizerDir) return undefined;
    return { rootDir, convFrontendFile, encoderFile, decoderFile, tokenizerDir };
  }

  if (spec.sherpaKind === "funasr-nano") {
    const encoderAdaptorFile = await checkBig(findByPattern(/^encoder_adaptor.*\.onnx$/));
    const embeddingFile = await checkBig(findByPattern(/^embedding.*\.onnx$/));
    const llmFile = await checkBig(findByPattern(/^llm.*\.onnx$/));
    const vocabFile = findByPattern(/^vocab\.json$/);
    const tokenizerDir = vocabFile ? path.dirname(vocabFile) : undefined;
    if (!encoderAdaptorFile || !embeddingFile || !llmFile || !tokenizerDir) return undefined;
    return { rootDir, encoderAdaptorFile, embeddingFile, llmFile, tokenizerDir };
  }

  if (spec.sherpaKind === "parakeet-tdt") {
    const encoderFile = await checkBig(findByPattern(/^encoder.*\.onnx$/));
    const decoderFile = await checkBig(findByPattern(/^decoder.*\.onnx$/));
    const joinerFile = await checkBig(findByPattern(/^joiner.*\.onnx$/));
    const tokensFile = findByPattern(/^tokens\.txt$/);
    if (!encoderFile || !decoderFile || !joinerFile || !tokensFile) return undefined;
    return { rootDir, encoderFile, decoderFile, joinerFile, tokensFile };
  }

  return undefined;
}

export async function listInstalledSherpaModelItems(): Promise<Array<{ id: LocalWhisperModelId; sizeBytes: number }>> {
  const items: Array<{ id: LocalWhisperModelId; sizeBytes: number }> = [];
  for (const spec of LOCAL_WHISPER_MODELS) {
    if (spec.engine !== "sherpa") continue;
    const resolved = await resolveSherpaModelFiles(spec.id);
    if (!resolved) continue;
    const sizeBytes = await directorySizeBytes(resolved.rootDir);
    items.push({ id: spec.id, sizeBytes });
  }
  return items;
}

export async function listInstalledSherpaEngineItems(): Promise<Array<{ backend: SherpaComputeBackend; sizeBytes: number }>> {
  const items: Array<{ backend: SherpaComputeBackend; sizeBytes: number }> = [];
  for (const backend of ["cpu", "cuda-12"] as const) {
    const bin = await resolveSherpaBinary(undefined, backend);
    if (!bin) continue;
    let sizeBytes = await directorySizeBytes(voiceSherpaBackendBinDir(backend));
    if (sizeBytes === 0 && backend === "cpu") {
      const entries = await readdir(voiceSherpaBinDir(), { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (SHERPA_BACKEND_DIRS.has(entry.name)) continue;
        sizeBytes += await directorySizeBytes(path.join(voiceSherpaBinDir(), entry.name));
      }
    }
    items.push({ backend, sizeBytes });
  }
  return items;
}

export async function deleteLocalSherpaModel(modelId: LocalWhisperModelId): Promise<void> {
  await rm(localSherpaModelDir(modelId), { recursive: true, force: true }).catch(() => undefined);
}

export async function deleteLocalSherpaEngine(backend: SherpaComputeBackend = "cpu"): Promise<void> {
  await rm(voiceSherpaBackendBinDir(backend), { recursive: true, force: true }).catch(() => undefined);
  if (backend === "cpu") {
    const entries = await readdir(voiceSherpaBinDir(), { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (SHERPA_BACKEND_DIRS.has(entry.name)) continue;
      await rm(path.join(voiceSherpaBinDir(), entry.name), { recursive: true, force: true }).catch(() => undefined);
    }
  }
}

async function resolveSherpaEngineUrl(
  asset: { suffix: string; matchRegex?: RegExp },
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<string> {
  try {
    const response = await fetchImpl("https://api.github.com/repos/k2-fsa/sherpa-onnx/releases/latest", {
      headers: { "User-Agent": "QoneAgent", Accept: "application/vnd.github+json" },
      signal: signal ?? AbortSignal.timeout(12_000),
    });
    if (response.ok) {
      const release = await response.json() as {
        tag_name?: string;
        assets?: Array<{ name?: string; browser_download_url?: string }>;
      };
      const match = release.assets?.find((item) => {
        if (!item.name || !item.browser_download_url) return false;
        return asset.matchRegex ? asset.matchRegex.test(item.name) : item.name.endsWith(asset.suffix);
      });
      if (match?.browser_download_url) return match.browser_download_url;
    }
  } catch { /* 回退固定验证过的版本 */ }
  return `https://github.com/k2-fsa/sherpa-onnx/releases/download/${FALLBACK_SHERPA_TAG}/sherpa-onnx-${FALLBACK_SHERPA_TAG}-${asset.suffix}`;
}

async function hasDllAvailable(dllName: string, localDir: string): Promise<boolean> {
  const localPath = path.join(localDir, dllName);
  if (await stat(localPath).then((s) => s.isFile()).catch(() => false)) return true;
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    if (await stat(path.join(dir, dllName)).then((s) => s.isFile()).catch(() => false)) return true;
  }
  return false;
}

/** 从 PyPI 官方 API 解析最新版 Windows x64 wheel（纯 ZIP），免 Python 提取 NVIDIA 运行时 DLL。 */
async function resolvePypiWinWheelUrl(pkg: string, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<string> {
  const response = await fetchImpl(`https://pypi.org/pypi/${pkg}/json`, {
    headers: { "User-Agent": "QoneAgent", Accept: "application/json" },
    signal: signal ?? AbortSignal.timeout(15_000),
  });
  if (!response.ok) throw new Error(`查询 ${pkg} 下载地址失败（HTTP ${response.status}）`);
  const data = await response.json() as {
    releases?: Record<string, Array<{ filename?: string; url?: string }>>;
  };
  const versions = Object.keys(data.releases ?? {}).reverse();
  for (const version of versions) {
    const whl = (data.releases?.[version] ?? []).find((item) => item.filename?.endsWith("win_amd64.whl") && item.url);
    if (whl?.url) return whl.url;
  }
  throw new Error(`未找到 ${pkg} 的 Windows x64 运行时包`);
}

/**
 * 为 Windows sherpa-onnx CUDA 12 引擎自动补齐与 ONNX Runtime 1.28.2 匹配的 CUDA 12.9 / cuDNN 9 DLL，免手动安装 CUDA Toolkit。
 * 注意：绝不复用 whisper.cpp 的 CUDA 12.4 DLL，否则 ONNX Runtime 加载 onnxruntime_providers_cuda.dll 会因缺少 12.8+ 符号报 Error 127 并静默回退 CPU。
 */
async function ensureSherpaCudaRuntimeDlls(
  exeDir: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal | undefined,
  emit: (patch: Omit<VoiceProgressInfo, "requestId" | "modelId">) => void,
): Promise<void> {
  if (process.platform !== "win32") return;

  const markerPath = path.join(exeDir, ".cuda-12.9-ok");
  const hasNewMarker = await stat(markerPath).then((s) => s.isFile()).catch(() => false);
  // 若此前由旧逻辑拷贝过 CUDA 12.4 的 cublas/cudart，移除旧版以强制拉取匹配的 CUDA 12.9 版本
  if (!hasNewMarker) {
    for (const stale of ["cudart64_12.dll", "cublas64_12.dll", "cublasLt64_12.dll"]) {
      await rm(path.join(exeDir, stale), { force: true }).catch(() => undefined);
    }
  }

  const requiredPackages: Array<{ checkDll: string; pkg: string; label: string }> = [
    { checkDll: "cudart64_12.dll", pkg: "nvidia-cuda-runtime-cu12", label: "CUDA 12.9 Runtime" },
    { checkDll: "cublas64_12.dll", pkg: "nvidia-cublas-cu12", label: "CUDA 12.9 cuBLAS" },
    { checkDll: "cufft64_11.dll", pkg: "nvidia-cufft-cu12", label: "CUDA 12 cuFFT" },
    { checkDll: "cudnn64_9.dll", pkg: "nvidia-cudnn-cu12", label: "cuDNN 9 GPU 运行时" },
  ];

  for (const item of requiredPackages) {
    if (await hasDllAvailable(item.checkDll, exeDir)) continue;
    emit({ stage: "downloading-engine", message: `正在补齐 ${item.label}（仅首次下载，免装 CUDA Toolkit）…`, percent: 0 });
    const whlUrl = await resolvePypiWinWheelUrl(item.pkg, fetchImpl, signal);
    const tmpDir = await mkdtemp(path.join(qoneTemporaryDir(), "qone-cuda-dll-"));
    const whlPath = path.join(tmpDir, `${item.pkg}.zip`);
    const extractDir = path.join(tmpDir, "unpacked");
    try {
      await downloadFileWithProgress(whlUrl, whlPath, fetchImpl, signal, (downloaded, total) => {
        const pct = total ? Math.min(99, Math.round((downloaded / total) * 100)) : undefined;
        emit({
          stage: "downloading-engine",
          message: `正在补齐 ${item.label}（仅首次下载，后续复用）…`,
          percent: pct,
          downloadedBytes: downloaded,
          totalBytes: total,
        });
      });
      emit({ stage: "extracting", message: `正在提取 ${item.label} DLL…`, percent: 99 });
      await extractArchive(whlPath, extractDir);
      const extractedFiles = await walkFiles(extractDir, 0, 5);
      for (const file of extractedFiles) {
        if (!file.toLowerCase().endsWith(".dll")) continue;
        await copyFile(file, path.join(exeDir, path.basename(file)));
      }
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }
  await writeFile(markerPath, "12.9\n", "utf8").catch(() => undefined);
}

export function sherpaModelDownloadUrl(spec: LocalWhisperModelSpec): string {
  return `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${spec.fileName}`;
}

export interface InstallLocalSherpaOptions {
  requestId: string;
  modelId: LocalWhisperModelId;
  computeBackend?: LocalWhisperBackend;
  mirror: LocalWhisperMirror;
  customBinaryPath?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: VoiceProgressInfo) => void;
}

/** 一键下载并解压 sherpa-onnx（CPU 或 CUDA 12 GPU）引擎与指定的 ONNX 模型归档。 */
export async function installLocalSherpa(options: InstallLocalSherpaOptions): Promise<void> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const spec = localModelSpecById(options.modelId);
  if (spec.engine !== "sherpa") {
    throw new Error(`模型 ${options.modelId} 不属于 sherpa-onnx 引擎`);
  }
  const backend = normalizeSherpaBackend(options.computeBackend);
  const emit = (patch: Omit<VoiceProgressInfo, "requestId" | "modelId">) => {
    options.onProgress?.({ requestId: options.requestId, modelId: options.modelId, ...patch });
  };

  let binaryPath = await resolveSherpaBinary(options.customBinaryPath, backend);
  if (!binaryPath) {
    const asset = sherpaAssetPattern(process.platform, process.arch, backend);
    if (!asset) {
      throw new Error(`当前平台 (${process.platform}/${process.arch}) 暂不支持自动下载 sherpa-onnx (${backend}) 引擎`);
    }
    const label = backend === "cuda-12" ? "sherpa-onnx CUDA 12 GPU 引擎" : "sherpa-onnx 轻量引擎";
    emit({ stage: "manifest", message: `正在获取 ${label} 版本信息…`, percent: 2 });
    const url = await resolveSherpaEngineUrl(asset, fetchImpl, options.signal);
    const tmpDir = await mkdtemp(path.join(qoneTemporaryDir(), "qone-sherpa-bin-"));
    const archivePath = path.join(tmpDir, `sherpa-${asset.suffix}`);
    try {
      emit({ stage: "downloading-engine", message: `1/2 正在下载 ${label}（约 ${asset.sizeMB} MB，仅首次下载）…`, percent: 0 });
      await downloadFileWithProgress(url, archivePath, fetchImpl, options.signal, (downloaded, total) => {
        const pct = total ? Math.min(99, Math.round((downloaded / total) * 100)) : undefined;
        emit({
          stage: "downloading-engine",
          message: `1/2 正在下载 ${label}（仅首次下载，后续换模型复用）…`,
          percent: pct,
          downloadedBytes: downloaded,
          totalBytes: total,
        });
      });
      emit({ stage: "extracting", message: `正在解压 ${label}…`, percent: 99 });
      const binDir = voiceSherpaBackendBinDir(backend);
      await rm(binDir, { recursive: true, force: true });
      await extractArchive(archivePath, binDir);
      binaryPath = await resolveSherpaBinary(options.customBinaryPath, backend);
      if (!binaryPath) throw new Error("解压完成后未找到 sherpa-onnx-offline 可执行文件");
      if (process.platform !== "win32") await chmod(binaryPath, 0o755).catch(() => undefined);
    } finally {
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  if (backend === "cuda-12") {
    await ensureSherpaCudaRuntimeDlls(path.dirname(binaryPath), fetchImpl, options.signal, emit);
  }

  const existing = await resolveSherpaModelFiles(options.modelId);
  if (!existing) {
    const url = sherpaModelDownloadUrl(spec);
    const tmpDir = await mkdtemp(path.join(qoneTemporaryDir(), "qone-sherpa-model-"));
    const archivePath = path.join(tmpDir, spec.fileName);
    await mkdir(voiceSherpaModelsDir(), { recursive: true });
    const stageDir = path.join(voiceSherpaModelsDir(), `.staging-${options.modelId}-${Date.now()}`);
    try {
      emit({ stage: "downloading-model", message: `正在下载模型 ${spec.labelZh}（约 ${spec.sizeMB} MB）…`, percent: 0 });
      await downloadFileWithProgress(url, archivePath, fetchImpl, options.signal, (downloaded, total) => {
        const pct = total ? Math.min(99, Math.round((downloaded / total) * 100)) : undefined;
        emit({
          stage: "downloading-model",
          message: `正在下载模型 ${spec.labelZh}…`,
          percent: pct,
          downloadedBytes: downloaded,
          totalBytes: total,
        });
      });
      emit({ stage: "extracting", message: `正在解压模型 ${spec.labelZh}…`, percent: 99 });
      await extractArchive(archivePath, stageDir);
      const targetDir = localSherpaModelDir(options.modelId);
      await rm(targetDir, { recursive: true, force: true });
      await rename(stageDir, targetDir);
      const verified = await resolveSherpaModelFiles(options.modelId);
      if (!verified) throw new Error(`解压模型 ${spec.labelZh} 后缺少必要 ONNX 文件`);
    } finally {
      await rm(stageDir, { recursive: true, force: true }).catch(() => undefined);
      await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  emit({ stage: "done", message: "本地语音模型已就绪", percent: 100 });
}

/** CLI 每个输入文件输出一行 JSON；诊断信息不是转写。 */
export function parseSherpaOfflineOutput(stdout: string, stderr: string, expected = 1, qwen = false): string {
  const results: string[] = [];
  for (const line of `${stdout}\n${stderr}`.split(/\r?\n/)) {
    if (!line.trimStart().startsWith("{") || !line.includes('"text"')) continue;
    try {
      const parsed = JSON.parse(line) as { text?: unknown };
      if (typeof parsed.text === "string") {
        results.push(cleanWhisperOutput(parsed.text.replace(/<\|[^|]+\|>/g, " ")));
      }
    } catch { /* 非结果行 */ }
  }
  // 超出 KV 上限时 sherpa 仍以 0 退出，不能把残缺文本当成成功。
  const truncated = /qwen3-asr.*(?:exceeds max_total_len|leaves no room)|Result is truncated\. max_new_tokens/.test(stderr);
  if (results.length !== expected || (qwen && truncated)) {
    throw new Error("本地语音识别结果不完整，请重试或更换模型");
  }
  // 解码只生成了语言前缀，没有正文。交给听写框保留录音重试，禁止插入或发送残片。
  if (qwen && results.some(text => text === "language")) return "";
  return results.filter(Boolean).reduce((text, part) => {
    const space = text && !/[\p{Script=Han}，。！？；：、]$/u.test(text) && !/^\p{Script=Han}/u.test(part);
    return text + (space ? " " : "") + part;
  }, "");
}

function mapSenseVoiceLanguage(language?: string): string {
  const code = language?.trim().toLowerCase().split("-")[0];
  if (code === "zh" || code === "en" || code === "ja" || code === "ko" || code === "yue") {
    return code;
  }
  return "auto";
}

export interface LocalSherpaTranscribeOptions {
  audioBuffer: Buffer;
  config: VoiceLocalConfig;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
}

const WARM_SERVER_IDLE_MS = 5 * 60_000;

interface WarmSherpaServer {
  signature: string;
  port: number;
  child: ChildProcess;
  idleTimer: ReturnType<typeof setTimeout> | null;
}

let warmServer: WarmSherpaServer | null = null;
let warmServerStarting: Promise<WarmSherpaServer> | null = null;
let exitHookRegistered = false;

/** 立即关闭常驻的 sherpa-onnx 热服务进程，释放内存与显存。 */
export function disposeSherpaWarmServer(): void {
  stopSherpaProcess();
  const active = warmServer;
  warmServer = null;
  if (!active) return;
  if (active.idleTimer) clearTimeout(active.idleTimer);
  try { active.child.kill(); } catch { /* ignore */ }
}

function touchWarmServerIdle(server: WarmSherpaServer): void {
  if (server.idleTimer) clearTimeout(server.idleTimer);
  server.idleTimer = setTimeout(() => {
    if (warmServer === server) disposeSherpaWarmServer();
  }, WARM_SERVER_IDLE_MS);
  server.idleTimer.unref?.();
}

function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.unref();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const addr = probe.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      probe.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

async function waitLoopbackReady(port: number, child: ChildProcess, timeoutMs = 25_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`sherpa-onnx 热服务提前退出（code=${child.exitCode}）`);
    const open = await new Promise<boolean>((resolve) => {
      const sock = net.createConnection({ host: "127.0.0.1", port });
      sock.once("connect", () => { sock.destroy(); resolve(true); });
      sock.once("error", () => { sock.destroy(); resolve(false); });
    });
    if (open) return;
    await new Promise((r) => setTimeout(r, 70));
  }
  throw new Error("sherpa-onnx 热服务启动超时");
}

function readMonoWav(wavBuffer: Buffer) {
  if (wavBuffer.byteLength < 44) return undefined;
  if (wavBuffer.toString("ascii", 0, 4) !== "RIFF" || wavBuffer.toString("ascii", 8, 12) !== "WAVE") return undefined;
  const sampleRate = wavBuffer.readUInt32LE(24);
  const bitsPerSample = wavBuffer.readUInt16LE(34);
  if (sampleRate < 8000 || bitsPerSample !== 16 || wavBuffer.readUInt16LE(20) !== 1 || wavBuffer.readUInt16LE(22) !== 1) return undefined;

  let offset = 12;
  let dataStart = -1;
  let dataLen = 0;
  while (offset + 8 <= wavBuffer.byteLength) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);
    if (chunkId === "data") {
      dataStart = offset + 8;
      dataLen = Math.min(chunkSize, wavBuffer.byteLength - dataStart);
      break;
    }
    offset += 8 + chunkSize + (chunkSize % 2);
  }
  if (dataStart < 0 || dataLen < 2) return undefined;
  return { sampleRate, dataStart, sampleCount: Math.floor(dataLen / 2) };
}

/** Qwen3-ASR int8 的 KV 上限是 1024。30 秒约占 390 个音频 token，留出生成和提示词空间。 */
export function splitQwenAsrWav(wav: Buffer): Buffer[] {
  const info = readMonoWav(wav);
  if (!info) throw new Error("本地语音识别需要单声道 16 位 PCM WAV 录音");
  const { sampleRate, dataStart, sampleCount } = info;
  const limit = 30 * sampleRate;
  if (sampleCount <= limit) return [wav];

  // 在后半段找能量最低的 100ms 窗口，从停顿中间切开；给尾段留足上下文。
  const frame = Math.round(sampleRate / 10);
  const chunks: Buffer[] = [];
  let start = 0;
  while (start < sampleCount) {
    let end = sampleCount;
    if (sampleCount - start > limit) {
      const last = Math.min(start + limit, sampleCount - limit / 2);
      let minEnergy = Infinity;
      for (let mid = last; mid >= start + limit / 2; mid -= frame) {
        let energy = 0;
        const from = mid - Math.floor(frame / 2);
        for (let i = from; i < from + frame; i++) energy += wav.readInt16LE(dataStart + 2 * i) ** 2;
        if (energy < minEnergy) {
          minEnergy = energy;
          end = mid;
        }
      }
    }
    const chunk = Buffer.concat([wav.subarray(0, dataStart), wav.subarray(dataStart + start * 2, dataStart + end * 2)]);
    chunk.writeUInt32LE(chunk.length - 8, 4);
    chunk.writeUInt32LE(chunk.length - dataStart, dataStart - 4);
    chunks.push(chunk);
    start = end;
  }
  return chunks;
}

/** 从 16-bit PCM WAV 中提取采样率并打包为 sherpa-onnx-offline-websocket-server 二进制帧。 */
export function encodeWavForSherpaWebSocket(wavBuffer: Buffer): Buffer | undefined {
  const info = readMonoWav(wavBuffer);
  if (!info) return undefined;
  const { sampleRate, dataStart, sampleCount } = info;
  const out = Buffer.allocUnsafe(8 + sampleCount * 4);
  out.writeInt32LE(sampleRate, 0);
  out.writeInt32LE(sampleCount * 4, 4);
  for (let i = 0; i < sampleCount; i++) {
    out.writeFloatLE(wavBuffer.readInt16LE(dataStart + i * 2) / 32768, 8 + i * 4);
  }
  return out;
}

async function ensureSherpaWarmServer(
  wsBinaryPath: string,
  modelArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<WarmSherpaServer> {
  const signature = `${wsBinaryPath}\0${modelArgs.join("\0")}`;
  if (warmServer && warmServer.signature === signature && warmServer.child.exitCode === null) {
    touchWarmServerIdle(warmServer);
    return warmServer;
  }
  if (warmServerStarting) {
    const prev = await warmServerStarting.catch(() => null);
    if (prev && prev.signature === signature && prev.child.exitCode === null) {
      touchWarmServerIdle(prev);
      return prev;
    }
  }
  disposeSherpaWarmServer();

  const startPromise = (async () => {
    const port = await allocateLoopbackPort();
    const child = spawn(wsBinaryPath, [`--port=${port}`, ...modelArgs], {
      cwd: path.dirname(wsBinaryPath),
      env,
      windowsHide: true,
      stdio: ["ignore", "ignore", "ignore"],
    });
    if (!exitHookRegistered) {
      exitHookRegistered = true;
      process.once("exit", () => disposeSherpaWarmServer());
    }
    child.once("exit", () => {
      if (warmServer?.child === child) {
        if (warmServer.idleTimer) clearTimeout(warmServer.idleTimer);
        warmServer = null;
      }
    });
    try {
      await waitLoopbackReady(port, child);
    } catch (error) {
      try { child.kill(); } catch { /* ignore */ }
      throw error;
    }
    const server: WarmSherpaServer = { signature, port, child, idleTimer: null };
    touchWarmServerIdle(server);
    warmServer = server;
    return server;
  })();

  warmServerStarting = startPromise;
  try {
    return await startPromise;
  } finally {
    if (warmServerStarting === startPromise) warmServerStarting = null;
  }
}

async function transcribeViaWarmServer(
  server: WarmSherpaServer,
  payload: Buffer,
  signal?: AbortSignal,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error("语音转写已取消"));
      return;
    }
    const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
    let settled = false;
    const finish = (err?: Error, text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      try { ws.close(); } catch { /* ignore */ }
      if (err) reject(err);
      else resolve(text ?? "");
    };
    const onAbort = () => finish(new Error("语音转写已取消"));
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => finish(new Error("本地语音识别超时")), 120_000);

    ws.onopen = () => {
      try {
        for (let off = 0; off < payload.length; off += 10_240) {
          ws.send(new Uint8Array(payload.subarray(off, Math.min(off + 10_240, payload.length))));
        }
      } catch (err) {
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    };
    ws.onmessage = (event) => {
      const raw = typeof event.data === "string" ? event.data : String(event.data);
      try { ws.send("Done"); } catch { /* ignore */ }
      touchWarmServerIdle(server);
      finish(undefined, raw);
    };
    ws.onerror = () => finish(new Error("sherpa-onnx 热服务连接失败"));
    ws.onclose = () => {
      if (!settled) finish(new Error("sherpa-onnx 热服务意外断开"));
    };
  });
}

async function prepareSherpa(options: Omit<LocalSherpaTranscribeOptions, "audioBuffer">) {
  const spec = localModelSpecById(options.config.modelId);
  const backend = normalizeSherpaBackend(options.config.computeBackend);
  const binaryPath = await resolveSherpaBinary(options.config.binaryPath, backend);
  if (!binaryPath) {
    throw new Error(`尚未安装 ${backend === "cuda-12" ? "sherpa-onnx CUDA 12 GPU" : "sherpa-onnx CPU"} 本地引擎，请先在「设置 › 语音」中点击下载`);
  }
  const files = await resolveSherpaModelFiles(options.config.modelId);
  if (!files) throw new Error(`尚未下载 ${spec.labelZh}，请先在「设置 › 语音」中点击下载`);

  // 实测 ONNX INT8 模型在 6 线程时推理与加载综合最快，超过 8 线程易产生线程竞争与缓存抖动。
  const threads = options.config.threads ?? Math.min(6, Math.max(2, Math.floor(os.cpus().length / 2) || 2));
  const provider = backend === "cuda-12" ? "cuda" : "cpu";
  const modelArgs = [`--num-threads=${threads}`, `--provider=${provider}`];
  const modelConfig: Record<string, unknown> = { numThreads: threads, provider, tokens: files.tokensFile };

  if (spec.sherpaKind === "sense-voice") {
    modelConfig.senseVoice = { model: files.modelFile, language: mapSenseVoiceLanguage(options.language), useInverseTextNormalization: 1 };
    modelArgs.push(
      `--sense-voice-model=${files.modelFile!}`,
      `--tokens=${files.tokensFile!}`,
      `--sense-voice-language=${mapSenseVoiceLanguage(options.language)}`,
      "--sense-voice-use-itn=1",
    );
  } else if (spec.sherpaKind === "qwen3-asr") {
    modelArgs.push(
      `--qwen3-asr-conv-frontend=${files.convFrontendFile!}`,
      `--qwen3-asr-encoder=${files.encoderFile!}`,
      `--qwen3-asr-decoder=${files.decoderFile!}`,
      `--qwen3-asr-tokenizer=${files.tokenizerDir!}`,
      "--qwen3-asr-max-new-tokens=512",
      "--qwen3-asr-max-total-len=1024",
    );
    // whisper/sherpa CLIs read ANSI argv on Windows, so only ASCII terms survive there. The native
    // worker receives UTF-8 strings: keep every term, normalized to the comma list sherpa splits on.
    const hotwords = qwen3AsrHotwords(options.prompt);
    const cliHotwords = sanitizeWhisperCliPrompt(options.prompt);
    if (cliHotwords) modelArgs.push(`--qwen3-asr-hotwords=${cliHotwords}`);
    modelConfig.qwen3Asr = {
      convFrontend: files.convFrontendFile, encoder: files.encoderFile, decoder: files.decoderFile,
      tokenizer: files.tokenizerDir, maxNewTokens: 512, maxTotalLen: 1024, hotwords,
    };
  } else if (spec.sherpaKind === "funasr-nano") {
    // Hotwords are a comma list; the CLI only keeps ASCII terms on Windows (ANSI argv).
    const hotwords = (options.prompt ?? "").split(/[,，、;；\n]+/).map((term) => term.trim()).filter((term) => term && [...term].length <= 16).join(",");
    modelConfig.tokens = "";
    modelConfig.funasrNano = {
      encoderAdaptor: files.encoderAdaptorFile, embedding: files.embeddingFile, llm: files.llmFile, tokenizer: files.tokenizerDir,
      maxNewTokens: 512, itn: 1, ...(hotwords ? { hotwords } : {}),
    };
    modelArgs.push(
      `--funasr-nano-encoder-adaptor=${files.encoderAdaptorFile!}`,
      `--funasr-nano-embedding=${files.embeddingFile!}`,
      `--funasr-nano-llm=${files.llmFile!}`,
      `--funasr-nano-tokenizer=${files.tokenizerDir!}`,
      "--tokens=",
    );
    const cliHotwords = sanitizeWhisperCliPrompt(hotwords);
    if (cliHotwords) modelArgs.push(`--funasr-nano-hotwords=${cliHotwords.replace(/,\s*/g, ",")}`);
  } else if (spec.sherpaKind === "parakeet-tdt") {
    modelConfig.transducer = { encoder: files.encoderFile, decoder: files.decoderFile, joiner: files.joinerFile };
    modelConfig.modelType = "nemo_transducer";
    modelArgs.push(
      `--encoder=${files.encoderFile!}`,
      `--decoder=${files.decoderFile!}`,
      `--joiner=${files.joinerFile!}`,
      `--tokens=${files.tokensFile!}`,
      "--model-type=nemo_transducer",
    );
  }

  const exeDir = path.dirname(binaryPath);
  const env = {
    ...process.env,
    PATH: `${exeDir}${path.delimiter}${process.env.PATH ?? process.env.Path ?? ""}`,
  };

  const managed = process.platform === "win32" && process.arch === "x64" && !options.config.binaryPath
    && path.basename(path.dirname(exeDir)).startsWith(`sherpa-onnx-${FALLBACK_SHERPA_TAG}-`);
  const native = managed ? (chunks: Buffer[]) => runSherpaProcess(exeDir, env, FALLBACK_SHERPA_TAG.slice(1), modelConfig, chunks, options.signal) : undefined;
  // Both LLM decoders share a small KV budget: split long dictation at pauses.
  return { backend, binaryPath, exeDir, env, modelArgs, native, qwen: spec.sherpaKind === "qwen3-asr" || spec.sherpaKind === "funasr-nano" };
}

/** Qwen3-ASR reads hotwords as free-form context in its system prompt; sherpa splits them on ASCII
 * commas and rejoins with spaces. Measured on homophones, loose words barely bias the decoder while a
 * sentence does, so a bare term list is introduced as “terms that may appear”. Prompt, a 30-second
 * chunk (~400 audio tokens) and the transcript share max_total_len=1024: context is capped at ~160
 * characters (the proofreader still sees all of it). */
export function qwen3AsrHotwords(prompt: string | undefined) {
  const text = (prompt ?? "").trim();
  const terms = text.split(/[,，、;；\n]+/).map((term) => term.trim()).filter(Boolean);
  if (!terms.length) return undefined;
  const list = !/[。！？!?:：]/.test(text) && terms.every((term) => [...term].length <= 16);
  const cjk = /[\u3400-\u9fff]/.test(text);
  const context = list ? (cjk ? `可能出现的词：${terms.join("、")}` : `Terms that may appear: ${terms.join("; ")}`)
    : text.split(/\s*\n+\s*/).join("；").replace(/\s*,\s*/g, cjk ? "，" : "; ");
  return [...context].slice(0, 160).join("");
}

export async function prewarmLocalSherpa(options: Omit<LocalSherpaTranscribeOptions, "audioBuffer">) {
  const { native } = await prepareSherpa(options);
  options.signal?.throwIfAborted();
  await native?.([]);
}

/** Windows 的官方 WebSocket 服务监听所有网卡，改走私有管道。自定义引擎仍走 CLI。 */
export async function transcribeWithLocalSherpa(options: LocalSherpaTranscribeOptions): Promise<string> {
  const { backend, binaryPath, exeDir, env, modelArgs, native, qwen } = await prepareSherpa(options);
  const wsBin = path.join(exeDir, "sherpa-onnx-offline-websocket-server");
  const chunks = qwen ? splitQwenAsrWav(options.audioBuffer) : [options.audioBuffer];
  options.signal?.throwIfAborted();
  if (native) {
    const result = await native(chunks).catch(() => {
      if (options.signal?.aborted) throw new Error("语音转写已取消");
      return undefined; // DLL 不兼容或子进程异常时沿用 CLI；不吞掉缺段错误。
    });
    if (result) return parseSherpaOfflineOutput(result.stdout, result.stderr, chunks.length, qwen);
  }
  if (process.platform !== "win32" && await isExecutableFile(wsBin)) {
    try {
      const server = await ensureSherpaWarmServer(wsBin, modelArgs, env);
      const results: string[] = [];
      for (const chunk of chunks) {
        const payload = encodeWavForSherpaWebSocket(chunk);
        if (!payload) throw new Error("无效的 WAV 录音");
        results.push(await transcribeViaWarmServer(server, payload, options.signal));
      }
      return parseSherpaOfflineOutput(results.join("\n"), "", chunks.length, qwen);
    } catch (error) {
      if (options.signal?.aborted) throw error;
      disposeSherpaWarmServer();
      // 热服务异常时无感回退至单次 CLI 进程
    }
  }

  const tmpDir = await mkdtemp(path.join(qoneTemporaryDir(), "qone-sherpa-run-"));
  try {
    // 一次传入全部分段，复用同一个模型实例，不重复加载权重。
    const args = [...modelArgs];
    for (const [index, chunk] of chunks.entries()) {
      options.signal?.throwIfAborted();
      const wavPath = path.join(tmpDir, `${index}.wav`);
      await writeFile(wavPath, chunk);
      args.push(wavPath);
    }
    options.signal?.throwIfAborted();

    const { stdout, stderr } = await new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
      const child = spawn(binaryPath, args, {
        cwd: exeDir,
        env,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const outChunks: Buffer[] = [];
      const errChunks: Buffer[] = [];
      child.stdout.on("data", (chunk: Buffer) => outChunks.push(chunk));
      child.stderr.on("data", (chunk: Buffer) => errChunks.push(chunk));
      const onAbort = () => {
        try { child.kill(); } catch { /* ignore */ }
      };
      options.signal?.addEventListener("abort", onAbort, { once: true });
      const timer = setTimeout(() => {
        try { child.kill(); } catch { /* ignore */ }
        reject(new Error("本地语音识别超时"));
      }, voiceTranscriptionTimeoutMs(qwen ? options.audioBuffer.length : 0));

      child.once("error", (error) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        reject(error);
      });
      child.once("close", (code) => {
        clearTimeout(timer);
        options.signal?.removeEventListener("abort", onAbort);
        const stdoutText = Buffer.concat(outChunks).toString("utf8");
        const stderrText = Buffer.concat(errChunks).toString("utf8");
        if (options.signal?.aborted) {
          reject(new Error("语音转写已取消"));
          return;
        }
        if (code !== 0) {
          const detail = (stderrText || stdoutText).trim().slice(-400);
          const hint = backend === "cuda-12"
            ? "（若缺少 CUDA 12 / cuDNN 9 依赖或驱动过旧，请在设置中点击「检查 / 重新下载」自动补齐，或切换为 CPU 模式）"
            : "";
          reject(new Error(`本地语音引擎退出码 ${code}${detail ? `：${detail}` : ""}${hint}`));
          return;
        }
        resolve({ stdout: stdoutText, stderr: stderrText });
      });
    });
    return parseSherpaOfflineOutput(stdout, stderr, chunks.length, qwen);
  } finally {
    await rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
