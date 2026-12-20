import { useMemo } from "react";
import { LOCAL_LLM_PROVIDER_ID, supportsMemorySummary, type RunThinkingLevel } from "@qone/protocol";
import { useStore } from "../../../store";
import { useLocale } from "../../../localization";
import { ModelPicker } from "../../assistant-ui/model-picker";
import { loadProviderProfiles } from "../provider-profile-store";

export function MemoryModelSetting({ modelId, thinking, disabled, onChange }: {
  modelId?: string;
  thinking?: RunThinkingLevel;
  disabled: boolean;
  onChange: (id: string | null, thinking?: RunThinkingLevel) => void;
}) {
  const { t } = useLocale();
  const configs = useStore(state => state.modelConfigs);
  const loaded = useStore(state => state.modelConfigsLoaded);
  const eligibleConfigs = useMemo(() => configs.filter(supportsMemorySummary), [configs]);
  const selectedConfig = useMemo(
    () => modelId ? eligibleConfigs.find(config => config.id === modelId) : undefined,
    [eligibleConfigs, modelId],
  );
  const providerName = useMemo(() => {
    if (!selectedConfig) return undefined;
    return loadProviderProfiles().find(({ id }) => id === selectedConfig.provider)?.name
      ?? (selectedConfig.provider === LOCAL_LLM_PROVIDER_ID ? t("localLlm.providerName") : selectedConfig.provider);
  }, [selectedConfig, t]);
  const unavailable = loaded && Boolean(modelId) && !selectedConfig;
  const label = t("memory.model");

  return <div className="memory-model-setting">
    <div className="memory-model-copy" title={t("memory.modelDescription")}>
      <strong>{label}</strong>
      {providerName && <span className="memory-model-provider">{providerName}</span>}
    </div>
    <ModelPicker control={{
      modelId,
      defaultLabel: t("memory.modelAuto"),
      independent: true,
      filterModel: supportsMemorySummary,
      unavailableLabel: t("memory.modelChoose"),
      disabled,
      side: "bottom",
      align: "end",
      thinkingByModel: modelId ? { [modelId]: thinking ?? "none" } : {},
      setModel: (id) => {
        if (!id) {
          if (modelId !== undefined) onChange(null);
          return;
        }
        if (id !== modelId) onChange(id);
      },
      setThinking: (id, level) => {
        if (id === modelId && level === thinking) return;
        onChange(id, level);
      },
    }} />
    <p className="memory-hint memory-model-hint">
      {unavailable ? <>
        {t("memory.modelUnavailable", { model: modelId ?? "" })}
        {!eligibleConfigs.length && <> <button type="button" className="memory-button" disabled={disabled} onClick={() => onChange(null)}>{t("memory.modelAuto")}</button></>}
      </> : loaded && !eligibleConfigs.length ? t("memory.modelEmpty") : t("memory.modelDescription")}
    </p>
  </div>;
}
