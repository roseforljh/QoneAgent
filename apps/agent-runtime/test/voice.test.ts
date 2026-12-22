import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  createDefaultVoiceConfig,
  decodeCommand,
  voiceApiKeySecret,
  voiceAppKeySecret,
  type RuntimeEvent,
  type VoiceProviderProfile,
} from "@qone/protocol";
import {
  cleanWhisperOutput,
  listInstalledLocalBackends,
  modelDownloadCandidates,
  parseNvidiaSmiOutput,
  resolveWhisperBinary,
  sanitizeWhisperCliPrompt,
  supportedLocalBackends,
  whisperAssetName,
} from "../src/voice/local-whisper";
import {
  encodeWavForSherpaWebSocket,
  parseSherpaOfflineOutput,
  sherpaAssetPattern,
  supportedSherpaBackends,
} from "../src/voice/local-sherpa";
import { echoesContext, joinTranscript, splitQwenAsrWav, transcribeSegments, voicedSeconds } from "../src/voice/sherpa-recovery";
import { transcribeWithCloudProvider } from "../src/voice/providers";
import { saveRecording } from "../src/voice/recordings";
import { normalizeVoiceConfig, VoiceService } from "../src/voice/service";

const SAMPLE_WAV = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(128, 1)]);

function makeProfile(overrides: Partial<VoiceProviderProfile>): VoiceProviderProfile {
  return {
    id: "openai",
    presetId: "openai",
    name: "OpenAI",
    protocol: "openai-whisper",
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini-transcribe",
    ...overrides,
  };
}

describe("voice protocol & providers", () => {
  test("decodes all voice commands through protocol boundary", () => {
    const config = createDefaultVoiceConfig();
    expect(decodeCommand(JSON.stringify({ type: "voice.status", requestId: "r1" }))?.type).toBe("voice.status");
    expect(decodeCommand(JSON.stringify({ type: "voice.prewarm", requestId: "r1b" }))?.type).toBe("voice.prewarm");
    expect(decodeCommand(JSON.stringify({ type: "voice.prewarm", requestId: "r1c", release: true }))).toMatchObject({ type: "voice.prewarm", release: true });
    expect(decodeCommand(JSON.stringify({ type: "voice.config.set", requestId: "r2", config }))?.type).toBe("voice.config.set");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.install", requestId: "r3", modelId: "large-v3-turbo", mirror: "hf-mirror", computeBackend: "cuda-12" }))?.type).toBe("voice.local.install");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.cancel", requestId: "r4" }))?.type).toBe("voice.local.cancel");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.delete-model", requestId: "r5", modelId: "sense-voice-small" }))?.type).toBe("voice.local.delete-model");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.delete-engine", requestId: "r5b", engineId: "whisper:cuda-12" }))?.type).toBe("voice.local.delete-engine");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.delete-engine", requestId: "r5c", engineId: "sherpa:cuda-12" }))?.type).toBe("voice.local.delete-engine");
    expect(parseSherpaOfflineOutput("", '{"text": "<|zh|><|NEUTRAL|>你好, 世界!"}')).toEqual([{ text: "你好，世界！", truncated: false }]);
    expect(sherpaAssetPattern("win32", "x64", "cpu")?.suffix).toContain("win-x64");
    expect(sherpaAssetPattern("win32", "x64", "cuda-12")?.suffix).toContain("cuda-12.x-cudnn-9.x");
    expect(supportedSherpaBackends("win32", "x64")).toEqual(["cpu", "cuda-12"]);
    expect(sherpaAssetPattern("darwin", "arm64")?.suffix).toContain("osx-universal2");
    const validWav = Buffer.alloc(44 + 320);
    validWav.write("RIFF", 0, "ascii");
    validWav.writeUInt32LE(36 + 320, 4);
    validWav.write("WAVEfmt ", 8, "ascii");
    validWav.writeUInt32LE(16, 16);
    validWav.writeUInt16LE(1, 20);
    validWav.writeUInt16LE(1, 22);
    validWav.writeUInt32LE(16_000, 24);
    validWav.writeUInt32LE(32_000, 28);
    validWav.writeUInt16LE(2, 32);
    validWav.writeUInt16LE(16, 34);
    validWav.write("data", 36, "ascii");
    validWav.writeUInt32LE(320, 40);
    const wsFrame = encodeWavForSherpaWebSocket(validWav);
    expect(wsFrame).toBeDefined();
    expect(wsFrame!.readInt32LE(0)).toBe(16_000);
    expect(wsFrame!.readInt32LE(4)).toBe(640);
    expect(decodeCommand(JSON.stringify({
      type: "voice.transcribe",
      requestId: "r6",
      audioBase64: SAMPLE_WAV.toString("base64"),
      mimeType: "audio/wav",
    }))?.type).toBe("voice.transcribe");
    expect(decodeCommand(JSON.stringify({ type: "voice.transcribe.cancel", requestId: "r7", targetRequestId: "r6" }))?.type).toBe("voice.transcribe.cancel");
  });

  test("Qwen3-ASR splits long dictation at pauses without losing or duplicating PCM", () => {
    const wav = Buffer.alloc(44 + 145 * 32_000, 1);
    wav.write("RIFF", 0);
    wav.writeUInt32LE(wav.length - 8, 4);
    wav.write("WAVEfmt ", 8);
    wav.writeUInt32LE(16, 16);
    wav.writeUInt16LE(1, 20);
    wav.writeUInt16LE(1, 22);
    wav.writeUInt32LE(16000, 24);
    wav.writeUInt32LE(32000, 28);
    wav.writeUInt16LE(2, 32);
    wav.writeUInt16LE(16, 34);
    wav.write("data", 36);
    wav.writeUInt32LE(wav.length - 44, 40);
    wav.fill(0, 44 + 23 * 32000, 44 + 24 * 32000);
    for (const seconds of [30, 30.001, 86.1, 145]) {
      const input = Buffer.from(wav.subarray(0, 44 + Math.round(seconds * 32000)));
      input.writeUInt32LE(input.length - 8, 4);
      input.writeUInt32LE(input.length - 44, 40);
      const chunks = splitQwenAsrWav(input);
      if (seconds === 30) expect(chunks[0]).toBe(input);
      if (seconds > 31) expect((chunks[0]!.length - 44) / 32000).toBeWithin(23, 24);
      for (const chunk of chunks) {
        expect(chunk.length - 44).toBeLessThanOrEqual(30 * 32000);
        expect(chunk.readUInt32LE(4)).toBe(chunk.length - 8);
        expect(chunk.readUInt32LE(40)).toBe(chunk.length - 44);
      }
      expect(Buffer.concat(chunks.map(c => c.subarray(44))).equals(input.subarray(44))).toBe(true);
    }
  });

  test("Sherpa batches preserve order, reject missing chunks and flag truncated decodes", () => {
    const output = ['第一段，', '第二段。', 'Hello', 'world.'].map(text => JSON.stringify({ text })).join('\r\n');
    expect(joinTranscript(parseSherpaOfflineOutput(output, 'Done!', 4).map(s => s.text))).toBe('第一段，第二段。Hello world.');
    expect(() => parseSherpaOfflineOutput(output, '', 5)).toThrow();
    for (const warning of ['qwen3-asr: context_len (1135) exceeds max_total_len (1024).', 'Result is truncated. max_new_tokens 512 is too small',
      'qwen3-asr: decode collapsed into a repetition loop after 64 tokens', 'Context_len (1135) exceeds KV capacity (1024).']) {
      expect(parseSherpaOfflineOutput('{"text":"部分内容"}', warning)[0]!.truncated).toBe(true);
    }
    expect(parseSherpaOfflineOutput('{"text":"正常"}', 'qwen3-asr: hotwords add 60 tokenizer tokens')[0]!.truncated).toBe(false);
  });

  test("LLM dictation never drops a collapsed segment", async () => {
    // Alternating loud and quiet 200 ms frames stand in for speech.
    const speech = (seconds: number, level = 8000) => {
      const wav = Buffer.alloc(44 + seconds * 32_000);
      wav.write("RIFF", 0);
      wav.writeUInt32LE(wav.length - 8, 4);
      wav.write("WAVEfmt ", 8);
      wav.writeUInt32LE(16, 16);
      wav.writeUInt16LE(1, 20);
      wav.writeUInt16LE(1, 22);
      wav.writeUInt32LE(16000, 24);
      wav.writeUInt32LE(32000, 28);
      wav.writeUInt16LE(2, 32);
      wav.writeUInt16LE(16, 34);
      wav.write("data", 36);
      wav.writeUInt32LE(wav.length - 44, 40);
      for (let i = 0; i < seconds * 16_000; i++) {
        if (Math.floor(i / 3200) % 4 !== 3) wav.writeInt16LE(i % 2 ? level : -level, 44 + i * 2);
      }
      return wav;
    };
    expect(voicedSeconds(speech(20))).toBeCloseTo(15, 0);
    expect(voicedSeconds(speech(20, 0))).toBe(0);
    const ok = { text: "正常识别的句子".repeat(18), truncated: false };
    const run = async (audio: Buffer[], reply: (seconds: number, prompt: boolean, index: number) => { text: string; truncated: boolean }) => {
      const calls: string[] = [];
      const text = await transcribeSegments(audio, async (chunks, prompt) => {
        calls.push(`${prompt ? "prompt" : "plain"}:${chunks.length}`);
        return chunks.map((chunk, i) => reply((chunk.length - 44) / 32_000, prompt, i));
      });
      return { text, calls };
    };

    expect((await run([speech(20), speech(20)], () => ok)).calls).toEqual(["prompt:2"]);
    // The reported bug: the first segment came back as half a character, or as nothing at all.
    for (const text of ["\ufffd", "", "language"]) {
      const result = await run([speech(20), speech(20)], (_, prompt, i) => prompt && i === 0 ? { text, truncated: false } : ok);
      expect(result.text).toBe(ok.text + ok.text);
      expect(result.calls).toEqual(["prompt:2", "plain:1"]);
    }
    // Reciting the context prompt is not a transcript, in any language.
    const context = "在讨论 QoneAgent 聊天软件里的会话、侧边栏、项目、记忆系统、后台模型和子代理";
    expect(echoesContext(context + "。", context)).toBe(true);
    expect(echoesContext("In QoneAgent, we talk about the conversation, the side bar and the project", context)).toBe(true);
    expect(echoesContext("QoneAgent 的侧边栏和后台模型都要优化", context)).toBe(false);
    expect(await transcribeSegments([speech(20)], async (chunks, prompt) => chunks.map(() => prompt ? { text: context, truncated: false } : ok), context)).toBe(ok.text);
    // Half a segment skipped: enough text on its own, too little for this speaker.
    const half = { text: "后半段的内容".repeat(12), truncated: false };
    expect((await run([speech(20), speech(20), speech(20)], (_, prompt, i) => prompt && i === 0 ? half : ok)).text).toBe(ok.text.repeat(3));
    // Only shorter pieces decode.
    const split = await run([speech(24)], (seconds) => seconds > 16 ? { text: "", truncated: false } : ok);
    expect(split.text).toBe(ok.text + ok.text);
    expect(split.calls).toEqual(["prompt:1", "plain:1", "plain:2"]);
    // Unrecoverable speech is an error; a silent pause is not.
    await expect(run([speech(20), speech(20)], (_, __, i) => i === 0 ? { text: "\ufffd", truncated: false } : ok)).rejects.toThrow("不完整");
    await expect(run([speech(20)], () => ({ ...ok, truncated: true }))).rejects.toThrow("不完整");
    expect((await run([speech(20), speech(20, 0)], (_, __, i) => i === 1 ? { text: "", truncated: false } : ok)).text).toBe(ok.text);
    // A slow speaker is checked once in shorter pieces, not cut ever finer.
    const slow = await run([speech(28)], (seconds) => ({ text: "慢".repeat(Math.round(seconds * 2)), truncated: false }));
    expect(slow.text).toBe("慢".repeat(56));
    expect(slow.calls).toEqual(["prompt:1", "plain:1", "plain:2"]);
    // Slow but valid speech keeps its prompted wording.
    expect((await run([speech(20)], (seconds, prompt) => ({ text: prompt ? "打开侧边栏里的会话" : seconds === 20 ? "打开侧边蓝里的绘画" : "打开", truncated: false }))).text).toBe("打开侧边栏里的会话");
  });

  test("keeps only the most recent dictations and leaves other files alone", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "qone-recordings-"));
    try {
      await writeFile(path.join(dir, "notes.txt"), "mine");
      const names: string[] = [];
      for (let i = 0; i < 13; i++) names.push(await saveRecording(dir, Buffer.from([i])));
      expect((await readdir(dir)).sort()).toEqual([...names.slice(-10), "notes.txt"].sort());
      expect([...await readFile(path.join(dir, names.at(-1)!))]).toEqual([12]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("adapts OpenAI gpt-4o-transcribe response_format and SiliconFlow minimal fields", async () => {
    const seen: Array<{ url: string; form: FormData; headers: Record<string, string> }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      seen.push({
        url: String(input),
        form: init?.body as FormData,
        headers: (init?.headers ?? {}) as Record<string, string>,
      });
      return new Response(JSON.stringify({ text: "hello world" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    const text1 = await transcribeWithCloudProvider({
      profile: makeProfile({ model: "gpt-4o-transcribe", params: { responseFormat: "verbose_json", temperature: 0.2 } }),
      audioBuffer: SAMPLE_WAV,
      mimeType: "audio/wav",
      apiKey: "sk-test",
      language: "zh",
      prompt: "QoneAgent",
      fetchImpl: mockFetch,
    });
    expect(text1).toBe("hello world");
    expect(seen[0]!.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(seen[0]!.headers.Authorization).toBe("Bearer sk-test");
    expect(seen[0]!.form.get("response_format")).toBe("json");
    expect(seen[0]!.form.get("language")).toBe("zh");
    expect(seen[0]!.form.get("prompt")).toBe("QoneAgent");

    const text2 = await transcribeWithCloudProvider({
      profile: makeProfile({
        id: "siliconflow",
        presetId: "siliconflow",
        baseUrl: "https://api.siliconflow.cn/v1",
        model: "FunAudioLLM/SenseVoiceSmall",
      }),
      audioBuffer: SAMPLE_WAV,
      mimeType: "audio/wav",
      apiKey: "sf-key",
      language: "zh",
      prompt: "should-not-be-sent",
      fetchImpl: mockFetch,
    });
    expect(text2).toBe("hello world");
    expect(seen[1]!.form.get("model")).toBe("FunAudioLLM/SenseVoiceSmall");
    expect(seen[1]!.form.get("language")).toBeNull();
    expect(seen[1]!.form.get("prompt")).toBeNull();

    const text3 = await transcribeWithCloudProvider({
      profile: makeProfile({
        id: "mistral",
        presetId: "mistral",
        baseUrl: "https://api.mistral.ai/v1",
        model: "voxtral-mini-transcribe-3",
        params: { temperature: 0.1, responseFormat: "verbose_json" },
      }),
      audioBuffer: SAMPLE_WAV,
      mimeType: "audio/wav",
      apiKey: "ms-key",
      language: "en",
      prompt: "QoneAgent, Voxtral",
      fetchImpl: mockFetch,
    });
    expect(text3).toBe("hello world");
    expect(seen[2]!.form.get("model")).toBe("voxtral-mini-transcribe-3");
    expect(seen[2]!.form.get("prompt")).toBeNull();
    expect(seen[2]!.form.get("response_format")).toBeNull();
    expect(seen[2]!.form.getAll("context_bias")).toEqual(["QoneAgent", "Voxtral"]);
  });

  test("adapts DashScope, Volcengine, Deepgram, ElevenLabs, Gemini, Azure Speech and Azure OpenAI", async () => {
    const calls: Array<{ url: string; headers: Record<string, string>; body: unknown }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers = (init?.headers ?? {}) as Record<string, string>;
      calls.push({ url, headers, body: init?.body });
      if (url.includes("dashscope")) {
        return Response.json({ choices: [{ message: { content: "通义识别结果" } }] });
      }
      if (url.includes("bytedance")) {
        return new Response(JSON.stringify({ result: { text: "豆包识别结果" } }), {
          status: 200,
          headers: { "content-type": "application/json", "x-api-status-code": "20000000" },
        });
      }
      if (url.includes("deepgram")) {
        return Response.json({ results: { channels: [{ alternatives: [{ transcript: "deepgram ok" }] }] } });
      }
      if (url.includes("elevenlabs")) {
        return Response.json({ text: "elevenlabs ok" });
      }
      if (url.includes("generativelanguage")) {
        return Response.json({ candidates: [{ content: { parts: [{ text: "gemini ok" }] } }] });
      }
      if (url.includes("stt.speech.microsoft.com")) {
        return Response.json({ RecognitionStatus: "Success", DisplayText: "azure speech ok" });
      }
      return Response.json({ text: "azure openai ok" });
    }) as typeof fetch;

    expect(await transcribeWithCloudProvider({
      profile: makeProfile({ id: "dashscope", presetId: "dashscope", protocol: "dashscope-asr", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen3-asr-flash", params: { enableItn: true } }),
      audioBuffer: SAMPLE_WAV, mimeType: "audio/wav", apiKey: "ds-key", language: "zh", fetchImpl: mockFetch,
    })).toBe("通义识别结果");
    const dsBody = JSON.parse(String(calls[0]!.body));
    expect(dsBody.asr_options).toEqual({ enable_itn: true, language: "zh" });

    expect(await transcribeWithCloudProvider({
      profile: makeProfile({ id: "volcengine", presetId: "volcengine", protocol: "volcengine-flash", baseUrl: "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash", model: "bigmodel", params: { resourceId: "volc.bigasr.auc_turbo" } }),
      audioBuffer: SAMPLE_WAV, mimeType: "audio/wav", apiKey: "volc-token", appKey: "volc-app", fetchImpl: mockFetch,
    })).toBe("豆包识别结果");
    expect(calls[1]!.headers["X-Api-App-Key"]).toBe("volc-app");
    expect(calls[1]!.headers["X-Api-Access-Key"]).toBe("volc-token");
    expect(calls[1]!.headers["X-Api-Resource-Id"]).toBe("volc.bigasr.auc_turbo");

    expect(await transcribeWithCloudProvider({
      profile: makeProfile({ id: "deepgram", presetId: "deepgram", protocol: "deepgram", baseUrl: "https://api.deepgram.com/v1", model: "nova-3", params: { smartFormat: true, punctuate: true } }),
      audioBuffer: SAMPLE_WAV, mimeType: "audio/wav", apiKey: "dg-key", language: "auto", prompt: "QoneAgent, Bun", fetchImpl: mockFetch,
    })).toBe("deepgram ok");
    expect(calls[2]!.url).toContain("detect_language=true");
    expect(calls[2]!.url).toContain("keyterm=QoneAgent");
    expect(calls[2]!.headers.Authorization).toBe("Token dg-key");

    expect(await transcribeWithCloudProvider({
      profile: makeProfile({ id: "elevenlabs", presetId: "elevenlabs", protocol: "elevenlabs", baseUrl: "https://api.elevenlabs.io/v1", model: "scribe_v2", params: { diarize: true } }),
      audioBuffer: SAMPLE_WAV, mimeType: "audio/wav", apiKey: "el-key", language: "en", fetchImpl: mockFetch,
    })).toBe("elevenlabs ok");
    expect(calls[3]!.headers["xi-api-key"]).toBe("el-key");
    expect((calls[3]!.body as FormData).get("model_id")).toBe("scribe_v2");

    expect(await transcribeWithCloudProvider({
      profile: makeProfile({ id: "gemini", presetId: "gemini", protocol: "gemini-audio", baseUrl: "https://generativelanguage.googleapis.com/v1beta", model: "gemini-2.5-flash" }),
      audioBuffer: SAMPLE_WAV, mimeType: "audio/wav", apiKey: "gm-key", fetchImpl: mockFetch,
    })).toBe("gemini ok");
    expect(calls[4]!.headers["x-goog-api-key"]).toBe("gm-key");

    expect(await transcribeWithCloudProvider({
      profile: makeProfile({ id: "azure-speech", presetId: "azure-speech", protocol: "azure-speech", baseUrl: "", model: "conversation", params: { region: "eastasia" } }),
      audioBuffer: SAMPLE_WAV, mimeType: "audio/wav", apiKey: "az-key", language: "zh", fetchImpl: mockFetch,
    })).toBe("azure speech ok");
    expect(calls[5]!.url).toContain("eastasia.stt.speech.microsoft.com");
    expect(calls[5]!.url).toContain("language=zh-CN");
    expect(calls[5]!.headers["Ocp-Apim-Subscription-Key"]).toBe("az-key");

    expect(await transcribeWithCloudProvider({
      profile: makeProfile({ id: "azure-openai", presetId: "azure-openai", protocol: "azure-openai", baseUrl: "https://demo.openai.azure.com", model: "whisper", params: { deployment: "my-whisper", apiVersion: "2024-06-01" } }),
      audioBuffer: SAMPLE_WAV, mimeType: "audio/wav", apiKey: "az-oai", fetchImpl: mockFetch,
    })).toBe("azure openai ok");
    expect(calls[6]!.url).toBe("https://demo.openai.azure.com/openai/deployments/my-whisper/audio/transcriptions?api-version=2024-06-01");
    expect(calls[6]!.headers["api-key"]).toBe("az-oai");
  });

  test("local whisper helpers and VoiceService status/transcription flow", async () => {
    expect(whisperAssetName("win32", "x64", "cpu")).toBe("whisper-bin-x64.zip");
    expect(whisperAssetName("win32", "x64", "blas")).toBe("whisper-blas-bin-x64.zip");
    expect(whisperAssetName("win32", "x64", "cuda-12")).toBe("whisper-bin-win-cuda-12.4.0-x64.zip");
    expect(whisperAssetName("win32", "x64", "cuda-11")).toBe("whisper-bin-win-cuda-11.8.0-x64.zip");
    expect(whisperAssetName("linux", "x64", "cpu")).toBe("whisper-bin-ubuntu-x64.tar.gz");
    expect(whisperAssetName("linux", "x64", "cuda-12")).toBeUndefined();
    expect(supportedLocalBackends("win32", "x64")).toEqual(["cpu", "blas", "cuda-12", "cuda-11"]);
    expect(supportedLocalBackends("linux", "x64")).toEqual(["cpu"]);
    expect(parseNvidiaSmiOutput("NVIDIA GeForce RTX 4060 Laptop GPU, 8188, 621.47")).toEqual({
      vendor: "nvidia",
      name: "NVIDIA GeForce RTX 4060 Laptop GPU",
      vramMB: 8188,
      driverVersion: "621.47",
      recommendedBackend: "cuda-12",
    });
    expect(parseNvidiaSmiOutput("NVIDIA GeForce GTX 1660, 6144, 536.99")).toEqual({
      vendor: "nvidia",
      name: "NVIDIA GeForce GTX 1660",
      vramMB: 6144,
      driverVersion: "536.99",
      recommendedBackend: "cuda-11",
    });
    expect(modelDownloadCandidates("large-v3", "auto")).toEqual([
      "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin",
      "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3.bin",
    ]);
    expect(cleanWhisperOutput(" [BLANK_AUDIO] 你好, 世界? https://a.com:8080 1,000 (music)  ")).toBe("你好，世界？ https://a.com:8080 1,000");
    expect(sanitizeWhisperCliPrompt("以下是普通话的句子。", "win32")).toBeUndefined();
    expect(sanitizeWhisperCliPrompt("QoneAgent, 中文热词, TypeScript", "win32")).toBe("QoneAgent, TypeScript");
    expect(sanitizeWhisperCliPrompt("QoneAgent, 中文热词", "linux")).toBe("QoneAgent, 中文热词");

    const normalized = normalizeVoiceConfig({
      activeProfileId: "groq",
      profiles: [{ id: "custom-1", presetId: "custom-openai", name: "My Whisper", protocol: "openai-whisper", baseUrl: "http://127.0.0.1:8000/v1", model: "whisper-1", custom: true }],
    });
    expect(normalized.activeProfileId).toBe("groq");
    expect(normalized.profiles.some((p) => p.id === "openai")).toBe(true);
    expect(normalized.profiles.some((p) => p.id === "custom-1")).toBe(true);

    const store = new Map<string, unknown>();
    const prefs = {
      get: <T,>(k: string) => store.get(k) as T | undefined,
      set: (k: string, v: unknown) => { store.set(k, v); },
    } as never;
    const runtimeSecrets = new Map<string, string>();
    const events: RuntimeEvent[] = [];
    const service = new VoiceService({
      prefs,
      runtimeSecrets,
      requestStoredSecrets: async (keys) => ({
        ...(keys.includes(voiceApiKeySecret("groq")) ? { [voiceApiKeySecret("groq")]: "gsk-secret" } : {}),
        ...(keys.includes(voiceAppKeySecret("volcengine")) ? { [voiceAppKeySecret("volcengine")]: "app-123" } : {}),
      }),
      send: (event) => events.push(event),
      fetchImpl: (async () => Response.json({ text: "转写成功" })) as typeof fetch,
    });

    const cfg = createDefaultVoiceConfig();
    cfg.activeProfileId = "groq";
    await service.handle({ type: "voice.config.set", requestId: "req-cfg", config: cfg });
    const statusEvent = events.at(-1);
    expect(statusEvent?.type).toBe("voice.status");
    if (statusEvent?.type === "voice.status") {
      expect(statusEvent.status.ready).toBe(true);
      expect(statusEvent.status.configuredKeyProfileIds).toContain("groq");
    }

    await service.handle({ type: "voice.prewarm", requestId: "req-pw" });
    expect(events.at(-1)).toEqual({ type: "pong", requestId: "req-pw" });
    await service.handle({ type: "voice.prewarm", requestId: "req-rel", release: true });
    expect(events.at(-1)).toEqual({ type: "pong", requestId: "req-rel" });

    await service.handle({
      type: "voice.transcribe",
      requestId: "req-tr",
      audioBase64: SAMPLE_WAV.toString("base64"),
      mimeType: "audio/wav",
    });
    const trEvent = events.at(-1);
    expect(trEvent?.type).toBe("voice.transcribed");
    if (trEvent?.type === "voice.transcribed") {
      expect(trEvent.text).toBe("转写成功");
      expect(trEvent.model).toBe("whisper-large-v3-turbo");
    }
  });

  test("resolveWhisperBinary isolates per-backend directories and prefers whisper-cli over deprecated main binary", async () => {
    const tmp = await mkdtemp(path.join(os.tmpdir(), "qone-whisper-bin-test-"));
    const prevDataDir = process.env.QONE_DATA_DIR;
    process.env.QONE_DATA_DIR = tmp;
    try {
      const legacyDir = path.join(tmp, "voice", "whisper", "bin", "Release");
      const cudaDir = path.join(tmp, "voice", "whisper", "bin", "cuda-12", "Release");
      await mkdir(legacyDir, { recursive: true });
      await mkdir(cudaDir, { recursive: true });
      const cliName = process.platform === "win32" ? "whisper-cli.exe" : "whisper-cli";
      const legacyName = process.platform === "win32" ? "main.exe" : "whisper-cpp";
      await writeFile(path.join(legacyDir, legacyName), "stub", { mode: 0o755 });
      await writeFile(path.join(legacyDir, cliName), "stub", { mode: 0o755 });
      await writeFile(path.join(cudaDir, cliName), "stub", { mode: 0o755 });

      expect(await resolveWhisperBinary(undefined, "cpu")).toBe(path.join(legacyDir, cliName));
      expect(await resolveWhisperBinary(undefined, "cuda-12")).toBe(path.join(cudaDir, cliName));
      expect(await resolveWhisperBinary(undefined, "cuda-11")).toBeUndefined();
      expect(await listInstalledLocalBackends()).toEqual(["cpu", "cuda-12"]);

      // 回归校验：voice.local.install 完成后返回的 voice.status 中 downloading 必须已重置为 false。
      const modelsDir = path.join(tmp, "voice", "whisper", "models");
      await mkdir(modelsDir, { recursive: true });
      await writeFile(path.join(modelsDir, "ggml-base.bin"), Buffer.alloc(1_100_000, 1));
      const store = new Map<string, unknown>();
      const events: RuntimeEvent[] = [];
      const service = new VoiceService({
        prefs: {
          get: <T,>(k: string) => store.get(k) as T | undefined,
          set: (k: string, v: unknown) => { store.set(k, v); },
        } as never,
        runtimeSecrets: new Map(),
        requestStoredSecrets: async () => ({}),
        send: (event) => events.push(event),
      });
      await service.handle({ type: "voice.local.install", requestId: "req-inst", modelId: "base", computeBackend: "cpu" });
      const finalStatus = events.findLast((event) => event.type === "voice.status");
      expect(finalStatus?.type).toBe("voice.status");
      if (finalStatus?.type === "voice.status") {
        expect(finalStatus.status.local.downloading).toBe(false);
        expect(finalStatus.status.local.binaryInstalled).toBe(true);
        expect(finalStatus.status.local.activeModelInstalled).toBe(true);
        expect(finalStatus.status.local.installedModelItems?.some((item) => item.id === "base")).toBe(true);
        expect(finalStatus.status.local.installedEngineItems?.some((item) => item.id === "whisper:cuda-12")).toBe(true);
      }

      // 回归校验：voice.local.delete-engine 与 voice.local.delete-model 可真实删除对应文件并刷新状态。
      await service.handle({ type: "voice.local.delete-engine", requestId: "req-del-cuda", engineId: "whisper:cuda-12" });
      await service.handle({ type: "voice.local.delete-model", requestId: "req-del-base", modelId: "base" });
      const afterDel = events.findLast((event) => event.type === "voice.status");
      expect(afterDel?.type).toBe("voice.status");
      if (afterDel?.type === "voice.status") {
        expect(afterDel.status.local.installedEngineItems?.some((item) => item.id === "whisper:cuda-12")).toBe(false);
        expect(afterDel.status.local.installedModelItems?.some((item) => item.id === "base")).toBe(false);
      }
    } finally {
      if (prevDataDir === undefined) delete process.env.QONE_DATA_DIR;
      else process.env.QONE_DATA_DIR = prevDataDir;
      await rm(tmp, { recursive: true, force: true });
    }
  });

  test("sherpa-process reuses warm worker across calls, unloads after idle, and reloads on demand", async () => {
    const harness = `
      import { mock, test } from "bun:test";
      import assert from "node:assert/strict";
      import { EventEmitter } from "node:events";
      import { PassThrough } from "node:stream";
      import path from "node:path";

      test("sherpa idle harness", async () => {
        const spawns = [];
        mock.module("node:fs/promises", () => ({
          copyFile: async () => {},
          rm: async () => {},
        }));
        mock.module("node:child_process", () => ({
          spawn: () => {
            const proc = new EventEmitter();
            proc.stdin = new PassThrough();
            proc.stderr = new PassThrough();
            proc.killed = false;
            proc.kill = () => {
              if (!proc.killed) {
                proc.killed = true;
                proc.stderr.end();
                proc.emit("close", 0, null);
              }
              return true;
            };
            let ready = false;
            proc.stdin.on("data", (buf) => {
              for (const line of buf.toString("utf8").split(/\\r?\\n/).filter(Boolean)) {
                if (!ready) {
                  ready = true;
                  proc.stderr.write('qone-asr:{"ready":true}\\n');
                } else {
                  proc.stderr.write('qone-asr:{"text":"ok"}\\n');
                }
              }
            });
            spawns.push(proc);
            return proc;
          },
        }));
        const mod = await import(${JSON.stringify(path.resolve(import.meta.dir, "../src/voice/sherpa-process.ts"))});
        assert.equal(mod.SHERPA_IDLE_MS, 3 * 60_000);
        await mod.runSherpaProcess("C:/fake/bin", {}, "2.0.4", { provider: "cpu" }, [], undefined, { idleMs: 50 });
        assert.equal(spawns.length, 1);
        assert.equal(spawns[0].killed, false);
        const res = await mod.runSherpaProcess("C:/fake/bin", {}, "2.0.4", { provider: "cpu" }, [Buffer.from("wav")], undefined, { idleMs: 50 });
        assert.equal(spawns.length, 1);
        assert.ok(res[0].json.includes('"ok"'));
        await Bun.sleep(90);
        assert.equal(spawns[0].killed, true);
        await mod.runSherpaProcess("C:/fake/bin", {}, "2.0.4", { provider: "cpu" }, [], undefined, { idleMs: 50 });
        assert.equal(spawns.length, 2);
        mod.stopSherpaProcess();
        assert.equal(spawns[1].killed, true);
        console.log("SHERPA_IDLE_OK");
      });
    `;
    const dir = await mkdtemp(path.join(os.tmpdir(), "qone-sherpa-idle-"));
    try {
      const testFile = path.join(dir, "harness.test.ts");
      await writeFile(testFile, harness, "utf8");
      const proc = Bun.spawn([process.execPath, "test", testFile], {
        cwd: path.resolve(import.meta.dir, "../../.."),
        stdout: "pipe",
        stderr: "pipe",
      });
      const [exitCode, stdout, stderr] = await Promise.all([proc.exited, new Response(proc.stdout).text(), new Response(proc.stderr).text()]);
      expect(exitCode, `${stdout}\n${stderr}`).toBe(0);
      expect(stdout).toContain("SHERPA_IDLE_OK");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
