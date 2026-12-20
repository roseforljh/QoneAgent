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

/** 本地语音底层推理引擎类型：sherpa-onnx（轻量跨平台 ONNX）或 whisper.cpp（CPU/CUDA）。 */
export type LocalSttEngine = "sherpa" | "whisper";
export type LocalSherpaModelKind = "sense-voice" | "qwen3-asr" | "funasr-nano" | "parakeet-tdt";

/** 内置本地语音可选模型标识（含历史兼容旧档位，界面主列表仅展示精选模型）。 */
export const LOCAL_WHISPER_MODEL_IDS = [
  "sense-voice-small",
  "funasr-nano-2512",
  "qwen3-asr-0.6b",
  "parakeet-tdt-0.6b-v3",
  "large-v3-turbo-q5_0",
  "large-v3-turbo-q8_0",
  "large-v3",
  // 以下为历史旧档位，已撤下主推荐列表，仅用于兼容旧配置与清理磁盘已下载文件
  "tiny",
  "base",
  "small",
  "medium-q5_0",
  "large-v3-turbo",
  "large-v3-q5_0",
] as const;
export type LocalWhisperModelId = (typeof LOCAL_WHISPER_MODEL_IDS)[number];

export interface LocalWhisperModelSpec {
  id: LocalWhisperModelId;
  engine: LocalSttEngine;
  sherpaKind?: LocalSherpaModelKind;
  /** whisper.cpp 对应单个 .bin 文件名；sherpa-onnx 对应官方模型归档文件名。 */
  fileName: string;
  sizeMB: number;
  gpuRecommended?: boolean;
  minVramGB?: number;
  labelZh: string;
  labelEn: string;
  descZh: string;
  descEn: string;
  recommended?: boolean;
  /** 已撤下主列表的旧模型，仅用于兼容旧配置与在已下载存储列表中供用户删除。 */
  legacy?: boolean;
}

export const LOCAL_WHISPER_MODELS: readonly LocalWhisperModelSpec[] = [
  {
    id: "sense-voice-small",
    engine: "sherpa",
    sherpaKind: "sense-voice",
    fileName: "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2",
    sizeMB: 156,
    labelZh: "SenseVoice-Small (INT8)",
    labelEn: "SenseVoice-Small (INT8)",
    descZh: "约 158 MB · 中/英/粤/日/韩极致轻快，纯 CPU 秒跑，原生标点与数字排版，低配电脑首选",
    descEn: "~158 MB · Ultra-fast CPU model for ZH/EN/YUE/JA/KO with built-in punctuation & ITN",
    recommended: true,
  },
  {
    id: "funasr-nano-2512",
    engine: "sherpa",
    sherpaKind: "funasr-nano",
    fileName: "sherpa-onnx-funasr-nano-int8-2025-12-30.tar.bz2",
    sizeMB: 803,
    labelZh: "Fun-ASR-Nano-2512 (INT8)",
    labelEn: "Fun-ASR-Nano-2512 (INT8)",
    descZh: "约 803 MB · 通义实验室新一代中英识别，中英混说与专业术语更稳，原生标点，支持热词",
    descEn: "~803 MB · Tongyi's newer Chinese/English model, steadier on code-switching and terms, with punctuation and hotwords",
  },
  {
    id: "qwen3-asr-0.6b",
    engine: "sherpa",
    sherpaKind: "qwen3-asr",
    fileName: "sherpa-onnx-qwen3-asr-0.6B-int8-2026-03-25.tar.bz2",
    sizeMB: 838,
    labelZh: "Qwen3-ASR-0.6B (INT8)",
    labelEn: "Qwen3-ASR-0.6B (INT8)",
    descZh: "约 838 MB · 30 种主流语言 + 22 种中文方言，4G 以下综合最稳，口语理解与标点极准",
    descEn: "~838 MB · 30 languages + 22 Chinese dialects, strong natural punctuation under 2 GB RAM",
  },
  {
    id: "parakeet-tdt-0.6b-v3",
    engine: "sherpa",
    sherpaKind: "parakeet-tdt",
    fileName: "sherpa-onnx-nemo-parakeet-tdt-0.6b-v3-int8.tar.bz2",
    sizeMB: 466,
    labelZh: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
    labelEn: "NVIDIA Parakeet TDT 0.6B v3 (INT8)",
    descZh: "约 466 MB · 25 种欧洲语言/英语速度与准确率天花板，原生标点（不含中文）",
    descEn: "~466 MB · Top accuracy & speed across 25 European languages with punctuation (non-Chinese)",
  },
  {
    id: "large-v3-turbo-q5_0",
    engine: "whisper",
    fileName: "ggml-large-v3-turbo-q5_0.bin",
    sizeMB: 547,
    minVramGB: 2,
    labelZh: "Whisper Large V3 Turbo (Q5)",
    labelEn: "Whisper Large V3 Turbo (Q5)",
    descZh: "约 547 MB · 99+ 语种全能均衡，2 GB 显存或主流 CPU 流畅运行",
    descEn: "~547 MB · 99+ languages balanced choice for 2 GB+ GPU or modern CPU",
  },
  {
    id: "large-v3-turbo-q8_0",
    engine: "whisper",
    fileName: "ggml-large-v3-turbo-q8_0.bin",
    sizeMB: 834,
    gpuRecommended: true,
    minVramGB: 2,
    labelZh: "Whisper Large V3 Turbo (Q8)",
    labelEn: "Whisper Large V3 Turbo (Q8)",
    descZh: "约 834 MB · 99+ 语种高精度高速版，推荐 2 GB+ 独显开启 CUDA 加速",
    descEn: "~834 MB · High-precision fast Turbo for 2 GB+ NVIDIA GPU",
  },
  {
    id: "large-v3",
    engine: "whisper",
    fileName: "ggml-large-v3.bin",
    sizeMB: 2952,
    gpuRecommended: true,
    minVramGB: 6,
    labelZh: "Whisper Large V3（满血旗舰）",
    labelEn: "Whisper Large V3 (Full Flagship)",
    descZh: "约 2.95 GB · 99+ 语种最高准确率满血版，适合 6 GB+ 独立显卡",
    descEn: "~2.95 GB · Highest accuracy full model for 6 GB+ GPUs",
  },
  {
    id: "tiny",
    engine: "whisper",
    fileName: "ggml-tiny.bin",
    sizeMB: 74,
    labelZh: "Whisper Tiny（旧版）",
    labelEn: "Whisper Tiny (Legacy)",
    descZh: "约 74 MB · 旧版超轻模型（已由 SenseVoice-Small 替代）",
    descEn: "~74 MB · Legacy tiny model (superseded by SenseVoice-Small)",
    legacy: true,
  },
  {
    id: "base",
    engine: "whisper",
    fileName: "ggml-base.bin",
    sizeMB: 141,
    labelZh: "Whisper Base（旧版）",
    labelEn: "Whisper Base (Legacy)",
    descZh: "约 141 MB · 旧版入门模型（已由 SenseVoice-Small 替代）",
    descEn: "~141 MB · Legacy base model (superseded by SenseVoice-Small)",
    legacy: true,
  },
  {
    id: "small",
    engine: "whisper",
    fileName: "ggml-small.bin",
    sizeMB: 465,
    labelZh: "Whisper Small（旧版）",
    labelEn: "Whisper Small (Legacy)",
    descZh: "约 465 MB · 旧版小模型（已由 SenseVoice-Small / Large V3 Turbo Q5 替代）",
    descEn: "~465 MB · Legacy small model",
    legacy: true,
  },
  {
    id: "medium-q5_0",
    engine: "whisper",
    fileName: "ggml-medium-q5_0.bin",
    sizeMB: 514,
    labelZh: "Whisper Medium Q5（旧版）",
    labelEn: "Whisper Medium Q5 (Legacy)",
    descZh: "约 514 MB · 旧版中型量化模型",
    descEn: "~514 MB · Legacy medium quantized model",
    legacy: true,
  },
  {
    id: "large-v3-turbo",
    engine: "whisper",
    fileName: "ggml-large-v3-turbo.bin",
    sizeMB: 1549,
    gpuRecommended: true,
    minVramGB: 4,
    labelZh: "Whisper Large V3 Turbo FP16（旧版）",
    labelEn: "Whisper Large V3 Turbo FP16 (Legacy)",
    descZh: "约 1.5 GB · 旧版 FP16 模型",
    descEn: "~1.5 GB · Legacy FP16 Turbo model",
    legacy: true,
  },
  {
    id: "large-v3-q5_0",
    engine: "whisper",
    fileName: "ggml-large-v3-q5_0.bin",
    sizeMB: 1031,
    gpuRecommended: true,
    minVramGB: 4,
    labelZh: "Whisper Large V3 Q5（旧版）",
    labelEn: "Whisper Large V3 Q5 (Legacy)",
    descZh: "约 1.0 GB · 旧版 Large V3 量化模型",
    descEn: "~1.0 GB · Legacy Large V3 Q5 model",
    legacy: true,
  },
];

export function localModelSpecById(id: string): LocalWhisperModelSpec {
  return LOCAL_WHISPER_MODELS.find((item) => item.id === id) ?? LOCAL_WHISPER_MODELS[0]!;
}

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
  /** Optional second credential (Volcengine old-console App ID); the API key alone suffices. */
  supportsAppKey?: boolean;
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
  /** Official console page where the user creates the credentials this preset asks for. */
  apiKeyUrl?: string;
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
    defaultModel: "gpt-transcribe",
    models: [
      { id: "gpt-transcribe", label: "gpt-transcribe", noteZh: "最新推荐 · 多语种混说与热词", noteEn: "Latest · multilingual with keywords" },
      { id: "gpt-4o-transcribe", label: "gpt-4o-transcribe", noteZh: "2027-02-26 停用", noteEn: "Shuts down 2027-02-26" },
    ],
    requiresApiKey: true,
    supportsTemperature: true,
    supportsPrompt: true,
    supportsResponseFormat: true,
    brandHost: "https://api.openai.com",
    apiKeyUrl: "https://platform.openai.com/api-keys",
    summaryZh: "GPT Transcribe 语音转写",
    summaryEn: "GPT Transcribe",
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
    apiKeyUrl: "https://console.groq.com/keys",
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
    apiKeyUrl: "https://cloud.siliconflow.cn/account/ak",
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
    ],
    requiresApiKey: true,
    supportsPrompt: true,
    brandHost: "https://open.bigmodel.cn",
    apiKeyUrl: "https://bigmodel.cn/usercenter/proj-mgmt/apikeys",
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
    ],
    requiresApiKey: true,
    supportsEnableItn: true,
    brandHost: "https://dashscope.aliyuncs.com",
    apiKeyUrl: "https://bailian.console.aliyun.com/?tab=model#/api-key",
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
    supportsAppKey: true,
    supportsResourceId: true,
    supportsEnableItn: true,
    defaultResourceId: "volc.bigasr.auc_turbo",
    brandHost: "https://www.volcengine.com",
    apiKeyUrl: "https://console.volcengine.com/speech/new/setting/apikeys?projectName=default",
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
    apiKeyUrl: "https://console.deepgram.com/",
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
      { id: "scribe_v3", label: "scribe_v3", noteZh: "最新旗舰，支持混语识别", noteEn: "Latest flagship, mixed-language audio" },
      { id: "scribe_v2", label: "scribe_v2", noteZh: "上一代 Scribe v2", noteEn: "Previous Scribe v2" },
    ],
    requiresApiKey: true,
    supportsDiarize: true,
    supportsTagAudioEvents: true,
    brandHost: "https://api.elevenlabs.io",
    apiKeyUrl: "https://elevenlabs.io/app/developers/api-keys",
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
      { id: "gemini-transcribe-1", label: "gemini-transcribe-1", noteZh: "最新专用转写 · 中英混说与热词", noteEn: "Dedicated transcription · code-switching & vocabulary" },
      { id: "gemini-3.8-flash", label: "gemini-3.8-flash", noteZh: "通用多模态，音频理解", noteEn: "General multimodal audio understanding" },
      { id: "gemini-3.5-flash-lite", label: "gemini-3.5-flash-lite", noteZh: "更低延迟与成本", noteEn: "Lower latency and cost" },
    ],
    requiresApiKey: true,
    supportsTemperature: true,
    supportsPrompt: true,
    brandHost: "https://generativelanguage.googleapis.com",
    apiKeyUrl: "https://aistudio.google.com/apikey",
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
      { id: "conversation", label: "conversation", noteZh: "对话识别", noteEn: "Conversation mode" },
    ],
    requiresApiKey: true,
    supportsRegion: true,
    defaultRegion: "eastus",
    brandHost: "https://azure.microsoft.com",
    apiKeyUrl: "https://portal.azure.com/#create/Microsoft.CognitiveServicesSpeechServices",
    summaryZh: "微软语音短音频识别 REST",
    summaryEn: "Microsoft Speech REST API",
  },
  {
    id: "azure-openai",
    nameZh: "Azure OpenAI",
    nameEn: "Azure OpenAI",
    protocol: "azure-openai",
    defaultBaseUrl: "",
    defaultModel: "gpt-transcribe",
    models: [
      { id: "gpt-transcribe", label: "gpt-transcribe", noteZh: "最新推荐", noteEn: "Latest" },
      { id: "gpt-4o-mini-transcribe", label: "gpt-4o-mini-transcribe", noteZh: "过渡版本", noteEn: "Transitional" },
      { id: "whisper", label: "whisper", noteZh: "2027-02-26 退役", noteEn: "Retires 2027-02-26" },
    ],
    requiresApiKey: true,
    supportsDeployment: true,
    supportsTemperature: true,
    supportsPrompt: true,
    defaultApiVersion: "2024-06-01",
    brandHost: "https://azure.microsoft.com",
    apiKeyUrl: "https://ai.azure.com/",
    summaryZh: "Azure 托管 GPT Transcribe",
    summaryEn: "Azure hosted GPT Transcribe",
  },
  {
    id: "mistral",
    nameZh: "Mistral (Voxtral)",
    nameEn: "Mistral (Voxtral)",
    protocol: "openai-whisper",
    defaultBaseUrl: "https://api.mistral.ai/v1",
    defaultModel: "voxtral-mini-transcribe-3-0",
    models: [
      { id: "voxtral-mini-transcribe-3-0", label: "voxtral-mini-transcribe-3-0", noteZh: "Voxtral 3 轻量高速", noteEn: "Voxtral 3 fast" },
      { id: "voxtral-small-transcribe-3", label: "voxtral-small-transcribe-3", noteZh: "Voxtral 3 更高精度，中英混说优先", noteEn: "Voxtral 3 higher accuracy" },
    ],
    requiresApiKey: true,
    supportsTemperature: true,
    supportsPrompt: true,
    brandHost: "https://api.mistral.ai",
    apiKeyUrl: "https://console.mistral.ai/api-keys",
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
  /** Correct homophones and punctuation with the pinned background model after recognition. */
  refine: boolean;
  soundEffects: boolean;
  local: VoiceLocalConfig;
  profiles: VoiceProviderProfile[];
}

export interface VoiceLocalInstalledModelItem {
  id: LocalWhisperModelId;
  engine: LocalSttEngine;
  labelZh: string;
  labelEn: string;
  sizeBytes: number;
  legacy?: boolean;
}

export interface VoiceLocalInstalledEngineItem {
  /** 引擎唯一标识：如 "sherpa:cpu"、"whisper:cpu"、"whisper:cuda-12"。 */
  id: string;
  engine: LocalSttEngine;
  backend?: LocalWhisperBackend;
  labelZh: string;
  labelEn: string;
  sizeBytes: number;
}

export interface VoiceLocalStatusInfo {
  supported: boolean;
  activeEngine?: LocalSttEngine;
  activeBackend: LocalWhisperBackend;
  installedBackends: LocalWhisperBackend[];
  supportedBackends: LocalWhisperBackend[];
  gpu?: LocalWhisperGpuInfo;
  binaryInstalled: boolean;
  binaryPath?: string;
  activeModelInstalled: boolean;
  activeModelPath?: string;
  installedModels: LocalWhisperModelId[];
  installedModelItems?: VoiceLocalInstalledModelItem[];
  installedEngineItems?: VoiceLocalInstalledEngineItem[];
  totalStorageBytes?: number;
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
    refine: false,
    soundEffects: true,
    local: {
      enabled: false,
      modelId: "sense-voice-small",
      computeBackend: "cpu",
      mirror: "auto",
    },
    profiles: createDefaultVoiceProfiles(),
  };
}

/** 本地长录音按实时速度追加解码时间；桌面和 CLI 使用同一预算（16kHz PCM16，每毫秒 32 字节）。 */
export function voiceTranscriptionTimeoutMs(localWavBytes: number): number {
  return 120_000 + Math.ceil(localWavBytes / 32);
}

export type VoiceCommand =
  | { type: "voice.status"; requestId: string }
  | { type: "voice.prewarm"; requestId: string; release?: boolean }
  | { type: "voice.config.set"; requestId: string; config: VoiceConfigInfo }
  | { type: "voice.local.install"; requestId: string; modelId?: LocalWhisperModelId; mirror?: LocalWhisperMirror; computeBackend?: LocalWhisperBackend }
  | { type: "voice.local.cancel"; requestId: string }
  | { type: "voice.local.delete-model"; requestId: string; modelId: LocalWhisperModelId }
  | { type: "voice.local.delete-engine"; requestId: string; engineId: string }
  | { type: "voice.transcribe"; requestId: string; audioBase64: string; mimeType: string; language?: string; prompt?: string; useLocal?: boolean; profileId?: string; /** Conversation being dictated into, used as proofreading context. */ sessionId?: string }
  | { type: "voice.transcribe.cancel"; requestId: string; targetRequestId: string; reason?: "user" | "unmount" | "timeout" };

export type VoiceEvent =
  | { type: "voice.status"; requestId?: string; status: VoiceStatusInfo }
  | { type: "voice.progress"; progress: VoiceProgressInfo }
  | { type: "voice.transcribed"; requestId: string; text: string; durationMs: number; provider: string; model: string }
  /** Recognition finished and the background model is now proofreading the transcript. */
  | { type: "voice.transcribe.stage"; requestId: string; stage: "refining" };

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
  refine: z.boolean(),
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
  "voice.prewarm": z.object({ type: z.literal("voice.prewarm"), ...req, release: z.boolean().optional() }),
  "voice.config.set": z.object({ type: z.literal("voice.config.set"), ...req, config: voiceConfigSchema }),
  "voice.local.install": z.object({ type: z.literal("voice.local.install"), ...req, modelId: localModelSchema.optional(), mirror: localMirrorSchema.optional(), computeBackend: localBackendSchema.optional() }),
  "voice.local.cancel": z.object({ type: z.literal("voice.local.cancel"), ...req }),
  "voice.local.delete-model": z.object({ type: z.literal("voice.local.delete-model"), ...req, modelId: localModelSchema }),
  "voice.local.delete-engine": z.object({ type: z.literal("voice.local.delete-engine"), ...req, engineId: z.string().regex(/^(?:sherpa|whisper):[a-z0-9-]+$/) }),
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
    sessionId: z.string().min(1).max(200).optional(),
  }),
  "voice.transcribe.cancel": z.object({ type: z.literal("voice.transcribe.cancel"), ...req, targetRequestId: z.string().min(1), reason: z.enum(["user", "unmount", "timeout"]).optional() }),
};
