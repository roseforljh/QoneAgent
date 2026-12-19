/**
 * 麦克风录音、16kHz 单声道 WAV 编码与 Codex 26.1215 同款自适应波形渲染引擎。
 * 统一输出 16kHz / 16-bit / Mono PCM WAV，免转码直连全部主流云端 STT 与本地 whisper.cpp。
 */

const TARGET_SAMPLE_RATE = 16_000;
const FIR_PHASES = 64;

interface PolyphaseFirTable {
  halfWidth: number;
  taps: number;
  weights: Float32Array;
}

const firTableCache = new Map<number, PolyphaseFirTable>();

/** 预计算多相 Hann-Sinc 低通滤波器表，避免主线程重采样循环内重复调用三角函数导致点击卡顿。 */
function getPolyphaseFirTable(ratio: number): PolyphaseFirTable {
  const key = Math.round(ratio * 1000);
  const cached = firTableCache.get(key);
  if (cached) return cached;

  const cutoff = 0.9 / ratio;
  const halfWidth = Math.max(4, Math.ceil(4 * ratio));
  const taps = halfWidth * 2 + 1;
  const weights = new Float32Array(FIR_PHASES * taps);

  for (let p = 0; p < FIR_PHASES; p++) {
    const frac = p / FIR_PHASES;
    const base = p * taps;
    let sum = 0;
    for (let k = -halfWidth; k <= halfWidth; k++) {
      const dx = k - frac;
      const absDx = Math.abs(dx);
      if (absDx >= halfWidth) {
        weights[base + k + halfWidth] = 0;
        continue;
      }
      const win = 0.5 * (1 + Math.cos((Math.PI * dx) / halfWidth));
      const x = Math.PI * cutoff * dx;
      const sinc = Math.abs(x) < 1e-6 ? 1 : Math.sin(x) / x;
      const w = sinc * win;
      weights[base + k + halfWidth] = w;
      sum += w;
    }
    if (sum > 0) {
      for (let t = 0; t < taps; t++) weights[base + t] = weights[base + t]! / sum;
    }
  }

  const table: PolyphaseFirTable = { halfWidth, taps, weights };
  firTableCache.set(key, table);
  return table;
}

/**
 * 高速抗混叠重采样至 16kHz 单声道 Float32：
 * 降采样时使用预计算多相 Hann-Sinc FIR 表，纯浮点乘加零三角函数开销，抑制 >7.2kHz 高频混叠。
 */
export function resampleTo16k(input: Float32Array, sourceRate: number): Float32Array {
  if (sourceRate <= 0 || input.length === 0) return new Float32Array(0);
  if (sourceRate === TARGET_SAMPLE_RATE) return input;
  const ratio = sourceRate / TARGET_SAMPLE_RATE;
  const outLength = Math.max(1, Math.floor(input.length / ratio));
  const out = new Float32Array(outLength);

  if (ratio <= 1) {
    for (let i = 0; i < outLength; i++) {
      const pos = i * ratio;
      const index = Math.floor(pos);
      const frac = pos - index;
      const a = input[index] ?? 0;
      const b = input[Math.min(index + 1, input.length - 1)] ?? a;
      out[i] = a + (b - a) * frac;
    }
    return out;
  }

  const { halfWidth, taps, weights } = getPolyphaseFirTable(ratio);
  const inputLen = input.length;
  for (let i = 0; i < outLength; i++) {
    const center = i * ratio;
    const baseIdx = Math.floor(center);
    const phase = Math.min(FIR_PHASES - 1, Math.floor((center - baseIdx) * FIR_PHASES));
    const wOffset = phase * taps;
    let acc = 0;
    const startIdx = baseIdx - halfWidth;
    if (startIdx >= 0 && startIdx + taps <= inputLen) {
      for (let t = 0; t < taps; t++) {
        acc += input[startIdx + t]! * weights[wOffset + t]!;
      }
    } else {
      let wSum = 0;
      for (let t = 0; t < taps; t++) {
        const idx = startIdx + t;
        if (idx < 0 || idx >= inputLen) continue;
        const w = weights[wOffset + t]!;
        acc += input[idx]! * w;
        wSum += w;
      }
      if (wSum > 0) acc /= wSum;
    }
    out[i] = acc;
  }
  return out;
}

/** 去除麦克风直流偏置并对偏低电平人声做温和归一化（上限 +12dB，防止放大静音底噪）。 */
function conditionSpeechSamples(samples: Float32Array): Float32Array {
  if (samples.length === 0) return samples;
  let mean = 0;
  for (let i = 0; i < samples.length; i++) mean += samples[i] ?? 0;
  mean /= samples.length;

  let peak = 0;
  const centered = new Float32Array(samples.length);
  for (let i = 0; i < samples.length; i++) {
    const v = (samples[i] ?? 0) - mean;
    centered[i] = v;
    const abs = Math.abs(v);
    if (abs > peak) peak = abs;
  }

  if (peak >= 0.02 && peak < 0.5) {
    const gain = Math.min(4, 0.85 / peak);
    for (let i = 0; i < centered.length; i++) {
      centered[i] = Math.max(-1, Math.min(1, centered[i]! * gain));
    }
  }
  return centered;
}

/** 将 Float32 PCM 编码为标准 44 字节头 16kHz 16-bit 单声道 WAV。 */
export function encodeWav16kMono(samples: Float32Array, sourceSampleRate: number): Uint8Array {
  const resampled = conditionSpeechSamples(resampleTo16k(samples, sourceSampleRate));
  const dataLength = resampled.length * 2;
  const buffer = new ArrayBuffer(44 + dataLength);
  const view = new DataView(buffer);

  const writeString = (offset: number, text: string) => {
    for (let i = 0; i < text.length; i++) view.setUint8(offset + i, text.charCodeAt(i));
  };

  writeString(0, "RIFF");
  view.setUint32(4, 36 + dataLength, true);
  writeString(8, "WAVE");
  writeString(12, "fmt ");
  view.setUint32(16, 16, true); // PCM fmt 块大小
  view.setUint16(20, 1, true); // PCM 格式
  view.setUint16(22, 1, true); // 单声道
  view.setUint32(24, TARGET_SAMPLE_RATE, true);
  view.setUint32(28, TARGET_SAMPLE_RATE * 2, true); // ByteRate
  view.setUint16(32, 2, true); // BlockAlign
  view.setUint16(34, 16, true); // BitsPerSample
  writeString(36, "data");
  view.setUint32(40, dataLength, true);

  let offset = 44;
  for (let i = 0; i < resampled.length; i++) {
    const clamped = Math.max(-1, Math.min(1, resampled[i] ?? 0));
    view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
    offset += 2;
  }
  return new Uint8Array(buffer);
}

/** 分块 Base64 编码，避免大录音触发 String.fromCharCode 栈溢出。 */
export function uint8ArrayToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = "";
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const slice = bytes.subarray(i, Math.min(i + chunkSize, bytes.length));
    binary += String.fromCharCode(...slice);
  }
  return btoa(binary);
}

/**
 * 自适应底噪衰减响度计（对齐 Codex 26.1215 qSvR）：
 * 追踪近 3 秒背景噪声第 20 百分位，自动压低环境底噪并平滑人声能量。
 */
export class AdaptiveAudioMeter {
  private samples: Array<{ time: number; decibels: number }> = [];
  private time = 0;
  private lastEstimate = 0;
  private attenuation = 0;
  private filteredPower = 0;

  sample(rms: number, deltaSec: number): number {
    if (!Number.isFinite(rms) || rms < 0) return 0;
    this.time += deltaSec;
    const db = Math.max(-160, 20 * Math.log10(Math.max(rms, 1e-8)));
    this.updateBackground(db);
    const power = rms === 0 ? 0 : 10 ** ((db - this.attenuation) / 13);
    this.filteredPower += (power - this.filteredPower) * (1 - 0.85 ** (deltaSec / 0.01));
    return Math.min(1, 64 * this.filteredPower);
  }

  private updateBackground(db: number): void {
    const elapsed = this.time - this.lastEstimate;
    if (elapsed < 0.05) return;
    this.lastEstimate = this.time;
    this.samples = this.samples.filter((entry) => this.time - entry.time <= 3);
    this.samples.push({ time: this.time, decibels: db });
    if (this.samples.length > 60) this.samples.shift();
    const oldest = this.samples[0];
    if (!oldest || this.time - oldest.time < 1) return;
    const sorted = this.samples.map((entry) => entry.decibels).sort((a, b) => a - b);
    const target = Math.min(6.5, Math.max(0, (sorted[Math.floor(sorted.length / 5)] ?? db) + 35));
    const tau = target > this.attenuation ? 3 : 0.5;
    this.attenuation += (target - this.attenuation) * (1 - Math.exp(-Math.min(elapsed, 0.1) / tau));
  }
}

/**
 * 水平滚动圆角柱形波形渲染器（对齐 Codex 26.1215 YLRr）：
 * 2px 柱宽、5px 间距、左右 20px 平滑淡出边缘，支持减弱动态效果模式。
 */
export class ScrollingWaveformRenderer {
  private history: Array<{ level: number; opacity: number }> = Array.from({ length: 96 }, () => ({ level: 0, opacity: 0.45 }));
  private level = 0;
  private envelope = 0;
  private opacity = 0.45;
  private phase = 0;

  receive(level: number): void {
    this.level = level < 0.0025 ? 0 : Math.min(1, level);
  }

  advance(deltaMs: number, reducedMotion: boolean): void {
    const dt = Math.max(0, Math.min(deltaMs, 100));
    const attackOrRelease = this.level > this.envelope ? 35 : 90;
    this.envelope += (this.level - this.envelope) * (1 - Math.exp(-dt / attackOrRelease));
    const targetOpacity = this.level > 0 ? 1 : 0.45;
    this.opacity = reducedMotion ? targetOpacity : this.opacity + (targetOpacity - this.opacity) * (1 - Math.exp(-dt / 100));
    this.phase += (60 * dt) / 1000;
    while (this.phase >= 5) {
      this.history.push({ level: Math.max(this.level, this.envelope * 0.7), opacity: this.opacity });
      this.history.shift();
      this.phase -= 5;
    }
  }

  draw(canvas: HTMLCanvasElement, reducedMotion: boolean): void {
    const ctx = canvas.getContext("2d");
    const width = canvas.clientWidth;
    const height = canvas.clientHeight;
    if (!ctx || width === 0 || height === 0) return;

    const needed = Math.ceil(width / 5) + 4;
    if (needed > this.history.length) {
      this.history.unshift(...Array.from({ length: needed - this.history.length }, () => ({ level: 0, opacity: 0.45 })));
    }
    const dpr = window.devicePixelRatio || 1;
    const pixelW = Math.round(width * dpr);
    const pixelH = Math.round(height * dpr);
    if (canvas.width !== pixelW || canvas.height !== pixelH) {
      canvas.width = pixelW;
      canvas.height = pixelH;
    }

    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = getComputedStyle(canvas).color || "currentColor";

    const pattern = [0.3, 0.5, 1, 0.7, 0.4, 0.7];
    const phaseShift = reducedMotion ? 0 : this.phase;
    for (let i = 0; i < this.history.length; i++) {
      const x = width - 2 - 5 * i - phaseShift;
      if (x <= 0) break;
      const item = this.history[this.history.length - 1 - i];
      const value = reducedMotion ? this.envelope * (pattern[i % pattern.length] ?? 1) : (item?.level ?? 0);
      const edge = Math.min(1, Math.max(0, Math.min(x, width - x - 2)) / 20);
      const smoothEdge = edge * edge * (3 - 2 * edge);
      ctx.globalAlpha = 0.72 * (reducedMotion ? this.opacity : (item?.opacity ?? 0.45)) * smoothEdge;
      const barH = 2.5 + value * (height * 0.84 - 2.5);
      const drawX = Math.round(x * dpr) / dpr;
      ctx.beginPath();
      if (typeof ctx.roundRect === "function") {
        ctx.roundRect(drawX, (height - barH) / 2, 2, barH, 1);
      } else {
        ctx.rect(drawX, (height - barH) / 2, 2, barH);
      }
      ctx.fill();
    }
    ctx.globalAlpha = 1;
  }
}

export interface RecordedAudioResult {
  wavBytes: Uint8Array;
  audioBase64: string;
  mimeType: "audio/wav";
  durationMs: number;
}

/** 将采集到的 PCM 分块合并并编码为 16kHz 单声道 WAV。 */
export function encodeRecordedChunks(
  chunks: readonly Float32Array[],
  sampleRate: number,
  durationMs: number,
): RecordedAudioResult {
  const totalLength = chunks.reduce((acc, item) => acc + item.length, 0);
  const merged = new Float32Array(totalLength);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const wavBytes = encodeWav16kMono(merged, sampleRate);
  return {
    wavBytes,
    audioBase64: uint8ArrayToBase64(wavBytes),
    mimeType: "audio/wav",
    durationMs,
  };
}

/** 轻量录音器：Web Audio 采集原始 PCM 并同步回调实时音量级别。 */
export class VoiceRecorder {
  private stream: MediaStream | null = null;
  private context: AudioContext | null = null;
  private source: MediaStreamAudioSourceNode | null = null;
  private processor: ScriptProcessorNode | null = null;
  private silentGain: GainNode | null = null;
  private chunks: Float32Array[] = [];
  private sampleRate = 48_000;
  private startedAt = 0;
  private meter = new AdaptiveAudioMeter();

  async start(onLevel?: (level: number) => void): Promise<void> {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("当前环境不支持麦克风录音");
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: {
        channelCount: 1,
        echoCancellation: true,
        noiseSuppression: true,
        autoGainControl: true,
      },
    });
    this.stream = stream;
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    const context = new AudioCtx();
    if (context.state === "suspended") await context.resume();
    this.context = context;
    this.sampleRate = context.sampleRate || 48_000;
    this.chunks = [];
    this.startedAt = performance.now();
    this.meter = new AdaptiveAudioMeter();

    const source = context.createMediaStreamSource(stream);
    const processor = context.createScriptProcessor(2048, 1, 1);
    const silentGain = context.createGain();
    silentGain.gain.value = 0;

    processor.onaudioprocess = (event) => {
      const channel = event.inputBuffer.getChannelData(0);
      if (!channel.length) return;
      this.chunks.push(new Float32Array(channel));
      let sumSq = 0;
      for (let i = 0; i < channel.length; i++) {
        const v = channel[i] ?? 0;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / channel.length);
      const level = this.meter.sample(rms, channel.length / this.sampleRate);
      onLevel?.(level);
    };

    source.connect(processor);
    processor.connect(silentGain);
    silentGain.connect(context.destination);

    this.source = source;
    this.processor = processor;
    this.silentGain = silentGain;
  }

  /** 立即停止麦克风采集并分离原始 PCM 缓冲（几乎零耗时），将重采样与 WAV 编码延后至下一帧避免 UI 卡顿。 */
  stopRaw(): { chunks: Float32Array[]; sampleRate: number; durationMs: number } {
    const durationMs = Math.max(0, Math.round(performance.now() - this.startedAt));
    const sampleRate = this.sampleRate;
    const chunks = this.chunks;
    this.cleanup();
    return { chunks, sampleRate, durationMs };
  }

  stop(): RecordedAudioResult {
    const { chunks, sampleRate, durationMs } = this.stopRaw();
    return encodeRecordedChunks(chunks, sampleRate, durationMs);
  }

  abort(): void {
    this.cleanup();
  }

  private cleanup(): void {
    if (this.processor) {
      this.processor.onaudioprocess = null;
      try { this.processor.disconnect(); } catch { /* ignore */ }
      this.processor = null;
    }
    if (this.source) {
      try { this.source.disconnect(); } catch { /* ignore */ }
      this.source = null;
    }
    if (this.silentGain) {
      try { this.silentGain.disconnect(); } catch { /* ignore */ }
      this.silentGain = null;
    }
    if (this.context) {
      void this.context.close().catch(() => undefined);
      this.context = null;
    }
    if (this.stream) {
      for (const track of this.stream.getTracks()) track.stop();
      this.stream = null;
    }
    this.chunks = [];
  }
}

/** 轻微柔和的开始/结束听写提示音（Web Audio 合成，无需外部音频文件）。 */
export function playDictationCue(kind: "start" | "stop" | "error"): void {
  try {
    const AudioCtx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = "sine";

    if (kind === "start") {
      osc.frequency.setValueAtTime(520, now);
      osc.frequency.exponentialRampToValueAtTime(680, now + 0.065);
    } else if (kind === "stop") {
      osc.frequency.setValueAtTime(600, now);
      osc.frequency.exponentialRampToValueAtTime(440, now + 0.065);
    } else {
      osc.frequency.setValueAtTime(300, now);
      osc.frequency.exponentialRampToValueAtTime(220, now + 0.09);
    }

    gain.gain.setValueAtTime(0.0001, now);
    gain.gain.exponentialRampToValueAtTime(0.055, now + 0.012);
    gain.gain.exponentialRampToValueAtTime(0.0001, now + 0.09);

    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start(now);
    osc.stop(now + 0.1);
    osc.onended = () => {
      void ctx.close().catch(() => undefined);
    };
  } catch { /* 音频上下文受限时静默跳过 */ }
}
