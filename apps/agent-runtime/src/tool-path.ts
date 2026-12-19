import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { qoneRuntimeDir } from "@qone/shared";

/**
 * Qone's shells inherit the PATH Qone started with, so a CLI installed later (by the agent,
 * a skill installer or the user) stays "not found" until restart. Shells and skill checks
 * use this PATH instead: the inherited entries first, then the current Windows user/machine
 * PATH, then bin directories Qone itself installed tools into.
 */
const REFRESH_MS = 30_000;
const win = process.platform === "win32";
const toolDirsFile = () => path.join(qoneRuntimeDir(), "tool-paths.json");
let registry: string[] = [];
let loadedAt = 0;
let loading: Promise<void> | undefined;
let toolDirs: string[] | undefined;

const key = (dir: string) => {
  const normal = path.normalize(dir).replace(/[\\/]+$/, "");
  return win ? normal.toLowerCase() : normal;
};

function savedToolDirs(): string[] {
  if (toolDirs) return toolDirs;
  try {
    const parsed = JSON.parse(readFileSync(toolDirsFile(), "utf8")) as unknown;
    toolDirs = Array.isArray(parsed) ? parsed.filter((dir): dir is string => typeof dir === "string") : [];
  } catch { toolDirs = []; }
  return toolDirs;
}

/** Remembers a directory a skill installer put binaries in; persisted so it survives restarts. */
export function addToolDir(dir: string): void {
  const dirs = savedToolDirs();
  if (dirs.some((item) => key(item) === key(dir))) return;
  toolDirs = [...dirs, dir];
  mkdirSync(path.dirname(toolDirsFile()), { recursive: true });
  writeFileSync(toolDirsFile(), JSON.stringify(toolDirs), "utf8");
}

// .NET expands REG_EXPAND_SZ values; UTF-8 output keeps non-ASCII user folders intact.
const READ_REGISTRY_PATH = "[Console]::OutputEncoding=[Text.Encoding]::UTF8; [Environment]::GetEnvironmentVariable('Path','Machine'); [Environment]::GetEnvironmentVariable('Path','User')";

/** Re-reads the persistent Windows PATH. Never rejects; a failed read keeps the last value. */
export function refreshPath(): Promise<void> {
  if (!win) return Promise.resolve();
  return loading ??= new Promise<void>((resolve) => {
    execFile("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", READ_REGISTRY_PATH], { windowsHide: true, timeout: 10_000 }, (error, stdout) => {
      if (!error) {
        registry = stdout.split(/\r?\n/).flatMap((line) => line.split(";")).map((dir) => dir.trim()).filter(Boolean);
        loadedAt = Date.now();
      }
      loading = undefined;
      resolve();
    });
  });
}

/** `base` (the inherited PATH) keeps its order; newer entries are appended once. */
export function currentPath(base = process.env.PATH ?? process.env.Path ?? ""): string {
  if (win && Date.now() - loadedAt > REFRESH_MS) void refreshPath();
  const seen = new Set<string>();
  const dirs: string[] = [];
  for (const dir of [...base.split(path.delimiter), ...registry, ...savedToolDirs()]) {
    if (!dir || seen.has(key(dir))) continue;
    seen.add(key(dir));
    dirs.push(dir);
  }
  return dirs.join(path.delimiter);
}

/** Sets the merged PATH on a spawn environment, reusing its existing key ("Path" on Windows). */
export function withCurrentPath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const pathKey = Object.keys(env).find((name) => name.toLowerCase() === "path") ?? "PATH";
  return { ...env, [pathKey]: currentPath(env[pathKey] ?? "") };
}

/** Absolute path of an executable on the merged PATH, honouring PATHEXT on Windows. */
export function findExecutable(name: string, searchPath = currentPath()): string | undefined {
  // Runnable forms first: npm ships both `npm` (a POSIX script) and `npm.cmd`.
  const extensions = win ? [...(process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean), ""] : [""];
  for (const dir of searchPath.split(path.delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      const file = path.join(dir, name + extension);
      try { if (existsSync(file) && statSync(file).isFile()) return file; } catch { /* Unreadable entry. */ }
    }
  }
  return undefined;
}
