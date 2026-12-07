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
}

export interface AntigravityStatusInfo {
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
  lastCheckedAt: number;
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
  | { type: "antigravity.logout"; requestId: string }
  | { type: "antigravity.sync"; requestId: string }
  | { type: "antigravity.configure"; requestId: string; enabled?: boolean; binaryPath?: string | null; sandbox?: boolean }
  | { type: "antigravity.quota"; requestId: string; force?: boolean };

export type AntigravityEvent =
  | { type: "antigravity.status"; requestId?: string; status: AntigravityStatusInfo }
  | { type: "antigravity.progress"; progress: AntigravityProgressInfo }
  | { type: "antigravity.quota"; requestId?: string; quota: AntigravityQuotaInfo };

const request = { requestId: z.string().min(1), locale: z.enum(["en", "zh-CN"]).optional() };

export const antigravityCommandSchemas: Record<string, z.ZodTypeAny> = {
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
  "antigravity.logout": z.object({
    type: z.literal("antigravity.logout"),
    ...request,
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
};
