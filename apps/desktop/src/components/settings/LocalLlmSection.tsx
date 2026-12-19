import { useCallback, useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import { LOCAL_LLM_PROVIDER_ID, localLlmCatalog, type LocalLlmSpec, type LocalLlmStatus } from "@qone/protocol";
import { Check, Download, LoaderCircle, X } from "lucide-react";
import laptopIcon from "../../assets/codex-icons/laptop-light-20.svg";
import refreshIcon from "../../assets/codex-icons/arrows-clockwise-rotate-lg-light-16.svg";
import trashIcon from "../../assets/codex-icons/trash-light-16.svg";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { localizeError } from "../../lib/error-localization";
import {
  formatLocalLlmBytes,
  formatLocalLlmContext,
  getCachedLocalLlmStatus,
  requestLocalLlmAction,
  requestLocalLlmInstall,
  requestLocalLlmStatus,
  subscribeLocalLlmStatus,
} from "../../lib/local-llm";
import {
  ACTIVE_PROVIDER_STORAGE_KEY,
  MODEL_CONFIG_CHANGE_EVENT,
  rememberProviderModel,
} from "../../lib/model-picker-data";
import { cn } from "../../lib/utils";
import { useLocale } from "../../localization";
import { useStore } from "../../store";
import { ModelLogo } from "../assistant-ui/model-logo";
import { CodexIcon } from "../ui/CodexIcon";
import "./local-llm.css";

interface LocalLlmSectionProps {
  selected?: boolean;
  onSelect?: () => void;
}

interface CatalogGroup {
  ramGB: number;
  fits: boolean;
  isTopFit: boolean;
  models: readonly LocalLlmSpec[];
}

function groupCatalogByHardware(ramGB: number): CatalogGroup[] {
  const byTier = new Map<number, LocalLlmSpec[]>();
  for (const model of localLlmCatalog) {
    const list = byTier.get(model.ramGB) ?? [];
    list.push(model);
    byTier.set(model.ramGB, list);
  }
  const tiers = [...byTier.keys()].sort((a, b) => a - b);
  const fitting = tiers.filter((tier) => tier <= ramGB).sort((a, b) => b - a);
  const higher = tiers.filter((tier) => tier > ramGB);
  const ordered = ramGB > 0 ? [...fitting, ...higher] : tiers;
  return ordered.map((tier) => ({
    ramGB: tier,
    fits: ramGB > 0 && tier <= ramGB,
    isTopFit: ramGB > 0 && fitting[0] === tier,
    models: byTier.get(tier) ?? [],
  }));
}

function progressPercent(received: number, total: number): number | undefined {
  if (!Number.isFinite(total) || total <= 0) return undefined;
  return Math.min(100, Math.max(0, Math.round((received / total) * 100)));
}

export function LocalLlmSection({ selected = false, onSelect }: LocalLlmSectionProps) {
  const { t, locale } = useLocale();
  const send = useStore((state) => state.send);
  const selectedModelId = useStore((state) => state.selectedModelId);
  const setSelectedModel = useStore((state) => state.setSelectedModel);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<LocalLlmStatus | null>(() => getCachedLocalLlmStatus());
  const [busyAction, setBusyAction] = useState<"status" | "cancel" | "unload" | "delete" | "install" | null>(null);
  const [busyModelId, setBusyModelId] = useState("");
  const [error, setError] = useState("");

  const refreshStatus = useCallback(async (silent = false) => {
    if (!silent) {
      setBusyAction("status");
      setError("");
    }
    try {
      const next = await requestLocalLlmStatus(send);
      setStatus(next);
    } catch (cause) {
      if (!silent) setError(localizeError(cause));
    } finally {
      if (!silent) setBusyAction((current) => (current === "status" ? null : current));
    }
  }, [send]);

  useEffect(() => {
    const unsubscribe = subscribeLocalLlmStatus((next) => {
      setStatus(next);
      // 收到新的进度或错误状态时清除瞬时请求锁定，避免按钮卡死。
      if (next.progress || next.error) {
        setBusyAction((current) => (current === "install" ? null : current));
      }
    });
    void refreshStatus(true);
    return unsubscribe;
  }, [refreshStatus]);

  useEffect(() => {
    if (open) void refreshStatus(true);
  }, [open, refreshStatus]);

  const installedSet = useMemo(() => new Set(status?.installed ?? []), [status?.installed]);
  const groups = useMemo(() => groupCatalogByHardware(status?.ramGB ?? 0), [status?.ramGB]);
  const activeProgress = status?.progress;
  const supported = status?.supported ?? true;
  const readyToSelect = Boolean(status?.supported && status.installed.length > 0);
  const runningModel = status?.running ? localLlmCatalog.find((item) => item.id === status.running) : undefined;
  const downloadingModel = activeProgress ? localLlmCatalog.find((item) => item.id === activeProgress.modelId) : undefined;

  const summaryText = (() => {
    if (!status) return t("localLlm.checking");
    if (!status.supported) return t("localLlm.unsupportedShort");
    if (activeProgress) {
      const pct = progressPercent(activeProgress.received, activeProgress.total);
      const stage = t(`localLlm.stage.${activeProgress.stage}`);
      const name = downloadingModel?.name ?? activeProgress.modelId;
      return pct === undefined ? `${name} · ${stage}` : `${name} · ${stage} ${pct}%`;
    }
    if (status.loading) return `${localLlmCatalog.find(m => m.id === status.loading)?.name ?? status.loading} · ${t("localLlm.loading")}`;
    if (status.running) return `${runningModel?.name ?? status.running} · ${t("localLlm.running")}`;
    if (status.installed.length > 0) return t("localLlm.installedSummary", { count: status.installed.length });
    return t("localLlm.cardHint");
  })();

  const handleInstall = async (modelId: string) => {
    if (busyAction || activeProgress || !supported) return;
    setBusyAction("install");
    setBusyModelId(modelId);
    setError("");
    try {
      await requestLocalLlmInstall(send, modelId);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setBusyAction(null);
      setBusyModelId("");
    }
  };

  const handleCancel = async () => {
    if (busyAction === "cancel") return;
    setBusyAction("cancel");
    setError("");
    try {
      const next = await requestLocalLlmAction(send, "cancel");
      setStatus(next);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleUnload = async () => {
    if (busyAction) return;
    setBusyAction("unload");
    setError("");
    try {
      const next = await requestLocalLlmAction(send, "unload");
      setStatus(next);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setBusyAction(null);
    }
  };

  const handleDelete = async (model: LocalLlmSpec) => {
    if (busyAction) return;
    if (!await confirmDestructiveAction(t("localLlm.confirmDelete", { name: model.name }))) return;
    setBusyAction("delete");
    setBusyModelId(model.id);
    setError("");
    try {
      const next = await requestLocalLlmAction(send, "delete", model.id);
      setStatus(next);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setBusyAction(null);
      setBusyModelId("");
    }
  };

  const handleUse = (modelId: string) => {
    const fullId = `${LOCAL_LLM_PROVIDER_ID}/${modelId}`;
    window.localStorage.setItem(ACTIVE_PROVIDER_STORAGE_KEY, LOCAL_LLM_PROVIDER_ID);
    rememberProviderModel(LOCAL_LLM_PROVIDER_ID, fullId);
    setSelectedModel(fullId);
    window.dispatchEvent(new Event(MODEL_CONFIG_CHANGE_EVENT));
  };

  const displayError = error || status?.error || "";

  return (
    <>
      <div
        className={cn("settings-provider-card", selected && readyToSelect && "is-selected")}
        role="button"
        tabIndex={0}
        onClick={() => setOpen(true)}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") {
            event.preventDefault();
            setOpen(true);
          }
        }}
      >
        <div className="settings-provider-edit">
          <span className="settings-provider-logo local-llm-logo" aria-hidden="true">
            <CodexIcon src={laptopIcon} className="size-5" />
          </span>
          <span className="settings-provider-copy">
            <strong>{t("localLlm.providerName")}</strong>
            <small>{summaryText}</small>
          </span>
        </div>
        <button
          type="button"
          className="settings-provider-select"
          onClick={(event) => {
            event.stopPropagation();
            if (readyToSelect) onSelect?.();
            else setOpen(true);
          }}
          aria-label={`${t("model.selectProvider")}: ${t("localLlm.providerName")}`}
          aria-pressed={selected && readyToSelect}
        >
          <span className="settings-provider-radio" aria-hidden="true" />
        </button>
      </div>

      {open && createPortal(
        <div
          className="settings-subdialog-layer"
          onKeyDown={(event) => {
            if (event.key === "Escape") {
              event.stopPropagation();
              setOpen(false);
            }
          }}
        >
          <div className="settings-subdialog local-llm-dialog" role="dialog" aria-modal="true" aria-label={t("localLlm.title")}>
            <div className="settings-subdialog-header">
              <span className="settings-provider-logo local-llm-logo" aria-hidden="true">
                <CodexIcon src={laptopIcon} className="size-[18px]" />
              </span>
              <h3>{t("localLlm.title")}</h3>
              <button
                type="button"
                className="settings-secondary-action"
                disabled={Boolean(busyAction)}
                onClick={() => void refreshStatus(false)}
                aria-label={t("localLlm.refresh")}
              >
                <CodexIcon src={refreshIcon} className={cn("size-3.5", busyAction === "status" && "settings-spin")} />
                {t("localLlm.refresh")}
              </button>
              <button type="button" className="settings-dialog-close" onClick={() => setOpen(false)} aria-label={t("common.close")}>
                <X size={17} />
              </button>
            </div>

            <div className="local-llm-dialog-body">
              {status && !status.supported ? (
                <div className="local-llm-banner is-unsupported" role="status">
                  <strong>{t("localLlm.unsupportedTitle")}</strong>
                  <span>{t("localLlm.unsupportedHint")}</span>
                </div>
              ) : (
                <div className="local-llm-banner">
                  <strong>
                    {status && status.ramGB > 0
                      ? t("localLlm.hardwareDetected", { ram: Math.round(status.ramGB) })
                      : t("localLlm.hardwareTitle")}
                  </strong>
                  <span>{t("localLlm.engineHint")}</span>
                </div>
              )}

              {groups.map((group) => (
                <section key={group.ramGB} className="local-llm-group" aria-label={t("localLlm.groupTitle", { ram: group.ramGB })}>
                  <div className="local-llm-group-head">
                    <strong>{t("localLlm.groupTitle", { ram: group.ramGB })}</strong>
                    {status && status.ramGB > 0 && (
                      <span className={cn("local-llm-pill", group.isTopFit && "is-ok")}>
                        {group.isTopFit
                          ? t("localLlm.groupRecommended")
                          : group.fits
                            ? t("localLlm.groupFits")
                            : t("localLlm.groupHigherRam", { ram: group.ramGB })}
                      </span>
                    )}
                  </div>

                  <div className="local-llm-group-list">
                    {group.models.map((model, index) => {
                      const recommended = index === 0;
                      const installed = installedSet.has(model.id);
                      const loading = status?.loading === model.id;
                      const running = status?.running === model.id;
                      const fullId = `${LOCAL_LLM_PROVIDER_ID}/${model.id}`;
                      const isCurrent = installed && selectedModelId === fullId;
                      const progress = activeProgress?.modelId === model.id ? activeProgress : undefined;
                      const pct = progress ? progressPercent(progress.received, progress.total) : undefined;
                      const description = locale === "zh-CN" ? model.descriptionZh : model.descriptionEn;
                      const contextText = formatLocalLlmContext(model.context);
                      const installBlocked = !supported || Boolean(activeProgress) || Boolean(busyAction);

                      return (
                        <article key={model.id} className={cn("local-llm-item", (running || isCurrent) && "is-active")} data-model-id={model.id}>
                          <div className="local-llm-item-main">
                            <div className="local-llm-item-info">
                              <ModelLogo modelName={model.id} label={model.name} size={22} />
                              <div className="local-llm-item-copy">
                                <div className="local-llm-item-title">
                                  <strong>{model.name}</strong>
                                  {recommended && <span className="local-llm-pill is-rec">{t("localLlm.recommended")}</span>}
                                  {running && (
                                    <span className="local-llm-pill is-ok">
                                      <span className="local-llm-dot" />
                                      {t("localLlm.running")}
                                    </span>
                                  )}
                                  {!running && installed && <span className="local-llm-pill">
                                    {loading && <LoaderCircle size={12} className="settings-spin" />}
                                    {t(loading ? "localLlm.loading" : "localLlm.installed")}
                                  </span>}
                                </div>
                                <p className="local-llm-item-desc">{description}</p>
                                <div className="local-llm-item-meta">
                                  <span>{formatLocalLlmBytes(model.bytes)}</span>
                                  {contextText && <span>{t("localLlm.contextLabel", { size: contextText })}</span>}
                                  <span>GGUF · Q4_K_M</span>
                                </div>
                              </div>
                            </div>

                            <div className="local-llm-item-actions">
                              {installed && !progress && (running || loading) && (
                                <button
                                  type="button"
                                  className="local-llm-action is-ghost"
                                  disabled={Boolean(busyAction)}
                                  onClick={() => void handleUnload()}
                                >
                                  {busyAction === "unload" && <LoaderCircle size={13} className="settings-spin" />}
                                  {t("localLlm.unload")}
                                </button>
                              )}
                              {progress ? (
                                <button
                                  type="button"
                                  className="local-llm-action"
                                  disabled={busyAction === "cancel"}
                                  onClick={() => void handleCancel()}
                                >
                                  {t("localLlm.cancel")}
                                </button>
                              ) : installed ? (
                                <button
                                  type="button"
                                  className={cn("local-llm-action", isCurrent ? "is-current" : "is-primary")}
                                  disabled={isCurrent || Boolean(busyAction)}
                                  onClick={() => handleUse(model.id)}
                                >
                                  {isCurrent && <Check size={13} />}
                                  {t(isCurrent ? "localLlm.inUse" : "localLlm.use")}
                                </button>
                              ) : (
                                <button
                                  type="button"
                                  className="local-llm-action"
                                  disabled={installBlocked}
                                  onClick={() => void handleInstall(model.id)}
                                >
                                  {busyAction === "install" && busyModelId === model.id
                                    ? <LoaderCircle size={13} className="settings-spin" />
                                    : <Download size={13} />}
                                  {t("localLlm.download")}
                                </button>
                              )}
                              {installed && !progress ? (
                                <button
                                  type="button"
                                  className="local-llm-remove"
                                  disabled={Boolean(busyAction) || Boolean(activeProgress)}
                                  onClick={() => void handleDelete(model)}
                                  title={t("localLlm.delete")}
                                  aria-label={`${t("localLlm.delete")}: ${model.name}`}
                                >
                                  <CodexIcon src={trashIcon} className="size-4" />
                                </button>
                              ) : <span className="local-llm-remove-slot" aria-hidden="true" />}
                            </div>
                          </div>

                          {progress && (
                            <div className="local-llm-progress" role="status">
                              <div className="local-llm-progress-meta">
                                <span>{t(`localLlm.stage.${progress.stage}`)}</span>
                                <span>
                                  {progress.total > 0
                                    ? `${formatLocalLlmBytes(progress.received)} / ${formatLocalLlmBytes(progress.total)} (${pct ?? 0}%)`
                                    : formatLocalLlmBytes(progress.received)}
                                </span>
                              </div>
                              <div
                                className="local-llm-progress-track"
                                role="progressbar"
                                aria-valuenow={pct}
                                aria-valuemin={0}
                                aria-valuemax={100}
                                aria-label={`${model.name} · ${t(`localLlm.stage.${progress.stage}`)}`}
                              >
                                <div className="local-llm-progress-bar" style={{ width: `${Math.max(4, pct ?? 25)}%` }} />
                              </div>
                            </div>
                          )}
                        </article>
                      );
                    })}
                  </div>
                </section>
              ))}
            </div>

            {displayError && <p className="local-llm-error" role="alert">{displayError}</p>}
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
