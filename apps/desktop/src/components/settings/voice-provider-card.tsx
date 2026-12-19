import { useEffect, useState } from "react";
import { Activity, Check, ExternalLink, LoaderCircle, Settings2, X } from "lucide-react";
import { voicePresetById, type VoiceProviderProfile } from "@qone/protocol";
import voiceCheckUrl from "../../assets/voice-check.wav";
import { openUrl } from "../../lib/desktop-bridge";
import { cn } from "../../lib/utils";
import { uint8ArrayToBase64 } from "../../lib/voice-audio";
import { transcribeVoiceAudio } from "../../lib/voice-state";
import { useLocale } from "../../localization";
import { QoneSelect } from "../ui/Select";
import { ProviderLogo } from "./ProviderLogo";

type ProviderCheck = { phase: "testing" } | { phase: "ok"; text: string; ms: number } | { phase: "error"; message: string };

/** Sends a bundled two-second spoken sample through the real provider path (key, endpoint, model). */
async function checkProvider(profileId: string) {
  const bytes = new Uint8Array(await (await fetch(voiceCheckUrl)).arrayBuffer());
  return transcribeVoiceAudio({ audioBase64: uint8ArrayToBase64(bytes), mimeType: "audio/wav", useLocal: false, profileId, prompt: "" }).promise;
}

export function VoiceProviderCard({ profile, selected, credentialsReady, onUse, onModelChange, onConfigure }: {
  profile: VoiceProviderProfile;
  selected: boolean;
  credentialsReady: boolean;
  onUse: () => void;
  onModelChange: (model: string) => void;
  onConfigure: () => void;
}) {
  const { t, locale } = useLocale();
  const isZh = locale === "zh-CN";
  const preset = voicePresetById(profile.presetId);
  const displayName = profile.custom ? profile.name : (preset ? (isZh ? preset.nameZh : preset.nameEn) : profile.name);
  const summary = preset ? (isZh ? preset.summaryZh : preset.summaryEn) : profile.baseUrl;
  const [editingModel, setEditingModel] = useState(false);
  const [modelDraft, setModelDraft] = useState("");
  const [check, setCheck] = useState<ProviderCheck>();
  // A new key, endpoint or model invalidates the previous result.
  useEffect(() => setCheck(undefined), [profile, credentialsReady]);

  const commitModel = () => {
    const trimmed = modelDraft.trim();
    setEditingModel(false);
    if (trimmed && trimmed !== profile.model) onModelChange(trimmed);
  };
  const runCheck = async () => {
    setCheck({ phase: "testing" });
    try {
      const result = await checkProvider(profile.id);
      setCheck({ phase: "ok", text: result.text.trim(), ms: result.durationMs });
    } catch (error) {
      setCheck({ phase: "error", message: error instanceof Error ? error.message : t("voice.transcribeFailed") });
    }
  };

  return (
    <div className={cn("voice-provider-card", selected && "is-active", !credentialsReady && "is-unconfigured")}>
      <div className="voice-provider-top">
        <ProviderLogo name={displayName} baseUrl={preset?.brandHost || profile.baseUrl} />
        <div className="voice-provider-meta">
          <div className="voice-provider-name-row">
            <span className="voice-provider-name">{displayName}</span>
            {selected ? (
              <span className="voice-badge is-active">{t("voice.currentActive")}</span>
            ) : credentialsReady ? (
              <span className="voice-badge is-ready">{t("voice.configuredBadge")}</span>
            ) : (
              <span className="voice-badge">{t("voice.unconfiguredBadge")}</span>
            )}
          </div>
          <div className="voice-provider-sub">{summary}</div>
          {editingModel ? (
            <div className="voice-provider-model-custom">
              <input
                className="voice-input voice-provider-model-input"
                value={modelDraft}
                autoFocus
                onFocus={(e) => e.currentTarget.select()}
                onChange={(e) => setModelDraft(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); commitModel(); }
                  else if (e.key === "Escape") { e.preventDefault(); setEditingModel(false); }
                }}
                onBlur={commitModel}
                placeholder={preset?.defaultModel || "whisper-1"}
                aria-label={`${displayName} ${t("voice.modelId")}`}
              />
            </div>
          ) : (
            <div className="voice-provider-model-select">
              <QoneSelect
                value={profile.model}
                onChange={(value) => {
                  if (value !== "__custom_model__") { onModelChange(value); return; }
                  setModelDraft(profile.model);
                  setEditingModel(true);
                }}
                options={[
                  ...(preset?.models ?? []).map((item) => ({ value: item.id, label: item.label, description: isZh ? item.noteZh : item.noteEn })),
                  ...(!(preset?.models ?? []).some((item) => item.id === profile.model) && profile.model
                    ? [{ value: profile.model, label: `${profile.model} · ${t("voice.customBadge")}` }]
                    : []),
                  { value: "__custom_model__", label: t("voice.customModelOption"), description: t("voice.customModelHint") },
                ]}
                ariaLabel={`${displayName} ${t("voice.modelId")}`}
              />
            </div>
          )}
        </div>
      </div>
      {check && check.phase !== "testing" && (
        <div className={cn("voice-provider-check", check.phase === "ok" ? "is-ok" : "is-error")} role="status"
          title={check.phase === "error" ? check.message : undefined}>
          {check.phase === "ok" ? <Check size={12} aria-hidden="true" /> : <X size={12} aria-hidden="true" />}
          <span>
            {check.phase === "ok"
              ? t(check.text ? "voice.checkOk" : "voice.checkOkEmpty", { seconds: (check.ms / 1000).toFixed(1), text: check.text })
              : t("voice.checkFailed", { message: check.message })}
          </span>
        </div>
      )}
      <div className="voice-provider-footer">
        <button type="button" className={cn("voice-mini-btn", selected && "is-primary")} disabled={selected} onClick={onUse}>
          {selected ? <><Check size={12} />{t("voice.inUse")}</> : t("voice.useProvider")}
        </button>
        <div className="voice-provider-btns">
          {credentialsReady ? (
            <button type="button" className="voice-mini-btn" disabled={check?.phase === "testing"} onClick={() => void runCheck()}>
              {check?.phase === "testing" ? <LoaderCircle size={12} className="settings-spin" /> : <Activity size={12} />}
              {t(check?.phase === "testing" ? "voice.checking" : "voice.checkBtn")}
            </button>
          ) : preset?.apiKeyUrl && (
            <button type="button" className="voice-key-link" onClick={() => void openUrl(preset.apiKeyUrl!)}>
              {t("voice.getApiKey")}
              <ExternalLink size={11} aria-hidden="true" />
            </button>
          )}
          <button type="button" className="voice-mini-btn" onClick={onConfigure}>
            <Settings2 size={12} />
            {t("voice.configureBtn")}
          </button>
        </div>
      </div>
    </div>
  );
}
