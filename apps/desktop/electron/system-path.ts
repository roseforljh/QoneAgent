import { execFile } from "node:child_process";
import { lstatSync } from "node:fs";
import path from "node:path";

const READ_REGISTRY_PATH = "[Console]::OutputEncoding=[Text.Encoding]::UTF8;"
  + "[Environment]::GetEnvironmentVariable('Path','Machine');[Environment]::GetEnvironmentVariable('Path','User')";

function windowsRegPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "reg.exe");
}

/** 展开 Windows REG_EXPAND_SZ 中的 %VAR% 占位符，与 Environment.GetEnvironmentVariable 口径一致。 */
export function expandWindowsEnvVars(value: string, env: NodeJS.ProcessEnv = process.env): string {
  if (!value.includes("%")) return value;
  const lookup = new Map<string, string>();
  for (const [k, v] of Object.entries(env)) {
    if (typeof v === "string") lookup.set(k.toLowerCase(), v);
  }
  return value.replace(/%([^%]+)%/g, (match, name: string) => lookup.get(name.toLowerCase()) ?? match);
}

/** 从 `reg query <key> /v Path` 输出中提取值，比启动 PowerShell 快 50 倍以上。 */
export function parseRegQueryValue(stdout: string, valueName: string): string | undefined {
  const pattern = new RegExp(`^\\s*${valueName}\\s+REG_(?:EXPAND_)?SZ\\s+(.*)$`, "im");
  const match = pattern.exec(stdout);
  return match ? match[1]!.trim() : undefined;
}

function queryRegistryPath(regKey: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(windowsRegPath(), ["query", regKey, "/v", "Path"], { encoding: "utf8", windowsHide: true, timeout: 2_000 }, (error, stdout) => {
      if (error || !stdout) return resolve(undefined);
      const raw = parseRegQueryValue(stdout, "Path");
      resolve(raw ? expandWindowsEnvVars(raw) : undefined);
    });
  });
}

/** Machine then user entries, then entries only the launcher added; first occurrence wins. */
export function mergePathEntries(registry: string, inherited: string): string {
  const seen = new Set<string>();
  return [...registry.split(/[;\r\n]+/), ...inherited.split(";")]
    .map((entry) => entry.trim())
    .filter((entry) => {
      const key = entry.replace(/[\\/]+$/, "").toLowerCase();
      if (!key || seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .join(";");
}

export function windowsPowerShellPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.win32.join(env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

// Store 版应用执行别名（如 WindowsApps\pwsh.exe）是重解析点，stat/existsSync 会报 EACCES，必须用 lstatSync 检测。
function executableExists(candidate: string): boolean {
  try {
    return !lstatSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

/**
 * 解析 Windows 终端可执行文件的绝对路径，绕过 node-pty 查找 PATH 末尾缺分号项的缺陷；
 * 当 pwsh 不可用时自动降级到系统内置的 Windows PowerShell。
 */
export function resolveWindowsShell(
  shell: string,
  env: NodeJS.ProcessEnv = process.env,
  fileExists: (candidate: string) => boolean = executableExists,
): string {
  const trimmed = shell.trim();
  if (!trimmed) return windowsPowerShellPath(env);
  if (path.win32.isAbsolute(trimmed)) {
    if (fileExists(trimmed)) return trimmed;
    const base = path.win32.basename(trimmed).toLowerCase();
    if (base === "pwsh" || base === "pwsh.exe" || base === "powershell" || base === "powershell.exe") {
      return resolveWindowsShell(base, env, fileExists);
    }
    return trimmed;
  }

  const names = path.win32.extname(trimmed) ? [trimmed] : [`${trimmed}.exe`, trimmed];
  const pathValue = env.Path ?? env.PATH ?? "";
  for (const rawDir of pathValue.split(";")) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, "$1");
    if (!dir) continue;
    for (const name of names) {
      const candidate = path.win32.join(dir, name);
      if (fileExists(candidate)) return candidate;
    }
  }

  const lower = trimmed.toLowerCase();
  if (lower === "pwsh" || lower === "pwsh.exe") {
    const fallbacks = [
      path.win32.join(env.ProgramFiles ?? "C:\\Program Files", "PowerShell", "7", "pwsh.exe"),
      env.LOCALAPPDATA ? path.win32.join(env.LOCALAPPDATA, "Microsoft", "WindowsApps", "pwsh.exe") : "",
    ].filter(Boolean);
    for (const candidate of fallbacks) {
      if (fileExists(candidate)) return candidate;
    }
    return windowsPowerShellPath(env);
  }
  if (lower === "powershell" || lower === "powershell.exe") {
    return windowsPowerShellPath(env);
  }
  return trimmed;
}

/**
 * Explorer keeps the PATH it had at logon, so tools installed since then (bun,
 * cargo, …) are missing for apps started from the desktop. Re-read the current
 * PATH from the registry so the runtime, MCP servers and terminals can find them.
 */
export async function refreshWindowsPath(): Promise<void> {
  if (process.platform !== "win32") return;
  // 优先使用轻量原生 reg.exe 并发读取机器与用户 PATH（~12ms），失败时再回退 PowerShell（~600ms+）。
  const [machine, user] = await Promise.all([
    queryRegistryPath("HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment"),
    queryRegistryPath("HKCU\\Environment"),
  ]);
  const combined = [machine, user].filter(Boolean).join("\r\n");
  if (combined) {
    process.env.Path = mergePathEntries(combined, process.env.Path ?? "");
    return;
  }
  await new Promise<void>((resolve) => {
    // Absolute path: the PATH being repaired may not even reach PowerShell.
    execFile(windowsPowerShellPath(), ["-NoProfile", "-NonInteractive", "-Command", READ_REGISTRY_PATH],
      { encoding: "utf8", windowsHide: true, timeout: 5_000 }, (error, stdout) => {
        // Unreadable registry: keep the inherited PATH rather than block startup.
        if (!error && stdout.trim()) process.env.Path = mergePathEntries(stdout, process.env.Path ?? "");
        resolve();
      });
  });
}
