import { useCallback, useEffect, useId, useMemo, useRef, useState, type FC } from "react";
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
const RING_VIEWBOX_SIZE = 20;
const RING_CENTER = RING_VIEWBOX_SIZE / 2;
const OUTER_RING_RADIUS = 8;
const INNER_RING_RADIUS = 4.5;
const RING_STROKE_WIDTH = 2;
const OUTER_CIRCUMFERENCE = 2 * Math.PI * OUTER_RING_RADIUS;
const INNER_CIRCUMFERENCE = 2 * Math.PI * INNER_RING_RADIUS;

export interface AntigravityDualQuotaBuckets {
  fiveHour?: AntigravityQuotaBucket;
  weekly?: AntigravityQuotaBucket;
  primary?: AntigravityQuotaBucket;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function pickLowestRemaining(buckets: readonly AntigravityQuotaBucket[]): AntigravityQuotaBucket | undefined {
  if (buckets.length === 0) return undefined;
  return buckets.reduce((min, cur) => ((cur.remainingFraction ?? 1) < (min.remainingFraction ?? 1) ? cur : min));
}

function selectModelQuotaPool(
  buckets: readonly AntigravityQuotaBucket[],
  modelId: string,
): AntigravityQuotaBucket[] {
  const withFraction = buckets.filter((item) => typeof item.remainingFraction === "number" && !item.disabled);
  if (withFraction.length === 0) return buckets.length > 0 ? [buckets[0]] : [];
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
    if (matched.length > 0) return matched;
  }

  const geminiGroup = withFraction.filter((item) => /gemini/i.test(`${item.id} ${item.label}`));
  return geminiGroup.length > 0 ? geminiGroup : withFraction;
}

function isFiveHourBucket(bucket: AntigravityQuotaBucket): boolean {
  const hay = `${bucket.windowLabel ?? ""} ${bucket.id} ${bucket.label}`;
  return /(?:^|[^a-z0-9])5\s*h(?:$|[^a-z0-9])|5\s*hour|five\s*hour/i.test(hay);
}

function isWeeklyBucket(bucket: AntigravityQuotaBucket): boolean {
  const hay = `${bucket.windowLabel ?? ""} ${bucket.id} ${bucket.label}`;
  return /week|(?:^|[^a-z0-9])7\s*d(?:ay)?s?(?:$|[^a-z0-9])/i.test(hay);
}

/** 为当前选中的 Antigravity 模型挑选最具代表性的额度分组（优先按模型名匹配，回退取最低剩余比例）。 */
export function selectPrimaryQuotaBucket(
  buckets: readonly AntigravityQuotaBucket[],
  modelId: string,
): AntigravityQuotaBucket | undefined {
  return pickLowestRemaining(selectModelQuotaPool(buckets, modelId));
}

/** 为当前选中的 Antigravity 模型拆分 5h 与周额度分组（外环 5h，内环周额度）。 */
export function selectDualQuotaBuckets(
  buckets: readonly AntigravityQuotaBucket[],
  modelId: string,
): AntigravityDualQuotaBuckets {
  const pool = selectModelQuotaPool(buckets, modelId);
  const fiveHour = pickLowestRemaining(pool.filter(isFiveHourBucket));
  const weekly = pickLowestRemaining(pool.filter(isWeeklyBucket));
  const primary = pickLowestRemaining(pool);
  return { fiveHour, weekly, primary };
}

export type QuotaRingStage = "high" | "medium" | "low";

export const INNER_RING_GRADIENTS: Record<QuotaRingStage, readonly [string, string]> = {
  // 高额度（>50%）：青绿到湖蓝，与外圈中性色区分
  high: ["#34d399", "#22d3ee"],
  // 中额度（20%-50%）：天蓝到靛蓝，与外圈琥珀色区分
  medium: ["#38bdf8", "#818cf8"],
  // 低额度（<=20%）：亮紫到洋红，与外圈红色区分
  low: ["#a855f7", "#ec4899"],
};

export function resolveQuotaRingStage(fraction: number | undefined): QuotaRingStage {
  if (typeof fraction !== "number") return "high";
  const clamped = clamp01(fraction);
  if (clamped <= 0.2) return "low";
  if (clamped <= 0.5) return "medium";
  return "high";
}

function outerQuotaStrokeClass(fraction: number | undefined): string {
  const stage = resolveQuotaRingStage(fraction);
  if (stage === "low") return "stroke-red-500 dark:stroke-red-400";
  if (stage === "medium") return "stroke-amber-500 dark:stroke-amber-400";
  return "stroke-current";
}

function renderQuotaRing(
  radius: number,
  circumference: number,
  fraction: number | undefined,
  showPlaceholder: boolean,
  ringKey: string,
  stroke: { className?: string; url?: string },
) {
  const hasFraction = typeof fraction === "number";
  const clamped = hasFraction ? clamp01(fraction) : 0;
  const isDepleted = hasFraction && clamped === 0;
  const progressOpacity = hasFraction ? (clamped > 0 ? 1 : 0) : (showPlaceholder ? 0.35 : 0);
  const dashOffset = hasFraction ? circumference * (1 - clamped) : circumference * 0.65;
  const trackOpacity = stroke.url ? (isDepleted ? 0.35 : 0.24) : (isDepleted ? 0.28 : 0.18);
  return (
    <g key={ringKey} data-ring={ringKey}>
      <circle
        cx={RING_CENTER}
        cy={RING_CENTER}
        r={radius}
        fill="none"
        strokeWidth={RING_STROKE_WIDTH}
        stroke={stroke.url}
        opacity={trackOpacity}
        className={stroke.url ? undefined : stroke.className}
      />
      <circle
        cx={RING_CENTER}
        cy={RING_CENTER}
        r={radius}
        fill="none"
        strokeWidth={RING_STROKE_WIDTH}
        strokeLinecap="round"
        stroke={stroke.url}
        className={cn(!stroke.url && stroke.className, "transition-[stroke-dashoffset] duration-200 motion-reduce:transition-none")}
        opacity={progressOpacity}
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
      />
    </g>
  );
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
  const rawRingId = useId();
  const innerGradientId = `ag-quota-weekly-${rawRingId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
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

  const { fiveHour, weekly, primary } = quota?.buckets.length
    ? selectDualQuotaBuckets(quota.buckets, selectedModelId ?? "")
    : {};
  const remainingFraction = primary?.remainingFraction;
  const hasFraction = typeof remainingFraction === "number";
  const clamped = hasFraction ? clamp01(remainingFraction) : 0;
  const percent = hasFraction ? Math.round(clamped * 100) : undefined;
  const isLow = hasFraction && clamped <= 0.2;
  // 外圈展示 5h 额度，内圈展示周额度；若当前数据未区分窗口则外圈回退主分组额度。
  const outerFraction = (fiveHour ?? (!weekly ? primary : undefined))?.remainingFraction;
  const innerFraction = weekly?.remainingFraction;
  const hasAnyRingFraction = typeof outerFraction === "number" || typeof innerFraction === "number";
  const [innerGradientStart, innerGradientEnd] = INNER_RING_GRADIENTS[resolveQuotaRingStage(innerFraction)];
  const useInnerGradient = typeof innerFraction === "number" || !hasAnyRingFraction;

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
              loading && !hasAnyRingFraction && "animate-pulse motion-reduce:animate-none",
            )}
          >
            <svg viewBox={`0 0 ${RING_VIEWBOX_SIZE} ${RING_VIEWBOX_SIZE}`} className="size-5 -rotate-90" aria-hidden>
              <defs>
                <linearGradient
                  id={innerGradientId}
                  gradientUnits="userSpaceOnUse"
                  x1={RING_CENTER + INNER_RING_RADIUS}
                  y1={RING_CENTER - INNER_RING_RADIUS}
                  x2={RING_CENTER - INNER_RING_RADIUS}
                  y2={RING_CENTER + INNER_RING_RADIUS}
                >
                  <stop offset="0%" stopColor={innerGradientStart} />
                  <stop offset="100%" stopColor={innerGradientEnd} />
                </linearGradient>
              </defs>
              {renderQuotaRing(OUTER_RING_RADIUS, OUTER_CIRCUMFERENCE, outerFraction, !hasAnyRingFraction, "5h", {
                className: outerQuotaStrokeClass(outerFraction),
              })}
              {renderQuotaRing(INNER_RING_RADIUS, INNER_CIRCUMFERENCE, innerFraction, !hasAnyRingFraction, "weekly", useInnerGradient
                ? { url: `url(#${innerGradientId})` }
                : { className: "stroke-current" })}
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
