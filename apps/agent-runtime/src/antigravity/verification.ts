import { antigravityVerificationLink as verificationLink, googleVerificationUrl } from "@qone/protocol";
import { runtimeError } from "../runtime-localization.js";
import { ANTIGRAVITY_API_ORIGIN, resolveAntigravityFetchProxy } from "./proxy-env.js";

type GoogleResponse = {
  error?: { message?: string; details?: { reason?: string; metadata?: { validation_url?: string; validationUrl?: string } }[] };
  ineligibleTiers?: { reasonCode?: string; validationUrl?: string }[];
  cloudaicompanionProject?: string | { id?: string };
};

/** Only query Google with the short-lived token issued by this sign-in. Never follow redirects or persist the response. */
export async function checkGoogleVerification(blob: string, email: string | undefined, signal: AbortSignal, fetchImpl = fetch, previousUrl?: string): Promise<string | undefined> {
  let access: unknown;
  try { access = JSON.parse(blob)?.token?.access_token; } catch { return; }
  if (typeof access !== "string" || !access) return;
  const proxy = fetchImpl === fetch && process.versions.bun ? await resolveAntigravityFetchProxy(ANTIGRAVITY_API_ORIGIN) : undefined;
  let project: string | undefined;
  let required = false;
  let allowed = false;
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(15_000)]);
  for (const method of ["loadCodeAssist", "fetchAvailableModels", "retrieveUserQuotaSummary"]) {
    if (deadline.aborted) break;
    const body = method === "loadCodeAssist"
      ? { metadata: { ideType: "ANTIGRAVITY", pluginType: "GEMINI" }, mode: "FULL_ELIGIBILITY_CHECK" }
      : { project: project === "aicode-consumers" ? undefined : project };
    const init: RequestInit & { proxy?: string } = {
      method: "POST", redirect: "error", signal: deadline, ...(proxy ? { proxy } : {}),
      headers: { Authorization: `Bearer ${access}`, "Content-Type": "application/json" }, body: JSON.stringify(body),
    };
    const response = await fetchImpl(`${ANTIGRAVITY_API_ORIGIN}/v1internal:${method}`, init).catch(() => undefined);
    if (!response) break;
    if (response.ok && method !== "loadCodeAssist") {
      await response.body?.cancel();
      allowed = true;
      continue;
    }
    const data = await response.json().catch(() => undefined) as GoogleResponse | undefined;
    const id = data?.cloudaicompanionProject;
    project = typeof id === "string" ? id : id?.id ?? project;
    const error = data?.error;
    if (typeof error?.message === "string" && /verify your account/i.test(error.message)) {
      const url = googleVerificationUrl(error.message, email);
      if (url) return url;
      required = true;
    }
    for (const detail of Array.isArray(error?.details) ? error.details : []) {
      if (detail?.reason === "VALIDATION_REQUIRED") required = true;
      const url = verificationLink(detail?.metadata?.validation_url ?? detail?.metadata?.validationUrl, email);
      if (url) return url;
    }
    for (const tier of Array.isArray(data?.ineligibleTiers) ? data.ineligibleTiers : []) {
      if (tier?.reasonCode === "VALIDATION_REQUIRED") required = true;
      const url = verificationLink(tier?.validationUrl, email);
      if (url) return url;
    }
    if (response.status === 401) break;
  }
  // Never clear a challenge on a connection failure, or when Google omits a previously issued link.
  if (previousUrl && (required || !allowed)) return previousUrl;
  if (required && !signal.aborted) throw runtimeError("antigravity.loginVerify");
  return undefined;
}
