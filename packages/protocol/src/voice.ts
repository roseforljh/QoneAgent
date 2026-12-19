import { z } from "zod";

/** 语音识别协议类型：适配不同语音服务商的真实接口与参数结构。 */
export const VOICE_PROVIDER_PROTOCOLS = [
  "openai-whisper",
  "dashscope-asr",
  "volcengine-flash",
  "deepgram",
  "elevenlabs",
  "gemini-audio",
  "azure-speech",
  "azure-openai",
] as const;
export type VoiceProviderProtocol = (typeof VOICE_PROVIDER_PROTOCOLS)[number];

/** 预设语音服务商标识。 */
export const VOICE_PROVIDER_PRESET_IDS = [
  "openai",
  "groq",
  "siliconflow",
  "zhipu",
  "dashscope",
  "volcengine",
  "deepgram",
  "elevenlabs",
  "gemini",
  "azure-speech",
  "azure-openai",
  "mistral",
  "custom-openai",
] as const;
export type VoiceProviderPresetId = (typeof VOICE_PROVIDER_PRESET_IDS)[number];

/** 内置本地 whisper.cpp 计算后端（CPU / OpenBLAS / NVIDIA CUDA）。 */
export const LOCAL_WHISPER_BACKENDS = [
  "cpu",
  "blas",
  "cuda-12",
  "cuda-11",
] as const;
export type LocalWhisperBackend = (typeof LOCAL_WHISPER_BACKENDS)[number];

export interface LocalWhisperBackendSpec {
  id: LocalWhisperBackend;
  engineSizeMB: number;
  requiresNvidiaGpu?: boolean;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
}

export const LOCAL_WHISPER_BACKEND_SPECS: readonly LocalWhisperBackendSpec[] = [
  {
    id: "cpu",
    engineSizeMB: 9,
    labelZh: "CPU 标准版（通用）",
    labelEn: "CPU Standard (Universal)",
    descZh: "约 9 MB · 无需独立显卡，所有电脑开箱即用",
    descEn: "~9 MB · Works on any PC without a dedicated GPU",
  },
  {
    id: "blas",
    engineSizeMB: 21,
    labelZh: "CPU OpenBLAS 加速",
    labelEn: "CPU OpenBLAS Accelerated",
    descZh: "约 21 MB · 无独显时使用矩阵库加速长音频推理",
    descEn: "~21 MB · Faster CPU matrix math for longer recordings",
  },
  {
    id: "cuda-12",
    engineSizeMB: 702,
    requiresNvidiaGpu: true,
    labelZh: "NVIDIA GPU (CUDA 12.4)",
    labelEn: "NVIDIA GPU (CUDA 12.4)",
    descZh: "约 702 MB · 内置 CUDA 运行时免装 Toolkit，RTX 20/30/40/50 系显卡极速推理（推荐驱动 ≥ 550）",
    descEn: "~702 MB · Bundled CUDA runtime, 5-10x faster on modern NVIDIA GPUs (driver ≥ 550)",
  },
  {
    id: "cuda-11",
    engineSizeMB: 731,
    requiresNvidiaGpu: true,
    labelZh: "NVIDIA GPU (CUDA 11.8 兼容)",
    labelEn: "NVIDIA GPU (CUDA 11.8 Legacy)",
    descZh: "约 731 MB · 兼容较老 NVIDIA 显卡驱动（驱动 < 550 时选用）",
    descEn: "~731 MB · Compatible with older NVIDIA drivers (< 550)",
  },
];

export interface LocalWhisperGpuInfo {
  vendor: "nvidia";
  name: string;
  vramMB?: number;
  driverVersion?: string;
  recommendedBackend: LocalWhisperBackend;
}

/** 内置本地 whisper.cpp 可选模型规格。 */
export const LOCAL_WHISPER_MODEL_IDS = [
  "tiny",
  "base",
  "small",
  "medium-q5_0",
  "large-v3-turbo-q5_0",
  "large-v3-turbo-q8_0",
  "large-v3-turbo",
  "large-v3-q5_0",
  "large-v3",
] as const;
export type LocalWhisperModelId = (typeof LOCAL_WHISPER_MODEL_IDS)[number];

export interface LocalWhisperModelSpec {
  id: LocalWhisperModelId;
  fileName: string;
  sizeMB: number;
  gpuRecommended?: boolean;
  minVramGB?: number;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  recommended?: boolean;
}

export const LOCAL_WHISPER_MODELS: readonly LocalWhisperModelSpec[] = [
  {
    id: "tiny",
    fileName: "ggml-tiny.bin",
    sizeMB: 74,
    labelZh: "Whisper Tiny",
    labelEn: "Whisper Tiny",
    descZh: "约 74 MB · 极速轻量，低配纯 CPU 或短句听写",
    descEn: "~74 MB · Ultra-fast and lightweight for low-end CPUs",
  },
  {
    id: "base",
    fileName: "ggml-base.bin",
    sizeMB: 141,
    labelZh: "Whisper Base",
    labelEn: "Whisper Base",
    descZh: "约 141 MB · 速度与体积均衡，大众电脑纯 CPU 默认推荐",
    descEn: "~141 MB · Balanced speed and size (CPU default)",
    recommended: true,
  },
  {
    id: "small",
    fileName: "ggml-small.bin",
    sizeMB: 465,
    labelZh: "Whisper Small",
    labelEn: "Whisper Small",
    descZh: "约 465 MB · 中文与中英混说准确率明显提升，主流 CPU 可用",
    descEn: "~465 MB · Noticeably better Chinese & mixed-language accuracy",
  },
  {
    id: "medium-q5_0",
    fileName: "ggml-medium-q5_0.bin",
    sizeMB: 514,
    labelZh: "Whisper Medium (Q5)",
    labelEn: "Whisper Medium (Q5)",
    descZh: "约 514 MB · Medium 量化版，中文长句与标点更稳",
    descEn: "~514 MB · Quantized Medium for steadier Chinese sentences",
  },
  {
    id: "large-v3-turbo-q5_0",
    fileName: "ggml-large-v3-turbo-q5_0.bin",
    sizeMB: 547,
    minVramGB: 2,
    labelZh: "Whisper Large V3 Turbo (Q5)",
    labelEn: "Whisper Large V3 Turbo (Q5)",
    descZh: "约 547 MB · V3 Turbo 量化版，强 CPU 或入门显卡均衡首选",
    descEn: "~547 MB · Quantized V3 Turbo, great on fast CPUs or entry GPUs",
  },
  {
    id: "large-v3-turbo-q8_0",
    fileName: "ggml-large-v3-turbo-q8_0.bin",
    sizeMB: 834,
    gpuRecommended: true,
    minVramGB: 2,
    labelZh: "Whisper Large V3 Turbo (Q8)",
    labelEn: "Whisper Large V3 Turbo (Q8)",
    descZh: "约 834 MB · 接近满血精度的高速版，推荐 2 GB+ 独显开启 GPU 加速",
    descEn: "~834 MB · Near-full precision Turbo, best with 2 GB+ GPU",
  },
  {
    id: "large-v3-turbo",
    fileName: "ggml-large-v3-turbo.bin",
    sizeMB: 1549,
    gpuRecommended: true,
    minVramGB: 4,
    labelZh: "Whisper Large V3 Turbo（满血 FP16）",
    labelEn: "Whisper Large V3 Turbo (Full FP16)",
    descZh: "约 1.5 GB · 无损高速旗舰，中英混说与代码术语极准，推荐 4 GB+ 独显",
    descEn: "~1.5 GB · Full FP16 Turbo for fast high-accuracy GPU inference (4 GB+ VRAM)",
  },
  {
    id: "large-v3-q5_0",
    fileName: "ggml-large-v3-q5_0.bin",
    sizeMB: 1031,
    gpuRecommended: true,
    minVramGB: 4,
    labelZh: "Whisper Large V3 (Q5)",
    labelEn: "Whisper Large V3 (Q5)",
    descZh: "约 1.0 GB · 完整 Large V3 量化版，口音与生僻词抗噪强，推荐 4 GB+ 独显",
    descEn: "~1.0 GB · Quantized Large V3 with strong accent robustness (4 GB+ VRAM)",
  },
  {
    id: "large-v3",
    fileName: "ggml-large-v3.bin",
    sizeMB: 2952,
    gpuRecommended: true,
    minVramGB: 6,
    labelZh: "Whisper Large V3（满血旗舰）",
    labelEn: "Whisper Large V3 (Full Flagship)",
    descZh: "约 2.95 GB · 最高准确率满血模型，适合 6 GB+ 独立显卡",
    descEn: "~2.95 GB · Highest accuracy full model for 6 GB+ GPUs",
  },
];

export type LocalWhisperMirror = "auto" | "hf-mirror" | "huggingface";

export interface VoiceModelOption {
  id: string;
  label: string;
  noteZh?: string;
  noteEn?: string;
}

export interface VoiceProviderPreset {
  id: VoiceProviderPresetId;
  nameZh: string;
  nameEn: string;
  protocol: VoiceProviderProtocol;
  defaultBaseUrl: string;
  defaultModel: string;
  models: readonly VoiceModelOption[];
  requiresApiKey: boolean;
  requiresAppKey?: boolean;
  supportsTemperature?: boolean;
  supportsPrompt?: boolean;
  supportsResponseFormat?: boolean;
  supportsRegion?: boolean;
  supportsDeployment?: boolean;
  supportsResourceId?: boolean;
  supportsSmartFormat?: boolean;
  supportsEnableItn?: boolean;
  supportsDiarize?: boolean;
  supportsTagAudioEvents?: boolean;
  defaultResourceId?: string;
  defaultRegion?: string;
  defaultApiVersion?: string;
  brandHost: string;
  summaryZh: string;
  summaryEn: string;
}

export const VOICE_PROVIDER_PRESETS: readonly VoiceProviderPreset[] = [
  {
    id: "openai",
    nameZh: "OpenAI",
    nameEn: "OpenAI",
    protocol: "openai-whisper",
    defaultBaseUrl: "https://api.openai.com/v1",
    defaultModel: "gpt-4o-mini-transcribe",
    models: [
      { id: "gpt-4o-transcribe", label: "gpt-4o-transcribe", noteZh: "高精度旗舰", noteEn: "Flagship accuracy" },
      { id: "gpt-4o-mini-transcribe", label: "gpt-4o-mini-transcribe", noteZh: "快速低成本", noteEn: "Fast & low-cost" },
      { id: "gpt-4o-transcribe-diarize", label: "gpt-4o-transcribe-diarize", noteZh: "支持说话人区分", noteEn: "Speaker diarization" },
      { id: "whisper-1", label: "whisper-1", noteZh: "经典 Whisper", noteEn: "Classic Whisper" },
    ],
    requiresApiKey: true,
    supportsTemperature: true,
    supportsPrompt: true,
    supportsResponseFormat: true,
    brandHost: "https://api.openai.com",
    summaryZh: "GPT-4o Transcribe / Whisper",
    summaryEn: "GPT-4o Transcribe / Whisper",
  },
  {
    id: "groq",
    nameZh: "Groq",
    nameEn: "Groq",
    protocol: "openai-whisper",
    defaultBaseUrl: "https://api.groq.com/openai/v1",
    defaultModel: "whisper-large-v3-turbo",
    models: [
      { id: "whisper-large-v3-turbo", label: "whisper-large-v3-turbo", noteZh: "毫秒级极速", noteEn: "Ultra-fast turbo" },
      { id: "whisper-large-v3", label: "whisper-large-v3", noteZh: "最高准确度", noteEn: "Highest accuracy" },
    ],
    requiresApiKey: true,
    supportsTemperature: true,
    supportsPrompt: true,
    supportsResponseFormat: true,
    brandHost: "https://api.groq.com",
    summaryZh: "极速 Whisper V3 推理",
    summaryEn: "Ultra-fast Whisper V3 inference",
  },
  {
    id: "siliconflow",
    nameZh: "硅基流动",
    nameEn: "SiliconFlow",
    protocol: "openai-whisper",
    defaultBaseUrl: "https://api.siliconflow.cn/v1",
    defaultModel: "FunAudioLLM/SenseVoiceSmall",
    models: [
      { id: "FunAudioLLM/SenseVoiceSmall", label: "FunAudioLLM/SenseVoiceSmall", noteZh: "国内直连 · 中文极佳", noteEn: "Fast Chinese & multilingual" },
      { id: "TeleAI/TeleSpeechASR", label: "TeleAI/TeleSpeechASR", noteZh: "星辰中文识别", noteEn: "TeleSpeech ASR" },
    ],
    requiresApiKey: true,
    brandHost: "https://api.siliconflow.cn",
    summaryZh: "SenseVoiceSmall / TeleSpeech",
    summaryEn: "SenseVoiceSmall / TeleSpeech",
  },
  {
    id: "zhipu",
    nameZh: "智谱 AI",
    nameEn: "Zhipu AI",
    protocol: "openai-whisper",
    defaultBaseUrl: "https://open.bigmodel.cn/api/paas/v4",
    defaultModel: "glm-asr-2512",
    models: [
      { id: "glm-asr-2512", label: "glm-asr-2512", noteZh: "最新旗舰 ASR", noteEn: "Latest GLM-ASR" },
      { id: "glm-asr", label: "glm-asr", noteZh: "标准版", noteEn: "Standard GLM-ASR" },
    ],
    requiresApiKey: true,
    supportsPrompt: true,
    brandHost: "https://open.bigmodel.cn",
    summaryZh: "GLM-ASR 语音识别",
    summaryEn: "GLM-ASR speech recognition",
  },
  {
    id: "dashscope",
    nameZh: "阿里云百炼",
    nameEn: "Alibaba DashScope",
    protocol: "dashscope-asr",
    defaultBaseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1",
    defaultModel: "qwen3-asr-flash",
    models: [
      { id: "qwen3-asr-flash", label: "qwen3-asr-flash", noteZh: "通义千问 3 极速识别", noteEn: "Qwen3 ASR Flash" },
      { id: "qwen-audio-asr", label: "qwen-audio-asr", noteZh: "通义音频识别", noteEn: "Qwen Audio ASR" },
    ],
    requiresApiKey: true,
    supportsEnableItn: true,
    brandHost: "https://dashscope.aliyuncs.com",
    summaryZh: "通义 Qwen3-ASR Flash",
    summaryEn: "Qwen3-ASR Flash",
  },
  {
    id: "volcengine",
    nameZh: "火山引擎 · 豆包语音",
    nameEn: "Volcengine Doubao",
    protocol: "volcengine-flash",
    defaultBaseUrl: "https://openspeech.bytedance.com/api/v3/auc/bigmodel/recognize/flash",
    defaultModel: "bigmodel",
    models: [
      { id: "bigmodel", label: "豆包大模型极速识别 (bigmodel)", noteZh: "中英混说极佳", noteEn: "Doubao BigModel Flash" },
    ],
    requiresApiKey: true,
    requiresAppKey: true,
    supportsResourceId: true,
    supportsEnableItn: true,
    defaultResourceId: "volc.bigasr.auc_turbo",
    brandHost: "https://www.volcengine.com",
    summaryZh: "豆包大模型极速识别 V3",
    summaryEn: "Doubao BigModel Flash ASR",
  },
  {
    id: "deepgram",
    nameZh: "Deepgram",
    nameEn: "Deepgram",
    protocol: "deepgram",
    defaultBaseUrl: "https://api.deepgram.com/v1",
    defaultModel: "nova-3",
    models: [
      { id: "nova-3", label: "nova-3", noteZh: "最新多语种旗舰", noteEn: "Latest Nova-3" },
      { id: "nova-2", label: "nova-2", noteZh: "经典高性价比", noteEn: "Classic Nova-2" },
      { id: "whisper-large", label: "whisper-large", noteZh: "托管 Whisper", noteEn: "Hosted Whisper" },
    ],
    requiresApiKey: true,
    supportsSmartFormat: true,
    supportsPrompt: true,
    brandHost: "https://api.deepgram.com",
    summaryZh: "Nova-3 / Nova-2 语音识别",
    summaryEn: "Nova-3 / Nova-2 speech API",
  },
  {
    id: "elevenlabs",
    nameZh: "ElevenLabs",
    nameEn: "ElevenLabs",
    protocol: "elevenlabs",
    defaultBaseUrl: "https://api.elevenlabs.io/v1",
    defaultModel: "scribe_v3",
    models: [
      { id: "scribe_v3", label: "scribe_v3", noteZh: "最新旗舰 Scribe v3", noteEn: "Latest Scribe v3 flagship" },
      { id: "scribe_v2", label: "scribe_v2", noteZh: "上一代 Scribe v2", noteEn: "Previous Scribe v2" },
      { id: "scribe_v1", label: "scribe_v1", noteZh: "旧版 Scribe v1", noteEn: "Legacy Scribe v1" },
    ],
    requiresApiKey: true,
    supportsDiarize: true,
    supportsTagAudioEvents: true,
    brandHost: "https://api.elevenlabs.io",
    summaryZh: "Scribe v3 / v2 多语种转写",
    summaryEn: "Scribe v3 / v2 transcription",
  },
  {
    id: "gemini",
    nameZh: "Google Gemini",
    nameEn: "Google Gemini",
    protocol: "gemini-audio",
    defaultBaseUrl: "https://generativelanguage.googleapis.com/v1beta",
    defaultModel: "gemini-transcribe-1",
    models: [
      { id: "gemini-transcribe-1", label: "gemini-transcribe-1", noteZh: "最新专用语音转写模型", noteEn: "Dedicated transcription model" },
      { id: "gemini-2.5-flash", label: "gemini-2.5-flash", noteZh: "原生音频理解，代码术语极准", noteEn: "Native audio with strong technical terms" },
      { id: "gemini-2.5-flash-lite", label: "gemini-2.5-flash-lite", noteZh: "更低延迟", noteEn: "Lower latency" },
    ],
    requiresApiKey: true,
    supportsTemperature: true,
    supportsPrompt: true,
    brandHost: "https://generativelanguage.googleapis.com",
    summaryZh: "Gemini 专用转写 / 原生音频",
    summaryEn: "Gemini dedicated transcribe & native audio",
  },
  {
    id: "azure-speech",
    nameZh: "Azure Speech",
    nameEn: "Azure AI Speech",
    protocol: "azure-speech",
    defaultBaseUrl: "",
    defaultModel: "conversation",
    models: [
      { id: "conversation", label: "conversation", noteZh: "对话识别（推荐）", noteEn: "Conversation mode" },
      { id: "dictation", label: "dictation", noteZh: "听写模式", noteEn: "Dictation mode" },
    ],
    requiresApiKey: true,
    supportsRegion: true,
    defaultRegion: "eastus",
    brandHost: "https://azure.microsoft.com",
    summaryZh: "微软语音短音频识别 REST",
    summaryEn: "Microsoft Speech REST API",
  },
  {
    id: "azure-openai",
    nameZh: "Azure OpenAI",
    nameEn: "Azure OpenAI",
    protocol: "azure-openai",
    defaultBaseUrl: "",
    defaultModel: "whisper",
    models: [
      { id: "gpt-4o-transcribe", label: "gpt-4o-transcribe" },
      { id: "gpt-4o-mini-transcribe", label: "gpt-4o-mini-transcribe" },
      { id: "whisper", label: "whisper" },
    ],
    requiresApiKey: true,
    supportsDeployment: true,
    supportsTemperature: true,
    supportsPrompt: true,
    defaultApiVersion: "2024-06-01",
    brandHost: "https://azure.microsoft.com",
    summaryZh: "Azure 托管 Whisper / GPT-4o",
    summaryEn: "Azure hosted Whisper / GPT-4o",
  },
  {
    id: "mistral",
    nameZh: "Mistral (Voxtral)",
    nameEn: "Mistral (Voxtral)",
    protocol: "openai-whisper",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    defaultModel: "voxtral-mini-transcribe-3",
    models: [
      { id: "voxtral-mini-transcribe-3", label: "voxtral-mini-transcribe-3", noteZh: "最新轻量高速", noteEn: "Latest fast transcribe" },
      { id: "voxtral-small-transcribe-3", label: "voxtral-small-transcribe-3", noteZh: "更高精度", noteEn: "Higher accuracy" },
      { id: "voxtral-mini-transcribe-26-02", label: "voxtral-mini-transcribe-26-02", noteZh: "Voxtral 2 固定版本", noteEn: "Voxtral 2 pinned version" },
    ],
    requiresApiKey: true,
    supportsTemperature: true,
    supportsPrompt: true,
    brandHost: "https://api.mistral.ai",
    summaryZh: "Voxtral 语音模型",
    summaryEn: "Voxtral audio models",
  },
  {
    id: "custom-openai",
    nameZh: "自定义 OpenAI 兼容",
    nameEn: "Custom OpenAI-Compatible",
    protocol: "openai-whisper",
    defaultBaseUrl: "http://127.0.0.1:8000/v1",
    defaultModel: "whisper-1",
    models: [
      { id: "whisper-1", label: "whisper-1" },
    ],
    requiresApiKey: false,
    supportsTemperature: true,
    supportsPrompt: true,
    supportsResponseFormat: true,
    brandHost: "",
    summaryZh: "Faster-Whisper / Speaches / vLLM / 任意中转",
    summaryEn: "Faster-Whisper / Speaches / vLLM / any proxy",
  },
];

export interface VoiceLanguageOption {
  code: string;
  labelZh: string;
  labelEn: string;
}

export const VOICE_LANGUAGE_OPTIONS: readonly VoiceLanguageOption[] = [
  { code: "auto", labelZh: "自动检测", labelEn: "Auto-detect" },
  { code: "zh", labelZh: "中文 (简体/普通话)", labelEn: "Chinese (Mandarin)" },
  { code: "en", labelZh: "英语 (English)", labelEn: "English" },
  { code: "ja", labelZh: "日语 (日本語)", labelEn: "Japanese" },
  { code: "ko", labelZh: "韩语 (한국어)", labelEn: "Korean" },
  { code: "fr", labelZh: "法语 (Français)", labelEn: "French" },
  { code: "de", labelZh: "德语 (Deutsch)", labelEn: "German" },
  { code: "es", labelZh: "西班牙语 (Español)", labelEn: "Spanish" },
  { code: "ru", labelZh: "俄语 (Русский)", labelEn: "Russian" },
];

/** 商家特定接口参数（按协议按需生效）。 */
export interface VoiceProfileParams {
  temperature?: number;
  responseFormat?: "json" | "text" | "verbose_json";
  region?: string;
  deployment?: string;
  apiVersion?: string;
  resourceId?: string;
  smartFormat?: boolean;
  punctuate?: boolean;
  enableItn?: boolean;
  diarize?: boolean;
  tagAudioEvents?: boolean;
  extraHeaders?: Record<string, string>;
  extraParams?: Record<string, string>;
}

/** 单个云端/自定义语音服务商配置（密钥存系统安全存储，不落盘明文）。 */
export interface VoiceProviderProfile {
  id: string;
  presetId: VoiceProviderPresetId;
  name: string;
  protocol: VoiceProviderProtocol;
  baseUrl: string;
  model: string;
  custom?: boolean;
  params?: VoiceProfileParams;
}

export interface VoiceLocalConfig {
  enabled: boolean;
  modelId: LocalWhisperModelId;
  computeBackend?: LocalWhisperBackend;
  mirror: LocalWhisperMirror;
  threads?: number;
  binaryPath?: string;
  modelPath?: string;
}

export interface VoiceConfigInfo {
  activeProfileId: string;
  language: string;
  prompt: string;
  soundEffects: boolean;
  local: VoiceLocalConfig;
  profiles: VoiceProviderProfile[];
}

export interface VoiceLocalStatusInfo {
  supported: boolean;
  activeBackend: LocalWhisperBackend;
  installedBackends: LocalWhisperBackend[];
  supportedBackends: LocalWhisperBackend[];
  gpu?: LocalWhisperGpuInfo;
  binaryInstalled: boolean;
  binaryPath?: string;
  activeModelInstalled: boolean;
  activeModelPath?: string;
  installedModels: LocalWhisperModelId[];
  modelsDir: string;
  downloading: boolean;
}

export interface VoiceStatusInfo {
  config: VoiceConfigInfo;
  local: VoiceLocalStatusInfo;
  /** 已在安全存储中保存了 API Key 的服务商 ID 列表。 */
  configuredKeyProfileIds: string[];
  /** 已在安全存储中保存了 App Key 的服务商 ID 列表（如火山引擎）。 */
  configuredAppKeyProfileIds: string[];
  /** 当前所选模式与配置是否可直接录音转写。 */
  ready: boolean;
}

export interface VoiceProgressInfo {
  requestId: string;
  stage: "manifest" | "downloading-engine" | "extracting" | "downloading-model" | "done" | "error";
  message?: string;
  percent?: number;
  downloadedBytes?: number;
  totalBytes?: number;
  modelId?: LocalWhisperModelId;
}

export function voiceApiKeySecret(profileId: string): string {
  return `voice.apiKey:${profileId}`;
}

export function voiceAppKeySecret(profileId: string): string {
  return `voice.appKey:${profileId}`;
}

export function voicePresetById(id: string): VoiceProviderPreset | undefined {
  return VOICE_PROVIDER_PRESETS.find((preset) => preset.id === id);
}

export function createDefaultVoiceProfiles(): VoiceProviderProfile[] {
  return VOICE_PROVIDER_PRESETS
    .filter((preset) => preset.id !== "custom-openai")
    .map((preset) => ({
      id: preset.id,
      presetId: preset.id,
      name: preset.nameZh,
      protocol: preset.protocol,
      baseUrl: preset.defaultBaseUrl,
      model: preset.defaultModel,
      params: {
        ...(preset.defaultRegion ? { region: preset.defaultRegion } : {}),
        ...(preset.defaultApiVersion ? { apiVersion: preset.defaultApiVersion } : {}),
        ...(preset.defaultResourceId ? { resourceId: preset.defaultResourceId } : {}),
        ...(preset.supportsSmartFormat ? { smartFormat: true, punctuate: true } : {}),
        ...(preset.supportsEnableItn ? { enableItn: true } : {}),
      },
    }));
}

export function createDefaultVoiceConfig(): VoiceConfigInfo {
  return {
    activeProfileId: "openai",
    language: "auto",
    prompt: "",
    soundEffects: true,
    local: {
      enabled: false,
      modelId: "base",
      computeBackend: "cpu",
      mirror: "auto",
    },
    profiles: createDefaultVoiceProfiles(),
  };
}

export type VoiceCommand =
  | { type: "voice.status"; requestId: string }
  | { type: "voice.config.set"; requestId: string; config: VoiceConfigInfo }
  | { type: "voice.local.install"; requestId: string; modelId?: LocalWhisperModelId; mirror?: LocalWhisperMirror; computeBackend?: LocalWhisperBackend }
  | { type: "voice.local.cancel"; requestId: string }
  | { type: "voice.local.delete-model"; requestId: string; modelId: LocalWhisperModelId }
  | { type: "voice.transcribe"; requestId: string; audioBase64: string; mimeType: string; language?: string; prompt?: string; useLocal?: boolean; profileId?: string }
  | { type: "voice.transcribe.cancel"; requestId: string; targetRequestId: string };

export type VoiceEvent =
  | { type: "voice.status"; requestId?: string; status: VoiceStatusInfo }
  | { type: "voice.progress"; progress: VoiceProgressInfo }
  | { type: "voice.transcribed"; requestId: string; text: string; durationMs: number; provider: string; model: string };

const req = { requestId: z.string().min(1), locale: z.enum(["en", "zh-CN"]).optional() };
const profileIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,64}$/);
const localModelSchema = z.enum(LOCAL_WHISPER_MODEL_IDS);
const localBackendSchema = z.enum(LOCAL_WHISPER_BACKENDS);
const localMirrorSchema = z.enum(["auto", "hf-mirror", "huggingface"]);

const profileParamsSchema = z.object({
  temperature: z.number().min(0).max(1).optional(),
  responseFormat: z.enum(["json", "text", "verbose_json"]).optional(),
  region: z.string().max(64).optional(),
  deployment: z.string().max(128).optional(),
  apiVersion: z.string().max(64).optional(),
  resourceId: z.string().max(128).optional(),
  smartFormat: z.boolean().optional(),
  punctuate: z.boolean().optional(),
  enableItn: z.boolean().optional(),
  diarize: z.boolean().optional(),
  tagAudioEvents: z.boolean().optional(),
  extraHeaders: z.record(z.string().max(128), z.string().max(1024)).optional(),
  extraParams: z.record(z.string().max(128), z.string().max(1024)).optional(),
}).optional();

export const voiceProviderProfileSchema = z.object({
  id: profileIdSchema,
  presetId: z.enum(VOICE_PROVIDER_PRESET_IDS),
  name: z.string().trim().min(1).max(120),
  protocol: z.enum(VOICE_PROVIDER_PROTOCOLS),
  baseUrl: z.string().max(2048),
  model: z.string().max(256),
  custom: z.boolean().optional(),
  params: profileParamsSchema,
});

export const voiceConfigSchema = z.object({
  activeProfileId: profileIdSchema,
  language: z.string().max(32),
  prompt: z.string().max(2000),
  soundEffects: z.boolean(),
  local: z.object({
    enabled: z.boolean(),
    modelId: localModelSchema,
    computeBackend: localBackendSchema.optional(),
    mirror: localMirrorSchema,
    threads: z.number().int().min(1).max(64).optional(),
    binaryPath: z.string().max(1024).optional(),
    modelPath: z.string().max(1024).optional(),
  }),
  profiles: z.array(voiceProviderProfileSchema).min(1).max(64),
});

export const voiceCommandSchemas: { [K in VoiceCommand["type"]]: z.ZodTypeAny } = {
  "voice.status": z.object({ type: z.literal("voice.status"), ...req }),
  "voice.config.set": z.object({ type: z.literal("voice.config.set"), ...req, config: voiceConfigSchema }),
  "voice.local.install": z.object({ type: z.literal("voice.local.install"), ...req, modelId: localModelSchema.optional(), mirror: localMirrorSchema.optional(), computeBackend: localBackendSchema.optional() }),
  "voice.local.cancel": z.object({ type: z.literal("voice.local.cancel"), ...req }),
  "voice.local.delete-model": z.object({ type: z.literal("voice.local.delete-model"), ...req, modelId: localModelSchema }),
  // 音频 Base64 上限 40 MB（约 15 分钟 16kHz 单声道 WAV）
  "voice.transcribe": z.object({
    type: z.literal("voice.transcribe"),
    ...req,
    audioBase64: z.string().min(16).max(40_000_000),
    mimeType: z.string().min(1).max(128),
    language: z.string().max(32).optional(),
    prompt: z.string().max(2000).optional(),
    useLocal: z.boolean().optional(),
    profileId: profileIdSchema.optional(),
  }),
  "voice.transcribe.cancel": z.object({ type: z.literal("voice.transcribe.cancel"), ...req, targetRequestId: z.string().min(1) }),
};
