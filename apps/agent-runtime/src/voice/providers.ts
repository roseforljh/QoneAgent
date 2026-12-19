import type { VoiceProviderProfile } from "@qone/protocol";

export interface TranscribeCloudOptions {
  profile: VoiceProviderProfile;
  audioBuffer: Buffer;
  mimeType: string;
  apiKey?: string;
  appKey?: string;
  language?: string;
  prompt?: string;
  signal?: AbortSignal;
  fetchImpl?: typeof fetch;
}

const BCP47_MAP: Record<string, string> = {
  zh: "zh-CN",
  en: "en-US",
  ja: "ja-JP",
  ko: "ko-KR",
  fr: "fr-FR",
  de: "de-DE",
  es: "es-ES",
  ru: "ru-RU",
};

function trimBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function normalizeLanguage(language?: string): string | undefined {
  const value = language?.trim();
  if (!value || value === "auto") return undefined;
  return value;
}

function toBcp47(language?: string): string {
  const normalized = normalizeLanguage(language);
  if (!normalized) return "zh-CN";
  if (normalized.includes("-")) return normalized;
  return BCP47_MAP[normalized.toLowerCase()] ?? normalized;
}

function fileExtForMime(mimeType: string): string {
  const lower = mimeType.toLowerCase();
  if (lower.includes("webm")) return "webm";
  if (lower.includes("mpeg") || lower.includes("mp3")) return "mp3";
  if (lower.includes("ogg")) return "ogg";
  if (lower.includes("mp4") || lower.includes("m4a")) return "m4a";
  return "wav";
}

function customHeaders(profile: VoiceProviderProfile): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [k, v] of Object.entries(profile.params?.extraHeaders ?? {})) {
    const key = k.trim();
    if (key && v !== undefined) result[key] = String(v);
  }
  return result;
}

async function readErrorBody(response: Response): Promise<string> {
  const raw = await response.text().catch(() => "");
  if (!raw.trim()) return `HTTP ${response.status} ${response.statusText}`.trim();
  try {
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    const err = parsed.error as Record<string, unknown> | string | undefined;
    if (typeof err === "string" && err.trim()) return `HTTP ${response.status}: ${err.trim()}`;
    if (err && typeof err === "object" && typeof err.message === "string") {
      return `HTTP ${response.status}: ${err.message}`;
    }
    if (typeof parsed.message === "string" && parsed.message.trim()) {
      return `HTTP ${response.status}: ${parsed.message.trim()}`;
    }
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return `HTTP ${response.status}: ${parsed.detail.trim()}`;
    }
  } catch { /* 非 JSON 错误体直接截断返回 */ }
  return `HTTP ${response.status}: ${raw.trim().slice(0, 280)}`;
}

/** The hotword field as a term list, or undefined when the user wrote a sentence (kept as free-form context). */
function promptTerms(prompt: string | undefined) {
  const text = prompt?.trim();
  if (!text || /[。！？!?:：]/.test(text)) return undefined;
  const terms = text.split(/[,，、;；\n]+/).map((term) => term.trim()).filter(Boolean);
  return terms.length && terms.every((term) => [...term].length <= 16) ? terms : undefined;
}

async function transcribeOpenAiCompatible(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, mimeType, apiKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  const base = trimBaseUrl(profile.baseUrl);
  if (!base) throw new Error("请先配置语音服务商的接口地址（Base URL）");
  const endpoint = /\/(?:audio\/)?transcriptions$/i.test(base) ? base : `${base}/audio/transcriptions`;
  const form = new FormData();
  const ext = fileExtForMime(mimeType);
  form.set("file", new Blob([new Uint8Array(audioBuffer)], { type: mimeType || "audio/wav" }), `audio.${ext}`);
  if (profile.model.trim()) form.set("model", profile.model.trim());

  const lang = normalizeLanguage(options.language);
  const prompt = options.prompt?.trim();
  const params = profile.params ?? {};

  // 硅基流动 SenseVoice 等接口仅接受 file/model，避免发送不被支持的额外参数导致 400
  if (profile.presetId === "siliconflow") {
    // 保留用户显式填写的额外参数
  } else if (profile.presetId === "zhipu") {
    form.set("stream", "false");
    if (prompt) form.set("prompt", prompt);
  } else if (profile.presetId === "mistral") {
    // Mistral /v1/audio/transcriptions 使用可重复的 context_bias 替代 prompt，且不支持 response_format
    if (lang) form.set("language", lang);
    if (typeof params.temperature === "number" && Number.isFinite(params.temperature)) {
      form.set("temperature", String(params.temperature));
    }
    if (prompt) {
      for (const term of prompt.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 20)) {
        form.append("context_bias", term);
      }
    }
  } else {
    // gpt-transcribe takes languages[] and keywords[], and returns json only.
    const gptTranscribe = /^gpt-transcribe/i.test(profile.model.trim());
    if (lang) form.set(gptTranscribe ? "languages[]" : "language", lang);
    if (prompt) form.set("prompt", prompt);
    if (gptTranscribe) for (const term of promptTerms(prompt) ?? []) form.append("keywords[]", term);
    if (typeof params.temperature === "number" && Number.isFinite(params.temperature)) {
      form.set("temperature", String(params.temperature));
    }
    const isGpt4oTranscribe = /gpt-4o.*transcribe/i.test(profile.model);
    const requestedFormat = params.responseFormat;
    if (requestedFormat && !gptTranscribe) {
      form.set("response_format", isGpt4oTranscribe && requestedFormat === "verbose_json" ? "json" : requestedFormat);
    }
  }

  for (const [key, value] of Object.entries(params.extraParams ?? {})) {
    const trimmedKey = key.trim();
    if (trimmedKey && value !== undefined && value !== "") form.set(trimmedKey, String(value));
  }

  const headers: Record<string, string> = { ...customHeaders(profile) };
  if (apiKey?.trim()) headers.Authorization = `Bearer ${apiKey.trim()}`;

  const response = await fetchImpl(endpoint, { method: "POST", headers, body: form, signal });
  if (!response.ok) throw new Error(await readErrorBody(response));
  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    const data = await response.json() as { text?: unknown };
    return typeof data.text === "string" ? data.text.trim() : "";
  }
  const raw = (await response.text()).trim();
  try {
    const parsed = JSON.parse(raw) as { text?: unknown };
    if (typeof parsed.text === "string") return parsed.text.trim();
  } catch { /* 纯文本 response_format="text" 直接返回 */ }
  return raw;
}

async function transcribeDashScope(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, mimeType, apiKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey?.trim()) throw new Error("请先配置阿里云百炼 API Key");
  const base = trimBaseUrl(profile.baseUrl) || "https://dashscope.aliyuncs.com/compatible-mode/v1";
  const endpoint = /\/chat\/completions$/i.test(base) ? base : `${base}/chat/completions`;
  const lang = normalizeLanguage(options.language);
  const asrOptions: Record<string, unknown> = {
    enable_itn: profile.params?.enableItn ?? true,
  };
  if (lang) asrOptions.language = lang;

  const content: Array<Record<string, unknown>> = [
    {
      type: "input_audio",
      input_audio: {
        data: `data:${mimeType || "audio/wav"};base64,${audioBuffer.toString("base64")}`,
      },
    },
  ];
  const messages: Array<Record<string, unknown>> = [];
  if (options.prompt?.trim()) {
    messages.push({ role: "system", content: [{ type: "text", text: options.prompt.trim() }] });
  }
  messages.push({ role: "user", content });

  const body: Record<string, unknown> = {
    model: profile.model.trim() || "qwen3-asr-flash",
    messages,
    stream: false,
    asr_options: asrOptions,
  };
  for (const [k, v] of Object.entries(profile.params?.extraParams ?? {})) {
    if (k.trim() && v !== "") body[k.trim()] = v;
  }

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${apiKey.trim()}`,
      ...customHeaders(profile),
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(await readErrorBody(response));
  const data = await response.json() as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };
  const msgContent = data.choices?.[0]?.message?.content;
  if (typeof msgContent === "string") return msgContent.trim();
  if (Array.isArray(msgContent)) {
    return msgContent.map((part) => (typeof part.text === "string" ? part.text : "")).join("").trim();
  }
  return "";
}

/** Term lists become direct hotwords; a sentence is sent as scene context (both capped by Volcengine at 500 tokens). */
function volcengineContext(prompt: string | undefined) {
  const text = prompt?.trim();
  if (!text) return undefined;
  const terms = promptTerms(text);
  return JSON.stringify(terms ? { hotwords: terms.map((word) => ({ word })) } : { context_type: "dialog_ctx", context_data: [{ text }] });
}

async function transcribeVolcengine(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, apiKey, appKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey?.trim()) throw new Error("请先配置豆包语音 API Key（新版控制台）或 Access Token（旧版控制台）");
  // New-console API Keys authenticate alone; App ID + Access Token remain for old-console apps.
  const auth: Record<string, string> = appKey?.trim()
    ? { "X-Api-App-Key": appKey.trim(), "X-Api-Access-Key": apiKey.trim() }
    : { "X-Api-Key": apiKey.trim() };
  const endpoint = trimBaseUrl(profile.baseUrl) || "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash";
  const resourceId = profile.params?.resourceId?.trim() || "volc.bigasr.auc_turbo";
  const requestBody: Record<string, unknown> = {
    model_name: profile.model.trim() || "bigmodel",
    enable_itn: profile.params?.enableItn ?? true,
    enable_punc: true,
  };
  const corpus = volcengineContext(options.prompt);
  if (corpus) requestBody.corpus = { context: corpus };
  for (const [k, v] of Object.entries(profile.params?.extraParams ?? {})) {
    if (k.trim() && v !== "") requestBody[k.trim()] = v;
  }
  const payload = {
    user: { uid: "qone-desktop" },
    audio: {
      format: "wav",
      rate: 16000,
      bits: 16,
      channel: 1,
      data: audioBuffer.toString("base64"),
    },
    request: requestBody,
  };

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...auth,
      "X-Api-Resource-Id": resourceId,
      "X-Api-Request-Id": crypto.randomUUID(),
      "X-Api-Sequence": "-1",
      ...customHeaders(profile),
    },
    body: JSON.stringify(payload),
    signal,
  });
  const apiCode = response.headers.get("x-api-status-code");
  const apiMessage = response.headers.get("x-api-message");
  // Observed codes: 45000010 = key rejected; 45000030 = valid key without the flash service enabled in its project.
  const notGranted = apiCode === "45000030" || /not granted/i.test(apiMessage ?? "");
  const hint = apiCode === "45000010"
    ? "。请从豆包语音新版控制台「API Key 管理」复制 Key（火山方舟的 Key 不通用），并清空 App ID；旧版应用需同时填 App ID 和 Access Token"
    : notGranted || response.status === 401 || response.status === 403
      ? "。请确认在同一项目的「开通管理」里开通了「录音文件识别大模型-极速版」，且 API Key 属于该项目" : "";
  if (!response.ok) throw new Error(`${apiMessage ? `HTTP ${response.status} (${apiCode ?? ""}): ${apiMessage}` : await readErrorBody(response)}${hint}`);
  if (apiCode && apiCode !== "20000000") {
    throw new Error(`豆包语音识别失败 (${apiCode}): ${apiMessage || "请检查 API Key 与资源 ID"}${hint}`);
  }
  const data = await response.json() as { result?: { text?: string } };
  return typeof data.result?.text === "string" ? data.result.text.trim() : "";
}

async function transcribeDeepgram(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, mimeType, apiKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey?.trim()) throw new Error("请先配置 Deepgram API Key");
  const base = trimBaseUrl(profile.baseUrl) || "https://api.deepgram.com/v1";
  const url = new URL(/\/listen$/i.test(base) ? base : `${base}/listen`);
  url.searchParams.set("model", profile.model.trim() || "nova-3");
  const params = profile.params ?? {};
  if (params.smartFormat !== false) url.searchParams.set("smart_format", "true");
  if (params.punctuate !== false) url.searchParams.set("punctuate", "true");
  const lang = normalizeLanguage(options.language);
  if (lang) url.searchParams.set("language", lang);
  else url.searchParams.set("detect_language", "true");
  if (options.prompt?.trim() && /nova-3/i.test(profile.model)) {
    for (const term of options.prompt.split(/[,，\n]/).map((s) => s.trim()).filter(Boolean).slice(0, 12)) {
      url.searchParams.append("keyterm", term);
    }
  }
  for (const [k, v] of Object.entries(params.extraParams ?? {})) {
    if (k.trim() && v !== "") url.searchParams.set(k.trim(), String(v));
  }

  const response = await fetchImpl(url.toString(), {
    method: "POST",
    headers: {
      Authorization: `Token ${apiKey.trim()}`,
      "Content-Type": mimeType || "audio/wav",
      ...customHeaders(profile),
    },
    body: new Uint8Array(audioBuffer),
    signal,
  });
  if (!response.ok) throw new Error(await readErrorBody(response));
  const data = await response.json() as {
    results?: { channels?: Array<{ alternatives?: Array<{ transcript?: string }> }> };
  };
  return data.results?.channels?.[0]?.alternatives?.[0]?.transcript?.trim() ?? "";
}

async function transcribeElevenLabs(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, mimeType, apiKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey?.trim()) throw new Error("请先配置 ElevenLabs API Key");
  const base = trimBaseUrl(profile.baseUrl) || "https://api.elevenlabs.io/v1";
  const endpoint = /\/speech-to-text$/i.test(base) ? base : `${base}/speech-to-text`;
  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(audioBuffer)], { type: mimeType || "audio/wav" }), `audio.${fileExtForMime(mimeType)}`);
  form.set("model_id", profile.model.trim() || "scribe_v3");
  const lang = normalizeLanguage(options.language);
  if (lang) form.set("language_code", lang);
  if (profile.params?.diarize) form.set("diarize", "true");
  if (profile.params?.tagAudioEvents !== undefined) {
    form.set("tag_audio_events", String(Boolean(profile.params.tagAudioEvents)));
  }
  for (const [k, v] of Object.entries(profile.params?.extraParams ?? {})) {
    if (k.trim() && v !== "") form.set(k.trim(), String(v));
  }

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "xi-api-key": apiKey.trim(),
      ...customHeaders(profile),
    },
    body: form,
    signal,
  });
  if (!response.ok) throw new Error(await readErrorBody(response));
  const data = await response.json() as { text?: string };
  return typeof data.text === "string" ? data.text.trim() : "";
}

async function transcribeGemini(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, mimeType, apiKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey?.trim()) throw new Error("请先配置 Google Gemini API Key");
  const base = trimBaseUrl(profile.baseUrl) || "https://generativelanguage.googleapis.com/v1beta";
  const model = profile.model.trim() || "gemini-transcribe-1";
  const endpoint = base.includes(":generateContent")
    ? base
    : `${base}/models/${encodeURIComponent(model)}:generateContent`;
  const lang = normalizeLanguage(options.language);
  const audio = { inline_data: { mime_type: mimeType || "audio/wav", data: audioBuffer.toString("base64") } };
  const instructionParts = [
    "Transcribe the user's speech accurately and verbatim. Output ONLY the transcribed text without quotes, explanations, timestamps, or prefixes. If the audio contains no speech, output an empty string.",
  ];
  if (lang) instructionParts.push(`Primary language: ${lang}.`);
  if (options.prompt?.trim()) instructionParts.push(`Context / terms hint: ${options.prompt.trim()}`);
  const promptBody = {
    contents: [{ role: "user", parts: [audio, { text: instructionParts.join(" ") }] }],
    generationConfig: { temperature: typeof profile.params?.temperature === "number" ? profile.params.temperature : 0 },
  };
  // Dedicated transcription models take a transcription config instead of instructions. SMART adds
  // dictation punctuation and formatting; the vocabulary carries the hotword list.
  const terms = promptTerms(options.prompt);
  const bodies = /transcribe/i.test(model) ? [{
    contents: [{ role: "user", parts: [audio] }],
    generationConfig: { audioTranscriptionConfig: {
      mode: "SMART", ...(lang ? { languageCodes: [toBcp47(lang)] } : {}), ...(terms ? { customVocabulary: terms } : {}),
    } },
  }, promptBody] : [promptBody];

  let response!: Response;
  for (const [index, body] of bodies.entries()) {
    response = await fetchImpl(endpoint, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-goog-api-key": apiKey.trim(),
        ...customHeaders(profile),
      },
      body: JSON.stringify(body),
      signal,
    });
    // A rejected transcription config (older API surface) falls back to the instruction request once.
    if (response.status !== 400 || index === bodies.length - 1) break;
    await response.body?.cancel();
  }
  if (!response.ok) throw new Error(await readErrorBody(response));
  const data = await response.json() as {
    candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
  };
  const parts = data.candidates?.[0]?.content?.parts ?? [];
  return parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("").trim();
}

async function transcribeAzureSpeech(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, apiKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey?.trim()) throw new Error("请先配置 Azure Speech Subscription Key");
  const region = profile.params?.region?.trim() || "eastus";
  const mode = profile.model.trim() === "dictation" ? "dictation" : "conversation";
  const locale = toBcp47(options.language);
  const endpoint = trimBaseUrl(profile.baseUrl)
    || `https://${encodeURIComponent(region)}.stt.speech.microsoft.com/speech/recognition/${mode}/cognitiveservices/v1`;
  const url = new URL(endpoint);
  if (!url.searchParams.has("language")) url.searchParams.set("language", locale);
  if (!url.searchParams.has("format")) url.searchParams.set("format", "simple");
  for (const [k, v] of Object.entries(profile.params?.extraParams ?? {})) {
    if (k.trim() && v !== "") url.searchParams.set(k.trim(), String(v));
  }

  const response = await fetchImpl(url.toString(), {
    method: "POST",
    headers: {
      "Ocp-Apim-Subscription-Key": apiKey.trim(),
      "Content-Type": "audio/wav; codecs=audio/pcm; samplerate=16000",
      Accept: "application/json",
      ...customHeaders(profile),
    },
    body: new Uint8Array(audioBuffer),
    signal,
  });
  if (!response.ok) throw new Error(await readErrorBody(response));
  const data = await response.json() as { RecognitionStatus?: string; DisplayText?: string };
  if (data.RecognitionStatus === "NoMatch" || data.RecognitionStatus === "InitialSilenceTimeout") return "";
  return typeof data.DisplayText === "string" ? data.DisplayText.trim() : "";
}

async function transcribeAzureOpenAi(options: TranscribeCloudOptions): Promise<string> {
  const { profile, audioBuffer, mimeType, apiKey, signal } = options;
  const fetchImpl = options.fetchImpl ?? fetch;
  if (!apiKey?.trim()) throw new Error("请先配置 Azure OpenAI API Key");
  const base = trimBaseUrl(profile.baseUrl);
  if (!base) throw new Error("请先配置 Azure OpenAI 资源端点（Endpoint）");
  const deployment = profile.params?.deployment?.trim() || profile.model.trim();
  if (!deployment) throw new Error("请先配置 Azure OpenAI 部署名称（Deployment）");
  const apiVersion = profile.params?.apiVersion?.trim() || "2024-06-01";
  const endpoint = base.includes("/audio/transcriptions")
    ? base
    : `${base}/openai/deployments/${encodeURIComponent(deployment)}/audio/transcriptions?api-version=${encodeURIComponent(apiVersion)}`;

  const form = new FormData();
  form.set("file", new Blob([new Uint8Array(audioBuffer)], { type: mimeType || "audio/wav" }), `audio.${fileExtForMime(mimeType)}`);
  const lang = normalizeLanguage(options.language);
  if (lang) form.set("language", lang);
  if (options.prompt?.trim()) form.set("prompt", options.prompt.trim());
  if (typeof profile.params?.temperature === "number" && Number.isFinite(profile.params.temperature)) {
    form.set("temperature", String(profile.params.temperature));
  }
  for (const [k, v] of Object.entries(profile.params?.extraParams ?? {})) {
    if (k.trim() && v !== "") form.set(k.trim(), String(v));
  }

  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: {
      "api-key": apiKey.trim(),
      ...customHeaders(profile),
    },
    body: form,
    signal,
  });
  if (!response.ok) throw new Error(await readErrorBody(response));
  const data = await response.json() as { text?: string };
  return typeof data.text === "string" ? data.text.trim() : "";
}

/** 按服务商协议分发语音转写请求。 */
export async function transcribeWithCloudProvider(options: TranscribeCloudOptions): Promise<string> {
  switch (options.profile.protocol) {
    case "openai-whisper":
      return transcribeOpenAiCompatible(options);
    case "dashscope-asr":
      return transcribeDashScope(options);
    case "volcengine-flash":
      return transcribeVolcengine(options);
    case "deepgram":
      return transcribeDeepgram(options);
    case "elevenlabs":
      return transcribeElevenLabs(options);
    case "gemini-audio":
      return transcribeGemini(options);
    case "azure-speech":
      return transcribeAzureSpeech(options);
    case "azure-openai":
      return transcribeAzureOpenAi(options);
  }
}
