import { expect, test } from "bun:test";
import { defaultModelSettings, defaultThinkingForModel, mergeFetchedModel, modelSettingsFromMetadata, normalizeThinkingLevel, parseModelsResponse, thinkingLevelOptionsForApi, withProviderInputDefaults, withResolvedModelSettings } from "../src/lib/model-settings";

test("provider model list metadata becomes saved model settings", () => {
  const [listed] = parseModelsResponse({ data: [{ id: "gemini-demo", context_length: 64_000, modalities: { input: ["text", "image"], output: ["text"] } }] });
  expect(listed.settings?.maxContext).toBe(64_000);
  const saved = mergeFetchedModel({ id: listed.id, label: listed.label, settings: defaultModelSettings() }, listed);
  expect(saved.settings).toMatchObject({ maxContext: 64_000, maxOutput: 8192, thinking: "none", input: ["text", "image"], output: ["text"] });
  expect(saved.settings?.modelMetadata).toMatchObject({ contextWindow: 64_000, input: ["text", "image"] });
  expect(saved.settings?.metadataSources).toMatchObject({ maxContext: "provider", maxOutput: "default", input: "provider" });
});

test("refresh keeps explicit user settings while retaining the enriched metadata", () => {
  const existing = { id: "custom", label: "custom", settings: { ...defaultModelSettings(), maxContext: 32_000, output: ["audio" as const], metadataOverrides: { maxContext: true, output: true } } };
  const metadata = { contextWindow: 128_000, maxTokens: 8_000, output: ["text"] };
  const fetched = { id: "custom", label: "Custom", settings: modelSettingsFromMetadata(metadata) };
  const merged = mergeFetchedModel(existing, fetched);
  expect(merged.settings).toMatchObject({ maxContext: 32_000, maxOutput: 8_000, output: ["audio"], modelMetadata: metadata });
});

test("provider refresh preserves speech voice and explicit video API format", () => {
  const existing = { id: "media", label: "media", settings: { ...defaultModelSettings(), speechGeneration: { voice: "Kore" }, videoGeneration: { format: "openai-videos" as const, baseUrl: "https://gateway.example/v1beta/openai" } } };
  const fetched = { id: "media", label: "media", settings: modelSettingsFromMetadata({ output: ["audio", "video"] }) };
  const merged = mergeFetchedModel(existing, fetched);
  expect(merged.settings?.speechGeneration).toEqual({ voice: "Kore" });
  expect(merged.settings?.videoGeneration).toEqual({ format: "openai-videos", baseUrl: "https://gateway.example/v1beta/openai" });
});

test("unknown models do not claim unverified media capabilities", () => {
  expect(defaultModelSettings()).toMatchObject({ thinking: "none", input: ["text"], output: ["text"] });
  expect(defaultModelSettings("google").input).toEqual(["text", "image", "video", "audio"]);
  expect(withProviderInputDefaults({ ...defaultModelSettings(), input: ["text"] }, "google").input).toEqual(["text", "image", "video", "audio"]);
  expect(withProviderInputDefaults({ ...defaultModelSettings(), input: ["text"], metadataOverrides: { input: true } }, "google").input).toEqual(["text"]);
  expect(withProviderInputDefaults({ ...defaultModelSettings(), input: ["text"], autoMetadata: false }, "google").input).toEqual(["text"]);
  expect(modelSettingsFromMetadata({ reasoning: true }).thinking).toBe("none");
  expect(modelSettingsFromMetadata({ reasoning: false }).thinking).toBe("none");
});

test("id-only provider responses clear previously inferred metadata without losing manual overrides", () => {
  const old = { id: "gemini-demo", label: "gemini-demo", settings: { ...modelSettingsFromMetadata({ contextWindow: 1_000_000, maxTokens: 65_536, reasoning: true, input: ["text", "image"] }), maxOutput: 4_000, metadataOverrides: { maxOutput: true } } };
  const [provider] = parseModelsResponse({ data: [{ id: "gemini-demo" }] });
  const refreshed = mergeFetchedModel(old, provider);
  expect(refreshed.settings).toMatchObject({ maxContext: 128_000, maxOutput: 4_000, thinking: "none", input: ["text"], output: ["text"] });
  expect(refreshed.settings?.modelMetadata).toBeUndefined();
  expect(refreshed.settings?.metadataSources?.maxContext).toBe("default");
});

test("partial provider metadata does not retain unverified old fields", () => {
  const old = { id: "demo", label: "demo", settings: modelSettingsFromMetadata({ contextWindow: 96_000, maxTokens: 12_000, reasoning: true }) };
  const [provider] = parseModelsResponse({ data: [{ id: "demo", context_length: 48_000 }] });
  const refreshed = mergeFetchedModel(old, provider);
  expect(refreshed.settings).toMatchObject({ maxContext: 48_000, maxOutput: 8192, thinking: "none" });
  expect(refreshed.settings?.modelMetadata?.maxTokens).toBeUndefined();
});

test("unmarked legacy manual values survive a provider response without metadata", () => {
  const old = { id: "legacy", label: "legacy", settings: { ...modelSettingsFromMetadata({ contextWindow: 96_000 }), maxContext: 32_000 } };
  const [provider] = parseModelsResponse({ data: [{ id: "legacy" }] });
  expect(mergeFetchedModel(old, provider).settings?.maxContext).toBe(32_000);
});

test("resolved model settings retain each field's fallback source", () => {
  const sources = { contextWindow: "provider", maxTokens: "pi", reasoning: "models.dev", input: "pi", output: "default" } as const;
  const [listed] = parseModelsResponse({ data: [{ id: "demo", context_length: 64_000 }] });
  const fetched = withResolvedModelSettings(listed, { contextWindow: 64_000, maxTokens: 4_096, reasoning: true, input: ["text", "image"] }, sources);
  const merged = mergeFetchedModel({ id: "demo", label: "demo", settings: defaultModelSettings() }, fetched);
  expect(merged.settings?.metadataSources).toEqual({ maxContext: "provider", maxOutput: "pi", thinking: "default", input: "pi", output: "default" });
  expect(merged.settings).toMatchObject({ maxContext: 64_000, maxOutput: 4_096, thinking: "none", input: ["text", "image"] });
  expect(merged.settings?.modelMetadata).toEqual({ id: "demo", contextWindow: 64_000 });
});

test("composer thinking defaults to medium unless the model explicitly configures another level", () => {
  expect(defaultThinkingForModel(undefined, "openai-compatible")).toBe("medium");
  expect(defaultThinkingForModel({ thinking: "none" }, "openai-compatible")).toBe("medium");
  expect(defaultThinkingForModel({ thinking: "none", metadataOverrides: { thinking: true } }, "openai-compatible")).toBe("none");
  expect(defaultThinkingForModel({ thinking: "high" }, "openai-compatible")).toBe("high");
  expect(defaultThinkingForModel({ thinking: "max" }, "google")).toBe("high");
});

test("model API format controls the available thinking levels", () => {
  expect(thinkingLevelOptionsForApi("openai-compatible").map((item) => item.value)).toEqual(["none", "low", "medium", "high"]);
  expect(thinkingLevelOptionsForApi("codex").map((item) => item.value)).toEqual(["none", "minimal", "low", "medium", "high", "xhigh", "max"]);
  expect(thinkingLevelOptionsForApi("claude").map((item) => item.value)).toEqual(["none", "low", "medium", "high", "max"]);
  expect(thinkingLevelOptionsForApi("google").map((item) => item.value)).toEqual(["none", "minimal", "low", "medium", "high"]);
  expect(normalizeThinkingLevel("minimal", "claude")).toBe("low");
  expect(normalizeThinkingLevel("max", "google")).toBe("high");
  expect(normalizeThinkingLevel("xhigh", "codex")).toBe("xhigh");
});

test("fetched model capabilities expose Gemini xhigh and hide unavailable thinking levels", () => {
  const sources = { contextWindow: "pi", maxTokens: "pi", reasoning: "pi", input: "pi", output: "pi" } as const;
  const fetched = withResolvedModelSettings({ id: "gemini-4-hydrogen", label: "Gemini" }, { reasoning: true }, sources, ["low", "medium", "high", "xhigh"]);
  const saved = mergeFetchedModel({ id: fetched.id, label: fetched.label, settings: { ...defaultModelSettings(), apiType: "google", thinking: "none", metadataOverrides: { thinking: true } } }, fetched);
  const available = saved.settings?.supportedThinkingLevels;
  expect(thinkingLevelOptionsForApi("google", available).map((item) => item.value)).toEqual(["low", "medium", "high", "xhigh"]);
  expect(normalizeThinkingLevel("xhigh", "google", available)).toBe("xhigh");
  expect(defaultThinkingForModel(saved.settings, "google")).toBe("low");
  expect(thinkingLevelOptionsForApi("codex", ["low", "medium", "high"]).map((item) => item.value)).toEqual(["low", "medium", "high"]);
});
