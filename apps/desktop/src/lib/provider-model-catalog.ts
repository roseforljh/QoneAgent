import { modelListUrl, type ProviderApiType } from "@qone/protocol";
import { invoke } from "./desktop-bridge";
import { hasDesktopBridge } from "../store";

export async function fetchProviderModelCatalog(apiType: ProviderApiType, baseUrl: string, provider: string, enteredKey = ""): Promise<unknown> {
  if (apiType === "google-vertex" || apiType === "antigravity-acp") return [];
  const endpoint = modelListUrl(apiType, baseUrl);
  if (!endpoint) throw new Error("Invalid model endpoint");
  const storedKey = !enteredKey && hasDesktopBridge() ? await invoke<string | null>("secret_get", { key: `model.apiKey:${provider}` }).catch(() => null) : null;
  const apiKey = enteredKey || storedKey || "";
  const headers: Record<string, string> = { Accept: "application/json" };
  if (apiType === "claude") { if (apiKey) headers["x-api-key"] = apiKey; headers["anthropic-version"] = "2023-06-01"; }
  else if (apiKey && apiType !== "google") headers.Authorization = `Bearer ${apiKey}`;
  const requestUrl = new URL(endpoint);
  if (apiType === "google" && apiKey) requestUrl.searchParams.set("key", apiKey);
  const response = await fetch(requestUrl, { headers, signal: AbortSignal.timeout(8_000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}
