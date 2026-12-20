import { spawn, type ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { open, rm, mkdtemp, writeFile } from "node:fs/promises";
import path from "node:path";
import { qoneTemporaryDir } from "@qone/shared";

const PROTOCOL_PREFIX = "@QONE_WHISPER@";
const SUPPORTED_WHISPER_VERSION = "1.9.6";
const WORKER_START_TIMEOUT_MS = 60_000;
const WORKER_TRANSCRIBE_TIMEOUT_MS = 120_000;
export const WHISPER_IDLE_MS = 3 * 60_000;
const CACHE_READ_CHUNK_BYTES = 2 * 1024 * 1024;
const CACHE_READ_BYTES_PER_SEC = 64 * 1024 * 1024;

export interface WhisperWarmSpec {
  binaryPath: string;
  modelPath: string;
  useGpu: boolean;
}

export interface WhisperWarmTranscribeRequest extends WhisperWarmSpec {
  audioBuffer: Buffer;
  language: string;
  prompt?: string;
  threads: number;
  signal?: AbortSignal;
}

interface PendingJob {
  id: number;
  resolve: (text: string) => void;
  reject: (error: Error) => void;
}

interface WarmWorkerState {
  signature: string;
  modelPath: string;
  binaryPath: string;
  child?: ChildProcess;
  ready: Promise<void>;
  readySettled: boolean;
  disposed: boolean;
  nextId: number;
  pending: PendingJob | null;
  queue: Promise<void>;
  idleTimer?: ReturnType<typeof setTimeout>;
  stdoutRemainder: string;
  stderrTail: string;
  cleanupReadyTemp: () => void;
}

// 仅使用 Windows 内置 PowerShell/.NET C# 5 与匿名 stdio 管道加载官方 whisper.dll：
// 不开放任何 TCP/WebSocket/HTTP 端口，不弹防火墙，不暴露本机接口给任意网页或其他进程。
const WHISPER_DLL_WORKER_CS = `
using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;

public static class QoneWhisperWorker {
    const string PREFIX = "${PROTOCOL_PREFIX}";
    const string SUPPORTED_VERSION = "${SUPPORTED_WHISPER_VERSION}";

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern bool SetDllDirectoryW(string path);

    [DllImport("ggml.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void ggml_backend_load_all();

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern IntPtr whisper_version();

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern IntPtr whisper_context_default_params_by_ref();

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void whisper_free_context_params(IntPtr p);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern IntPtr whisper_init_from_file_with_params(IntPtr pathUtf8, IntPtr cparams);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void whisper_free(IntPtr ctx);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern IntPtr whisper_full_default_params_by_ref(int strategy);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void whisper_free_params(IntPtr p);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int whisper_full(IntPtr ctx, IntPtr fparams, float[] samples, int nSamples);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern int whisper_full_n_segments(IntPtr ctx);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern IntPtr whisper_full_get_segment_text(IntPtr ctx, int iSegment);

    [UnmanagedFunctionPointer(CallingConvention.Cdecl)]
    delegate void LogCallback(int level, IntPtr text, IntPtr userData);

    [DllImport("whisper.dll", CallingConvention = CallingConvention.Cdecl)]
    static extern void whisper_log_set(LogCallback cb, IntPtr userData);

    static readonly LogCallback SilentLog = delegate(int lvl, IntPtr txt, IntPtr ud) { };
    static Stream OutStream;

    static void Emit(string line) {
        byte[] data = Encoding.UTF8.GetBytes(PREFIX + line + "\\n");
        OutStream.Write(data, 0, data.Length);
        OutStream.Flush();
    }

    static string ToB64(string s) {
        return Convert.ToBase64String(Encoding.UTF8.GetBytes(s ?? ""));
    }

    static string FromB64(string b64) {
        if (string.IsNullOrEmpty(b64)) return "";
        return Encoding.UTF8.GetString(Convert.FromBase64String(b64));
    }

    static string ReadUtf8(IntPtr p) {
        if (p == IntPtr.Zero) return "";
        int n = 0;
        while (Marshal.ReadByte(p, n) != 0) n++;
        if (n == 0) return "";
        byte[] buf = new byte[n];
        Marshal.Copy(p, buf, 0, n);
        return Encoding.UTF8.GetString(buf);
    }

    static IntPtr AllocUtf8(string s) {
        byte[] b = Encoding.UTF8.GetBytes(s);
        IntPtr p = Marshal.AllocHGlobal(b.Length + 1);
        Marshal.Copy(b, 0, p, b.Length);
        Marshal.WriteByte(p, b.Length, 0);
        return p;
    }

    static string ReadLineUtf8(Stream stream) {
        var ms = new MemoryStream();
        while (true) {
            int b = stream.ReadByte();
            if (b < 0) return ms.Length == 0 ? null : Encoding.UTF8.GetString(ms.ToArray());
            if (b == 10) break;
            if (b != 13) ms.WriteByte((byte)b);
        }
        return Encoding.UTF8.GetString(ms.ToArray());
    }

    static bool ReadExact(Stream stream, byte[] buf, int count) {
        int off = 0;
        while (off < count) {
            int n = stream.Read(buf, off, count - off);
            if (n <= 0) return false;
            off += n;
        }
        return true;
    }

    // Prefixes from whisper.cpp include/whisper.h. The DLL owns the full structs and
    // supplies their defaults; leave all fields after the prefixes untouched.
    [StructLayout(LayoutKind.Sequential)]
    struct ContextOptions { public byte use_gpu, flash_attn; public int gpu_device; }

    [StructLayout(LayoutKind.Sequential)]
    struct FullOptions {
        public int strategy, n_threads, n_max_text_ctx, offset_ms, duration_ms;
        public byte translate, no_context, no_timestamps, single_segment;
        public byte print_special, print_progress, print_realtime, print_timestamps, token_timestamps;
        public float thold_pt, thold_ptsum;
        public int max_len;
        public byte split_on_word;
        public int max_tokens;
        public byte debug_mode;
        public int audio_ctx;
        public byte tdrz_enable;
        public IntPtr suppress_regex, initial_prompt;
        public byte carry_initial_prompt;
        public IntPtr prompt_tokens;
        public int prompt_n_tokens;
        public IntPtr language;
        public byte detect_language, suppress_blank, suppress_nst;
        public float temperature, max_initial_ts, length_penalty, temperature_inc;
        public float entropy_thold, logprob_thold, no_speech_thold;
        public int best_of, beam_size;
        public float patience;
    }

    static FullOptions ReadOptions(IntPtr p) {
        return (FullOptions)Marshal.PtrToStructure(p, typeof(FullOptions));
    }

    public static int Run(string dllDir, string modelPath, int useGpu) {
        OutStream = Console.OpenStandardOutput();
        Stream inStream = Console.OpenStandardInput();
        try { Process.GetCurrentProcess().PriorityClass = ProcessPriorityClass.BelowNormal; } catch { }
        SetDllDirectoryW(dllDir);
        Environment.CurrentDirectory = dllDir;
        try { whisper_log_set(SilentLog, IntPtr.Zero); } catch { }
        try { ggml_backend_load_all(); } catch (EntryPointNotFoundException) { }
        try { whisper_log_set(SilentLog, IntPtr.Zero); } catch { }

        string ver = ReadUtf8(whisper_version());
        if (ver != SUPPORTED_VERSION || IntPtr.Size != 8) {
            Emit("ERR 0 abi_mismatch " + ToB64(ver));
            return 2;
        }
        // Match whisper-cli: greedy defaults with the library's default beam size.
        const int Greedy = 0, BeamSearch = 1;
        IntPtr beam = whisper_full_default_params_by_ref(BeamSearch);
        int beamSize = ReadOptions(beam).beam_size;
        whisper_free_params(beam);
        IntPtr cp = whisper_context_default_params_by_ref();
        ContextOptions context = (ContextOptions)Marshal.PtrToStructure(cp, typeof(ContextOptions));
        context.use_gpu = (byte)useGpu;
        Marshal.StructureToPtr(context, cp, false);
        IntPtr modelPtr = AllocUtf8(modelPath);
        Stopwatch loadSw = Stopwatch.StartNew();
        IntPtr ctx = whisper_init_from_file_with_params(modelPtr, cp);
        long loadMs = loadSw.ElapsedMilliseconds;
        Marshal.FreeHGlobal(modelPtr);
        whisper_free_context_params(cp);
        if (ctx == IntPtr.Zero) {
            Emit("ERR 0 init_failed " + ToB64("whisper_init_from_file_with_params returned null"));
            return 3;
        }

        Emit("READY " + ver + " " + loadMs);
        try {
            while (true) {
                string header = ReadLineUtf8(inStream);
                if (header == null || header == "QUIT") break;
                string[] parts = header.Split(' ');
                if (parts.Length != 6 || parts[0] != "TR") {
                    Emit("ERR 0 bad_header " + ToB64(header));
                    break;
                }
                int id = int.Parse(parts[1]);
                int threads = Math.Max(1, int.Parse(parts[2]));
                string lang = FromB64(parts[3]);
                string prompt = FromB64(parts[4]);
                int byteLen = int.Parse(parts[5]);
                if (byteLen < 0 || (byteLen % 4) != 0) {
                    Emit("ERR " + id + " bad_audio " + ToB64("invalid pcm byte length"));
                    break;
                }
                byte[] raw = new byte[byteLen];
                if (!ReadExact(inStream, raw, byteLen)) {
                    Emit("ERR " + id + " eof " + ToB64("unexpected stdin eof"));
                    break;
                }
                float[] samples = new float[byteLen / 4];
                if (byteLen > 0) Buffer.BlockCopy(raw, 0, samples, 0, byteLen);

                IntPtr fp = whisper_full_default_params_by_ref(Greedy);
                FullOptions options = ReadOptions(fp);
                options.strategy = beamSize > 1 ? BeamSearch : Greedy;
                options.beam_size = beamSize;
                options.n_threads = threads;
                options.no_context = options.no_timestamps = 1;
                options.print_special = options.print_progress = options.print_realtime = options.print_timestamps = 0;
                IntPtr langPtr = AllocUtf8(string.IsNullOrEmpty(lang) ? "auto" : lang);
                IntPtr promptPtr = string.IsNullOrEmpty(prompt) ? IntPtr.Zero : AllocUtf8(prompt);
                options.language = langPtr;
                options.initial_prompt = promptPtr;
                Marshal.StructureToPtr(options, fp, false);

                Stopwatch inferSw = Stopwatch.StartNew();
                int rc = whisper_full(ctx, fp, samples, samples.Length);
                long inferMs = inferSw.ElapsedMilliseconds;

                Marshal.FreeHGlobal(langPtr);
                if (promptPtr != IntPtr.Zero) Marshal.FreeHGlobal(promptPtr);
                whisper_free_params(fp);

                if (rc != 0) {
                    Emit("ERR " + id + " infer_failed " + ToB64("whisper_full rc=" + rc));
                    continue;
                }
                var sb = new StringBuilder();
                int n = whisper_full_n_segments(ctx);
                for (int i = 0; i < n; i++) sb.Append(ReadUtf8(whisper_full_get_segment_text(ctx, i)));
                Emit("OK " + id + " " + inferMs + " " + ToB64(sb.ToString()));
            }
        } finally {
            whisper_free(ctx);
        }
        return 0;
    }
}
`;

let activeWorker: WarmWorkerState | null = null;
let exitHookRegistered = false;
let disableWarmWorkerForTests = false;

function specSignature(spec: WhisperWarmSpec): string {
  return `${path.resolve(spec.binaryPath)}\0${path.resolve(spec.modelPath)}\0${spec.useGpu ? "gpu" : "cpu"}`;
}

/** 仅解析 16kHz 单声道 PCM16 或 Float32 WAV；其余格式交回 whisper-cli 处理。 */
export function parseWhisperWavToFloat32(wav: Buffer): Float32Array | undefined {
  if (wav.byteLength < 44) return undefined;
  if (wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") return undefined;
  let offset = 12;
  let audioFormat = 0;
  let channels = 0;
  let sampleRate = 0;
  let bitsPerSample = 0;
  let dataStart = -1;
  let dataSize = 0;

  while (offset + 8 <= wav.byteLength) {
    const chunkId = wav.toString("ascii", offset, offset + 4);
    const chunkSize = wav.readUInt32LE(offset + 4);
    const payloadStart = offset + 8;
    const payloadEnd = Math.min(payloadStart + chunkSize, wav.byteLength);
    if (chunkId === "fmt " && payloadEnd - payloadStart >= 16) {
      audioFormat = wav.readUInt16LE(payloadStart);
      channels = wav.readUInt16LE(payloadStart + 2);
      sampleRate = wav.readUInt32LE(payloadStart + 4);
      bitsPerSample = wav.readUInt16LE(payloadStart + 14);
    } else if (chunkId === "data") {
      dataStart = payloadStart;
      dataSize = payloadEnd - payloadStart;
      break;
    }
    offset = payloadStart + chunkSize + (chunkSize & 1);
  }

  if (dataStart < 0 || channels !== 1 || sampleRate !== 16_000) return undefined;
  if (audioFormat === 1 && bitsPerSample === 16) {
    const count = Math.floor(dataSize / 2);
    const samples = new Float32Array(count);
    for (let i = 0; i < count; i++) samples[i] = wav.readInt16LE(dataStart + i * 2) / 32768;
    return samples;
  }
  if (audioFormat === 3 && bitsPerSample === 32) {
    const count = Math.floor(dataSize / 4);
    const samples = new Float32Array(count);
    for (let i = 0; i < count; i++) samples[i] = wav.readFloatLE(dataStart + i * 4);
    return samples;
  }
  return undefined;
}

/** 限速顺序预读模型权重进入 OS 页缓存，避免不支持常驻热服务时首轮冷读造成磁盘卡顿。 */
export async function warmModelFileCache(
  filePath: string,
  signal?: AbortSignal,
  options?: { chunkBytes?: number; bytesPerSec?: number },
): Promise<boolean> {
  if (signal?.aborted) return false;
  const chunkBytes = Math.max(4096, options?.chunkBytes ?? CACHE_READ_CHUNK_BYTES);
  const bytesPerSec = Math.max(1, options?.bytesPerSec ?? CACHE_READ_BYTES_PER_SEC);
  const buf = Buffer.allocUnsafe(chunkBytes);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    handle = await open(filePath, "r");
    let offset = 0;
    for (;;) {
      if (signal?.aborted) return false;
      const started = Date.now();
      const { bytesRead } = await handle.read(buf, 0, chunkBytes, offset);
      if (bytesRead <= 0) return true;
      offset += bytesRead;
      const targetMs = (bytesRead / bytesPerSec) * 1000;
      const waitMs = Math.floor(targetMs - (Date.now() - started));
      if (waitMs > 0) {
        await new Promise<void>((resolve) => {
          const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
          }, waitMs);
          const onAbort = () => {
            clearTimeout(timer);
            resolve();
          };
          signal?.addEventListener("abort", onAbort, { once: true });
        });
      }
    }
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export function canUseWhisperDllWorker(binaryPath: string): boolean {
  if (disableWarmWorkerForTests || process.platform !== "win32" || process.arch !== "x64") return false;
  const dir = path.dirname(binaryPath);
  return existsSync(path.join(dir, "whisper.dll")) && existsSync(path.join(dir, "ggml.dll"));
}

function clearWhisperWorkerIdle(worker: WarmWorkerState): void {
  if (!worker.idleTimer) return;
  clearTimeout(worker.idleTimer);
  worker.idleTimer = undefined;
}

function touchWhisperWorkerIdle(worker: WarmWorkerState): void {
  clearWhisperWorkerIdle(worker);
  if (worker.disposed || activeWorker !== worker || worker.pending) return;
  worker.idleTimer = setTimeout(() => {
    worker.idleTimer = undefined;
    if (activeWorker === worker && !worker.pending) disposeWhisperWarmServer();
  }, WHISPER_IDLE_MS);
  worker.idleTimer.unref?.();
}

/** 释放当前常驻 Whisper 热进程与临时编译文件。 */
export function disposeWhisperWarmServer(): void {
  const worker = activeWorker;
  if (!worker) return;
  activeWorker = null;
  worker.disposed = true;
  clearWhisperWorkerIdle(worker);
  if (worker.pending) {
    const job = worker.pending;
    worker.pending = null;
    job.reject(new Error("Whisper 热服务已关闭"));
  }
  worker.child?.kill();
  worker.cleanupReadyTemp();
}

export function disposeWhisperWarmServerIfMatches(target: { modelPath?: string; binaryDir?: string }): void {
  if (!activeWorker) return;
  if (target.modelPath && path.resolve(activeWorker.modelPath) === path.resolve(target.modelPath)) {
    disposeWhisperWarmServer();
    return;
  }
  if (target.binaryDir) {
    const normalizedDir = path.resolve(target.binaryDir).toLowerCase();
    const activeDir = path.resolve(path.dirname(activeWorker.binaryPath)).toLowerCase();
    if (activeDir === normalizedDir || activeDir.startsWith(normalizedDir + path.sep)) {
      disposeWhisperWarmServer();
    }
  }
}

function handleWorkerLine(
  worker: WarmWorkerState,
  rawLine: string,
  onReady: () => void,
  onStartFail: (error: Error) => void,
): void {
  if (!rawLine.startsWith(PROTOCOL_PREFIX)) return;
  const payload = rawLine.slice(PROTOCOL_PREFIX.length);
  const parts = payload.split(" ");
  const kind = parts[0];
  if (kind === "READY") {
    worker.cleanupReadyTemp();
    if (!worker.readySettled) {
      worker.readySettled = true;
      onReady();
    }
    return;
  }
  if (kind === "OK" && parts.length >= 4) {
    const id = Number(parts[1]);
    const text = Buffer.from(parts[3] ?? "", "base64").toString("utf8");
    if (worker.pending && worker.pending.id === id) {
      const job = worker.pending;
      worker.pending = null;
      job.resolve(text);
    }
    return;
  }
  if (kind === "ERR" && parts.length >= 4) {
    const id = Number(parts[1]);
    const code = parts[2] ?? "error";
    const msg = Buffer.from(parts[3] ?? "", "base64").toString("utf8");
    const err = new Error(`whisper-dll ${code}: ${msg}`);
    if (!worker.readySettled && id === 0) {
      worker.readySettled = true;
      onStartFail(err);
      return;
    }
    if (worker.pending && worker.pending.id === id) {
      const job = worker.pending;
      worker.pending = null;
      job.reject(err);
    }
  }
}

function spawnWhisperWarmWorker(spec: WhisperWarmSpec): WarmWorkerState {
  if (!exitHookRegistered) {
    exitHookRegistered = true;
    process.once("exit", () => disposeWhisperWarmServer());
  }

  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  const ready = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });

  const tempDirHolder = { dir: "", cleaned: false };
  const cleanupReadyTemp = () => {
    if (tempDirHolder.cleaned || !tempDirHolder.dir) return;
    tempDirHolder.cleaned = true;
    rm(tempDirHolder.dir, { recursive: true, force: true }).catch(() => undefined);
  };

  const dllDir = path.dirname(spec.binaryPath);
  const psCommand = [
    "$ErrorActionPreference = 'Stop'",
    "$csPath = $env:QONE_WHISPER_CS",
    "Add-Type -Path $csPath",
    "$code = [QoneWhisperWorker]::Run($env:QONE_WHISPER_DLL_DIR, $env:QONE_WHISPER_MODEL, [int]$env:QONE_WHISPER_GPU)",
    "exit $code",
  ].join("; ");

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    QONE_WHISPER_DLL_DIR: dllDir,
    QONE_WHISPER_MODEL: spec.modelPath,
    QONE_WHISPER_GPU: spec.useGpu ? "1" : "0",
  };

  // 先创建占位子进程引用，待临时 .cs 写入后再真正启动。
  const worker: WarmWorkerState = {
    signature: specSignature(spec),
    modelPath: spec.modelPath,
    binaryPath: spec.binaryPath,
    ready,
    readySettled: false,
    disposed: false,
    nextId: 1,
    pending: null,
    queue: Promise.resolve(),
    stdoutRemainder: "",
    stderrTail: "",
    cleanupReadyTemp,
  };

  const startTimer = setTimeout(() => {
    if (!worker.readySettled) {
      worker.readySettled = true;
      rejectReady(new Error("whisper-dll 启动超时"));
      if (activeWorker === worker) disposeWhisperWarmServer();
    }
  }, WORKER_START_TIMEOUT_MS);

  const onReady = () => {
    clearTimeout(startTimer);
    resolveReady();
  };
  const onStartFail = (err: Error) => {
    clearTimeout(startTimer);
    rejectReady(err);
    if (activeWorker === worker) disposeWhisperWarmServer();
  };

  void (async () => {
    try {
      const dir = await mkdtemp(path.join(qoneTemporaryDir(), "qone-whisper-dll-"));
      tempDirHolder.dir = dir;
      const csPath = path.join(dir, "worker.cs");
      await writeFile(csPath, WHISPER_DLL_WORKER_CS, "utf8");
      if (worker.disposed) {
        cleanupReadyTemp();
        onStartFail(new Error("Whisper 热服务已关闭"));
        return;
      }
      env.QONE_WHISPER_CS = csPath;
      const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psCommand], {
        cwd: dllDir,
        env,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
      worker.child = child;
      // 进程被外部中止或崩溃时吞掉异步 EPIPE，错误统一由 close / pending 回调传递。
      child.stdin.on("error", () => {});
      child.stdout.on("data", (chunk: Buffer) => {
        worker.stdoutRemainder += chunk.toString("utf8");
        const lines = worker.stdoutRemainder.split(/\r?\n/);
        worker.stdoutRemainder = lines.pop() ?? "";
        for (const line of lines) handleWorkerLine(worker, line, onReady, onStartFail);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        worker.stderrTail = (worker.stderrTail + chunk.toString("utf8")).slice(-800);
      });
      child.once("error", (err) => {
        onStartFail(err);
      });
      child.once("close", (code) => {
        clearTimeout(startTimer);
        clearWhisperWorkerIdle(worker);
        cleanupReadyTemp();
        const closeErr = new Error(`whisper-dll 进程退出 (code=${code ?? "null"})${worker.stderrTail.trim() ? `: ${worker.stderrTail.trim()}` : ""}`);
        if (!worker.readySettled) {
          worker.readySettled = true;
          rejectReady(closeErr);
        }
        if (worker.pending) {
          const job = worker.pending;
          worker.pending = null;
          job.reject(closeErr);
        }
        if (activeWorker === worker) activeWorker = null;
      });
    } catch (err) {
      onStartFail(err instanceof Error ? err : new Error(String(err)));
    }
  })();

  return worker;
}

async function ensureWhisperWarmWorker(spec: WhisperWarmSpec): Promise<WarmWorkerState> {
  const sig = specSignature(spec);
  if (activeWorker && !activeWorker.disposed && activeWorker.signature === sig) {
    clearWhisperWorkerIdle(activeWorker);
    await activeWorker.ready;
    touchWhisperWorkerIdle(activeWorker);
    return activeWorker;
  }
  if (activeWorker && activeWorker.pending) {
    // 正在执行旧模型转写时，不强杀正在工作的实例，先等它结束。
    await activeWorker.queue.catch(() => undefined);
    if (activeWorker && !activeWorker.disposed && activeWorker.signature === sig) {
      clearWhisperWorkerIdle(activeWorker);
      await activeWorker.ready;
      touchWhisperWorkerIdle(activeWorker);
      return activeWorker;
    }
  }
  disposeWhisperWarmServer();
  const worker = spawnWhisperWarmWorker(spec);
  activeWorker = worker;
  try {
    await worker.ready;
    touchWhisperWorkerIdle(worker);
    return worker;
  } catch (err) {
    if (activeWorker === worker) disposeWhisperWarmServer();
    throw err;
  }
}

async function writeAll(stream: NodeJS.WritableStream, data: Buffer): Promise<void> {
  if (stream.write(data)) return;
  await new Promise<void>((resolve, reject) => {
    const onDrain = () => {
      stream.off("error", onErr);
      resolve();
    };
    const onErr = (err: Error) => {
      stream.off("drain", onDrain);
      reject(err);
    };
    stream.once("drain", onDrain);
    stream.once("error", onErr);
  });
}

function sendTranscribeJob(
  worker: WarmWorkerState,
  samples: Float32Array,
  language: string,
  prompt: string | undefined,
  threads: number,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) return Promise.reject(new Error("语音转写已取消"));
  const stdin = worker.child?.stdin;
  if (worker.disposed || !stdin) return Promise.reject(new Error("Whisper 热服务不可用"));
  clearWhisperWorkerIdle(worker);

  const id = worker.nextId++;
  const pcmBuf = Buffer.from(samples.buffer, samples.byteOffset, samples.byteLength);
  const langB64 = Buffer.from(language || "auto", "utf8").toString("base64");
  const promptB64 = Buffer.from(prompt?.trim() ?? "", "utf8").toString("base64");
  const header = Buffer.from(`TR ${id} ${Math.max(1, threads)} ${langB64} ${promptB64} ${pcmBuf.byteLength}\n`, "utf8");

  return new Promise<string>((resolve, reject) => {
    let settled = false;
    const finish = (err?: Error, text?: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      if (worker.pending?.id === id) worker.pending = null;
      if (!err) touchWhisperWorkerIdle(worker);
      if (err) reject(err);
      else resolve(text ?? "");
    };
    const onAbort = () => {
      // 仅中止当前已送入 C 库的请求时才销毁进程，避免推理线程残留占用 GPU。
      finish(new Error("语音转写已取消"));
      if (worker.pending?.id === id) disposeWhisperWarmServer();
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      finish(new Error("本地语音识别超时"));
      if (worker.pending?.id === id) disposeWhisperWarmServer();
    }, WORKER_TRANSCRIBE_TIMEOUT_MS);

    worker.pending = {
      id,
      resolve: (text) => finish(undefined, text),
      reject: (err) => finish(err),
    };

    void (async () => {
      try {
        await writeAll(stdin, header);
        if (pcmBuf.byteLength > 0 && !worker.disposed) {
          await writeAll(stdin, pcmBuf);
        }
      } catch (err) {
        if (worker.pending?.id === id) worker.pending = null;
        finish(err instanceof Error ? err : new Error(String(err)));
      }
    })();
  });
}

async function waitWithAbort<T>(promise: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return promise;
  if (signal.aborted) throw new Error("已取消");
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new Error("已取消"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => { signal.removeEventListener("abort", onAbort); resolve(value); },
      (err) => { signal.removeEventListener("abort", onAbort); reject(err); },
    );
  });
}

/** 预热指定 Whisper 模型；无法启用 DLL 热服务时退化为限速预读权重缓存。 */
export async function warmLocalWhisperSpec(spec: WhisperWarmSpec, signal?: AbortSignal): Promise<"dll" | "cache" | "skipped"> {
  if (signal?.aborted) return "skipped";
  if (canUseWhisperDllWorker(spec.binaryPath)) {
    const sig = specSignature(spec);
    try {
      await waitWithAbort(ensureWhisperWarmWorker(spec), signal);
      return "dll";
    } catch {
      if (signal?.aborted) {
        if (activeWorker && activeWorker.signature === sig && !activeWorker.pending && !activeWorker.readySettled) {
          disposeWhisperWarmServer();
        }
        return "skipped";
      }
    }
  }
  const warmed = await warmModelFileCache(spec.modelPath, signal);
  return warmed ? "cache" : "skipped";
}

/** 尝试通过常驻 DLL 热服务转写；不可用或格式不兼容时返回 undefined 以回退 whisper-cli。 */
export async function tryTranscribeWithWhisperWarmWorker(
  req: WhisperWarmTranscribeRequest,
): Promise<string | undefined> {
  if (!canUseWhisperDllWorker(req.binaryPath)) return undefined;
  const samples = parseWhisperWavToFloat32(req.audioBuffer);
  if (!samples) return undefined;
  if (req.signal?.aborted) throw new Error("语音转写已取消");

  let worker: WarmWorkerState;
  try {
    worker = await waitWithAbort(ensureWhisperWarmWorker(req), req.signal);
  } catch {
    if (req.signal?.aborted) throw new Error("语音转写已取消");
    return undefined;
  }
  if (req.signal?.aborted) throw new Error("语音转写已取消");

  // whisper_context 不支持并发调用，按队列串行复用同一热进程。
  const runJob = worker.queue.then(async () => {
    if (req.signal?.aborted) throw new Error("语音转写已取消");
    if (worker.disposed) {
      // 前一请求取消可能销毁了热进程，此时尝试重新拉起一次，失败则返回 undefined 回退 CLI。
      try {
        worker = await waitWithAbort(ensureWhisperWarmWorker(req), req.signal);
      } catch {
        if (req.signal?.aborted) throw new Error("语音转写已取消");
        return undefined;
      }
    }
    return sendTranscribeJob(worker, samples, req.language, req.prompt, req.threads, req.signal);
  });
  worker.queue = runJob.then(() => undefined, () => undefined);
  return runJob;
}

/** 仅用于测试控制。 */
export function _setDisableWarmWorkerForTests(disabled: boolean): void {
  disableWarmWorkerForTests = disabled;
}

/** 仅用于测试观测。 */
export function _activeWhisperWarmWorkerPid(): number | undefined {
  return activeWorker?.child?.pid;
}
