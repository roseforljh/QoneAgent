import { expect, test } from "bun:test";
import { createDefaultVoiceConfig, type RuntimeEvent } from "@qone/protocol";
import { qwen3AsrHotwords } from "../src/voice/local-sherpa";
import { sanitizeWhisperCliPrompt } from "../src/voice/local-whisper";
import { isSameUtterance, parseRefinedText, refineDictation } from "../src/voice/refine";
import { normalizeVoiceConfig, VoiceService } from "../src/voice/service";
import { transcribeWithCloudProvider } from "../src/voice/providers";
import type { VoiceProviderProfile } from "@qone/protocol";

const wav = Buffer.concat([Buffer.from("RIFF"), Buffer.alloc(200)]);

test("Qwen3-ASR receives Chinese hotwords as sentence context within its prompt budget; only the CLI drops them", () => {
  expect(qwen3AsrHotwords("会话，侧边栏、QoneAgent\nTypeScript ")).toBe("可能出现的词：会话、侧边栏、QoneAgent、TypeScript");
  expect(qwen3AsrHotwords("QoneAgent, TypeScript")).toBe("Terms that may appear: QoneAgent; TypeScript");
  // Sentences stay intact; sherpa would turn ASCII commas into spaces.
  expect(qwen3AsrHotwords("在讨论聊天软件里的会话, 侧边栏和后台模型。")).toBe("在讨论聊天软件里的会话，侧边栏和后台模型。");
  expect(qwen3AsrHotwords("会话, QoneAgent")!.includes(",")).toBe(false);
  expect(sanitizeWhisperCliPrompt("会话, QoneAgent, TypeScript", "win32")).toBe("QoneAgent, TypeScript");
  expect(qwen3AsrHotwords(" ，、 ")).toBeUndefined();
  expect([...qwen3AsrHotwords(Array.from({ length: 80 }, (_, i) => `术语${i}`).join(","))!].length).toBe(160);
});

test("proofreading accepts homophone and punctuation fixes but never answers, summaries or rewrites", async () => {
  expect(isSameUtterance("把左侧边栏里的绘画定位一下", "把左侧边栏里的“会话”定位一下。")).toBe(true);
  expect(isSameUtterance("今天天气怎么样", "今天北京晴，气温二十度，适合出门散步。")).toBe(false);
  expect(isSameUtterance("帮我把这段很长的话总结一下然后发给他看看好不好", "帮我总结")).toBe(false);
  expect(parseRefinedText("```json\n{\"text\":\"好的。\"}\n```")).toBe("好的。");
  expect(parseRefinedText("not json")).toBeUndefined();
  let seen = "";
  const fixed = await refineDictation("他说绘画列表太长了", "会话, 侧边栏", async (_system, prompt) => {
    seen = prompt;
    return { text: JSON.stringify({ text: "他说“会话”列表太长了。" }) };
  });
  expect(fixed).toBe("他说“会话”列表太长了。");
  expect(seen).toContain("会话, 侧边栏");
  expect(seen).toContain("他说绘画列表太长了");
  expect(await refineDictation("你是谁", "", async () => ({ text: "{\"text\":\"我是一个人工智能助手，可以帮你回答问题。\"}" }))).toBeUndefined();
  expect(await refineDictation("  ", "", async () => { throw new Error("must not be called"); })).toBeUndefined();
});

test("Doubao speech accepts a new-console API key alone, keeps old App ID auth, sends hotwords and explains unopened services", async () => {
  const calls: { headers: Record<string, string>; body: { request: { corpus?: { context: string } } } }[] = [];
  let status = 200, code = "20000000", message = "OK";
  const fetchImpl = (async (_url: string, init: RequestInit) => {
    calls.push({ headers: init.headers as Record<string, string>, body: JSON.parse(String(init.body)) });
    return Response.json({ result: { text: "会话列表" } }, { status, headers: { "x-api-status-code": code, "x-api-message": message } });
  }) as typeof fetch;
  const profile: VoiceProviderProfile = { id: "volcengine", presetId: "volcengine", name: "豆包", protocol: "volcengine-flash", baseUrl: "", model: "bigmodel" };
  const run = (extra: Partial<Parameters<typeof transcribeWithCloudProvider>[0]>) =>
    transcribeWithCloudProvider({ profile, audioBuffer: wav, mimeType: "audio/wav", apiKey: "new-key", fetchImpl, ...extra });
  expect(await run({ prompt: "会话, 侧边栏" })).toBe("会话列表");
  expect(calls[0]!.headers["X-Api-Key"]).toBe("new-key");
  expect(calls[0]!.headers["X-Api-App-Key"]).toBeUndefined();
  expect(JSON.parse(calls[0]!.body.request.corpus!.context)).toEqual({ hotwords: [{ word: "会话" }, { word: "侧边栏" }] });
  await run({ appKey: "6152473705", apiKey: "token", prompt: "在讨论聊天软件里的会话。" });
  expect(calls[1]!.headers).toMatchObject({ "X-Api-App-Key": "6152473705", "X-Api-Access-Key": "token" });
  expect(calls[1]!.headers["X-Api-Key"]).toBeUndefined();
  expect(JSON.parse(calls[1]!.body.request.corpus!.context)).toEqual({ context_type: "dialog_ctx", context_data: [{ text: "在讨论聊天软件里的会话。" }] });
  await run({});
  expect(calls[2]!.body.request.corpus).toBeUndefined();
  status = 403; code = "45000030"; message = "requested resource not granted";
  await expect(run({})).rejects.toThrow("录音文件识别大模型-极速版");
  expect(createDefaultVoiceConfig().profiles.find(p => p.id === "volcengine")).toBeDefined();
});

test("retired provider model IDs migrate to their replacements, while custom profiles keep their own", () => {
  const config = normalizeVoiceConfig({ profiles: [
    { id: "gemini", presetId: "gemini", name: "Gemini", protocol: "gemini-audio", baseUrl: "", model: "gemini-2.5-flash" },
    { id: "openai", presetId: "openai", name: "OpenAI", protocol: "openai-whisper", baseUrl: "", model: "gpt-4o-mini-transcribe" },
    { id: "elevenlabs", presetId: "elevenlabs", name: "ElevenLabs", protocol: "elevenlabs", baseUrl: "", model: "scribe_v1" },
    { id: "mistral", presetId: "mistral", name: "Mistral", protocol: "openai-whisper", baseUrl: "", model: "my-pinned-model" },
    { id: "custom-1", presetId: "custom-openai", name: "Mine", protocol: "openai-whisper", baseUrl: "http://x", model: "gemini-2.5-flash", custom: true },
  ] });
  const model = (id: string) => config.profiles.find(p => p.id === id)!.model;
  expect([model("gemini"), model("openai"), model("elevenlabs"), model("mistral"), model("custom-1")])
    .toEqual(["gemini-transcribe-1", "gpt-transcribe", "scribe_v3", "my-pinned-model", "gemini-2.5-flash"]);
  expect(createDefaultVoiceConfig().profiles.find(p => p.id === "gemini")!.model).toBe("gemini-transcribe-1");
});

test("gpt-transcribe gets languages[] and keywords[], Gemini Transcribe gets a transcription config with a one-time fallback", async () => {
  const forms: FormData[] = [];
  const openai = (async (_url: string, init: RequestInit) => { forms.push(init.body as FormData); return Response.json({ text: "ok" }); }) as typeof fetch;
  const profile: VoiceProviderProfile = { id: "openai", presetId: "openai", name: "OpenAI", protocol: "openai-whisper", baseUrl: "https://api.openai.com/v1", model: "gpt-transcribe", params: { responseFormat: "verbose_json" } };
  await transcribeWithCloudProvider({ profile, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", language: "zh", prompt: "会话, QoneAgent", fetchImpl: openai });
  expect(forms[0]!.getAll("languages[]")).toEqual(["zh"]);
  expect(forms[0]!.get("language")).toBeNull();
  expect(forms[0]!.getAll("keywords[]")).toEqual(["会话", "QoneAgent"]);
  expect(forms[0]!.get("response_format")).toBeNull();
  await transcribeWithCloudProvider({ profile: { ...profile, model: "gpt-4o-transcribe" }, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", language: "zh", fetchImpl: openai });
  expect(forms[1]!.get("language")).toBe("zh");
  expect(forms[1]!.get("response_format")).toBe("json");

  const bodies: { generationConfig: Record<string, unknown>; contents: { parts: unknown[] }[] }[] = [];
  let reject = true;
  const gemini = (async (_url: string, init: RequestInit) => {
    bodies.push(JSON.parse(String(init.body)));
    if (reject) { reject = false; return Response.json({ error: { message: "Unknown field" } }, { status: 400 }); }
    return Response.json({ candidates: [{ content: { parts: [{ text: "你好" }] } }] });
  }) as typeof fetch;
  const geminiProfile: VoiceProviderProfile = { id: "gemini", presetId: "gemini", name: "Gemini", protocol: "gemini-audio", baseUrl: "", model: "gemini-transcribe-1" };
  expect(await transcribeWithCloudProvider({ profile: geminiProfile, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", prompt: "会话, QoneAgent", fetchImpl: gemini })).toBe("你好");
  expect(bodies[0]!.generationConfig).toEqual({ audioTranscriptionConfig: { mode: "SMART", customVocabulary: ["会话", "QoneAgent"] } });
  expect(bodies[0]!.contents[0]!.parts).toHaveLength(1);
  expect(bodies[1]!.contents[0]!.parts).toHaveLength(2);
  await transcribeWithCloudProvider({ profile: { ...geminiProfile, model: "gemini-3.8-flash" }, audioBuffer: wav, mimeType: "audio/wav", apiKey: "k", fetchImpl: gemini });
  expect(bodies).toHaveLength(3);
  expect(bodies[2]!.contents[0]!.parts).toHaveLength(2);
});

function service(refine: (text: string, notes: string, signal: AbortSignal) => Promise<string | undefined>, configure?: (config: ReturnType<typeof createDefaultVoiceConfig>) => void) {
  const store = new Map<string, unknown>();
  const config = createDefaultVoiceConfig();
  config.activeProfileId = "groq";
  config.prompt = "会话, 侧边栏";
  config.refine = true;
  configure?.(config);
  store.set("voice.config", config);
  const events: RuntimeEvent[] = [];
  const voice = new VoiceService({
    prefs: { get: (key: string) => store.get(key), set: (key: string, value: unknown) => { store.set(key, value); } } as never,
    runtimeSecrets: new Map(), requestStoredSecrets: async (keys) => Object.fromEntries(keys.map((key) => [key, "gsk-test"])), send: (event) => events.push(event),
    fetchImpl: (async () => Response.json({ text: "绘画列表太长了" })) as typeof fetch, refine,
  });
  const transcribe = (requestId = "tr") => voice.handle({ type: "voice.transcribe", requestId, audioBase64: wav.toString("base64"), mimeType: "audio/wav", useLocal: false, profileId: "groq" });
  const text = () => { const last = events.at(-1); return last?.type === "voice.transcribed" ? last.text : undefined; };
  return { voice, transcribe, text };
}

test("dictation uses the proofread text with the hotword notes, and keeps recognition when proofreading is off or fails", async () => {
  const calls: string[] = [];
  const on = service(async (text, notes) => { calls.push(`${text}|${notes}`); return "“会话”列表太长了。"; });
  await on.transcribe();
  expect(on.text()).toBe("“会话”列表太长了。");
  expect(calls).toEqual(["绘画列表太长了|会话, 侧边栏"]);

  const off = service(async () => { throw new Error("must not be called"); }, (config) => { config.refine = false; });
  await off.transcribe();
  expect(off.text()).toBe("绘画列表太长了");

  const failing = service(async () => { throw new Error("model offline"); });
  await failing.transcribe();
  expect(failing.text()).toBe("绘画列表太长了");
});

test("cancelling during proofreading cancels the dictation instead of inserting unreviewed text", async () => {
  let started!: () => void;
  const waiting = new Promise<void>((resolve) => { started = resolve; });
  const pending = service((_text, _notes, signal) => new Promise((_resolve, reject) => {
    started();
    signal.addEventListener("abort", () => reject(signal.reason), { once: true });
  }));
  const run = pending.transcribe("slow");
  await waiting;
  await pending.voice.handle({ type: "voice.transcribe.cancel", requestId: "cancel", targetRequestId: "slow" });
  await expect(run).rejects.toThrow("语音转写已取消");
});
