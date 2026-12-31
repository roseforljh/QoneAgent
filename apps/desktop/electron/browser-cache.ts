import { session } from "electron";
import fs from "node:fs/promises";
import path from "node:path";

/** Everything Chromium can fetch or build again; sign-ins and site data live elsewhere in the profile. */
const CACHE_FOLDERS = ["Cache", "Code Cache", "GPUCache", "DawnWebGPUCache", "DawnGraphiteCache", "GrShaderCache", "ShaderCache"];

export async function browserCacheSize(profile: string): Promise<number> {
  let total = 0;
  for (const folder of CACHE_FOLDERS) {
    for (const entry of await fs.readdir(path.join(profile, folder), { recursive: true, withFileTypes: true }).catch(() => [])) {
      if (entry.isFile()) total += (await fs.stat(path.join(entry.parentPath, entry.name)).catch(() => undefined))?.size ?? 0;
    }
  }
  return total;
}

export async function clearBrowserCache(): Promise<void> {
  await session.defaultSession.clearCache();
  await session.defaultSession.clearCodeCaches({});
}
