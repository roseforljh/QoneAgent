import { beforeEach, describe, expect, test } from "bun:test";
import { ANTIGRAVITY_PROVIDER_ID, type AntigravityStatusInfo, type ModelConfigInfo } from "@qone/protocol";
import { providerProfilesFromModelConfigs, PROVIDERS_STORAGE_KEY, readPickerProviders } from "../src/lib/model-picker-data";
import { dispatchAntigravityStatus, getCachedAntigravityStatus, parseAntigravityLoginInput, syncAntigravityProviderProfile } from "../src/lib/antigravity";
import {
  groupAccountQuotaBuckets,
  resolveRingGradient,
  resolveQuotaRingStage,
  selectDualQuotaBuckets,
  selectPrimaryQuotaBucket,
} from "../src/components/assistant-ui/antigravity-quota";
import { detectToolPresentation } from "../src/components/assistant-ui/tool-presentation";
import { isIntegrationTool } from "../src/components/assistant-ui/tool-activity-category";

test("Google sign-in handles account verification, a fresh code, plan choice and cancellation", async () => {
  // Radix detects the DOM at import time; load it after JSDOM, independently of other tests.
  const child = Bun.spawn([process.execPath, "antigravity-login.dom.tsx"], { cwd: import.meta.dir, stderr: "pipe" });
  const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);
  expect(code, stderr).toBe(0);
});

describe("Antigravity frontend provider profile sync", () => {
  const storage = new Map<string, string>();
  let changeEvents = 0;

  beforeEach(() => {
    storage.clear();
    changeEvents = 0;
    const mockWindow = {
      localStorage: {
        getItem: (key: string) => storage.get(key) ?? null,
        setItem: (key: string, value: string) => { storage.set(key, value); },
        removeItem: (key: string) => { storage.delete(key); },
      },
      Event: class { constructor(public type: string) {} },
      dispatchEvent: () => { changeEvents++; return true; },
    };
    (globalThis as unknown as { window: unknown }).window = mockWindow;
  });

  test("accepts the Google page code or the complete callback for this sign-in only", () => {
    const redirect = "https://antigravity.google/oauth-callback";
    const login = `https://accounts.google.com/o/oauth2/auth?redirect_uri=${encodeURIComponent(redirect)}&state=now`;
    const callback = `${redirect}?code=4%2Fexample&state=now`;
    expect(parseAntigravityLoginInput(callback, login)).toEqual({ code: callback });
    expect(parseAntigravityLoginInput(" 4/example ", login)).toEqual({ code: "4/example" });
    for (const invalid of [login, redirect, `${redirect}?code=test`, callback.replace("now", "old"), callback.replace(".google", ".invalid"), "4%0Aextra"]) {
      expect(parseAntigravityLoginInput(invalid, login)).toHaveProperty("error");
    }
  });

  test("syncs enabled authenticated Antigravity models into ModelPicker providers and removes when disabled", () => {
    const status: AntigravityStatusInfo = {
      installed: true,
      binaryPath: "C:\\agy\\agy.exe",
      installedVersion: "1.5.0",
      latestVersion: "1.5.0",
      updateAvailable: false,
      authenticated: true,
      authMethods: [],
      models: [
        { id: "gemini-3-pro", label: "Gemini 3 Pro", thinkingLevels: ["low", "high", "max"] },
      ],
      config: { enabled: true, sandbox: false },
      lastCheckedAt: 1000,
    };

    syncAntigravityProviderProfile(status);
    const providers = readPickerProviders();
    expect(providers).toHaveLength(1);
    expect(providers[0]).toMatchObject({
      id: ANTIGRAVITY_PROVIDER_ID,
      name: "Google Antigravity",
      models: [{ id: "gemini-3-pro", label: "Gemini 3 Pro" }],
    });
    expect(changeEvents).toBe(1);

    syncAntigravityProviderProfile({ ...status, config: { enabled: false, sandbox: false } });
    expect(readPickerProviders()).toEqual([]);
    expect(storage.get(PROVIDERS_STORAGE_KEY)).toBe("[]");
  });

  test("reconstructs Google Antigravity provider profile from durable runtime model configs", () => {
    const configs: ModelConfigInfo[] = [{
      id: "antigravity/gemini-3-flash",
      provider: ANTIGRAVITY_PROVIDER_ID,
      model: "gemini-3-flash",
      enabled: true,
      updatedAt: 2000,
      config: {
        providerApiType: "antigravity-acp",
        apiType: "antigravity-acp",
        baseUrl: "",
        displayName: "Gemini 3 Flash",
        supportedThinkingLevels: ["low", "medium", "high"],
      },
    }];

    const profiles = providerProfilesFromModelConfigs(configs);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]).toMatchObject({
      id: ANTIGRAVITY_PROVIDER_ID,
      name: "Google Antigravity",
      apiType: "antigravity-acp",
      models: [{ id: "gemini-3-flash", label: "Gemini 3 Flash" }],
    });
  });

  test("selects the quota bucket matching the active Antigravity model, falling back to lowest remaining", () => {
    const buckets = [
      { id: "gemini-pro", label: "Gemini Pro", remainingFraction: 0.85 },
      { id: "gemini-flash", label: "Gemini Flash", remainingFraction: 0.18 },
    ];
    expect(selectPrimaryQuotaBucket(buckets, "antigravity/gemini-3-flash")?.id).toBe("gemini-flash");
    expect(selectPrimaryQuotaBucket(buckets, "antigravity/gemini-3-pro")?.id).toBe("gemini-pro");
    expect(selectPrimaryQuotaBucket(buckets, "antigravity/gemini-4-neon")?.id).toBe("gemini-flash");
  });

  test("splits 5h and weekly quota buckets for the active Antigravity model group", () => {
    const buckets = [
      { id: "gemini-weekly", label: "Gemini Models", windowLabel: "weekly", remainingFraction: 0.31 },
      { id: "gemini-5h", label: "Gemini Models", windowLabel: "5h", remainingFraction: 0.53 },
      { id: "3p-weekly", label: "Claude and GPT models", windowLabel: "weekly", remainingFraction: 0 },
      { id: "3p-5h", label: "Claude and GPT models", windowLabel: "5h", remainingFraction: 1 },
    ];

    const gemini = selectDualQuotaBuckets(buckets, "antigravity/gemini-4-neon");
    expect(gemini.fiveHour?.id).toBe("gemini-5h");
    expect(gemini.weekly?.id).toBe("gemini-weekly");
    expect(gemini.primary?.id).toBe("gemini-weekly");

    const claude = selectDualQuotaBuckets(buckets, "antigravity/claude-sonnet-4-6");
    expect(claude.fiveHour?.id).toBe("3p-5h");
    expect(claude.weekly?.id).toBe("3p-weekly");
    expect(claude.primary?.id).toBe("3p-weekly");

    const weeklyOnly = selectDualQuotaBuckets(
      [{ id: "3p-weekly", label: "Claude and GPT models", windowLabel: "weekly", remainingFraction: 0.7 }],
      "antigravity/claude-sonnet-4-6",
    );
    expect(weeklyOnly.fiveHour).toBeUndefined();
    expect(weeklyOnly.weekly?.id).toBe("3p-weekly");

    // Saved accounts show every group, even when different groups have the lowest 5h and weekly values.
    const groups = groupAccountQuotaBuckets([...buckets, { id: "off-5h", label: "Off", windowLabel: "5h", remainingFraction: 0, disabled: true }]);
    expect(Array.from(groups, ([label, row]) => [label, row.fiveHour?.id, row.weekly?.id])).toEqual([
      ["Gemini Models", "gemini-5h", "gemini-weekly"],
      ["Claude and GPT models", "3p-5h", "3p-weekly"],
    ]);
    expect(groupAccountQuotaBuckets(buckets.slice(0, 3)).get("Claude and GPT models")).toEqual({ weekly: buckets[2] });

    expect(resolveQuotaRingStage(0.8)).toBe("high");
    expect(resolveQuotaRingStage(0.31)).toBe("medium");
    expect(resolveQuotaRingStage(0.2)).toBe("low");
    expect(resolveRingGradient("5h", 0.8)).toEqual(["#3b82f6", "#8b5cf6"]);
    expect(resolveRingGradient("weekly", 0.8)).toEqual(["#22d3ee", "#34d399"]);
    expect(resolveRingGradient("weekly", 0.31)).toEqual(resolveRingGradient("5h", 0.31));
    expect(resolveRingGradient("5h", 0.1)).not.toEqual(resolveRingGradient("5h", 0.31));
  });

  test("persists and restores Antigravity status snapshot immediately on reopen", () => {
    const status: AntigravityStatusInfo = {
      installed: true,
      binaryPath: "C:\\agy\\agy.exe",
      installedVersion: "1.5.21",
      latestVersion: "1.5.21",
      updateAvailable: false,
      authenticated: true,
      planTier: "Google AI Pro",
      email: "user@example.com",
      authMethods: [],
      models: [{ id: "gemini-4-neon", label: "Gemini 4 Neon" }],
      config: { enabled: true, sandbox: false },
      lastCheckedAt: 5000,
    };
    dispatchAntigravityStatus({ status });
    expect(getCachedAntigravityStatus()).toMatchObject({
      installed: true,
      installedVersion: "1.5.21",
      planTier: "Google AI Pro",
      email: "user@example.com",
    });
  });

  test("renders run_command exit_code in terminal presentation and detects ACP mcp_ tools as integrations", () => {
    const terminal = detectToolPresentation(
      "run_command",
      { content: [{ type: "text", text: "ok\n" }], details: { exit_code: 0 } },
      { command: "git status" },
    );
    expect(terminal).toEqual({
      kind: "terminal",
      command: "git status",
      output: "ok\n",
      exitCode: 0,
    });
    expect(isIntegrationTool("mcp_github_list_issues")).toBe(true);
    expect(isIntegrationTool("mcp:mcp-github:list_issues")).toBe(true);
  });
});
