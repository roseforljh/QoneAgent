import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { access, chmod, mkdir, rename, rm, unlink, writeFile } from "node:fs/promises";
import { constants as fsConstants } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import type { AntigravityProgressInfo } from "@qone/protocol";
import { resolveAntigravityFetchProxy } from "./proxy-env.js";

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_MANIFEST_BASE_URL = "https://antigravity-cli-auto-updater-974169037036.us-central1.run.app";

export interface AntigravityReleaseManifest {
  version: string;
  url: string;
  sha512: string;
}

export function antigravityPlatformKey(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string | undefined {
  const normalizedArch = arch === "x64" || arch === "amd64" ? "amd64" : arch === "arm64" ? "arm64" : undefined;
  if (!normalizedArch) return undefined;
  if (platform === "win32") return `windows_${normalizedArch}`;
  if (platform === "darwin") return `darwin_${normalizedArch}`;
  if (platform === "linux") return `linux_${normalizedArch}`;
  return undefined;
}

export function defaultAntigravityBinaryPath(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
  homeDir: string = os.homedir(),
): string {
  if (platform === "win32") {
    const localAppData = env.LOCALAPPDATA || path.join(homeDir, "AppData", "Local");
    return path.join(localAppData, "agy", "bin", "agy.exe");
  }
  return path.join(homeDir, ".local", "bin", "agy");
}

async function isExecutableFile(filePath: string): Promise<boolean> {
  try {
    await access(filePath, process.platform === "win32" ? fsConstants.F_OK : fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** 按优先级定位官方 agy 二进制：用户指定路径 -> 官方默认安装路径 -> 系统 PATH。 */
export async function resolveAntigravityBinary(customPath?: string): Promise<string | undefined> {
  const candidates: string[] = [];
  if (customPath?.trim()) candidates.push(path.resolve(customPath.trim()));
  candidates.push(defaultAntigravityBinaryPath());
  for (const candidate of candidates) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  const pathEnv = process.env.PATH ?? process.env.Path ?? "";
  const binaryNames = process.platform === "win32" ? ["agy.exe", "agy.cmd", "agy"] : ["agy"];
  for (const dir of pathEnv.split(path.delimiter).filter(Boolean)) {
    for (const name of binaryNames) {
      const full = path.join(dir, name);
      if (await isExecutableFile(full)) return full;
    }
  }
  return undefined;
}

/** 从 `agy --version` 输出中提取语义化版本号。 */
export function parseAntigravityVersion(raw: string): string | undefined {
  const match = raw.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return match?.[1];
}

/** 比较两个语义化版本号，a > b 返回 1，a < b 返回 -1，相等返回 0。 */
export function compareSemver(a: string | undefined, b: string | undefined): number {
  if (!a && !b) return 0;
  if (!a) return -1;
  if (!b) return 1;
  const parse = (value: string) => {
    const clean = value.trim().replace(/^v/i, "");
    const [core, pre] = clean.split("-", 2);
    const parts = (core ?? "").split(".").map((part) => Number.parseInt(part, 10) || 0);
    return { major: parts[0] ?? 0, minor: parts[1] ?? 0, patch: parts[2] ?? 0, pre: pre ?? "" };
  };
  const left = parse(a);
  const right = parse(b);
  for (const key of ["major", "minor", "patch"] as const) {
    if (left[key] !== right[key]) return left[key] > right[key] ? 1 : -1;
  }
  if (left.pre === right.pre) return 0;
  if (!left.pre) return 1;
  if (!right.pre) return -1;
  return left.pre > right.pre ? 1 : -1;
}

export async function readInstalledAntigravityVersion(binaryPath: string): Promise<string | undefined> {
  try {
    const isWindowsBatch = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(binaryPath);
    const file = isWindowsBatch ? (process.env.ComSpec || "cmd.exe") : binaryPath;
    const args = isWindowsBatch ? ["/d", "/s", "/c", binaryPath, "--version"] : ["--version"];
    const { stdout, stderr } = await execFileAsync(file, args, {
      timeout: 8_000,
      windowsHide: true,
    });
    return parseAntigravityVersion(`${stdout}\n${stderr}`);
  } catch {
    return undefined;
  }
}

export async function fetchAntigravityManifest(
  fetchImpl: typeof fetch = fetch,
  platformKey: string | undefined = antigravityPlatformKey(),
): Promise<AntigravityReleaseManifest> {
  if (!platformKey) throw new Error(`Unsupported platform/arch: ${process.platform}/${process.arch}`);
  const manifestUrl = `${ANTIGRAVITY_MANIFEST_BASE_URL}/manifests/${platformKey}.json`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 15_000);
  try {
    const proxy = fetchImpl === fetch && process.versions.bun ? await resolveAntigravityFetchProxy(manifestUrl) : undefined;
    const init: RequestInit & { proxy?: string } = { signal: controller.signal, ...(proxy ? { proxy } : {}) };
    const response = await fetchImpl(manifestUrl, init);
    if (!response.ok) throw new Error(`Manifest request failed (${response.status})`);
    const data = await response.json() as Partial<AntigravityReleaseManifest>;
    if (!data || typeof data.version !== "string" || typeof data.url !== "string" || typeof data.sha512 !== "string") {
      throw new Error("Invalid Antigravity release manifest");
    }
    const parsedUrl = new URL(data.url);
    if (parsedUrl.protocol !== "https:") throw new Error("Refusing non-HTTPS Antigravity binary URL");
    return {
      version: data.version.trim(),
      url: data.url.trim(),
      sha512: data.sha512.trim().toLowerCase(),
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface InstallAntigravityOptions {
  requestId: string;
  targetPath?: string;
  fetchImpl?: typeof fetch;
  onProgress?: (progress: AntigravityProgressInfo) => void;
  beforeReplace?: () => Promise<void>;
}

/** 从官方清单下载未修改的 agy 二进制并校验 SHA512 后安装/更新到目标路径。 */
export async function installLatestAntigravity(options: InstallAntigravityOptions): Promise<{ binaryPath: string; version: string }> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const emit = (stage: AntigravityProgressInfo["stage"], message?: string, percent?: number, version?: string) => {
    options.onProgress?.({ requestId: options.requestId, stage, message, percent, version });
  };
  emit("manifest", "Fetching official Antigravity release manifest...");
  const manifest = await fetchAntigravityManifest(fetchImpl);
  emit("downloading", `Downloading Antigravity CLI v${manifest.version}...`, 0, manifest.version);

  const downloadProxy = fetchImpl === fetch && process.versions.bun ? await resolveAntigravityFetchProxy(manifest.url) : undefined;
  const response = await fetchImpl(manifest.url, downloadProxy ? ({ proxy: downloadProxy } as RequestInit) : undefined);
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download Antigravity CLI (${response.status})`);
  }
  const totalBytes = Number(response.headers.get("content-length") ?? 0) || 0;
  const targetPath = options.targetPath?.trim() ? path.resolve(options.targetPath.trim()) : defaultAntigravityBinaryPath();
  const targetDir = path.dirname(targetPath);
  const stagingPath = path.join(targetDir, `.agy-download-${process.pid}-${Date.now()}.tmp`);
  await mkdir(targetDir, { recursive: true });

  const hash = createHash("sha512");
  const chunks: Uint8Array[] = [];
  let downloaded = 0;
  let lastPercent = -1;
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      const buf = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk);
      chunks.push(buf);
      hash.update(buf);
      downloaded += buf.byteLength;
      if (totalBytes > 0) {
        const percent = Math.min(99, Math.floor((downloaded / totalBytes) * 100));
        if (percent !== lastPercent) {
          lastPercent = percent;
          emit("downloading", `Downloading Antigravity CLI v${manifest.version}...`, percent, manifest.version);
        }
      }
    }

    emit("verifying", "Verifying SHA-512 checksum...", 100, manifest.version);
    const actualHash = hash.digest("hex").toLowerCase();
    if (actualHash !== manifest.sha512.toLowerCase()) {
      throw new Error("SHA-512 checksum mismatch for downloaded Antigravity CLI binary");
    }

    await writeFile(stagingPath, Buffer.concat(chunks));
    if (process.platform !== "win32") await chmod(stagingPath, 0o755);

    emit("installing", `Installing Antigravity CLI v${manifest.version}...`, 100, manifest.version);
    await options.beforeReplace?.();

    // Windows 下若目标文件存在，先尝试原子重命名，失败时退回删旧再移入。
    try {
      await rename(stagingPath, targetPath);
    } catch {
      await unlink(targetPath).catch(() => undefined);
      await rename(stagingPath, targetPath);
    }

    const verifiedVersion = (await readInstalledAntigravityVersion(targetPath)) ?? manifest.version;
    emit("done", `Antigravity CLI v${verifiedVersion} ready`, 100, verifiedVersion);
    return { binaryPath: targetPath, version: verifiedVersion };
  } catch (error) {
    await rm(stagingPath, { force: true }).catch(() => undefined);
    throw error;
  }
}
