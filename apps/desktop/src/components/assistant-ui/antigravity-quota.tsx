import { useCallback, useEffect, useMemo, useRef, useState, type FC } from "react";
import { Popover } from "radix-ui";
import { RefreshCw } from "lucide-react";
import {
  ANTIGRAVITY_PROVIDER_ID,
  type AntigravityQuotaBucket,
  type AntigravityQuotaInfo,
} from "@qone/protocol";
import { useConversationStore } from "../../lib/conversation-context";
import { useStore } from "../../store";
import { useLocale } from "../../localization";
import { localizeError } from "../../lib/error-localization";
import { cn } from "../../lib/utils";
import {
  getCachedAntigravityQuota,
  requestAntigravityQuota,
  subscribeAntigravityQuota,
} from "../../lib/antigravity";
import { ProviderLogo } from "../settings/ProviderLogo";

const HOVER_STALE_MS = 30_000;

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

/** 为当前选中的 Antigravity 模型挑选最具代表性的额度分组（优先按模型名匹配，回退取最低剩余比例）。 */
export function selectPrimaryQuotaBucket(
  buckets: readonly AntigravityQuotaBucket[],
  modelId: string,
): AntigravityQuotaBucket | undefined {
  const withFraction = buckets.filter((item) => typeof item.remainingFraction === "number" && !item.disabled);
  if (withFraction.length === 0) return buckets[0];
  const lowerModel = modelId.toLowerCase();
  const keywords = lowerModel
    .replace(/^antigravity\//, "")
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 3 && token !== "gemini");

  if (keywords.length > 0) {
    const matched = withFraction.filter((item) => {
      const hay = `${item.id} ${item.label}`.toLowerCase();
      return keywords.some((kw) => hay.includes(kw));
    });
    if (matched.length > 0) {
      return matched.reduce((min, cur) => ((cur.remainingFraction ?? 1) < (min.remainingFraction ?? 1) ? cur : min));
    }
  }

  const geminiGroup = withFraction.filter((item) => /gemini/i.test(`${item.id} ${item.label}`));
  const pool = geminiGroup.length > 0 ? geminiGroup : withFraction;
  return pool.reduce((min, cur) => ((cur.remainingFraction ?? 1) < (min.remainingFraction ?? 1) ? cur : min));
}

function formatResetCountdown(bucket: AntigravityQuotaBucket, locale: string): string | undefined {
  // 优先按绝对 resetTime 与当前时间实时计算，避免缓存期内倒计时停滞。
  let seconds: number | undefined;
  if (bucket.resetTime) {
    const targetMs = Date.parse(bucket.resetTime);
    if (Number.isFinite(targetMs) && targetMs >= Date.UTC(2000, 0, 1)) {
      seconds = Math.max(0, Math.round((targetMs - Date.now()) / 1000));
    }
  }
  if (seconds === undefined) seconds = bucket.resetInSeconds;
  if (seconds !== undefined) {
    const days = Math.floor(seconds / 86_400);
    const hours = Math.floor((seconds % 86_400) / 3_600);
    const minutes = Math.floor((seconds % 3_600) / 60);
    if (locale === "zh-CN") {
      if (days > 0) return `${days}天${hours > 0 ? ` ${hours}小时` : ""}后重置`;
      if (hours > 0) return `${hours}小时${minutes > 0 ? ` ${minutes}分钟` : ""}后重置`;
      return `${Math.max(1, minutes)}分钟后重置`;
    }
    if (days > 0) return `Resets in ${days}d ${hours}h`;
    if (hours > 0) return `Resets in ${hours}h ${minutes}m`;
    return `Resets in ${Math.max(1, minutes)}m`;
  }
  if (bucket.resetTime) {
    const date = new Date(bucket.resetTime);
    if (!Number.isNaN(date.getTime())) {
      return date.toLocaleString(locale, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    }
  }
  return undefined;
}

function formatUpdatedTime(fetchedAt: number, locale: string): string {
  const date = new Date(fetchedAt);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" });
}

export const AntigravityQuotaRing: FC = () => {
  const { t, locale } = useLocale();
  const send = useStore((state) => state.send);
  const connected = useConversationStore((state) => state.connected);
  const running = useConversationStore((state) => state.running);
  const selectedModelId = useConversationStore((state) => state.selectedModelId);
  const modelConfigs = useConversationStore((state) => state.modelConfigs);

  const selectedConfig = useMemo(
    () => modelConfigs.find((config) => config.id === selectedModelId),
    [modelConfigs, selectedModelId],
  );
  const isAntigravity = Boolean(
    selectedModelId
    && (selectedConfig?.config.apiType === "antigravity-acp"
      || selectedConfig?.provider === ANTIGRAVITY_PROVIDER_ID
      || selectedModelId.startsWith(`${ANTIGRAVITY_PROVIDER_ID}/`)),
  );

  const [quota, setQuota] = useState<AntigravityQuotaInfo | undefined>(getCachedAntigravityQuota);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const loadingRef = useRef(false);
  const prevRunningRef = useRef(running);

  const fetchQuota = useCallback(async (force = false) => {
    if (loadingRef.current) return;
    loadingRef.current = true;
    setLoading(true);
    setError("");
    try {
      const next = await requestAntigravityQuota(send, force);
      setQuota(next);
      if (next.error) setError(next.error);
    } catch (cause) {
      setError(localizeError(cause));
    } finally {
      loadingRef.current = false;
      setLoading(false);
    }
  }, [send]);

  useEffect(() => subscribeAntigravityQuota((next) => {
    setQuota(next);
    setError(next.error ?? "");
  }), []);

  useEffect(() => {
    if (!isAntigravity || !connected) return;
    void fetchQuota(false);
  }, [isAntigravity, connected, selectedModelId, fetchQuota]);

  // 每轮 Antigravity 对话结束后静默刷新一次额度，及时体现消耗变化。
  useEffect(() => {
    const wasRunning = prevRunningRef.current;
    prevRunningRef.current = running;
    if (isAntigravity && connected && wasRunning && !running) {
      void fetchQuota(true);
    }
  }, [isAntigravity, connected, running, fetchQuota]);

  if (!isAntigravity) return null;

  const primary = quota?.buckets.length ? selectPrimaryQuotaBucket(quota.buckets, selectedModelId ?? "") : undefined;
  const remainingFraction = primary?.remainingFraction;
  const hasFraction = typeof remainingFraction === "number";
  const clamped = hasFraction ? clamp01(remainingFraction) : 0;
  const percent = hasFraction ? Math.round(clamped * 100) : undefined;
  const isLow = hasFraction && clamped <= 0.2;
  const isMedium = hasFraction && clamped > 0.2 && clamped <= 0.5;
  const circumference = 2 * Math.PI * 5;

  const handleOpenChange = (open: boolean) => {
    if (!open || !connected) return;
    const stale = !quota || Date.now() - quota.fetchedAt > HOVER_STALE_MS;
    if (stale) void fetchQuota(false);
  };

  return (
    <div data-slot="composer-antigravity-quota" className="flex shrink-0 items-center">
      <Popover.Root onOpenChange={handleOpenChange}>
        <Popover.Trigger asChild>
          <button
            type="button"
            aria-label={t("antigravity.quotaTrigger")}
            title={t("antigravity.quotaTrigger")}
            className={cn(
              "inline-flex size-7 items-center justify-center rounded-full text-muted-foreground transition-colors hover:bg-accent/70 hover:text-foreground data-[state=open]:bg-accent/70 data-[state=open]:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50",
              isLow && "text-red-500 hover:text-red-500 dark:text-red-400",
              isMedium && "text-amber-500 hover:text-amber-500 dark:text-amber-400",
              loading && !hasFraction && "animate-pulse motion-reduce:animate-none",
            )}
          >
            <svg viewBox="0 0 14 14" className="size-3.5 -rotate-90" aria-hidden>
              <circle
                cx="7"
                cy="7"
                r="5"
                fill="none"
                strokeWidth="2"
                className="stroke-current opacity-[0.18]"
              />
              <circle
                cx="7"
                cy="7"
                r="5"
                fill="none"
                strokeWidth="2"
                strokeLinecap="round"
                className="stroke-current transition-[stroke-dashoffset] duration-200 motion-reduce:transition-none"
                opacity={hasFraction ? 1 : 0.35}
                strokeDasharray={circumference}
                strokeDashoffset={hasFraction ? circumference * (1 - clamped) : circumference * 0.65}
              />
            </svg>
          </button>
        </Popover.Trigger>
        <Popover.Portal>
          <Popover.Content
            side="top"
            align="start"
            sideOffset={8}
            collisionPadding={12}
            className="z-50 w-72 rounded-2xl border border-foreground/10 bg-popover p-3.5 text-popover-foreground shadow-xl origin-(--radix-popover-content-transform-origin) animate-in fade-in-0 zoom-in-95 duration-150 data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=closed]:zoom-out-95 motion-reduce:animate-none"
          >
            <div className="flex items-center justify-between gap-2 pb-2.5 border-b border-border/70">
              <div className="flex min-w-0 items-center gap-2">
                <ProviderLogo name="Google Antigravity" baseUrl="https://antigravity.google" />
                <div className="flex min-w-0 flex-col">
                  <div className="flex items-center gap-1.5">
                    <span className="truncate text-xs font-semibold text-foreground">{t("antigravity.quotaTitle")}</span>
                    {quota?.planTier && (
                      <span className="rounded-full border border-border bg-muted px-1.5 py-0.5 text-[10px] font-medium leading-none text-muted-foreground">
                        {quota.planTier}
                      </span>
                    )}
                  </div>
                  {percent !== undefined && (
                    <span className={cn(
                      "text-[11px] tabular-nums text-muted-foreground",
                      isLow && "text-red-500 dark:text-red-400",
                    )}>
                      {t("antigravity.quotaRemainingSummary", { percent })}
                    </span>
                  )}
                </div>
              </div>
              <button
                type="button"
                disabled={loading}
                aria-label={t("antigravity.quotaRefresh")}
                title={t("antigravity.quotaRefresh")}
                onClick={() => void fetchQuota(true)}
                className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-foreground disabled:opacity-50"
              >
                <RefreshCw className={cn("size-3.5", loading && "animate-spin motion-reduce:animate-none")} />
              </button>
            </div>

            <div className="flex flex-col gap-2.5 py-2.5">
              {loading && !quota && (
                <p className="text-xs text-muted-foreground">{t("antigravity.quotaLoading")}</p>
              )}

              {quota && quota.buckets.length > 0 && quota.buckets.map((bucket) => {
                const frac = typeof bucket.remainingFraction === "number" ? clamp01(bucket.remainingFraction) : undefined;
                const pct = frac !== undefined ? Math.round(frac * 100) : undefined;
                const bucketLow = frac !== undefined && frac <= 0.2;
                const bucketMid = frac !== undefined && frac > 0.2 && frac <= 0.5;
                const resetLabel = formatResetCountdown(bucket, locale);
                return (
                  <div key={bucket.id} className="flex flex-col gap-1">
                    <div className="flex items-baseline justify-between gap-2 text-xs tabular-nums">
                      <span className="truncate font-medium text-foreground">
                        {bucket.label}
                        {bucket.windowLabel ? ` · ${bucket.windowLabel}` : ""}
                      </span>
                      <span className={cn(
                        "shrink-0 font-medium",
                        bucketLow ? "text-red-500 dark:text-red-400" : bucketMid ? "text-amber-500 dark:text-amber-400" : "text-foreground",
                      )}>
                        {pct !== undefined
                          ? `${pct}%`
                          : bucket.remainingAmount !== undefined
                            ? String(bucket.remainingAmount)
                            : "--"}
                      </span>
                    </div>
                    {frac !== undefined && (
                      <div className="h-1.5 w-full overflow-hidden rounded-full bg-muted">
                        <div
                          className={cn(
                            "h-full rounded-full transition-[width] duration-200",
                            bucketLow ? "bg-red-500 dark:bg-red-400" : bucketMid ? "bg-amber-500 dark:bg-amber-400" : "bg-foreground/80",
                          )}
                          style={{ width: `${Math.max(frac > 0 ? 3 : 0, Math.round(frac * 100))}%` }}
                        />
                      </div>
                    )}
                    {resetLabel && (
                      <span className="text-[11px] text-muted-foreground">{resetLabel}</span>
                    )}
                  </div>
                );
              })}

              {quota && quota.buckets.length === 0 && quota.rawText && (
                <pre className="max-h-36 overflow-auto whitespace-pre-wrap break-words rounded-lg bg-muted/60 p-2 font-mono text-[11px] leading-relaxed text-foreground/85">
                  {quota.rawText}
                </pre>
              )}

              {quota?.credits && quota.credits.available !== undefined && (
                <div className="flex items-center justify-between rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1.5 text-xs tabular-nums">
                  <span className="text-muted-foreground">{t("antigravity.quotaCredits")}</span>
                  <span className="font-medium text-foreground">{quota.credits.available}</span>
                </div>
              )}

              {error && (
                <p className="text-xs leading-relaxed text-red-500 dark:text-red-400">{error}</p>
              )}

              {!loading && !error && (!quota || (!quota.buckets.length && !quota.rawText)) && (
                <p className="text-xs text-muted-foreground">{t("antigravity.quotaEmpty")}</p>
              )}
            </div>

            {(quota?.email || quota?.fetchedAt) && (
              <div className="flex items-center justify-between gap-2 border-t border-border/70 pt-2 text-[11px] text-muted-foreground tabular-nums">
                <span className="truncate">{quota.email || t("antigravity.quotaSource")}</span>
                {quota.fetchedAt > 0 && (
                  <span className="shrink-0">{t("antigravity.quotaUpdatedAt", { time: formatUpdatedTime(quota.fetchedAt, locale) })}</span>
                )}
              </div>
            )}
          </Popover.Content>
        </Popover.Portal>
      </Popover.Root>
    </div>
  );
};
