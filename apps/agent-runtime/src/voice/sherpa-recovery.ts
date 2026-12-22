import { createLogger } from "@qone/shared";

const log = createLogger("voice");

export interface SherpaSegment {
  text: string;
  /** The engine reported dropped audio, a token limit or a repetition loop. */
  truncated: boolean;
}

export function readMonoWav(wavBuffer: Buffer) {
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
export function splitQwenAsrWav(wav: Buffer, maxSeconds = 30): Buffer[] {
  const info = readMonoWav(wav);
  if (!info) throw new Error("本地语音识别需要单声道 16 位 PCM WAV 录音");
  const { sampleRate, dataStart, sampleCount } = info;
  const half = Math.floor(maxSeconds * sampleRate / 2);
  const limit = half * 2;
  if (sampleCount <= limit) return [wav];

  // 在后半段找能量最低的 100ms 窗口，从停顿中间切开；给尾段留足上下文。
  const frame = Math.round(sampleRate / 10);
  const chunks: Buffer[] = [];
  let start = 0;
  while (start < sampleCount) {
    let end = sampleCount;
    if (sampleCount - start > limit) {
      const last = Math.min(start + limit, sampleCount - half);
      let minEnergy = Infinity;
      for (let mid = last; mid >= start + half; mid -= frame) {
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

/** Seconds that stand out from the background. Silence and steady noise count as zero. */
export function voicedSeconds(wav: Buffer, floor = 0.003): number {
  const info = readMonoWav(wav);
  if (!info) return 0;
  const { sampleRate, dataStart, sampleCount } = info;
  const frame = Math.round(sampleRate / 10);
  const levels: number[] = [];
  for (let from = 0; from + frame <= sampleCount; from += frame) {
    let sum = 0, squares = 0;
    for (let i = from; i < from + frame; i++) {
      const value = wav.readInt16LE(dataStart + 2 * i) / 32768;
      sum += value;
      squares += value * value;
    }
    levels.push(Math.sqrt(Math.max(0, squares / frame - (sum / frame) ** 2)));
  }
  if (!levels.length) return 0;
  const sorted = [...levels].sort((a, b) => a - b);
  const quiet = sorted[Math.floor((sorted.length - 1) * 0.1)]!;
  const loud = sorted[Math.floor((sorted.length - 1) * 0.95)]!;
  if (loud < quiet * 1.5) return 0;
  // Continuous speech has no quiet frames, so its own loudness also bounds the threshold.
  const threshold = Math.max(floor, Math.min(quiet * 3, loud / 4));
  return levels.filter((level) => level > threshold).length / 10;
}

/** A decoder that stops at once leaves nothing, half a UTF-8 character, or its bare language prefix. */
function usableText(text: string) {
  const clean = text.replaceAll("\ufffd", "").trim();
  return clean === "language" ? "" : clean;
}

const letters = (text: string) => [...text.toLowerCase().replace(/[\s\p{P}\p{S}]/gu, "")];

/** Instead of the speech, the decoder can recite its context prompt, or translate it for foreign speech. */
export function echoesContext(text: string, context: string) {
  const said = letters(text).join(""), prompt = letters(context), run = 16;
  if (prompt.length < run) return prompt.length >= 8 && said.includes(prompt.join(""));
  for (let i = 0; i + run <= prompt.length; i++) if (said.includes(prompt.slice(i, i + run).join(""))) return true;
  const han = /\p{Script=Han}/u;
  return han.test(context) && !han.test(text) && (context.match(/[a-z]{4,}/gi) ?? []).some((term) => said.includes(term.toLowerCase()));
}

/**
 * Characters per voiced second. Over 100 hard clips the median was 5.7; clips that had silently lost a
 * sentence sat just below 4. A slow speaker only costs a second look, since equal text is kept.
 */
const MIN_RATE = 4.2;

function assess({ text, truncated }: SherpaSegment, chunk: Buffer, minRate = MIN_RATE) {
  const clean = usableText(text);
  const count = letters(clean).length;
  const voiced = voicedSeconds(chunk);
  // Faint speech is worth another try, but too close to room noise to reject the recording over.
  const audible = voicedSeconds(chunk, 0.001);
  return {
    text: clean,
    count,
    voiced,
    suspect: truncated || clean !== text.trim() || (audible >= 1 && count < audible * minRate),
    failed: truncated || (voiced >= 1.5 && count < Math.max(1, voiced * 0.15)),
  };
}

export function joinTranscript(parts: string[]): string {
  return parts.filter(Boolean).reduce((text, part) => {
    const space = text && !/[\p{Script=Han}，。！？；：、]$/u.test(text) && !/^\p{Script=Han}/u.test(part);
    return text + (space ? " " : "") + part;
  }, "");
}

/**
 * LLM recognizers sometimes end a segment on the first token and still report success, usually because of
 * the context prompt. Compare every segment with the speech it contains, decode suspicious ones again
 * without the prompt, then in shorter pieces. Speech that stays unrecognized is an error, never a silent gap.
 */
export async function transcribeSegments(
  chunks: Buffer[],
  decode: (chunks: Buffer[], withPrompt: boolean) => Promise<SherpaSegment[]>,
  context = "",
): Promise<string> {
  // Retries run without the prompt, so words the user really said come back from there.
  const first = (await decode(chunks, true)).map((segment) => echoesContext(segment.text, context) ? { ...segment, text: "\ufffd" } : segment);
  // A segment that lost its first half still has text; it stands out against the speaker's own pace.
  const rates = first.map((segment, i) => letters(usableText(segment.text)).length / Math.max(1, voicedSeconds(chunks[i]!))).sort((a, b) => a - b);
  const minRate = Math.max(MIN_RATE, rates.length > 2 ? rates[Math.floor(rates.length / 2)]! * 0.6 : 0);
  const texts: string[] = [];
  for (const [index, chunk] of chunks.entries()) {
    let best = assess(first[index]!, chunk, minRate);
    if (best.suspect) {
      const before = best.count;
      let split = false;
      for (const seconds of [30, 15, 7.5]) {
        const pieces = splitQwenAsrWav(chunk, seconds);
        if (seconds < 30 && pieces.length === 1) continue;
        // Merely slow speech gets one shorter pass; only lost speech is worth cutting finer.
        if (split && !best.failed) break;
        split = pieces.length > 1;
        const results = (await decode(pieces, false)).map((result, i) => assess(result, pieces[i]!));
        const text = joinTranscript(results.map((result) => result.text));
        const next = {
          ...assess({ text, truncated: false }, chunk, minRate),
          ...(results.some((result) => result.failed) ? { suspect: true, failed: true } : {}),
        };
        // The prompted text spells terms better, so replace it only for clearly more content.
        if (best.failed && !next.failed || best.failed === next.failed && next.count > best.count * 1.3) best = next;
        if (!best.suspect) break;
      }
      log.warn("voice segment decoded again", {
        segment: index + 1, segments: chunks.length, voicedSec: best.voiced, before, after: best.count, recovered: !best.failed,
      });
    }
    if (best.failed) throw new Error("本地语音识别结果不完整，请重试或更换模型");
    texts.push(best.text);
  }
  return joinTranscript(texts);
}
