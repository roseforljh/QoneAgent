import { expect, test } from "bun:test";
import { providerProfilesFromModelConfigs } from "../src/lib/model-picker-data";
import { defaultModelSettings, modelConfigForProvider, modelSettingsFromMetadata } from "../src/lib/model-settings";

test("provider metadata keeps image input separate from image output", () => {
  const settings = modelSettingsFromMetadata({ id: "vendor-image-new", supportedMethods: ["images.generations"] });
  expect(settings.input).toEqual(["text"]);
  expect(settings.output).toEqual(["image"]);
});

test.each(["openrouter-images", "openrouter-native-images"] as const)("keeps %s when saving and restoring model settings", (imageApiFormat) => {
  const model = { id: "image-model", label: "Image", settings: { ...defaultModelSettings(), output: ["image" as const], imageApiFormat } };
  const config = modelConfigForProvider({ id: "openrouter", name: "OpenRouter", apiType: "openai-compatible", baseUrl: "https://openrouter.ai/api/v1", models: [model], updatedAt: 0 }, model);
  expect(config.config.imageApiFormat).toBe(imageApiFormat);
  expect(providerProfilesFromModelConfigs([config])[0]?.models[0]?.settings?.imageApiFormat).toBe(imageApiFormat);
});

test("metadata and manual format remain distinguishable for later overrides", () => {
  const settings = modelSettingsFromMetadata({ id: "qwen-image-new", output: ["image"], imageApiFormat: "qwen-image" });
  expect(settings.input).toEqual(["text"]);
  expect(settings.output).toEqual(["image"]);
  expect(settings.imageApiFormat).toBeUndefined();
  expect(settings.modelMetadata?.imageApiFormat).toBe("qwen-image");
});
