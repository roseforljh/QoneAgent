import { afterAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { createDefaultVoiceConfig } from "@qone/protocol";
import {
  disposeWhisperWarmServer,
  localModelFilePath,
  prewarmLocalWhisper,
  resolveWhisperBinary,
  transcribeWithLocalWhisper,
  type LocalWhisperTranscribeOptions,
} from "../src/voice/local-whisper";
import {
  _activeWhisperWarmWorkerPid,
  _setDisableWarmWorkerForTests,
  parseWhisperWavToFloat32,
  warmModelFileCache,
} from "../src/voice/local-whisper-warm";

const execFileAsync = promisify(execFile);

function buildWav(options: {
  sampleRate: number;
  channels: number;
  audioFormat: 1 | 3;
  bitsPerSample: 16 | 32 | 8;
  samples: number[];
  extraChunk?: boolean;
}): Buffer {
  const bytesPerSample = options.bitsPerSample / 8;
  const dataBytes = options.samples.length * bytesPerSample;
  const fmtChunk = Buffer.alloc(24);
  fmtChunk.write("fmt ", 0, "ascii");
  fmtChunk.writeUInt32LE(16, 4);
  fmtChunk.writeUInt16LE(options.audioFormat, 8);
  fmtChunk.writeUInt16LE(options.channels, 10);
  fmtChunk.writeUInt32LE(options.sampleRate, 12);
  fmtChunk.writeUInt32LE(options.sampleRate * options.channels * bytesPerSample, 16);
  fmtChunk.writeUInt16LE(options.channels * bytesPerSample, 20);
  fmtChunk.writeUInt16LE(options.bitsPerSample, 22);

  // 插入奇数长度的扩展块，覆盖 RIFF 块对齐跳过逻辑
  const extra = options.extraChunk
    ? Buffer.concat([Buffer.from("JUNK"), Buffer.from([3, 0, 0, 0]), Buffer.from("abc\0")])
    : Buffer.alloc(0);

  const dataHeader = Buffer.alloc(8);
  dataHeader.write("data", 0, "ascii");
  dataHeader.writeUInt32LE(dataBytes, 4);

  const payload = Buffer.alloc(dataBytes);
  for (let i = 0; i < options.samples.length; i++) {
    if (options.audioFormat === 1 && options.bitsPerSample === 16) {
      payload.writeInt16LE(Math.round(options.samples[i]! * 32767), i * 2);
    } else if (options.audioFormat === 3 && options.bitsPerSample === 32) {
      payload.writeFloatLE(options.samples[i]!, i * 4);
    } else if (options.audioFormat === 1 && options.bitsPerSample === 8) {
      payload.writeUInt8(128, i);
    }
  }

  const body = Buffer.concat([Buffer.from("WAVE"), fmtChunk, extra, dataHeader, payload]);
  const riff = Buffer.alloc(8);
  riff.write("RIFF", 0, "ascii");
  riff.writeUInt32LE(body.byteLength, 4);
  return Buffer.concat([riff, body]);
}

afterAll(() => {
  _setDisableWarmWorkerForTests(false);
  disposeWhisperWarmServer();
});

describe("local whisper warm worker & cache pre-read", () => {
  test("parseWhisperWavToFloat32 handles PCM16, Float32 and extra RIFF chunks while rejecting unsupported formats", () => {
    const pcmWav = buildWav({
      sampleRate: 16_000,
      channels: 1,
      audioFormat: 1,
      bitsPerSample: 16,
      samples: [0, 0.5, -0.5],
      extraChunk: true,
    });
    const pcm = parseWhisperWavToFloat32(pcmWav);
    expect(pcm).toBeDefined();
    expect(pcm!.length).toBe(3);
    expect(pcm![0]).toBeCloseTo(0, 3);
    expect(pcm![1]).toBeCloseTo(0.5, 3);
    expect(pcm![2]).toBeCloseTo(-0.5, 3);

    const floatWav = buildWav({
      sampleRate: 16_000,
      channels: 1,
      audioFormat: 3,
      bitsPerSample: 32,
      samples: [0.25, -0.75],
    });
    const flt = parseWhisperWavToFloat32(floatWav);
    expect(flt).toBeDefined();
    expect(flt!.length).toBe(2);
    expect(flt![0]).toBeCloseTo(0.25, 5);
    expect(flt![1]).toBeCloseTo(-0.75, 5);

    expect(parseWhisperWavToFloat32(buildWav({ sampleRate: 8_000, channels: 1, audioFormat: 1, bitsPerSample: 16, samples: [0] }))).toBeUndefined();
    expect(parseWhisperWavToFloat32(buildWav({ sampleRate: 16_000, channels: 2, audioFormat: 1, bitsPerSample: 16, samples: [0, 0] }))).toBeUndefined();
    expect(parseWhisperWavToFloat32(buildWav({ sampleRate: 16_000, channels: 1, audioFormat: 1, bitsPerSample: 8, samples: [0] }))).toBeUndefined();
    expect(parseWhisperWavToFloat32(Buffer.from("not a wav"))).toBeUndefined();
  });

  test("warmModelFileCache throttles reads and honors abort signal without throwing", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "qone-whisper-cache-test-"));
    try {
      const file = path.join(tmp, "weights.bin");
      await writeFile(file, Buffer.alloc(128 * 1024, 7));

      const t0 = Date.now();
      const ok = await warmModelFileCache(file, undefined, {
        chunkBytes: 16 * 1024,
        bytesPerSec: 512 * 1024,
      });
      const elapsed = Date.now() - t0;
      expect(ok).toBe(true);
      expect(elapsed).toBeGreaterThanOrEqual(180);

      const controller = new AbortController();
      const abortedPromise = warmModelFileCache(file, controller.signal, {
        chunkBytes: 16 * 1024,
        bytesPerSec: 64 * 1024,
      });
      setTimeout(() => controller.abort(), 30);
      expect(await abortedPromise).toBe(false);
      expect(await warmModelFileCache(path.join(tmp, "missing.bin"))).toBe(false);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("prewarmLocalWhisper exports expected signature and skips quietly when assets are missing", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "qone-whisper-empty-"));
    const prevDataDir = process.env.QONE_DATA_DIR;
    process.env.QONE_DATA_DIR = tmp;
    try {
      const config = createDefaultVoiceConfig().local;
      config.modelId = "large-v3-turbo";
      config.computeBackend = "cpu";
      const opts: Omit<LocalWhisperTranscribeOptions, "audioBuffer"> = { config, language: "zh" };
      await expect(prewarmLocalWhisper(opts)).resolves.toBeUndefined();
      expect(_activeWhisperWarmWorkerPid()).toBeUndefined();
    } finally {
      if (prevDataDir === undefined) delete process.env.QONE_DATA_DIR;
      else process.env.QONE_DATA_DIR = prevDataDir;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("real Windows whisper.dll warm worker reuses process with zero TCP listeners, UTF-8 prompt, cancel, and CLI fallback", async () => {
    if (process.platform !== "win32") return;
    const modelId = "large-v3-turbo-q5_0" as const;
    const bin = await resolveWhisperBinary(undefined, "cuda-12");
    const modelPath = localModelFilePath(modelId);
    if (!bin || !existsSync(modelPath) || !existsSync(path.join(path.dirname(bin), "whisper.dll"))) {
      return;
    }

    const tmp = await mkdtemp(path.join(os.tmpdir(), "qone-whisper-live-"));
    const wavPath = path.join(tmp, "zh-sample.wav");
    try {
      // 使用系统内置语音合成生成真实 16kHz 单声道中文 WAV
      await execFileAsync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        [
          "Add-Type -AssemblyName System.Speech",
          "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer",
          "$f = New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000, [System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen, [System.Speech.AudioFormat.AudioChannel]::Mono)",
          `$s.SetOutputToWaveFile('${wavPath.replace(/'/g, "''")}', $f)`,
          "$s.Speak('你好，这是本地语音转写的预热测试，QoneAgent。')",
          "$s.Dispose()",
        ].join("; "),
      ], { windowsHide: true, timeout: 15_000 });
      const wavBuffer = await Bun.file(wavPath).arrayBuffer().then((ab) => Buffer.from(ab));

      const config = createDefaultVoiceConfig().local;
      config.modelId = modelId;
      config.computeBackend = "cuda-12";
      config.threads = 4;

      const tWarm = Date.now();
      await prewarmLocalWhisper({ config, language: "auto" });
      const warmMs = Date.now() - tWarm;
      const pidAfterWarm = _activeWhisperWarmWorkerPid();
      expect(pidAfterWarm).toBeGreaterThan(0);

      // 确认常驻热进程没有监听任何 TCP 端口（零防火墙弹窗、零本机暴露接口）
      const { stdout: portCheck } = await execFileAsync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `@(Get-NetTCPConnection -OwningProcess ${pidAfterWarm} -ErrorAction SilentlyContinue).Count`,
      ], { windowsHide: true, timeout: 10_000 });
      expect(Number(portCheck.trim())).toBe(0);

      const t1 = Date.now();
      const text1 = await transcribeWithLocalWhisper({
        audioBuffer: wavBuffer,
        config,
        language: "auto",
        prompt: "以下是普通话的句子，包含 QoneAgent 和本地语音转写。",
      });
      const call1Ms = Date.now() - t1;
      expect(_activeWhisperWarmWorkerPid()).toBe(pidAfterWarm);
      expect(text1).toContain("预热测试");
      expect(text1).toContain("QoneAgent");

      const t2 = Date.now();
      const text2 = await transcribeWithLocalWhisper({
        audioBuffer: wavBuffer,
        config,
        language: "zh",
        prompt: "QoneAgent",
      });
      const call2Ms = Date.now() - t2;
      expect(_activeWhisperWarmWorkerPid()).toBe(pidAfterWarm);
      expect(text2).toContain("预热测试");

      // 预中止信号不得杀掉常驻热进程
      const preAborted = new AbortController();
      preAborted.abort();
      await expect(transcribeWithLocalWhisper({
        audioBuffer: wavBuffer,
        config,
        language: "zh",
        signal: preAborted.signal,
      })).rejects.toThrow("语音转写已取消");
      expect(_activeWhisperWarmWorkerPid()).toBe(pidAfterWarm);

      // 释放后不再有活跃 PID，且系统进程已退出
      disposeWhisperWarmServer();
      expect(_activeWhisperWarmWorkerPid()).toBeUndefined();
      await new Promise((r) => setTimeout(r, 150));
      const { stdout: aliveCheck } = await execFileAsync("powershell.exe", [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `if (Get-Process -Id ${pidAfterWarm} -ErrorAction SilentlyContinue) { 'alive' } else { 'gone' }`,
      ], { windowsHide: true, timeout: 10_000 });
      expect(aliveCheck.trim()).toBe("gone");

      // 对比关闭热服务后的 CLI 兼容回退路径（验证参数、语言、提示词与输出均正常）
      _setDisableWarmWorkerForTests(true);
      const tCli = Date.now();
      const cliText = await transcribeWithLocalWhisper({
        audioBuffer: wavBuffer,
        config,
        language: "zh",
        prompt: "QoneAgent, 中文热词",
      });
      const cliMs = Date.now() - tCli;
      expect(cliText).toContain("预热测试");
      expect(_activeWhisperWarmWorkerPid()).toBeUndefined();

      console.log(JSON.stringify({ warmMs, call1Ms, call2Ms, cliMs, text1, text2, cliText }));
    } finally {
      _setDisableWarmWorkerForTests(false);
      disposeWhisperWarmServer();
      await rm(tmp, { recursive: true, force: true });
    }
  }, 60_000);
});
