import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AntigravityProgressInfo, AntigravityStatusInfo } from "@qone/protocol";
import { ChevronDown, ChevronRight, Download, LoaderCircle, LogIn, LogOut, RefreshCw, X } from "lucide-react";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { localizeError } from "../../lib/error-localization";
import { cn } from "../../lib/utils";
import {
  getCachedAntigravityStatus,
  requestAntigravityConfigure,
  requestAntigravityInstall,
  requestAntigravityLogin,
  requestAntigravityLogout,
  requestAntigravityStatus,
  requestAntigravitySync,
  subscribeAntigravityProgress,
  subscribeAntigravityStatus,
} from "../../lib/antigravity";
import { ProviderLogo } from "./ProviderLogo";
import "./antigravity.css";

interface AntigravitySectionProps {
  selected?: boolean;
  onSelect?: () => void;
}

export function AntigravitySection({ selected = false, onSelect }: AntigravitySectionProps) {
  const { t } = useLocale();
  const send = useStore((state) => state.send);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<AntigravityStatusInfo | null>(() => getCachedAntigravityStatus());
  const [busy, setBusy] = useState<"check" | "install" | "login" | "logout" | "sync" | "config" | null>(null);
  const [progress, setProgress] = useState<AntigravityProgressInfo | null>(null);
  const [error, setError] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customPath, setCustomPath] = useState(() => getCachedAntigravityStatus()?.config.binaryPath ?? "");
  const busyRef = useRef(busy);
  busyRef.current = busy;

  const refreshStatus = useCallback(async (options: { checkUpdate?: boolean; probeModels?: boolean; force?: boolean; silent?: boolean } = {}) => {
    if (!options.silent) {
      setBusy("check");
      setError("");
    }
    try {
      const next = await requestAntigravityStatus(send, {
        checkUpdate: options.checkUpdate ?? true,
        probeModels: options.probeModels ?? true,
        force: options.force,
      });
      setStatus(next);
      setCustomPath(next.config.binaryPath ?? "");
    } catch (cause) {
      if (!options.silent) setError(localizeError(cause));
    } finally {
      if (!options.silent) setBusy((current) => (current === "check" ? null : current));
    }
  }, [send]);

  useEffect(() => {
    const unsubProgress = subscribeAntigravityProgress((next) => {
      setProgress(next.stage === "done" ? null : next);
    });
    const unsubStatus = subscribeAntigravityStatus((next) => {
      setStatus(next);
      setCustomPath(next.config.binaryPath ?? "");
    });
    // 命中后端热缓存时毫秒返回，过期才在后台静默刷新，绝不阻塞设置页渲染。
    void refreshStatus({ checkUpdate: true, probeModels: true, force: false, silent: true });

    return () => {
      unsubProgress();
      unsubStatus();
    };
  }, [refreshStatus]);

  const handleInstall = async () => {
    if (busy) return;
    setBusy("install");
    setError("");
    try {
      const next = await requestAntigravityInstall(send);
      setStatus(next);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  const handleLogin = async () => {
    if (busy) return;
    setBusy("login");
    setError("");
    try {
      const preferred = status?.authMethods.find((method) => method.id === "oauth-personal")?.id;
      const next = await requestAntigravityLogin(send, preferred);
      setStatus(next);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  const handleLogout = async () => {
    if (busy) return;
    setBusy("logout");
    setError("");
    try {
      const next = await requestAntigravityLogout(send);
      setStatus(next);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  const handleSync = async () => {
    if (busy) return;
    setBusy("sync");
    setError("");
    try {
      const next = await requestAntigravitySync(send);
      setStatus(next);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setProgress(null);
      setBusy(null);
    }
  };

  const handleConfigure = async (patch: { enabled?: boolean; binaryPath?: string | null; sandbox?: boolean }) => {
    if (busy) return;
    setBusy("config");
    setError("");
    try {
      const next = await requestAntigravityConfigure(send, patch);
      setStatus(next);
      setCustomPath(next.config.binaryPath ?? "");
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setBusy(null);
    }
  };

  const enabled = status?.config.enabled ?? false;
  const sandbox = status?.config.sandbox ?? false;
  const installed = status?.installed ?? false;
  const authenticated = status?.authenticated ?? false;
  const updateAvailable = status?.updateAvailable ?? false;
  const readyToSelect = enabled && authenticated && (status?.models.length ?? 0) > 0;
  const accountLabel = status?.email || status?.planTier;

  const summaryText = !status
    ? `${t("provider.antigravityAcp")} · ${t("antigravity.checking")}`
    : !installed
      ? `${t("provider.antigravityAcp")} · ${t("antigravity.notInstalled")}${status.latestVersion ? ` (v${status.latestVersion})` : ""}`
      : !authenticated
        ? `${t("provider.antigravityAcp")} · ${t("antigravity.notLoggedIn")}`
        : !enabled
          ? `${accountLabel || t("provider.antigravityAcp")} · ${t("antigravity.disabled")}`
          : `${accountLabel || t("provider.antigravityAcp")} · ${status.models.length} ${t("provider.models")}`;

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
          <ProviderLogo name="Google Antigravity" baseUrl="https://antigravity.google" />
          <span className="settings-provider-copy">
            <strong>Google Antigravity</strong>
            <small>
              {summaryText}
              {updateAvailable && status?.latestVersion && (
                <> · <span className="antigravity-card-update">{t("antigravity.updateAvailable", { version: status.latestVersion })}</span></>
              )}
            </small>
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
          aria-label={`${t("model.selectProvider")}: Google Antigravity`}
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
              if (!busy) setOpen(false);
            }
          }}
        >
          <div className="settings-subdialog antigravity-dialog" role="dialog" aria-modal="true" aria-label={t("antigravity.title")}>
            <div className="settings-subdialog-header">
              <div>
                <span>{t("provider.configuration")}</span>
                <h3>{t("antigravity.title")}</h3>
              </div>
              <button
                type="button"
                className="settings-dialog-close"
                disabled={Boolean(busy)}
                onClick={() => setOpen(false)}
                aria-label={t("common.close")}
              >
                <X size={17} />
              </button>
            </div>

            <div className="antigravity-dialog-body">
              <div className="antigravity-card-list">
                <div className="antigravity-row">
                  <div className="antigravity-row-info">
                    <div className="antigravity-row-heading">
                      <strong>{t("antigravity.enable")}</strong>
                    </div>
                  </div>
                  <button
                    type="button"
                    role="switch"
                    aria-label={t("antigravity.enable")}
                    aria-checked={enabled}
                    disabled={Boolean(busy) || !installed}
                    className={cn("settings-switch", enabled && "is-on")}
                    onClick={() => void handleConfigure({ enabled: !enabled })}
                  >
                    <span />
                  </button>
                </div>

                {progress && (
                  <div className="antigravity-progress" role="status">
                    <div className="antigravity-progress-meta">
                      <span>{progress.message || t(`antigravity.stage.${progress.stage}`)}</span>
                      {typeof progress.percent === "number" && <span>{progress.percent}%</span>}
                    </div>
                    <div className="antigravity-progress-track">
                      <div className="antigravity-progress-bar" style={{ width: `${Math.max(8, progress.percent ?? 25)}%` }} />
                    </div>
                  </div>
                )}

                <div className="antigravity-row">
                  <div className="antigravity-row-info">
                    <div className="antigravity-row-heading">
                      <strong>{t("antigravity.cliTitle")}</strong>
                      {!status && (
                        <span className="antigravity-pill">{t("antigravity.checking")}</span>
                      )}
                      {status && !installed && (
                        <span className="antigravity-pill is-warn"><span className="antigravity-dot" />{t("antigravity.notInstalled")}</span>
                      )}
                      {status && installed && (
                        <span className={cn("antigravity-pill", updateAvailable ? "is-update" : "is-ok")}>
                          <span className="antigravity-dot" />
                          {status.installedVersion ? `v${status.installedVersion}` : t("antigravity.installed")}
                        </span>
                      )}
                      {status && updateAvailable && status.latestVersion && (
                        <span className="antigravity-pill is-update">
                          {t("antigravity.updateAvailable", { version: status.latestVersion })}
                        </span>
                      )}
                      {status && installed && !updateAvailable && status.latestVersion && (
                        <span className="antigravity-pill">{t("antigravity.upToDate")}</span>
                      )}
                    </div>
                    {status?.binaryPath && <small>{status.binaryPath}</small>}
                    {status?.updateCheckError && (
                      <small>{t("antigravity.updateCheckFailed", { error: status.updateCheckError })}</small>
                    )}
                  </div>
                  <div className="antigravity-row-actions">
                    {(!installed || updateAvailable) && (
                      <button type="button" className="settings-primary-action" disabled={Boolean(busy)} onClick={() => void handleInstall()}>
                        {busy === "install" ? <LoaderCircle size={14} className="settings-spin" /> : <Download size={14} />}
                        {!installed
                          ? (status?.latestVersion ? t("antigravity.installVersion", { version: status.latestVersion }) : t("antigravity.installLatest"))
                          : t("antigravity.updateNow")}
                      </button>
                    )}
                    <button
                      type="button"
                      className="settings-secondary-action"
                      disabled={Boolean(busy)}
                      onClick={() => void refreshStatus({ checkUpdate: true, probeModels: installed, force: true })}
                    >
                      <RefreshCw size={14} className={cn(busy === "check" && "settings-spin")} />
                      {t("antigravity.checkUpdate")}
                    </button>
                  </div>
                </div>

                <div className="antigravity-row-stack">
                  <div className="antigravity-row-top">
                    <div className="antigravity-row-info">
                      <div className="antigravity-row-heading">
                        <strong>{t("antigravity.accountTitle")}</strong>
                        {installed && authenticated && (
                          <span className="antigravity-pill is-ok"><span className="antigravity-dot" />{t("antigravity.connected")}</span>
                        )}
                        {installed && authenticated && status?.planTier && (
                          <span className="antigravity-pill">{status.planTier}</span>
                        )}
                        {installed && !authenticated && (
                          <span className="antigravity-pill is-warn"><span className="antigravity-dot" />{t("antigravity.notLoggedIn")}</span>
                        )}
                      </div>
                      {installed && authenticated && (
                        <div className="antigravity-account-meta">
                          <span className="antigravity-account-email">
                            {status?.email || status?.planTier || "Google"}
                          </span>
                        </div>
                      )}
                      {installed && !authenticated && status?.authError && <small>{status.authError}</small>}
                    </div>
                    <div className="antigravity-row-actions">
                      {installed && !authenticated && (
                        <button type="button" className="settings-primary-action" disabled={Boolean(busy)} onClick={() => void handleLogin()}>
                          {busy === "login" ? <LoaderCircle size={14} className="settings-spin" /> : <LogIn size={14} />}
                          {busy === "login" ? t("antigravity.loggingIn") : t("antigravity.loginGoogle")}
                        </button>
                      )}
                      {installed && authenticated && (
                        <>
                          <button type="button" className="settings-secondary-action" disabled={Boolean(busy)} onClick={() => void handleSync()}>
                            {busy === "sync" ? <LoaderCircle size={14} className="settings-spin" /> : <RefreshCw size={14} />}
                            {t("antigravity.syncModels")}
                          </button>
                          <button type="button" className="settings-secondary-action" disabled={Boolean(busy)} onClick={() => void handleLogin()}>
                            {busy === "login" ? <LoaderCircle size={14} className="settings-spin" /> : <LogIn size={14} />}
                            {t("antigravity.switchAccount")}
                          </button>
                          {status?.canLogout !== false && (
                            <button type="button" className="settings-danger-action" disabled={Boolean(busy)} onClick={() => void handleLogout()}>
                              {busy === "logout" ? <LoaderCircle size={14} className="settings-spin" /> : <LogOut size={14} />}
                              {t("antigravity.logout")}
                            </button>
                          )}
                        </>
                      )}
                    </div>
                  </div>
                  {authenticated && status && status.models.length > 0 && (
                    <div className="antigravity-models">
                      {status.models.map((model) => (
                        <span key={model.id} className="antigravity-model-chip">{model.label}</span>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {advancedOpen && (
                <div className="antigravity-advanced-drawer">
                  <div className="antigravity-advanced-inline">
                    <span>{t("antigravity.sandboxTitle")}</span>
                    <button
                      type="button"
                      role="switch"
                      aria-label={t("antigravity.sandboxTitle")}
                      aria-checked={sandbox}
                      disabled={Boolean(busy)}
                      className={cn("settings-switch", sandbox && "is-on")}
                      onClick={() => void handleConfigure({ sandbox: !sandbox })}
                    >
                      <span />
                    </button>
                  </div>
                  <div className="antigravity-path-row">
                    <input
                      value={customPath}
                      onChange={(event) => setCustomPath(event.target.value)}
                      placeholder={t("antigravity.customPathPlaceholder")}
                      aria-label={t("antigravity.customPath")}
                    />
                    <button
                      type="button"
                      className="settings-secondary-action"
                      disabled={Boolean(busy)}
                      onClick={() => void handleConfigure({ binaryPath: customPath.trim() ? customPath.trim() : null })}
                    >
                      {t("common.save")}
                    </button>
                  </div>
                </div>
              )}

              {error && <p className="antigravity-error" role="alert">{error}</p>}
            </div>

            <div className="settings-subdialog-footer antigravity-footer">
              <button type="button" className="antigravity-advanced-toggle" onClick={() => setAdvancedOpen((v) => !v)}>
                {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                <span>{t("antigravity.advanced")}</span>
              </button>
              <button type="button" className="settings-secondary-action" disabled={Boolean(busy)} onClick={() => setOpen(false)}>
                {t("common.close")}
              </button>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}
