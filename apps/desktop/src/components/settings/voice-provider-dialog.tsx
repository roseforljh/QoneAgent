import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ExternalLink, Save, Trash2, X } from "lucide-react";
import {
  VOICE_PROVIDER_PROTOCOLS,
  voiceApiKeySecret,
  voiceAppKeySecret,
  voicePresetById,
  type VoiceProfileParams,
  type VoiceProviderProfile,
  type VoiceProviderProtocol,
} from "@qone/protocol";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { openUrl } from "../../lib/desktop-bridge";
import { deleteVoiceSecret, saveVoiceSecret } from "../../lib/voice-state";
import { cn } from "../../lib/utils";
import { useLocale } from "../../localization";
import { QoneSelect } from "../ui/Select";

function serializePairs(record?: Record<string, string>): string {
  if (!record) return "";
  return Object.entries(record)
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
}

function parsePairs(raw: string): Record<string, string> | undefined {
  const result: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) result[key] = val;
  }
  return Object.keys(result).length ? result : undefined;
}

const PROTOCOL_LABELS: Record<VoiceProviderProtocol, { zh: string; en: string }> = {
  "openai-whisper": { zh: "OpenAI / Whisper 兼容 (/audio/transcriptions)", en: "OpenAI / Whisper Compatible (/audio/transcriptions)" },
  "dashscope-asr": { zh: "阿里云百炼 Qwen ASR (/chat/completions)", en: "Alibaba DashScope Qwen ASR (/chat/completions)" },
  "volcengine-flash": { zh: "火山引擎豆包极速识别 V3 (Flash JSON)", en: "Volcengine Doubao Flash V3 (JSON)" },
  deepgram: { zh: "Deepgram Binary REST (/v1/listen)", en: "Deepgram Binary REST (/v1/listen)" },
  elevenlabs: { zh: "ElevenLabs Scribe (/v1/speech-to-text)", en: "ElevenLabs Scribe (/v1/speech-to-text)" },
  "gemini-audio": { zh: "Google Gemini Audio (generateContent)", en: "Google Gemini Audio (generateContent)" },
  "azure-speech": { zh: "Azure AI Speech (短音频 REST)", en: "Azure AI Speech (Short Audio REST)" },
  "azure-openai": { zh: "Azure OpenAI Deployments", en: "Azure OpenAI Deployments" },
};

export function VoiceProviderDialog({
  open,
  profile,
  isNewCustom,
  hasApiKey,
  hasAppKey,
  onClose,
  onSave,
  onDelete,
}: {
  open: boolean;
  profile: VoiceProviderProfile | null;
  isNewCustom?: boolean;
  hasApiKey: boolean;
  hasAppKey: boolean;
  onClose: () => void;
  onSave: (profile: VoiceProviderProfile) => Promise<void>;
  onDelete?: (profile: VoiceProviderProfile) => Promise<void>;
}) {
  const { t, locale } = useLocale();
  const isZh = locale === "zh-CN";
  const [name, setName] = useState("");
  const [protocol, setProtocol] = useState<VoiceProviderProtocol>("openai-whisper");
  const [baseUrl, setBaseUrl] = useState("");
  const [model, setModel] = useState("");
  const [apiKey, setApiKey] = useState("");
  const [appKey, setAppKey] = useState("");
  const [temperature, setTemperature] = useState("");
  const [responseFormat, setResponseFormat] = useState<"json" | "text" | "verbose_json" | "">("");
  const [region, setRegion] = useState("");
  const [deployment, setDeployment] = useState("");
  const [apiVersion, setApiVersion] = useState("");
  const [resourceId, setResourceId] = useState("");
  const [smartFormat, setSmartFormat] = useState(true);
  const [punctuate, setPunctuate] = useState(true);
  const [enableItn, setEnableItn] = useState(true);
  const [diarize, setDiarize] = useState(false);
  const [tagAudioEvents, setTagAudioEvents] = useState(false);
  const [extraHeadersText, setExtraHeadersText] = useState("");
  const [extraParamsText, setExtraParamsText] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const modelInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open || !profile) return;
    setName(profile.name);
    setProtocol(profile.protocol);
    setBaseUrl(profile.baseUrl);
    setModel(profile.model);
    setApiKey("");
    setAppKey("");
    setTemperature(typeof profile.params?.temperature === "number" ? String(profile.params.temperature) : "");
    setResponseFormat(profile.params?.responseFormat ?? "");
    setRegion(profile.params?.region ?? "");
    setDeployment(profile.params?.deployment ?? "");
    setApiVersion(profile.params?.apiVersion ?? "");
    setResourceId(profile.params?.resourceId ?? "");
    setSmartFormat(profile.params?.smartFormat ?? true);
    setPunctuate(profile.params?.punctuate ?? true);
    setEnableItn(profile.params?.enableItn ?? true);
    setDiarize(profile.params?.diarize ?? false);
    setTagAudioEvents(profile.params?.tagAudioEvents ?? false);
    setExtraHeadersText(serializePairs(profile.params?.extraHeaders));
    setExtraParamsText(serializePairs(profile.params?.extraParams));
    setSaving(false);
    setError(null);
  }, [open, profile]);

  if (!open || !profile) return null;

  const preset = voicePresetById(profile.presetId);
  const presetModels = preset?.models ?? [];
  const isCustom = Boolean(profile.custom || isNewCustom);
  const needsAppKey = protocol === "volcengine-flash";
  const keyUrl = isCustom ? undefined : preset?.apiKeyUrl;
  const keyLink = keyUrl && (
    <button type="button" className="voice-key-link" onClick={() => void openUrl(keyUrl)}>
      {t("voice.getApiKey")}
      <ExternalLink size={11} aria-hidden="true" />
    </button>
  );
  const showTemperature = protocol === "openai-whisper" || protocol === "azure-openai" || protocol === "gemini-audio";
  const showResponseFormat = protocol === "openai-whisper"
    && profile.presetId !== "siliconflow"
    && profile.presetId !== "zhipu"
    && profile.presetId !== "mistral";
  const showRegion = protocol === "azure-speech";
  const showDeployment = protocol === "azure-openai";
  const showResourceId = protocol === "volcengine-flash";
  const showItn = protocol === "dashscope-asr" || protocol === "volcengine-flash";
  const showDeepgramOpts = protocol === "deepgram";
  const showElevenLabsOpts = protocol === "elevenlabs";

  const handleSave = async () => {
    if (saving) return;
    const trimmedName = name.trim();
    if (!trimmedName) {
      setError(t("voice.errorNameRequired"));
      return;
    }
    if (protocol !== "azure-speech" && !baseUrl.trim()) {
      setError(t("voice.errorBaseUrlRequired"));
      return;
    }
    if (protocol === "azure-speech" && !region.trim() && !baseUrl.trim()) {
      setError(t("voice.errorRegionRequired"));
      return;
    }
    if (protocol === "azure-openai" && !deployment.trim() && !model.trim()) {
      setError(t("voice.errorDeploymentRequired"));
      return;
    }
    let parsedTemp: number | undefined;
    if (temperature.trim()) {
      const num = Number(temperature.trim());
      if (!Number.isFinite(num) || num < 0 || num > 1) {
        setError(t("voice.errorTemperatureRange"));
        return;
      }
      parsedTemp = num;
    }

    setSaving(true);
    setError(null);
    try {
      const nextParams: VoiceProfileParams = {
        ...(parsedTemp !== undefined ? { temperature: parsedTemp } : {}),
        ...(showResponseFormat && responseFormat ? { responseFormat } : {}),
        ...(showRegion && region.trim() ? { region: region.trim() } : {}),
        ...(showDeployment && deployment.trim() ? { deployment: deployment.trim() } : {}),
        ...(showDeployment && apiVersion.trim() ? { apiVersion: apiVersion.trim() } : {}),
        ...(showResourceId && resourceId.trim() ? { resourceId: resourceId.trim() } : {}),
        ...(showDeepgramOpts ? { smartFormat, punctuate } : {}),
        ...(showItn ? { enableItn } : {}),
        ...(showElevenLabsOpts ? { diarize, tagAudioEvents } : {}),
        ...(parsePairs(extraHeadersText) ? { extraHeaders: parsePairs(extraHeadersText) } : {}),
        ...(parsePairs(extraParamsText) ? { extraParams: parsePairs(extraParamsText) } : {}),
      };
      const updated: VoiceProviderProfile = {
        ...profile,
        name: trimmedName,
        protocol,
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        ...(isCustom ? { custom: true } : {}),
        params: nextParams,
      };
      if (apiKey.trim()) {
        await saveVoiceSecret(voiceApiKeySecret(updated.id), apiKey.trim());
      }
      if (needsAppKey && appKey.trim()) {
        await saveVoiceSecret(voiceAppKeySecret(updated.id), appKey.trim());
      }
      await onSave(updated);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : t("voice.saveFailed"));
    } finally {
      setSaving(false);
    }
  };

  const handleClearKey = async (kind: "api" | "app") => {
    setSaving(true);
    try {
      await deleteVoiceSecret(kind === "api" ? voiceApiKeySecret(profile.id) : voiceAppKeySecret(profile.id));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async () => {
    if (!onDelete || saving) return;
    if (!await confirmDestructiveAction(t("voice.deleteProviderConfirm", { name: profile.name }))) return;
    setSaving(true);
    try {
      await deleteVoiceSecret(voiceApiKeySecret(profile.id)).catch(() => undefined);
      await deleteVoiceSecret(voiceAppKeySecret(profile.id)).catch(() => undefined);
      await onDelete(profile);
      onClose();
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      className="settings-subdialog-layer"
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.stopPropagation();
          if (!saving) onClose();
        }
      }}
    >
      <div className="settings-subdialog provider-dialog" role="dialog" aria-modal="true" aria-label={t("voice.configureProvider")}>
        <div className="settings-subdialog-header">
          <div>
            <span>{t("voice.eyebrow")}</span>
            <h3>{isNewCustom ? t("voice.addCustomProvider") : `${t("voice.configureProvider")} · ${profile.name}`}</h3>
          </div>
          <button type="button" className="settings-dialog-close" disabled={saving} onClick={onClose} aria-label={t("common.close")}>
            <X size={17} />
          </button>
        </div>

        <div className="settings-form-grid">
          {isCustom && (
            <label>
              {t("voice.providerName")}
              <input value={name} onChange={(e) => setName(e.target.value)} placeholder={t("voice.providerNamePlaceholder")} />
            </label>
          )}

          {isCustom && (
            <label>
              {t("voice.protocol")}
              <QoneSelect
                value={protocol}
                onChange={(value) => setProtocol(value as VoiceProviderProtocol)}
                options={VOICE_PROVIDER_PROTOCOLS.map((item) => ({ value: item, label: isZh ? PROTOCOL_LABELS[item].zh : PROTOCOL_LABELS[item].en }))}
                ariaLabel={t("voice.protocol")}
              />
            </label>
          )}

          {presetModels.length > 0 && (
            <label>
              {t("voice.presetModel")}
              <QoneSelect
                value={presetModels.some((item) => item.id === model) ? model : "__custom__"}
                onChange={(value) => {
                  if (value === "__custom__") {
                    modelInputRef.current?.focus();
                    modelInputRef.current?.select();
                    return;
                  }
                  setModel(value);
                }}
                options={[
                  ...presetModels.map((item) => ({
                    value: item.id,
                    label: (isZh ? item.noteZh : item.noteEn) ? `${item.label} (${isZh ? item.noteZh : item.noteEn})` : item.label,
                  })),
                  { value: "__custom__", label: t("voice.customModelOption") },
                ]}
                ariaLabel={t("voice.presetModel")}
              />
            </label>
          )}

          <label>
            {t("voice.modelId")}
            <input ref={modelInputRef} value={model} onChange={(e) => setModel(e.target.value)} placeholder="whisper-1 / gpt-4o-transcribe" />
          </label>

          <label>
            {showRegion ? t("voice.customEndpointOptional") : t("voice.baseUrl")}
            <input
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder={preset?.defaultBaseUrl || (showRegion ? "https://eastus.stt.speech.microsoft.com/..." : "https://api.openai.com/v1")}
            />
          </label>

          {showRegion && (
            <label>
              {t("voice.azureRegion")}
              <input value={region} onChange={(e) => setRegion(e.target.value)} placeholder="eastus / eastasia" />
            </label>
          )}

          {showDeployment && (
            <>
              <label>
                {t("voice.azureDeployment")}
                <input value={deployment} onChange={(e) => setDeployment(e.target.value)} placeholder="whisper" />
              </label>
              <label>
                {t("voice.azureApiVersion")}
                <input value={apiVersion} onChange={(e) => setApiVersion(e.target.value)} placeholder="2024-06-01" />
              </label>
            </>
          )}

          {showResourceId && (
            <label>
              {t("voice.volcResourceId")}
              <input value={resourceId} onChange={(e) => setResourceId(e.target.value)} placeholder="volc.bigasr.auc_turbo" />
            </label>
          )}

          <label>
            <span className="voice-key-label">{needsAppKey ? t("voice.volcAccessKey") : t("voice.apiKey")}{keyLink}</span>
            <div className="voice-key-row">
              <input
                type="password"
                value={apiKey}
                onChange={(e) => setApiKey(e.target.value)}
                placeholder={hasApiKey ? t("voice.keySavedPlaceholder") : (preset?.requiresApiKey === false ? t("voice.apiKeyOptional") : t("voice.apiKeyPlaceholder"))}
              />
              {hasApiKey && (
                <button type="button" className="voice-mini-btn is-danger" disabled={saving} onClick={() => void handleClearKey("api")}>
                  {t("voice.clearKey")}
                </button>
              )}
            </div>
            {needsAppKey && <span className="voice-card-desc" style={{ margin: 0 }}>{t("voice.volcActivateHint")}</span>}
          </label>

          {needsAppKey && (
            <label>
              {t("voice.volcAppKey")}
              <div className="voice-key-row">
                <input
                  type="password"
                  value={appKey}
                  onChange={(e) => setAppKey(e.target.value)}
                  placeholder={hasAppKey ? t("voice.keySavedPlaceholder") : t("voice.volcAppKeyPlaceholder")}
                />
                {hasAppKey && (
                  <button type="button" className="voice-mini-btn is-danger" disabled={saving} onClick={() => void handleClearKey("app")}>
                    {t("voice.clearKey")}
                  </button>
                )}
              </div>
            </label>
          )}

          {showTemperature && (
            <label>
              {t("voice.temperature")}
              <input type="number" min="0" max="1" step="0.1" value={temperature} onChange={(e) => setTemperature(e.target.value)} placeholder="0" />
            </label>
          )}

          {showResponseFormat && (
            <label>
              {t("voice.responseFormat")}
              <QoneSelect
                value={responseFormat || "default"}
                onChange={(value) => setResponseFormat(value === "default" ? "" : (value as "json" | "text" | "verbose_json"))}
                options={[
                  { value: "default", label: t("voice.responseFormatDefault") },
                  { value: "json", label: "json" },
                  { value: "text", label: "text" },
                  { value: "verbose_json", label: "verbose_json" },
                ]}
                ariaLabel={t("voice.responseFormat")}
              />
            </label>
          )}

          {(showDeepgramOpts || showItn || showElevenLabsOpts) && (
            <div className="voice-dialog-switches">
              {showDeepgramOpts && (
                <>
                  <div className="voice-switch-row">
                    <span>{t("voice.paramSmartFormat")}</span>
                    <button type="button" role="switch" aria-checked={smartFormat} className={cn("settings-switch", smartFormat && "is-on")} onClick={() => setSmartFormat((v) => !v)}><span /></button>
                  </div>
                  <div className="voice-switch-row">
                    <span>{t("voice.paramPunctuate")}</span>
                    <button type="button" role="switch" aria-checked={punctuate} className={cn("settings-switch", punctuate && "is-on")} onClick={() => setPunctuate((v) => !v)}><span /></button>
                  </div>
                </>
              )}
              {showItn && (
                <div className="voice-switch-row">
                  <span>{t("voice.paramEnableItn")}</span>
                  <button type="button" role="switch" aria-checked={enableItn} className={cn("settings-switch", enableItn && "is-on")} onClick={() => setEnableItn((v) => !v)}><span /></button>
                </div>
              )}
              {showElevenLabsOpts && (
                <>
                  <div className="voice-switch-row">
                    <span>{t("voice.paramDiarize")}</span>
                    <button type="button" role="switch" aria-checked={diarize} className={cn("settings-switch", diarize && "is-on")} onClick={() => setDiarize((v) => !v)}><span /></button>
                  </div>
                  <div className="voice-switch-row">
                    <span>{t("voice.paramTagAudioEvents")}</span>
                    <button type="button" role="switch" aria-checked={tagAudioEvents} className={cn("settings-switch", tagAudioEvents && "is-on")} onClick={() => setTagAudioEvents((v) => !v)}><span /></button>
                  </div>
                </>
              )}
            </div>
          )}

          <details className="voice-advanced-details">
            <summary>{t("voice.extraHeadersParams")}</summary>
            <div className="voice-advanced-body">
              <label className="voice-field">
                <span className="voice-field-label">{t("voice.extraHeaders")}</span>
                <textarea className="voice-textarea" value={extraHeadersText} onChange={(e) => setExtraHeadersText(e.target.value)} placeholder="X-Custom-Header=value" />
              </label>
              <label className="voice-field">
                <span className="voice-field-label">{t("voice.extraParams")}</span>
                <textarea className="voice-textarea" value={extraParamsText} onChange={(e) => setExtraParamsText(e.target.value)} placeholder="key=value" />
              </label>
            </div>
          </details>
        </div>

        {error && <p className="settings-inline-status is-error" role="alert">{error}</p>}

        <div className="settings-subdialog-footer">
          {isCustom && !isNewCustom && onDelete && (
            <button type="button" className="settings-secondary-action is-danger" disabled={saving} onClick={() => void handleDelete()}>
              <Trash2 size={14} />{t("common.delete")}
            </button>
          )}
          <div style={{ marginLeft: "auto", display: "flex", gap: 8 }}>
            <button type="button" className="settings-secondary-action" disabled={saving} onClick={onClose}>
              {t("common.cancel")}
            </button>
            <button type="button" className="settings-primary-action" disabled={saving} onClick={() => void handleSave()}>
              <Save size={15} />{t("common.save")}
            </button>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
