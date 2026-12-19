import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
  supportedLocalBackends,
  whisperAssetName,
} from "../src/voice/local-whisper";
import { transcribeWithCloudProvider } from "../src/voice/providers";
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
    expect(decodeCommand(JSON.stringify({ type: "voice.config.set", requestId: "r2", config }))?.type).toBe("voice.config.set");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.install", requestId: "r3", modelId: "large-v3-turbo", mirror: "hf-mirror", computeBackend: "cuda-12" }))?.type).toBe("voice.local.install");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.cancel", requestId: "r4" }))?.type).toBe("voice.local.cancel");
    expect(decodeCommand(JSON.stringify({ type: "voice.local.delete-model", requestId: "r5", modelId: "tiny" }))?.type).toBe("voice.local.delete-model");
    expect(decodeCommand(JSON.stringify({
      type: "voice.transcribe",
      requestId: "r6",
      audioBase64: SAMPLE_WAV.toString("base64"),
      mimeType: "audio/wav",
    }))?.type).toBe("voice.transcribe");
    expect(decodeCommand(JSON.stringify({ type: "voice.transcribe.cancel", requestId: "r7", targetRequestId: "r6" }))?.type).toBe("voice.transcribe.cancel");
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
    expect(cleanWhisperOutput(" [BLANK_AUDIO] 你好，世界 (music)  ")).toBe("你好，世界");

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
    } finally {
      if (prevDataDir === undefined) delete process.env.QONE_DATA_DIR;
      else process.env.QONE_DATA_DIR = prevDataDir;
      await rm(tmp, { recursive: true, force: true });
    }
  });
});
