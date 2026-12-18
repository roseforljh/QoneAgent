import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type {
  AntigravityCreditsInfo,
  AntigravityQuotaBucket,
  AntigravityQuotaInfo,
} from "@qone/protocol";
import { googleVerificationUrl } from "@qone/protocol";
import { resolveAntigravityChildEnv } from "./proxy-env.js";

const execFileAsync = promisify(execFile);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function readNumber(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const cleaned = value.trim().replace(/%$/, "");
    const parsed = Number(cleaned);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function readFraction(record: Record<string, unknown>): number | undefined {
  const direct = readNumber(
    record.remaining_fraction
    ?? record.remainingFraction
    ?? record.fraction_remaining
    ?? record.fractionRemaining,
  );
  if (direct !== undefined) return clamp01(direct > 1 && direct <= 100 ? direct / 100 : direct);

  const percent = readNumber(
    record.remaining_percentage
    ?? record.remainingPercentage
    ?? record.remaining_percent
    ?? record.remainingPercent
    ?? record.percent_remaining
    ?? record.percentRemaining,
  );
  if (percent !== undefined) return clamp01(percent > 1 ? percent / 100 : percent);

  const usedFraction = readNumber(record.used_fraction ?? record.usedFraction);
  if (usedFraction !== undefined) return clamp01(1 - (usedFraction > 1 && usedFraction <= 100 ? usedFraction / 100 : usedFraction));

  const usedPercent = readNumber(record.used_percentage ?? record.usedPercentage ?? record.used_percent ?? record.usedPercent);
  if (usedPercent !== undefined) return clamp01(1 - (usedPercent > 1 ? usedPercent / 100 : usedPercent));

  const remaining = readNumber(record.remaining ?? record.remaining_amount ?? record.remainingAmount);
  const limit = readNumber(record.limit ?? record.total ?? record.max ?? record.quota_limit ?? record.quotaLimit);
  if (remaining !== undefined && limit !== undefined && limit > 0) {
    return clamp01(remaining / limit);
  }
  return undefined;
}

function clamp01(value: number): number {
  return Math.max(0, Math.min(1, value));
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function humanizeBucketId(id: string): string {
  return id
    .replace(/[_-]+/g, " ")
    .replace(/\b\w/g, (ch) => ch.toUpperCase());
}

function readValidResetTime(value: unknown): string | undefined {
  const raw = readString(value);
  if (!raw) return undefined;
  const ms = Date.parse(raw);
  // 官方对尚未消耗的额度分组会返回 1970-01-01T00:00:00Z 占位时间，过滤掉避免界面误显示过期倒计时。
  if (Number.isFinite(ms) && ms < Date.UTC(2000, 0, 1)) return undefined;
  return raw;
}

function parseBucketObject(id: string, record: Record<string, unknown>, groupName?: string): AntigravityQuotaBucket | undefined {
  const remainingFraction = readFraction(record);
  const remainingAmount = readNumber(record.remaining_amount ?? record.remainingAmount);
  const resetTime = readValidResetTime(record.reset_time ?? record.resetTime ?? record.resets_at ?? record.resetsAt);
  const resetInSeconds = readNumber(record.reset_in_seconds ?? record.resetInSeconds ?? record.reset_seconds ?? record.resetSeconds);
  const disabled = typeof record.disabled === "boolean" ? record.disabled : undefined;
  if (remainingFraction === undefined && remainingAmount === undefined && !resetTime && resetInSeconds === undefined) {
    return undefined;
  }
  const bucketId = readString(record.id ?? record.bucket_id ?? record.bucketId ?? record.key ?? record.model_group ?? record.modelGroup) ?? id;
  const rawLabel = readString(record.label ?? record.display_name ?? record.displayName ?? record.name ?? record.group ?? record.title)
    ?? humanizeBucketId(bucketId);
  const windowLabel = readString(record.window ?? record.window_label ?? record.windowLabel ?? record.period ?? record.interval);
  const label = groupName
    ? (windowLabel ? groupName : `${groupName} · ${rawLabel}`)
    : rawLabel;
  return {
    id: bucketId,
    label,
    ...(remainingFraction !== undefined ? { remainingFraction } : {}),
    ...(remainingAmount !== undefined ? { remainingAmount } : {}),
    ...(resetTime ? { resetTime } : {}),
    ...(resetInSeconds !== undefined ? { resetInSeconds: Math.max(0, Math.round(resetInSeconds)) } : {}),
    ...(windowLabel ? { windowLabel } : {}),
    ...(disabled !== undefined ? { disabled } : {}),
  };
}

function extractBucketsFromValue(value: unknown, buckets: AntigravityQuotaBucket[], seen: Set<string>, groupName?: string): void {
  if (!value) return;
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) {
      const entry = asRecord(value[i]);
      if (!entry) continue;
      const parsed = parseBucketObject(`quota-${i + 1}`, entry, groupName);
      if (parsed && !seen.has(parsed.id)) {
        seen.add(parsed.id);
        buckets.push(parsed);
      } else {
        const nestedGroup = readString(entry.name ?? entry.label ?? entry.title) ?? groupName;
        extractBucketsFromValue(entry.windows ?? entry.buckets ?? entry.quotas ?? entry.limits, buckets, seen, nestedGroup);
      }
    }
    return;
  }
  const record = asRecord(value);
  if (!record) return;

  for (const key of ["quotas", "quota", "buckets", "groups", "model_quotas", "modelQuotas", "limits", "items"]) {
    if (record[key] !== undefined) {
      extractBucketsFromValue(record[key], buckets, seen, groupName);
    }
  }
  if (buckets.length > 0) return;

  // Map 形式：{ "gemini-weekly": { remaining_fraction: 0.93, reset_time: "..." } }
  for (const [key, entry] of Object.entries(record)) {
    const entryObj = asRecord(entry);
    if (!entryObj) continue;
    const parsed = parseBucketObject(key, entryObj, groupName);
    if (parsed && !seen.has(parsed.id)) {
      seen.add(parsed.id);
      buckets.push(parsed);
    }
  }
}

/** 回退解析官方 print-mode 的纯文本或制表符（TSV）额度输出。 */
function parseBucketsFromText(text: string): AntigravityQuotaBucket[] {
  const buckets: AntigravityQuotaBucket[] = [];
  const seen = new Set<string>();
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^[-=]+$/.test(line)) continue;
    const percentMatch = line.match(/(\d+(?:\.\d+)?)\s*%/);
    if (!percentMatch) continue;
    const pct = Number(percentMatch[1]);
    if (!Number.isFinite(pct) || pct < 0 || pct > 100) continue;

    const cols = line.split("\t").map((col) => col.trim()).filter(Boolean);
    const label = (cols.length >= 2 ? cols[0] : line.slice(0, percentMatch.index).replace(/[:|\-·]+$/g, "").trim()) || `Quota ${buckets.length + 1}`;
    const id = label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "") || `quota-${buckets.length + 1}`;
    if (seen.has(id)) continue;
    seen.add(id);

    const isoMatch = line.match(/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z?)\b/);
    const isUsed = /\bused\b|已用/i.test(line) && !/\bremaining\b|\bleft\b|剩余/i.test(line);
    const fraction = clamp01(isUsed ? 1 - pct / 100 : pct / 100);
    buckets.push({
      id,
      label,
      remainingFraction: fraction,
      ...(isoMatch ? { resetTime: isoMatch[1] } : {}),
    });
  }
  return buckets;
}

function tryParseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  try {
    return JSON.parse(trimmed);
  } catch {
    const lines = trimmed.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).reverse();
    for (const line of lines) {
      if (!line.startsWith("{") && !line.startsWith("[")) continue;
      try { return JSON.parse(line); } catch { /* continue */ }
    }
    return undefined;
  }
}

/** 解析 `agy -p "/usage" --output-format json` 的标准输出为统一额度信息。 */
export function parseAntigravityUsageOutput(raw: string, now: number = Date.now()): AntigravityQuotaInfo {
  const parsed = tryParseJson(raw);
  const root = asRecord(parsed);
  // Extract the full link before the raw-text fallback truncates it or mistakes URL escapes for percentages.
  const verificationUrl = googleVerificationUrl(readString(root?.error) ?? readString(root?.response) ?? raw);
  if (verificationUrl) return { available: false, buckets: [], fetchedAt: now, verificationUrl };

  if (root && String(root.status ?? "").toUpperCase() === "ERROR") {
    return {
      available: false,
      buckets: [],
      fetchedAt: now,
      error: readString(root.error) ?? "Failed to query Antigravity quota",
    };
  }

  let payload: unknown = parsed;
  let responseText: string | undefined;
  if (root) {
    const commandData = asRecord(root.command)?.data;
    if (commandData !== undefined) payload = commandData;
    else if (root.structured_output !== undefined) payload = root.structured_output;
    else if (root.data !== undefined) payload = root.data;
    else if (root.result !== undefined) payload = root.result;
    if (typeof root.response === "string" && root.response.trim()) {
      responseText = root.response.trim();
      const nested = tryParseJson(responseText);
      if (nested !== undefined && commandData === undefined) payload = nested;
    }
  }

  const buckets: AntigravityQuotaBucket[] = [];
  const seen = new Set<string>();
  extractBucketsFromValue(payload, buckets, seen);
  if (buckets.length === 0 && root && payload !== root) {
    extractBucketsFromValue(root, buckets, seen);
  }
  if (buckets.length === 0) {
    buckets.push(...parseBucketsFromText(responseText ?? raw));
  }

  const payloadObj = asRecord(payload);
  const planTier = readString(payloadObj?.plan_tier ?? payloadObj?.planTier ?? payloadObj?.tier ?? root?.plan_tier ?? root?.planTier);
  const email = readString(payloadObj?.email ?? root?.email);
  const fallbackRawText = buckets.length === 0 ? (responseText ?? raw.trim()).slice(0, 400) || undefined : undefined;

  return {
    available: buckets.length > 0 || Boolean(fallbackRawText),
    buckets,
    ...(planTier ? { planTier } : {}),
    ...(email ? { email } : {}),
    fetchedAt: now,
    ...(fallbackRawText ? { rawText: fallbackRawText } : {}),
  };
}

/** 解析 `agy -p "/credits" --output-format json` 输出中的 AI Credits 余额。 */
export function parseAntigravityCreditsOutput(raw: string): AntigravityCreditsInfo | undefined {
  const parsed = tryParseJson(raw);
  const root = asRecord(parsed);
  if (root && String(root.status ?? "").toUpperCase() === "ERROR") return undefined;

  let payload: unknown = parsed;
  let responseText: string | undefined;
  if (root) {
    const commandData = asRecord(root.command)?.data;
    if (commandData !== undefined) payload = commandData;
    else if (root.structured_output !== undefined) payload = root.structured_output;
    else if (root.data !== undefined) payload = root.data;
    if (typeof root.response === "string" && root.response.trim()) {
      responseText = root.response.trim();
      const nested = tryParseJson(responseText);
      if (nested !== undefined && commandData === undefined) payload = nested;
    }
  }

  const obj = asRecord(payload) ?? root;
  if (obj) {
    const nested = asRecord(obj.credits) ?? obj;
    const available = readNumber(nested.available ?? nested.remaining ?? nested.balance ?? nested.available_credits ?? nested.remaining_credits ?? nested.availableCredits ?? nested.remainingCredits);
    const used = readNumber(nested.used ?? nested.consumed ?? nested.used_credits ?? nested.usedCredits);
    const enabled = typeof nested.enabled === "boolean"
      ? nested.enabled
      : typeof nested.useG1Credits === "boolean"
        ? nested.useG1Credits
        : undefined;
    if (available !== undefined || used !== undefined || enabled !== undefined) {
      return {
        ...(available !== undefined ? { available } : {}),
        ...(used !== undefined ? { used } : {}),
        ...(enabled !== undefined ? { enabled } : {}),
      };
    }
  }

  const text = (responseText ?? raw).trim();
  const numMatch = text.match(/(?:available|remaining|balance|credits?|余额|剩余)\D{0,12}(\d+(?:\.\d+)?)/i);
  if (numMatch) {
    const value = Number(numMatch[1]);
    if (Number.isFinite(value)) return { available: value };
  }
  return undefined;
}

async function runAgyPrintCommand(binaryPath: string, slashPrompt: string): Promise<{ ok: boolean; stdout: string; stderr: string; exitCode: number }> {
  const isWindowsBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binaryPath);
  const cliArgs = ["-p", slashPrompt, "--output-format", "json"];
  const file = isWindowsBatch ? (process.env.ComSpec || "cmd.exe") : binaryPath;
  const args = isWindowsBatch ? ["/d", "/s", "/c", binaryPath, ...cliArgs] : cliArgs;
  try {
    const { env } = await resolveAntigravityChildEnv();
    const { stdout, stderr } = await execFileAsync(file, args, {
      env,
      timeout: 15_000,
      windowsHide: true,
      maxBuffer: 1024 * 1024,
    });
    return { ok: true, stdout: String(stdout ?? ""), stderr: String(stderr ?? ""), exitCode: 0 };
  } catch (error) {
    const err = error as { stdout?: unknown; stderr?: unknown; code?: unknown; message?: string };
    return {
      ok: false,
      stdout: String(err.stdout ?? ""),
      stderr: String(err.stderr ?? err.message ?? ""),
      exitCode: typeof err.code === "number" ? err.code : 1,
    };
  }
}

/** 仅调用官方 `agy -p "/usage" --output-format json` 查询模型额度（单进程，不并发拉起 /credits 抢资源）。 */
export async function queryAntigravityUsage(binaryPath: string): Promise<AntigravityQuotaInfo> {
  const usageRun = await runAgyPrintCommand(binaryPath, "/usage");
  const now = Date.now();
  const usageSource = usageRun.stdout.trim() || usageRun.stderr.trim();
  if (!usageRun.ok && usageRun.stderr && usageRun.stdout) {
    const verificationUrl = googleVerificationUrl(usageRun.stderr);
    if (verificationUrl) return { available: false, buckets: [], fetchedAt: now, verificationUrl };
  }
  return usageSource
    ? parseAntigravityUsageOutput(usageSource, now)
    : {
        available: false,
        buckets: [],
        fetchedAt: now,
        error: usageRun.ok ? "Empty response from agy /usage" : (usageRun.stderr.trim() || `agy /usage exited with code ${usageRun.exitCode}`),
      };
}

/** 独立低频查询官方 AI Credits 余额（不阻塞主额度刷新）。 */
export async function queryAntigravityCredits(binaryPath: string): Promise<AntigravityCreditsInfo | undefined> {
  const creditsRun = await runAgyPrintCommand(binaryPath, "/credits");
  if (!creditsRun.ok) return undefined;
  const creditsSource = creditsRun.stdout.trim() || creditsRun.stderr.trim();
  return creditsSource ? parseAntigravityCreditsOutput(creditsSource) : undefined;
}

/** 兼容入口：单次查询模型额度与 AI Credits。 */
export async function queryAntigravityQuota(binaryPath: string): Promise<AntigravityQuotaInfo> {
  const usage = await queryAntigravityUsage(binaryPath);
  const credits = await queryAntigravityCredits(binaryPath).catch(() => undefined);
  return {
    ...usage,
    ...(credits ? { credits } : {}),
  };
}
