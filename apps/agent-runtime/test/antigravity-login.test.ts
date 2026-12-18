import { describe, expect, test } from "bun:test";
import { decodeCommand, googleVerificationUrl, type AntigravityProgressInfo } from "@qone/protocol";
import { AntigravityService, type AntigravityServiceDeps } from "../src/antigravity/service.js";
import { mockAgy } from "./antigravity-mock.js";
import { antigravityLoginError } from "../src/antigravity/login.js";

const callback = "https://antigravity.google/callback?code=mock&state=mock";
const signInUrl = "https://accounts.google.com/o/oauth2/auth?state=mock&scope=test";

describe("manual Google sign-in", () => {
  test("accepts a callback or a single code, never multiple lines of CLI input", () => {
    const decode = (code: string) => decodeCommand(JSON.stringify({ type: "antigravity.login.code", requestId: "id", code }));
    expect(decode(` ${callback} `)).toMatchObject({ code: callback });
    expect(decode("4/example")).toMatchObject({ code: "4/example" });
    for (const value of [" ", "first\nsecond", "a\0b"]) expect(decode(value)).toBeNull();
    expect(decodeCommand(JSON.stringify({ type: "antigravity.login.cancel", requestId: "id" }))).toMatchObject({ requestId: "id" });
    expect(decodeCommand(JSON.stringify({ type: "antigravity.login.confirm", requestId: "id" }))).toMatchObject({ requestId: "id" });
    for (const index of [0, -1, 1.5, "1\n2"]) expect(decodeCommand(JSON.stringify({ type: "antigravity.login.plan", requestId: "id", index }))).toBeNull();
    expect(decodeCommand(JSON.stringify({ type: "antigravity.login.plan", requestId: "id", index: 2 }))).toMatchObject({ index: 2 });
  });

  test("accepts only a labeled Google verification link, never a callback or an unrelated URL", () => {
    const link = "https://accounts.google.com/signin/continue?sarp=1&continue=https%3A%2F%2Fantigravity.google%2F";
    expect(googleVerificationUrl(`Error: VALIDATION_REQUIRED\nVerify account:\r\n ${link}`)).toBe(link);
    expect(googleVerificationUrl(JSON.stringify({ validation_url: link }))).toBe(link);
    expect(googleVerificationUrl(link)).toBeUndefined();
    for (const url of [signInUrl, callback, "https://accounts.google.com.evil.test/", "https://accounts.google.com@evil.test/", "http://accounts.google.com/", "https://antigravity.google/oauth-callback"]) {
      expect(googleVerificationUrl(`Verify account: ${url}`)).toBeUndefined();
    }
  });

  test("/usage and ACP eligibility failures return live challenges, not error text or saved links", async () => {
    const email = "active@example.com";
    const link = `https://accounts.google.com/v3/signin/continue?plt=${"example".repeat(75)}%2B1&continue=https://developers.google.com/gemini-code-assist/auth/auth_success_gemini&sarp=1&scc=1&flowName=GlifWebSignIn&authuser`;
    const message = `Eligibility check failed: Your current account is not eligible for Antigravity. Verify your account to continue. Please verify your account in your browser to continue: ${link}`;
    const mock = await mockAgy(message);
    const snapshot = { available: true, buckets: [{ id: "demo", label: "demo" }], fetchedAt: 1, email };
    const prefs = new Map<string, unknown>([
      ["antigravity.config", { binaryPath: mock.launcher, enabled: true }],
      ["antigravity.snapshot", { installed: true, email, authenticated: true, models: [], authError: message }],
      ["antigravity.quota.snapshot", snapshot],
    ]);
    const service = new AntigravityService({
      preferencesRepo: prefs as unknown as AntigravityServiceDeps["preferencesRepo"],
      modelConfigRepo: { list: () => [] } as unknown as AntigravityServiceDeps["modelConfigRepo"],
      hooks: { push: () => {} }, onModelsChanged: async () => {}, onProgress: () => {},
    });
    try {
      const quota = await service.getQuota(true);
      expect(quota.error).toBeUndefined();
      expect(quota.rawText).toBeUndefined();
      const url = new URL(quota.verificationUrl!);
      expect(url.searchParams.get("plt")).toBe(new URL(link).searchParams.get("plt"));
      expect(url.searchParams.get("authuser")).toBe(email);
      expect(prefs.get("antigravity.quota.snapshot")).toEqual(snapshot);
      const status = await service.getStatus({ force: true, checkUpdate: false });
      expect(status.verificationUrl).toBe(link);
      expect(status.authError).toBeUndefined();
      expect(JSON.stringify([...prefs])).not.toContain("signin/continue");
    } finally { await mock.cleanup(); }
  });

  test("reports only the reason, not the callback, code or other CLI output", () => {
    for (const [message, reason] of [
      ['Error: token exchange failed: oauth2: "invalid_grant" "Bad Request"', "loginGrant"],
      ["Error: oauth callback state mismatch", "loginCallback"],
      ["Error: token exchange failed: proxyconnect tcp: dial tcp: connectex", "loginNetwork"],
      ["Enter plan number (1-2): login cancelled", "loginPlan"],
      ["failed to save credentials: keyring error", "loginStorage"],
      ["unifiedOAuth: failed to fetch user info", "loginProfile"],
      ["Error: PERMISSION_DENIED: VALIDATION_REQUIRED", "loginVerify"],
      ["Your current account is not eligible for Antigravity. Verify your account to continue.", "loginVerify"],
      ["Eligibility check failed: not eligible", "loginEligibility"],
      ["no plan found for this account", "loginNoPlan"],
      ["Failed to check available plans.", "loginPlanCheck"],
      ["failed to persist selected plan", "loginStorage"],
      ["unexpected failure", "loginFailed"],
    ]) {
      const error = antigravityLoginError(`${message}\n${callback}`, 1);
      expect(error.code).toBe(`antigravity.${reason}`);
      expect(error.message).not.toContain("mock");
      expect(JSON.stringify(error.values)).not.toContain("mock");
    }
  });

  test("Google 403 hands off the account-specific challenge, restores the old account and rechecks without another login", async () => {
    const mock = await mockAgy();
    const prefs = new Map<string, unknown>([["antigravity.config", { binaryPath: mock.launcher, enabled: true }]]);
    const previous = JSON.stringify({ id_token_email: "original@example.com" });
    const candidate = JSON.stringify({ id_token_email: "new@example.com", token: { access_token: "test-access", refresh_token: "not-for-api" } });
    let active: string | undefined = previous;
    const events: AntigravityProgressInfo[] = [];
    const requests: Array<{ url: string; init?: RequestInit }> = [];
    const link = "https://accounts.google.com/signin/continue?sarp=s%2B1&authuser=0";
    let verified = false;
    const service = new AntigravityService({
      preferencesRepo: prefs as unknown as AntigravityServiceDeps["preferencesRepo"],
      modelConfigRepo: { list: () => [] } as unknown as AntigravityServiceDeps["modelConfigRepo"],
      hooks: { push: () => {} }, onModelsChanged: async () => {},
      fetchImpl: (async (url: string, init?: RequestInit) => {
        requests.push({ url, init });
        if (verified) return Response.json({});
        if (url.endsWith(":loadCodeAssist")) return Response.json({ error: { message: "Verify your account" } }, { status: 403 });
        return Response.json({ error: { details: [{ reason: "VALIDATION_REQUIRED" }, { metadata: { validation_url: link } }] } }, { status: 403 });
      }) as typeof fetch,
      onProgress: (event) => {
        events.push(event);
        if (event.loginUrl) {
          active = candidate;
          service.submitLoginInput(event.requestId, event.requestId === "abort" ? "consumer-example" : "consumer-no-url");
        }
        if (event.canRecheck) {
          expect(active).toBe(previous);
          if (event.requestId === "abort") return service.cancelLogin(event.requestId);
          verified = events.filter((e) => e.requestId === "confirm" && e.canRecheck).length === 2;
          service.submitLoginInput(event.requestId, undefined);
        }
      },
    });
    Object.assign(service.accounts, {
      usesConsumerSlot: () => true, readActive: async () => active, readLoginMirror: async () => undefined,
      remember: async () => {}, clearActive: async () => { active = undefined; },
      restoreActive: async (blob: string) => { active = blob; },
    });
    try {
      await service.login("abort");
      expect(active).toBe(previous);
      const status = await service.login("confirm");
      expect(status.authenticated).toBe(true);
      expect(active).toBe(candidate);
      expect(events.filter((event) => event.loginUrl)).toHaveLength(2);
      expect(events.filter((event) => event.canRecheck)).toHaveLength(3);
      const url = new URL(events.find((event) => event.canRecheck)!.verificationUrl!);
      expect(url.searchParams.get("sarp")).toBe("s+1");
      for (const key of ["authuser", "login_hint", "Email"]) expect(url.searchParams.get(key)).toBe("new@example.com");
      for (const req of requests) {
        expect(new URL(req.url).origin).toBe("https://daily-cloudcode-pa.googleapis.com");
        expect(req.init?.redirect).toBe("error");
        expect(new Headers(req.init?.headers).get("authorization")).toBe("Bearer test-access");
        expect(JSON.stringify(req)).not.toContain("not-for-api");
      }
      expect(JSON.stringify([...prefs])).not.toContain("signin/continue");
      expect(JSON.stringify(events)).not.toContain("test-access");
    } finally { service.cancelLogin(); await mock.cleanup(); }
  }, 15_000);

  test("cancel, failure and retry are scoped to one login; only a verified login syncs models", async () => {
    const mock = await mockAgy();
    const progress: AntigravityProgressInfo[] = [];
    const prefs = new Map<string, unknown>([["antigravity.config", { binaryPath: mock.launcher, enabled: true }]]);
    const previous = JSON.stringify({ id_token_email: "original@example.com" });
    let active: string | undefined = previous;
    const service = new AntigravityService({
      preferencesRepo: prefs as unknown as AntigravityServiceDeps["preferencesRepo"],
      modelConfigRepo: { list: () => [] } as unknown as AntigravityServiceDeps["modelConfigRepo"],
      hooks: { push: () => {} },
      onModelsChanged: async () => {},
      onProgress: (event) => {
        progress.push(event);
        if (event.plans) {
          service.submitLoginInput("stale", 1);
          service.submitLoginInput(event.requestId, 3);
          service.submitLoginInput(event.requestId, 2);
          service.submitLoginInput(event.requestId, 1);
        }
        if (!event.loginUrl) return;
        service.cancelLogin("old");
        service.submitLoginInput("old", "stale");
        if (event.requestId === "cancel") service.cancelLogin(event.requestId);
        else if (event.requestId === "verify") service.submitLoginInput(event.requestId, "verify-example");
        else service.submitLoginInput(event.requestId, event.requestId === "retry" ? callback : "private-invalid-code");
      },
    });
    // Do not touch the real keyring, even when tests run on a signed-in workstation.
    Object.assign(service.accounts, {
      usesConsumerSlot: () => true,
      readLoginMirror: async () => undefined,
      readActive: async () => active,
      remember: async () => {},
      clearActive: async () => { active = undefined; },
      restoreActive: async (blob: string) => { active = blob; },
    });
    try {
      const first = service.login("early");
      service.cancelLogin("early");
      await first;
      expect(progress).toHaveLength(0);
      expect(active).toBe(previous);
      await service.login("cancel");
      expect(active).toBe(previous);
      await expect(service.login("invalid")).rejects.toMatchObject({ code: "antigravity.loginFailed" });
      expect(active).toBe(previous);
      expect(progress.map((event) => event.loginUrl)).toEqual([signInUrl, signInUrl]);
      await service.login("verify");
      expect(active).toBe(previous);
      expect(progress.slice(2)).toEqual([
        { requestId: "verify", stage: "authenticating", loginUrl: signInUrl },
        { requestId: "verify", stage: "authenticating", verificationUrl: "https://accounts.google.com/signin/continue?example=a%2Bb&step=2" },
      ]);
      expect(JSON.stringify([...prefs])).not.toContain("signin/continue");
      const result = await service.login("retry");
      expect(result.authenticated).toBe(true);
      expect(progress.slice(4).map((event) => event.stage)).toEqual(["authenticating", "authenticating", "syncing", "done"]);
      expect(progress[5]?.plans).toEqual(["1. Personal", "2. Team"]);
      expect(JSON.stringify([...prefs])).not.toContain(signInUrl);
      expect(JSON.stringify(progress)).not.toContain("private-invalid-code");
      expect((await mock.calls()).map((call) => call.method)).not.toContain("authenticate");
    } finally {
      service.cancelLogin();
      await mock.cleanup();
    }
  }, 15_000);
});
