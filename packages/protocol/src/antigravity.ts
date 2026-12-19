import { z } from "zod";
import type { RunThinkingLevel } from "./index";

export const ANTIGRAVITY_PROVIDER_ID = "antigravity";

/**
 * Context window Antigravity grants each model. agy's ACP usage_update reports the base model's 1M
 * window (1_048_576) for every model; models whose Antigravity window is documented smaller are listed
 * here. Source: https://antigravity.google/docs/models ("Gemini 4 Neon … Context window: Up to 512K tokens").
 */
const ANTIGRAVITY_DOCUMENTED_CONTEXT_WINDOWS: Record<string, number> = {
  "gemini-4-neon": 524_288,
};

/** Context window for an Antigravity model id, with or without the `antigravity/` prefix. */
export function antigravityContextWindow(modelId: string): number {
  const id = modelId.startsWith(`${ANTIGRAVITY_PROVIDER_ID}/`) ? modelId.slice(ANTIGRAVITY_PROVIDER_ID.length + 1) : modelId;
  return ANTIGRAVITY_DOCUMENTED_CONTEXT_WINDOWS[id] ?? 1_048_576;
}

/** A verification challenge is not an OAuth callback. Preserve Google's signed query and target account. */
export function antigravityVerificationLink(link: unknown, email?: string): string | undefined {
  if (typeof link !== "string" || !URL.canParse(link)) return;
  const url = new URL(link);
  if (url.username || url.password || !["https://accounts.google.com", "https://myaccount.google.com", "https://antigravity.google"].includes(url.origin)) return;
  if (/^\/(?:o\/oauth2|oauth-callback)(?:\/|$)/i.test(url.pathname) || url.searchParams.has("code")) return;
  if (email && url.hostname.endsWith(".google.com")) {
    const params = url.searchParams;
    if (/^\d*$/.test(params.get("authuser") ?? "")) params.set("authuser", email);
    for (const key of ["login_hint", "Email"]) if (!params.get(key)) params.set(key, email);
  }
  return url.href;
}

/** agy 1.6 prints “Verify account: <url>” on stderr before exiting. Never reuse the OAuth URL. */
export function googleVerificationUrl(output: string, email?: string): string | undefined {
  const link = /(?:verify (?:your )?account(?: in your browser)?(?: to continue)?|verification[_ ]?(?:link|url)|validation[_ ]?url)["']?\s*[:=]\s*["']?(https:\/\/[^\s<>"']+)/i.exec(output)?.[1]
    ?? /(?:VALIDATION_REQUIRED|verify your account to continue\.)\s+(https:\/\/[^\s<>"']+)/i.exec(output)?.[1];
  if (link) return antigravityVerificationLink(link, email);
  if (/VALIDATION_REQUIRED|verify your account/i.test(output)) {
    for (const [candidate] of output.matchAll(/https:\/\/accounts\.google\.com\/(?:signin|v\d+\/signin|verify)\b[^\s<>"']*/gi)) {
      const url = antigravityVerificationLink(candidate, email);
      if (url) return url;
    }
  }
  return undefined;
}

export interface AntigravityAuthMethodInfo {
  id: string;
  name: string;
  description?: string;
  type?: string;
}

export interface AntigravityModelOption {
  id: string;
  label: string;
  description?: string;
  thinkingLevels?: RunThinkingLevel[];
}

export interface AntigravityConfig {
  enabled: boolean;
  binaryPath?: string;
  sandbox: boolean;
}

export interface AntigravityProgressInfo {
  requestId: string;
  stage: "manifest" | "downloading" | "verifying" | "installing" | "authenticating" | "syncing" | "done";
  message?: string;
  percent?: number;
  version?: string;
  /** Ephemeral links from agy; never part of the status snapshot. */
  loginUrl?: string;
  verificationUrl?: string;
  canRecheck?: boolean;
  plans?: string[];
}

export interface AntigravityStatusInfo {
  /** Only for the live response. Never persist a Google verification challenge. */
  verificationUrl?: string;
  installed: boolean;
  binaryPath?: string;
  installedVersion?: string;
  latestVersion?: string;
  updateAvailable: boolean;
  updateCheckError?: string;
  authenticated: boolean;
  authError?: string;
  canLogout?: boolean;
  planTier?: string;
  email?: string;
  authMethods: AntigravityAuthMethodInfo[];
  models: AntigravityModelOption[];
  currentModelId?: string;
  config: AntigravityConfig;
  /** Google accounts saved for one-click switching; the active one matches `email`. */
  accounts?: AntigravityAccountInfo[];
  lastCheckedAt: number;
}

export interface AntigravityAccountInfo {
  email: string;
  planTier?: string;
  addedAt: number;
  /** Last quota seen while this account was active. */
  quota?: { buckets: AntigravityQuotaBucket[]; fetchedAt: number };
}

export interface AntigravityQuotaBucket {
  id: string;
  label: string;
  remainingFraction?: number;
  remainingAmount?: number;
  resetTime?: string;
  resetInSeconds?: number;
  windowLabel?: string;
  disabled?: boolean;
}

export interface AntigravityCreditsInfo {
  available?: number;
  used?: number;
  enabled?: boolean;
  rawSummary?: string;
}

export interface AntigravityQuotaInfo {
  /** Only for the live response. Never persist a Google verification challenge. */
  verificationUrl?: string;
  available: boolean;
  buckets: AntigravityQuotaBucket[];
  credits?: AntigravityCreditsInfo;
  planTier?: string;
  email?: string;
  fetchedAt: number;
  error?: string;
  rawText?: string;
}

export type AntigravityCommand =
  | { type: "antigravity.status"; requestId: string; checkUpdate?: boolean; probeModels?: boolean; force?: boolean }
  | { type: "antigravity.install"; requestId: string }
  | { type: "antigravity.login"; requestId: string; methodId?: string }
  | { type: "antigravity.login.code"; requestId: string; code: string }
  | { type: "antigravity.login.plan"; requestId: string; index: number }
  | { type: "antigravity.login.confirm"; requestId: string }
  | { type: "antigravity.login.cancel"; requestId: string }
  | { type: "antigravity.logout"; requestId: string }
  | { type: "antigravity.account.switch"; requestId: string; email: string }
  | { type: "antigravity.account.remove"; requestId: string; email: string }
  | { type: "antigravity.sync"; requestId: string }
  | { type: "antigravity.configure"; requestId: string; enabled?: boolean; binaryPath?: string | null; sandbox?: boolean }
  | { type: "antigravity.quota"; requestId: string; force?: boolean };

export type AntigravityEvent =
  | { type: "antigravity.status"; requestId?: string; status: AntigravityStatusInfo }
  | { type: "antigravity.progress"; progress: AntigravityProgressInfo }
  | { type: "antigravity.quota"; requestId?: string; quota: AntigravityQuotaInfo };

const request = { requestId: z.string().min(1), locale: z.enum(["en", "zh-CN"]).optional() };

export const antigravityCommandSchemas = {
  "antigravity.status": z.object({
    type: z.literal("antigravity.status"),
    ...request,
    checkUpdate: z.boolean().optional(),
    probeModels: z.boolean().optional(),
    force: z.boolean().optional(),
  }),
  "antigravity.install": z.object({
    type: z.literal("antigravity.install"),
    ...request,
  }),
  "antigravity.login": z.object({
    type: z.literal("antigravity.login"),
    ...request,
    methodId: z.string().min(1).max(128).optional(),
  }),
  "antigravity.login.code": z.object({
    type: z.literal("antigravity.login.code"),
    ...request,
    code: z.string().trim().min(1).max(8192).regex(/^[^\r\n\0]+$/),
  }),
  "antigravity.login.plan": z.object({ type: z.literal("antigravity.login.plan"), ...request, index: z.number().int().positive() }),
  "antigravity.login.confirm": z.object({ type: z.literal("antigravity.login.confirm"), ...request }),
  "antigravity.login.cancel": z.object({ type: z.literal("antigravity.login.cancel"), ...request }),
  "antigravity.logout": z.object({
    type: z.literal("antigravity.logout"),
    ...request,
  }),
  "antigravity.account.switch": z.object({
    type: z.literal("antigravity.account.switch"),
    ...request,
    email: z.string().min(3).max(320),
  }),
  "antigravity.account.remove": z.object({
    type: z.literal("antigravity.account.remove"),
    ...request,
    email: z.string().min(3).max(320),
  }),
  "antigravity.sync": z.object({
    type: z.literal("antigravity.sync"),
    ...request,
  }),
  "antigravity.configure": z.object({
    type: z.literal("antigravity.configure"),
    ...request,
    enabled: z.boolean().optional(),
    binaryPath: z.string().max(1024).nullable().optional(),
    sandbox: z.boolean().optional(),
  }),
  "antigravity.quota": z.object({
    type: z.literal("antigravity.quota"),
    ...request,
    force: z.boolean().optional(),
  }),
} satisfies Record<AntigravityCommand["type"], z.ZodTypeAny>;
