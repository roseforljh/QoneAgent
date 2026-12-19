import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { hasExplicitProxy } from "@qone/protocol/proxy-environment";
import { proxyForUrl } from "../system-proxy.js";

const execFileAsync = promisify(execFile);

export const ANTIGRAVITY_API_ORIGIN = "https://daily-cloudcode-pa.googleapis.com";
const LOOPBACK_NO_PROXY = ["localhost", "127.0.0.1", "[::1]"];
const REG_CACHE_TTL_MS = 5_000;

export interface ParsedWindowsProxy {
  httpProxy?: string;
  httpsProxy?: string;
  allProxy?: string;
  noProxy: string[];
}

let cachedWinProxy: { fetchedAt: number; value: ParsedWindowsProxy | undefined } | undefined;

function normalizeProxyUrl(raw: string, defaultScheme: "http" | "socks5" = "http"): string | undefined {
  const trimmed = raw.trim().replace(/\/+$/, "");
  if (!trimmed) return undefined;
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `${defaultScheme}://${trimmed}`;
  try {
    const parsed = new URL(withScheme);
    if (!parsed.hostname) return undefined;
    return parsed.href.replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

function windowsOverrideEntryToNoProxy(raw: string): string | undefined {
  const entry = raw.trim();
  if (!entry || entry.toLowerCase() === "<local>") return undefined;
  // 将常见 Windows 通配网段转为 Go net/httpProxy 原生支持的 CIDR，其余合法域名保留。
  const ipv4Star = /^(\d{1,3})(?:\.(\d{1,3}))?(?:\.(\d{1,3}))?\.\*$/.exec(entry);
  if (ipv4Star) {
    const a = Number(ipv4Star[1]);
    if (a === 127) return undefined;
    if (ipv4Star[3] !== undefined) return `${a}.${ipv4Star[2]}.${ipv4Star[3]}.0/24`;
    if (ipv4Star[2] !== undefined) return `${a}.${ipv4Star[2]}.0.0/16`;
    return `${a}.0.0.0/8`;
  }
  if (/^(?:\*\.)?(?:[\w.-]+|\[[\da-f:]+\])(?::\d+)?$/i.test(entry)) {
    return entry.replace(/^\*\./, ".");
  }
  return undefined;
}

/** 解析 `reg query "HKCU\Software\Microsoft\Windows\CurrentVersion\Internet Settings"` 输出。 */
export function parseWindowsProxyRegistryOutput(stdout: string): ParsedWindowsProxy | undefined {
  const enableMatch = /^\s*ProxyEnable\s+REG_DWORD\s+(0x[0-9a-f]+|\d+)/im.exec(stdout);
  const enabled = enableMatch ? Number.parseInt(enableMatch[1]!, enableMatch[1]!.startsWith("0x") ? 16 : 10) : 0;
  if (enabled !== 1) return undefined;

  const serverMatch = /^\s*ProxyServer\s+REG_SZ\s+(.+)$/im.exec(stdout);
  const serverRaw = serverMatch?.[1]?.trim();
  if (!serverRaw) return undefined;

  const overrideMatch = /^\s*ProxyOverride\s+REG_SZ\s+(.+)$/im.exec(stdout);
  const noProxySet = new Set<string>(LOOPBACK_NO_PROXY);
  for (const part of overrideMatch?.[1]?.split(/[;\s]+/).filter(Boolean) ?? []) {
    const converted = windowsOverrideEntryToNoProxy(part);
    if (converted) noProxySet.add(converted);
  }

  let httpProxy: string | undefined;
  let httpsProxy: string | undefined;
  let allProxy: string | undefined;
  for (const segment of serverRaw.split(";").map((item) => item.trim()).filter(Boolean)) {
    const eq = segment.indexOf("=");
    if (eq < 0) {
      const url = normalizeProxyUrl(segment, "http");
      if (url) {
        httpProxy ??= url;
        httpsProxy ??= url;
      }
      continue;
    }
    const scheme = segment.slice(0, eq).trim().toLowerCase();
    const host = segment.slice(eq + 1).trim();
    if (scheme === "http") httpProxy = normalizeProxyUrl(host, "http");
    else if (scheme === "https") httpsProxy = normalizeProxyUrl(host, "http");
    else if (scheme === "socks" || scheme === "socks5") allProxy = normalizeProxyUrl(host, "socks5");
  }
  if (!httpProxy && !httpsProxy && !allProxy) return undefined;
  return { httpProxy, httpsProxy, allProxy, noProxy: [...noProxySet] };
}

async function readWindowsRegistryProxy(): Promise<ParsedWindowsProxy | undefined> {
  if (process.platform !== "win32") return undefined;
  const now = Date.now();
  if (cachedWinProxy && now - cachedWinProxy.fetchedAt < REG_CACHE_TTL_MS) {
    return cachedWinProxy.value;
  }
  try {
    const { stdout } = await execFileAsync(
      "reg",
      ["query", "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings"],
      { encoding: "utf8", windowsHide: true, timeout: 2_000 },
    );
    const parsed = parseWindowsProxyRegistryOutput(stdout);
    cachedWinProxy = { fetchedAt: now, value: parsed };
    return parsed;
  } catch {
    cachedWinProxy = { fetchedAt: now, value: undefined };
    return undefined;
  }
}

function mergeLoopbackNoProxy(existing: string | undefined, extra: readonly string[] = []): string {
  const items = new Set<string>(LOOPBACK_NO_PROXY);
  for (const part of (existing ?? "").split(",").map((item) => item.trim()).filter(Boolean)) {
    items.add(part);
  }
  for (const part of extra) {
    if (part.trim()) items.add(part.trim());
  }
  return [...items].join(",");
}

/** 构造带系统代理且确保 127.0.0.1 直连（保护本地 QoneAcpMcpBridge）的子进程环境变量。 */
export function buildAntigravityChildEnv(
  baseEnv: NodeJS.ProcessEnv,
  resolved: { url?: string; winProxy?: ParsedWindowsProxy },
): { env: NodeJS.ProcessEnv; proxyKey: string } {
  const env: NodeJS.ProcessEnv = { ...baseEnv };
  // Qone checks for updates itself. agy's detached updater opens a visible --version console on Windows (#1866).
  if (process.platform === "win32") env.AGY_CLI_DISABLE_AUTO_UPDATE = "true";
  const existingNoProxy = env.NO_PROXY ?? env.no_proxy;

  if (hasExplicitProxy(baseEnv)) {
    const noProxy = mergeLoopbackNoProxy(existingNoProxy);
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
    const key = [
      env.HTTPS_PROXY ?? env.https_proxy ?? "",
      env.HTTP_PROXY ?? env.http_proxy ?? "",
      env.ALL_PROXY ?? env.all_proxy ?? "",
    ].join("|");
    return { env, proxyKey: key };
  }

  const normalizedUrl = resolved.url ? normalizeProxyUrl(resolved.url) : undefined;
  if (normalizedUrl) {
    if (normalizedUrl.startsWith("socks")) {
      env.ALL_PROXY = normalizedUrl;
      env.all_proxy = normalizedUrl;
    } else {
      env.HTTP_PROXY = normalizedUrl;
      env.http_proxy = normalizedUrl;
      env.HTTPS_PROXY = normalizedUrl;
      env.https_proxy = normalizedUrl;
    }
    const noProxy = mergeLoopbackNoProxy(existingNoProxy, resolved.winProxy?.noProxy);
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
    return { env, proxyKey: normalizedUrl };
  }

  const win = resolved.winProxy;
  if (win) {
    if (win.httpProxy) {
      env.HTTP_PROXY = win.httpProxy;
      env.http_proxy = win.httpProxy;
    }
    if (win.httpsProxy) {
      env.HTTPS_PROXY = win.httpsProxy;
      env.https_proxy = win.httpsProxy;
    }
    if (win.allProxy) {
      env.ALL_PROXY = win.allProxy;
      env.all_proxy = win.allProxy;
    }
    const noProxy = mergeLoopbackNoProxy(existingNoProxy, win.noProxy);
    env.NO_PROXY = noProxy;
    env.no_proxy = noProxy;
    return { env, proxyKey: [win.httpsProxy ?? "", win.httpProxy ?? "", win.allProxy ?? ""].join("|") };
  }

  return { env, proxyKey: "" };
}

/**
 * 动态解析当前系统代理（优先走 Electron 实时系统代理含 PAC/WPAD，独立进程回退读取 Windows 注册表），
 * 使仅开启系统代理、未开 TUN 时 `agy.exe` 也能稳定访问 Google 服务且本机回环直连。
 */
export async function resolveAntigravityChildEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
): Promise<{ env: NodeJS.ProcessEnv; proxyKey: string }> {
  if (hasExplicitProxy(baseEnv)) {
    return buildAntigravityChildEnv(baseEnv, {});
  }
  const [electronProxy, winProxy] = await Promise.all([
    proxyForUrl(new URL(ANTIGRAVITY_API_ORIGIN)).catch(() => ""),
    readWindowsRegistryProxy(),
  ]);
  return buildAntigravityChildEnv(baseEnv, {
    url: electronProxy || undefined,
    winProxy,
  });
}

/** 为 `installer.ts` 在 Bun/独立运行时解析单次请求的系统代理 URL。 */
export async function resolveAntigravityFetchProxy(targetUrl: string): Promise<string | undefined> {
  const fromElectron = await proxyForUrl(new URL(targetUrl)).catch(() => "");
  if (fromElectron) return normalizeProxyUrl(fromElectron);
  const win = await readWindowsRegistryProxy();
  return win?.httpsProxy ?? win?.httpProxy ?? win?.allProxy;
}
