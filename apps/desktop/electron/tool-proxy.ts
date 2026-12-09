import { execFile } from "node:child_process";
import path from "node:path";
import { windowsPowerShellPath } from "./system-path";

interface WindowsProxy {
  ProxyEnable?: number;
  ProxyServer?: string;
  ProxyOverride?: string;
  AutoConfigURL?: string;
  AutoDetect?: boolean;
}

export function manualToolProxy(settings: WindowsProxy): Record<string, string> | undefined {
  if (!settings.ProxyEnable || !settings.ProxyServer || settings.AutoConfigURL || settings.AutoDetect) return;
  const proxy = settings.ProxyServer.trim();
  const bypass = new Set(["localhost", "127.0.0.1", "[::1]"]);
  for (const pattern of settings.ProxyOverride?.split(/[;\s]+/).filter(Boolean) ?? []) {
    if (pattern === "127.*") continue; // Export the canonical loopback hosts, not a wildcard unsupported by NO_PROXY.
    if (!/^(?:\*\.)?(?:[\w.-]+|\[[\da-f:]+\])(?::\d+)?$/i.test(pattern)) return;
    bypass.add(pattern.replace(/^\*\./, "."));
  }
  const env: Record<string, string> = { NO_PROXY: [...bypass].join(",") };
  for (const entry of proxy.split(";")) {
    const match = /^(?:(http|https|socks)=)?((?:[\w.-]+|\[[\da-f:]+\])(?::\d+)?)$/i.exec(entry.trim());
    if (!match) return;
    const [, kind, host] = match;
    if (!kind) env.HTTP_PROXY = env.HTTPS_PROXY = `http://${host}`;
    else if (kind.toLowerCase() === "socks") env.ALL_PROXY = `socks5://${host}`;
    else env[`${kind.toUpperCase()}_PROXY`] = `http://${host}`;
  }
  return env;
}

function windowsRegPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
}

function queryReg(args: string[]): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(windowsRegPath(), args, { encoding: "utf8", windowsHide: true, timeout: 2_000 }, (error, stdout) => {
      resolve(error || !stdout ? undefined : stdout);
    });
  });
}

/** 直接解析 reg.exe 输出的 Internet Settings 与 Connections，避免冷启动拉起第二个 PowerShell 进程。 */
export function parseWindowsProxyRegistry(internetSettingsStdout: string, connectionsStdout?: string): WindowsProxy {
  const result: WindowsProxy = {};
  for (const line of internetSettingsStdout.split(/\r?\n/)) {
    const match = /^\s*([A-Za-z0-9_]+)\s+REG_(DWORD|SZ|EXPAND_SZ)\s+(.*)$/.exec(line);
    if (!match) continue;
    const [, name, type, raw] = match;
    const value = raw!.trim();
    if (name === "ProxyEnable" && type === "DWORD") {
      result.ProxyEnable = value.startsWith("0x") ? parseInt(value, 16) : Number(value);
    } else if (name === "ProxyServer") {
      result.ProxyServer = value;
    } else if (name === "ProxyOverride") {
      result.ProxyOverride = value;
    } else if (name === "AutoConfigURL") {
      result.AutoConfigURL = value;
    }
  }
  if (connectionsStdout) {
    const binMatch = /^\s*DefaultConnectionSettings\s+REG_BINARY\s+([0-9a-fA-F]+)/m.exec(connectionsStdout);
    if (binMatch && binMatch[1]!.length >= 24) {
      const bytes = Buffer.from(binMatch[1]!.slice(0, 24), "hex");
      result.AutoDetect = (bytes.readUInt32LE(8) & 8) !== 0;
    }
  }
  return result;
}

/** PAC/WPAD stays in Chromium; only a static policy can be expressed as child-process environment variables. */
export async function readToolSystemProxy(): Promise<Record<string, string> | undefined> {
  if (process.platform !== "win32") return undefined;
  const baseKey = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings";
  const [settingsOut, connectionsOut] = await Promise.all([
    queryReg(["query", baseKey]),
    queryReg(["query", `${baseKey}\\Connections`, "/v", "DefaultConnectionSettings"]),
  ]);
  if (settingsOut) {
    return manualToolProxy(parseWindowsProxyRegistry(settingsOut, connectionsOut));
  }
  const script = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
    + "$k='HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';"
    + "$s=Get-ItemProperty -LiteralPath $k -ErrorAction Stop;"
    + "$c=(Get-ItemProperty -LiteralPath ($k+'\\Connections') -ErrorAction SilentlyContinue).DefaultConnectionSettings;"
    + "[pscustomobject]@{ProxyEnable=$s.ProxyEnable;ProxyServer=$s.ProxyServer;ProxyOverride=$s.ProxyOverride;AutoConfigURL=$s.AutoConfigURL;AutoDetect=($c.Length -ge 12 -and ([BitConverter]::ToUInt32($c,8) -band 8) -ne 0)} | ConvertTo-Json -Compress";
  return new Promise(resolve => execFile(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", script],
    { encoding: "utf8", windowsHide: true, timeout: 5_000 }, (error, output) => {
      if (error) return resolve(undefined);
      try { resolve(manualToolProxy(JSON.parse(output))); }
      catch { resolve(undefined); }
    }));
}
