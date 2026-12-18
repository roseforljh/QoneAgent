import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { AntigravityAccountInfo, AntigravityProgressInfo, AntigravityQuotaBucket, AntigravityStatusInfo } from "@qone/protocol";
import { ChevronDown, ChevronRight, Download, LoaderCircle, LogIn, LogOut, X } from "lucide-react";
import refreshIcon from "../../assets/codex-icons/arrows-clockwise-rotate-lg-light-16.svg";
import trashIcon from "../../assets/codex-icons/trash-light-16.svg";
import { CodexIcon, CodexPlusIcon } from "../ui/CodexIcon";
import { confirmDestructiveAction } from "../../lib/confirm-action";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { localizeError } from "../../lib/error-localization";
import { cn } from "../../lib/utils";
import {
  getCachedAntigravityQuota,
  getCachedAntigravityStatus,
  parseAntigravityLoginInput,
  requestAntigravityConfigure,
  requestAntigravityInstall,
  requestAntigravityLogin,
  requestAntigravityLogout,
  requestAntigravityQuota,
  requestAntigravityRemoveAccount,
  requestAntigravityStatus,
  requestAntigravitySwitchAccount,
  requestAntigravitySync,
  subscribeAntigravityProgress,
  subscribeAntigravityQuota,
  subscribeAntigravityStatus,
} from "../../lib/antigravity";
import { useCopyToClipboard } from "../../hooks/use-copy-to-clipboard";
import { NestedDialog } from "./nested-dialog";
import { ProviderLogo } from "./ProviderLogo";
import { formatResetCountdown, groupAccountQuotaBuckets, resolveRingGradient } from "../assistant-ui/antigravity-quota";
import "./antigravity.css";

interface AntigravitySectionProps {
  selected?: boolean;
  onSelect?: () => void;
}

function QuotaBar({ bucket, kind }: { bucket: AntigravityQuotaBucket; kind: "5h" | "weekly" }) {
  const { t, locale } = useLocale();
  const resetMs = bucket.resetTime ? Date.parse(bucket.resetTime) : Number.NaN;
  // 未在用的账号额度是上次快照，重置时间已过即按已恢复显示。
  const reset = Number.isFinite(resetMs) && resetMs <= Date.now();
  const fraction = reset ? 1 : Math.min(1, Math.max(0, bucket.remainingFraction ?? 0));
  const [start, end] = resolveRingGradient(kind, fraction);
  const resetLabel = reset ? t("antigravity.quotaReset") : formatResetCountdown(bucket, locale);
  const percent = Math.round(fraction * 100);
  return (
    <div className="antigravity-quota-bar" data-window={kind}>
      <div className="antigravity-quota-bar-track" role="progressbar" aria-valuenow={percent}
        aria-label={`${bucket.label} · ${t(kind === "5h" ? "antigravity.quota5h" : "antigravity.quotaWeekly")}`}>
        <div style={{ width: `${percent}%`, backgroundImage: `linear-gradient(90deg, ${start}, ${end})` }} />
      </div>
      <strong>{percent}%</strong>
      {resetLabel && <small>{resetLabel}</small>}
    </div>
  );
}

function AccountQuota({ account, active }: { account: Pick<AntigravityAccountInfo, "quota">; active: boolean }) {
  const { t } = useLocale();
  const groups = groupAccountQuotaBuckets(account.quota?.buckets ?? []);
  if (!groups.size) return <p className="antigravity-dialog-note">{t(active ? "antigravity.quotaPending" : "antigravity.quotaOnSwitch")}</p>;
  return (
    <table className="antigravity-quota-table">
      <thead><tr>
        <th scope="col">{t("antigravity.quotaGroup")}</th>
        <th scope="col">{t("antigravity.quota5h")}</th>
        <th scope="col">{t("antigravity.quotaWeekly")}</th>
      </tr></thead>
      <tbody>{Array.from(groups, ([label, { fiveHour, weekly }]) => (
        <tr key={label} className="antigravity-quota-bars">
          <th scope="row">{label}</th>
          <td>{fiveHour ? <QuotaBar bucket={fiveHour} kind="5h" /> : "—"}</td>
          <td>{weekly ? <QuotaBar bucket={weekly} kind="weekly" /> : "—"}</td>
        </tr>
      ))}</tbody>
    </table>
  );
}

function GoogleLink({ url, label }: { url: string; label: string }) {
  const { t } = useLocale();
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  return (
    <div className="antigravity-path-row">
      <input readOnly aria-label={label} value={url} onFocus={(event) => event.currentTarget.select()} />
      <button type="button" className="settings-secondary-action" onClick={() => copyToClipboard(url)}>
        {isCopied ? t("chat.messageCopied") : t("native.copyLink")}
      </button>
    </div>
  );
}

function GoogleLoginDialog({ requestId, loginUrl: url, plans, canRecheck }: AntigravityProgressInfo) {
  const { t } = useLocale();
  const send = useStore((state) => state.send);
  const [code, setCode] = useState("");
  const [plan, setPlan] = useState(0);
  const ready = plans ? plan > 0 : Boolean(url && code.trim());
  const [phase, setPhase] = useState<"input" | "verifying" | "cancelling">("input");
  const [error, setError] = useState("");

  const respond = async (cancel: boolean) => {
    if (phase === "cancelling" || (!cancel && (phase !== "input" || !ready))) return;
    const input = !cancel && url ? parseAntigravityLoginInput(code, url) : null;
    if (input && "error" in input) {
      setCode("");
      setError(input.error);
      return;
    }
    setError("");
    setPhase(cancel ? "cancelling" : "verifying");
    const ok = await send(cancel ? { type: "antigravity.login.cancel", requestId }
      : input ? { type: "antigravity.login.code", requestId, code: input.code }
      : { type: "antigravity.login.plan", requestId, index: plan });
    if (ok) setCode("");
    else {
      setPhase(phase);
      setError(t("error.runtimeUnavailable"));
    }
  };

  return (
    <NestedDialog open title={t("antigravity.loginGoogle")} onOpenChange={(open) => { if (!open) void respond(true); }}
      footer={<>
        <button type="button" className="settings-danger-action" disabled={phase === "cancelling"} onClick={() => void respond(true)}>
          {t("antigravity.cancelLogin")}
        </button>
        {(url || plans) && phase === "input" && (
          <button type="submit" form="antigravity-login" className="settings-primary-action" disabled={!ready}>
            {t("antigravity.finishLogin")}
          </button>
        )}
      </>}>
      {plans && phase === "input" ? (
        <form id="antigravity-login" className="grid gap-3" onSubmit={(event) => { event.preventDefault(); void respond(false); }}>
          <p className="antigravity-dialog-note">{t("antigravity.choosePlan")}</p>
          {plans.map((label, i) => (
            <label key={label} className="flex items-center gap-2 text-sm">
              <input type="radio" name="plan" checked={plan === i + 1} onChange={() => setPlan(i + 1)} />{label}
            </label>
          ))}
        </form>
      ) : url && phase === "input" ? (
        <>
          <p className="antigravity-dialog-note">{t("antigravity.loginHint")}</p>
          <GoogleLink url={url} label={t("antigravity.loginLink")} />
          <form id="antigravity-login" className="antigravity-path-row" onSubmit={(event) => { event.preventDefault(); void respond(false); }}>
            <input type="password" autoComplete="off" maxLength={8192} value={code} onChange={(event) => { setCode(event.target.value); setError(""); }}
              aria-label={t("antigravity.loginCode")} placeholder={t("antigravity.loginCode")} />
          </form>
        </>
      ) : (
        <div className="antigravity-path-row antigravity-dialog-note" role="status">
          <LoaderCircle size={14} className="settings-spin" />
          {t(phase === "cancelling" ? "antigravity.cancelling" : plans || canRecheck ? "antigravity.loggingIn" : phase === "verifying" ? "antigravity.verifyingCode" : "antigravity.preparingLink")}
        </div>
      )}
      {error && <p className="antigravity-error" role="alert">{error}</p>}
    </NestedDialog>
  );
}

export function AntigravitySection({ selected = false, onSelect }: AntigravitySectionProps) {
  const { t, locale } = useLocale();
  const send = useStore((state) => state.send);
  const [open, setOpen] = useState(false);
  const [status, setStatus] = useState<AntigravityStatusInfo | null>(() => getCachedAntigravityStatus());
  const [busy, setBusy] = useState<"check" | "install" | "login" | "logout" | "sync" | "config" | "account" | "refresh" | null>(null);
  const [busyAccount, setBusyAccount] = useState("");
  const [progress, setProgress] = useState<AntigravityProgressInfo | null>(null);
  const [error, setError] = useState("");
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [customPath, setCustomPath] = useState(() => getCachedAntigravityStatus()?.config.binaryPath ?? "");
  const loginId = useRef<string | null>(null);
  const [verificationUrl, setVerificationUrl] = useState<string>();
  const body = useRef<HTMLDivElement>(null);
  const [liveQuota, setLiveQuota] = useState(getCachedAntigravityQuota);
  const [quotaCheck, setQuotaCheck] = useState(getCachedAntigravityQuota);
  const [dismissed, setDismissed] = useState(false);
  const accountLink = status?.verificationUrl ?? (status?.authenticated && quotaCheck?.email === status.email ? quotaCheck?.verificationUrl : undefined);
  const verifyCurrent = open && !busy && !dismissed && !verificationUrl && Boolean(accountLink);
  const challenge = verifyCurrent ? accountLink : progress?.canRecheck ? progress.verificationUrl : verificationUrl;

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
      if ((loginId.current || next.stage === "authenticating") && loginId.current !== next.requestId) return;
      if (next.verificationUrl && !next.canRecheck) setVerificationUrl(next.verificationUrl);
      setProgress(next.stage === "done" ? null : next);
    });
    const unsubQuota = subscribeAntigravityQuota((quota) => {
      if (quota.buckets.length) setLiveQuota(quota);
      if (quota.verificationUrl || quota.buckets.length) {
        setQuotaCheck((previous) => previous && previous.fetchedAt > quota.fetchedAt ? previous : quota);
      }
    });
    const unsubStatus = subscribeAntigravityStatus((next) => {
      setStatus(next);
      setCustomPath(next.config.binaryPath ?? "");
    });
    // 命中后端热缓存时毫秒返回，过期才在后台静默刷新，绝不阻塞设置页渲染。
    void refreshStatus({ checkUpdate: true, probeModels: true, force: false, silent: true });

    return () => {
      unsubProgress();
      unsubQuota();
      unsubStatus();
      if (loginId.current) void send({ type: "antigravity.login.cancel", requestId: loginId.current });
    };
  }, [refreshStatus, send]);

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
    const requestId = loginId.current = crypto.randomUUID();
    setVerificationUrl(undefined);
    setDismissed(false);
    setBusy("login");
    setProgress({ requestId, stage: "authenticating" });
    setError("");
    try {
      const next = await requestAntigravityLogin(send, requestId);
      setStatus(next);
      if (next.authenticated && body.current) body.current.scrollTop = 0;
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      loginId.current = null;
      setProgress(null);
      setBusy(null);
    }
  };

  const finishVerification = async (cancel: boolean) => {
    if (verifyCurrent) {
      if (cancel) setDismissed(true);
      else await handleRefresh();
      return;
    }
    if (!progress?.canRecheck) {
      if (cancel) setVerificationUrl(undefined);
      else await handleLogin();
      return;
    }
    const { requestId } = progress;
    setError("");
    setProgress({ requestId, stage: "authenticating", canRecheck: true });
    const ok = await send({ type: cancel ? "antigravity.login.cancel" : "antigravity.login.confirm", requestId });
    if (!ok && loginId.current === requestId) {
      setProgress(progress);
      setError(t("error.runtimeUnavailable"));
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

  const handleRefresh = async () => {
    if (busy) return;
    setBusy("refresh");
    setDismissed(false);
    setError("");
    try {
      // A signed-out CLI may since have been signed in externally. Never change accounts to refresh.
      const current = status?.authenticated ? status : await requestAntigravityStatus(send, { checkUpdate: false, probeModels: true, force: true });
      if (!current.authenticated) return;
      const quota = await requestAntigravityQuota(send, true);
      if (!quota.verificationUrl && (quota.error || !quota.buckets.length)) setError(quota.error || t("antigravity.quotaEmpty"));
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setBusy(null);
    }
  };

  const handleAccount = async (email: string, action: "switch" | "remove") => {
    if (busy) return;
    if (action === "remove" && !await confirmDestructiveAction(t("antigravity.confirmRemove", { email }))) return;
    setBusy("account");
    if (action === "switch") setDismissed(false);
    setBusyAccount(email);
    setError("");
    try {
      const next = action === "switch"
        ? await requestAntigravitySwitchAccount(send, email)
        : await requestAntigravityRemoveAccount(send, email);
      setStatus(next);
      if (action === "switch" && next.authenticated && body.current) body.current.scrollTop = 0;
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      setBusyAccount("");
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
  const activeEmail = authenticated ? status?.email : undefined;
  const accounts = (status?.accounts ?? []).filter((account) => account.email !== activeEmail);
  const active = status?.accounts?.find((account) => account.email === activeEmail);
  const activeQuota = liveQuota?.buckets.length && liveQuota.email === activeEmail && liveQuota.fetchedAt > (active?.quota?.fetchedAt ?? 0)
    ? liveQuota : active?.quota;
  const cards = authenticated ? [
    { email: activeEmail ?? "", planTier: status?.planTier ?? active?.planTier, quota: activeQuota }, ...accounts,
  ] : accounts;
  const showCli = !installed || updateAvailable || advancedOpen || Boolean(status?.updateCheckError);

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
              <ProviderLogo name="Google Antigravity" baseUrl="https://antigravity.google" />
              <h3>{t("antigravity.title")}</h3>
              <button
                type="button"
                role="switch"
                aria-label={t("antigravity.enable")} title={t("antigravity.enable")}
                aria-checked={enabled}
                disabled={Boolean(busy) || !installed}
                className={cn("settings-switch", enabled && "is-on")}
                onClick={() => void handleConfigure({ enabled: !enabled })}
              >
                <span />
              </button>
              <button type="button" className="settings-dialog-close" disabled={Boolean(busy)} onClick={() => setOpen(false)} aria-label={t("common.close")}>
                <X size={17} />
              </button>
            </div>

            {installed && (
              <div className="antigravity-toolbar">
                <div className="antigravity-row-heading">
                  <strong>{t("antigravity.accountTitle")}</strong>
                  {!authenticated && <span className="antigravity-pill">{t("antigravity.notLoggedIn")}</span>}
                  {cards.length > 0 && <span className="antigravity-count">{cards.length}</span>}
                </div>
                <div className="antigravity-row-actions">
                  {accountLink && dismissed && (
                    <button type="button" className="settings-secondary-action" disabled={Boolean(busy)} onClick={() => setDismissed(false)}>
                      {t("antigravity.verifyTitle")}
                    </button>
                  )}
                  <button type="button" className="settings-secondary-action" aria-busy={busy === "refresh"} disabled={Boolean(busy)} onClick={() => void handleRefresh()}>
                    <CodexIcon src={refreshIcon} className={cn("size-3.5", busy === "refresh" && "settings-spin")} />
                    {t(authenticated ? "antigravity.quotaRefresh" : "antigravity.refreshStatus")}
                  </button>
                  <button type="button" className="settings-primary-action" disabled={Boolean(busy)} onClick={() => void handleLogin()}>
                    {busy === "login" ? <LoaderCircle size={14} className="settings-spin" /> : authenticated || accounts.length ? <CodexPlusIcon className="size-4" /> : <LogIn size={14} />}
                    {t(busy === "login" ? "antigravity.loggingIn" : authenticated || accounts.length ? "antigravity.addAccount" : "antigravity.loginGoogle")}
                  </button>
                </div>
              </div>
            )}
            {progress && progress.stage !== "authenticating" && (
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
            <div className="antigravity-dialog-body" ref={body}>
              {installed && cards.map((account, index) => {
                const current = authenticated && index === 0;
                const updated = account.quota?.fetchedAt ? new Date(account.quota.fetchedAt) : null;
                const name = account.email || t("antigravity.connected");
                return (
                  <article key={account.email} aria-label={name} className={cn("antigravity-account-item", current && "is-active")}>
                    <div className="antigravity-account-header">
                      <div className="antigravity-row-info">
                        <div className="antigravity-row-heading">
                          <strong className="antigravity-account-email" title={name}>{name}</strong>
                          {current && <span className="antigravity-pill is-ok"><span className="antigravity-dot" />{t("antigravity.accountActive")}</span>}
                        </div>
                        <div className="antigravity-account-meta">
                          {account.planTier && <span>{account.planTier}</span>}
                          {updated && <time dateTime={updated.toISOString()}>{t("antigravity.quotaUpdatedAt", {
                            time: updated.toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }),
                          })}</time>}
                        </div>
                      </div>
                      {current ? status?.canLogout !== false && (
                        <button type="button" className="antigravity-advanced-toggle" disabled={Boolean(busy)} onClick={() => void handleLogout()}>
                          {busy === "logout" ? <LoaderCircle size={14} className="settings-spin" /> : <LogOut size={14} />}{t("antigravity.logout")}
                        </button>
                      ) : (
                        <div className="antigravity-row-actions">
                          <button type="button" className="settings-secondary-action" disabled={Boolean(busy)} onClick={() => void handleAccount(account.email, "switch")}>
                            {busyAccount === account.email && <LoaderCircle size={14} className="settings-spin" />}{t("antigravity.switchTo")}
                          </button>
                          <button type="button" className="antigravity-account-remove" disabled={Boolean(busy)} onClick={() => void handleAccount(account.email, "remove")}
                            title={t("antigravity.removeAccount")} aria-label={`${t("antigravity.removeAccount")}: ${account.email}`}>
                            <CodexIcon src={trashIcon} className="size-4" />
                          </button>
                        </div>
                      )}
                    </div>
                    <AccountQuota account={account} active={current} />
                  </article>
                );
              })}
              {installed && authenticated && status && (
                <div className="antigravity-model-row">
                  <details>
                    <summary>{t("chat.modelCount", { count: status.models.length })}</summary>
                    <div className="antigravity-models">
                      {status.models.map((model) => <span key={model.id} className="antigravity-model-chip">{model.label}</span>)}
                    </div>
                  </details>
                  <button
                    type="button"
                    className="antigravity-advanced-toggle"
                    disabled={Boolean(busy)}
                    onClick={() => void handleSync()}
                    title={t("antigravity.syncModels")}
                    aria-label={t("antigravity.syncModels")}
                  >
                    <CodexIcon src={refreshIcon} className={cn("size-3.5", busy === "sync" && "settings-spin")} />
                  </button>
                </div>
              )}
              <button type="button" className="antigravity-advanced-toggle" aria-expanded={advancedOpen} onClick={() => setAdvancedOpen((v) => !v)}>
                {advancedOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                {t("antigravity.advanced")}
              </button>
              {showCli && (
                <div className="antigravity-card-list">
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
                        <CodexIcon src={refreshIcon} className={cn("size-3.5", busy === "check" && "settings-spin")} />
                        {t("antigravity.checkUpdate")}
                      </button>
                    </div>
                  </div>
                </div>
              )}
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
            </div>
            {(error || status?.authError) && <p className="antigravity-error" role="alert">{error || status?.authError}</p>}
          </div>
        </div>,
        document.body,
      )}
      {challenge ? (
        <NestedDialog open title={t("antigravity.verifyTitle")} onOpenChange={(value) => { if (!value) void finishVerification(true); }}
          footer={<>
            <button type="button" className="settings-secondary-action" onClick={() => void finishVerification(true)}>{t(verifyCurrent ? "common.cancel" : "antigravity.cancelLogin")}</button>
            <button type="button" className="settings-primary-action" disabled={Boolean(busy) && !progress?.canRecheck} onClick={() => void finishVerification(false)}>{t(verifyCurrent ? "antigravity.verifyRefresh" : "antigravity.verifyContinue")}</button>
          </>}>
          <p className="antigravity-dialog-note">{verifyCurrent
            ? t("antigravity.verifyCurrentHint", { email: status?.email || "Google" })
            : t(progress?.canRecheck ? "antigravity.recheckHint" : "antigravity.verifyHint")}</p>
          <GoogleLink key={challenge} url={challenge} label={t("antigravity.verifyLink")} />
          {error && <p className="antigravity-error" role="alert">{error}</p>}
        </NestedDialog>
      ) : busy === "login" && progress?.stage === "authenticating" && (
        <GoogleLoginDialog key={progress.plans ? "plans" : "oauth"} {...progress} />
      )}
    </>
  );
}
