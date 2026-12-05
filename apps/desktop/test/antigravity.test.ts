import { beforeEach, describe, expect, test } from "bun:test";
import { ANTIGRAVITY_PROVIDER_ID, type AntigravityStatusInfo, type ModelConfigInfo } from "@qone/protocol";
import { providerProfilesFromModelConfigs, PROVIDERS_STORAGE_KEY, readPickerProviders } from "../src/lib/model-picker-data";
import { dispatchAntigravityStatus, getCachedAntigravityStatus, syncAntigravityProviderProfile } from "../src/lib/antigravity";
import {
  resolveInnerRingGradient,
  resolveQuotaRingStage,
  selectDualQuotaBuckets,
  selectPrimaryQuotaBucket,
} from "../src/components/assistant-ui/antigravity-quota";
import { detectToolPresentation } from "../src/components/assistant-ui/tool-presentation";
import { isIntegrationTool } from "../src/components/assistant-ui/tool-activity-category";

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

    expect(resolveQuotaRingStage(0.8)).toBe("high");
    expect(resolveQuotaRingStage(0.31)).toBe("medium");
    expect(resolveQuotaRingStage(0.2)).toBe("low");
    expect(resolveInnerRingGradient(1)).toEqual(["#2dd4bf", "#38bdf8"]);
    expect(resolveInnerRingGradient(0.5)).toEqual(["#38bdf8", "#6366f1"]);
    expect(resolveInnerRingGradient(0.2)).toEqual(["#818cf8", "#a855f7"]);
    expect(resolveInnerRingGradient(0)).toEqual(["#9333ea", "#c084fc"]);
    expect(resolveInnerRingGradient(0.31)).not.toEqual(resolveInnerRingGradient(0.5));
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
