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
import { useCopyToClipboard } from "../../hooks/use-copy-to-clipboard";

const HOVER_STALE_MS = 30_000;
const RING_VIEWBOX_SIZE = 20;
const RING_CENTER = RING_VIEWBOX_SIZE / 2;
// 外环 7..9、内环 3.5..5.5，环间留 1.5px 呼吸缝。
const OUTER_RING_RADIUS = 8;
const INNER_RING_RADIUS = 4.5;
const RING_STROKE_WIDTH = 2;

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

/** 账号列表按 CLI 返回的模型组分行，同一行只展示该组的 5h 和周额度。 */
export function groupAccountQuotaBuckets(buckets: readonly AntigravityQuotaBucket[]) {
  const groups = new Map<string, AntigravityDualQuotaBuckets>();
  for (const bucket of buckets) {
    if (bucket.disabled || typeof bucket.remainingFraction !== "number") continue;
    const group = groups.get(bucket.label) ?? {};
    if (isFiveHourBucket(bucket)) group.fiveHour = bucket;
    else if (isWeeklyBucket(bucket)) group.weekly = bucket;
    else continue;
    groups.set(bucket.label, group);
  }
  return groups;
}

export type QuotaRingStage = "high" | "medium" | "low";

export type QuotaRingKind = "5h" | "weekly";

// 两环同属冷色系：5h 蓝→紫、周额度青→翠绿；额度吃紧时统一转为琥珀/玫红警示。
const RING_GRADIENTS: Record<QuotaRingKind, readonly [string, string]> = {
  "5h": ["#3b82f6", "#8b5cf6"],
  weekly: ["#22d3ee", "#34d399"],
};
const MEDIUM_GRADIENT = ["#fbbf24", "#f97316"] as const;
const LOW_GRADIENT = ["#fb7185", "#ef4444"] as const;

/** 按环类型与剩余比例给出渐变起止色。 */
export function resolveRingGradient(kind: QuotaRingKind, fraction: number | undefined): readonly [string, string] {
  const stage = resolveQuotaRingStage(fraction);
  if (stage === "low") return LOW_GRADIENT;
  if (stage === "medium") return MEDIUM_GRADIENT;
  return RING_GRADIENTS[kind];
}

export function resolveQuotaRingStage(fraction: number | undefined): QuotaRingStage {
  if (typeof fraction !== "number") return "high";
  const clamped = clamp01(fraction);
  if (clamped <= 0.2) return "low";
  if (clamped <= 0.5) return "medium";
  return "high";
}

function renderQuotaRing(
  radius: number,
  fraction: number | undefined,
  showPlaceholder: boolean,
  kind: QuotaRingKind,
  gradientId: string,
) {
  const circumference = 2 * Math.PI * radius;
  const hasFraction = typeof fraction === "number";
  const clamped = hasFraction ? clamp01(fraction) : 0;
  const progressOpacity = hasFraction ? (clamped > 0 ? 1 : 0) : (showPlaceholder ? 0.4 : 0);
  const dashOffset = hasFraction ? circumference * (1 - clamped) : circumference * 0.7;
  const [start, end] = resolveRingGradient(kind, fraction);
  return (
    <g key={kind} data-ring={kind}>
      <defs>
        <linearGradient
          id={gradientId}
          gradientUnits="userSpaceOnUse"
          x1={RING_CENTER}
          y1={RING_CENTER - radius}
          x2={RING_CENTER}
          y2={RING_CENTER + radius}
        >
          <stop offset="0%" stopColor={start} />
          <stop offset="100%" stopColor={end} />
        </linearGradient>
      </defs>
      {/* 底轨用同色低透明度，与进度弧同色系，避免灰轨与彩弧割裂。 */}
      <circle cx={RING_CENTER} cy={RING_CENTER} r={radius} fill="none" strokeWidth={RING_STROKE_WIDTH} stroke={`url(#${gradientId})`} opacity={0.2} />
      <circle
        cx={RING_CENTER}
        cy={RING_CENTER}
        r={radius}
        fill="none"
        strokeWidth={RING_STROKE_WIDTH}
        strokeLinecap="round"
        stroke={`url(#${gradientId})`}
        className="transition-[stroke-dashoffset,opacity] duration-500 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none"
        opacity={progressOpacity}
        strokeDasharray={circumference}
        strokeDashoffset={dashOffset}
      />
    </g>
  );
}

export function formatResetCountdown(bucket: AntigravityQuotaBucket, locale: string): string | undefined {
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
  const ringIdPrefix = `ag-quota-${rawRingId.replace(/[^a-zA-Z0-9_-]/g, "")}`;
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
  const { isCopied, copyToClipboard } = useCopyToClipboard();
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
    if (!selectedModelId || !isAntigravity || !connected) return;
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
            <svg
              width={RING_VIEWBOX_SIZE}
              height={RING_VIEWBOX_SIZE}
              viewBox={`0 0 ${RING_VIEWBOX_SIZE} ${RING_VIEWBOX_SIZE}`}
              shapeRendering="geometricPrecision"
              className="size-5 shrink-0"
              aria-hidden
            >
              {/* 在 SVG 矢量坐标内旋转起点到 12 点钟，避免 CSS transform 触发栅格化模糊。 */}
              <g transform={`rotate(-90 ${RING_CENTER} ${RING_CENTER})`}>
                {renderQuotaRing(OUTER_RING_RADIUS, outerFraction, !hasAnyRingFraction, "5h", `${ringIdPrefix}-5h`)}
                {renderQuotaRing(INNER_RING_RADIUS, innerFraction, !hasAnyRingFraction, "weekly", `${ringIdPrefix}-weekly`)}
              </g>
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
                // 进度条与对应圆环同色，弹窗与圆环一眼对应。
                const [barStart, barEnd] = resolveRingGradient(isWeeklyBucket(bucket) ? "weekly" : "5h", frac);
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
                          className="h-full rounded-full transition-[width] duration-500 ease-[cubic-bezier(.22,1,.36,1)] motion-reduce:transition-none"
                          style={{ width: `${Math.max(frac > 0 ? 3 : 0, Math.round(frac * 100))}%`, backgroundImage: `linear-gradient(90deg, ${barStart}, ${barEnd})` }}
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

              {quota?.verificationUrl && (
                <button type="button" className="text-xs font-medium underline" onClick={() => copyToClipboard(quota.verificationUrl!)}>
                  {isCopied ? t("chat.messageCopied") : t("antigravity.copyVerification")}
                </button>
              )}
              {!loading && !error && !quota?.verificationUrl && (!quota || (!quota.buckets.length && !quota.rawText)) && (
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
