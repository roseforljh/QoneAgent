import { execFile } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { parseFrontmatter } from "@earendil-works/pi-coding-agent";
import { createLogger } from "@qone/shared";
import type { SkillInfo } from "@qone/protocol";
import { runtimeError } from "./runtime-localization.js";
import { addToolDir, currentPath, findExecutable, refreshPath, withCurrentPath } from "./tool-path.js";

const log = createLogger("skill-dependencies");

/**
 * Skills declare the CLIs they drive in OpenClaw's frontmatter format (`metadata.openclaw`,
 * legacy `clawdbot`/`clawdis`): `requires.bins`/`anyBins`, `os`, and `install` specs.
 * https://docs.openclaw.ai/tools/skills#gating . Without this a skill whose CLI is missing
 * is listed as usable and fails on first use, so the model learns to avoid it.
 */
type Kind = "brew" | "uv" | "node" | "go";
export interface InstallSpec { kind: Kind; target: string; bins: string[] }
export interface SkillRequirements { bins: string[]; anyBins: string[]; os: string[]; install: InstallSpec[] }

// Upstream picks Homebrew → uv → node → go; only a manager present on this machine is used.
const KINDS: Kind[] = ["brew", "uv", "node", "go"];
const FIELD: Record<Kind, string> = { brew: "formula", uv: "package", node: "package", go: "module" };
const MANAGER: Record<Kind, string> = { brew: "brew", uv: "uv", node: "npm", go: "go" };
// No leading "-", whitespace or shell metacharacters: specs become argv, and npm runs through cmd.exe.
const SAFE_TARGET: Record<Kind, RegExp> = {
  brew: /^[a-z0-9][\w@.+-]*(?:\/[\w@.+-]+){0,2}$/i,
  uv: /^[A-Za-z0-9][\w.-]*(?:\[[\w.,-]+\])?(?:==[\w.+!-]+)?$/,
  node: /^(?:@[a-z0-9][\w.-]*\/)?[a-z0-9][\w.-]*(?:@[\w.*~-]+)?$/i,
  go: /^[\w.-]+(?:\/[\w.-]+)+(?:@[\w.+-]+)?$/,
};
const BIN = /^[\w.-]+$/;
const OS: Record<string, string> = { darwin: "darwin", macos: "darwin", linux: "linux", win32: "win32", windows: "win32" };
const INSTALL_TIMEOUT = 5 * 60_000;

const record = (value: unknown): Record<string, unknown> | undefined =>
  value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const strings = (value: unknown, valid = BIN) => Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && valid.test(item)) : [];
const osMatches = (list: string[]) => !list.length || list.some((os) => OS[os.toLowerCase()] === process.platform);

export function parseSkillRequirements(frontmatter: Record<string, unknown>): SkillRequirements | undefined {
  let metadata: unknown = frontmatter.metadata;
  if (typeof metadata === "string") { try { metadata = JSON.parse(metadata); } catch { metadata = undefined; } }
  const meta = record(metadata);
  const block = record(meta?.openclaw) ?? record(meta?.clawdbot) ?? record(meta?.clawdis) ?? record(frontmatter.clawdis);
  if (!block) return undefined;
  const requires = record(block.requires);
  const install = (Array.isArray(block.install) ? block.install : []).flatMap((raw): InstallSpec[] => {
    const spec = record(raw);
    const kind = spec?.kind as Kind;
    const target = spec?.[FIELD[kind]];
    if (!spec || !KINDS.includes(kind) || typeof target !== "string" || !SAFE_TARGET[kind].test(target) || !osMatches(strings(spec.os, /^\w+$/))) return [];
    return [{ kind, target, bins: strings(spec.bins) }];
  });
  return { bins: strings(requires?.bins), anyBins: strings(requires?.anyBins), os: strings(block.os, /^\w+$/), install };
}

const parsed = new Map<string, { mtimeMs: number; requirements?: SkillRequirements }>();

/** Cached by file time; a skill file that cannot be read has no declared requirements. */
export function skillRequirements(file: string): SkillRequirements | undefined {
  try {
    const { mtimeMs } = statSync(file);
    const cached = parsed.get(file);
    if (cached?.mtimeMs === mtimeMs) return cached.requirements;
    const requirements = parseSkillRequirements(parseFrontmatter(readFileSync(file, "utf8")).frontmatter as Record<string, unknown>);
    parsed.set(file, { mtimeMs, requirements });
    return requirements;
  } catch { return undefined; }
}

export function missingBins(requirements: SkillRequirements, searchPath = currentPath()): string[] {
  const missing = requirements.bins.filter((bin) => !findExecutable(bin, searchPath));
  if (requirements.anyBins.length && !requirements.anyBins.some((bin) => findExecutable(bin, searchPath))) missing.push(requirements.anyBins.join(" | "));
  return missing;
}

export function installCommand(spec: InstallSpec): string[] {
  switch (spec.kind) {
    case "brew": return ["brew", "install", spec.target];
    case "uv": return ["uv", "tool", "install", spec.target];
    case "node": return ["npm", "install", "-g", spec.target];
    case "go": return ["go", "install", spec.target.includes("@") ? spec.target : `${spec.target}@latest`];
  }
}

/** The spec that provides a missing binary, preferring one whose package manager is present. */
function chooseSpec(requirements: SkillRequirements, missing: string[], searchPath: string): InstallSpec | undefined {
  const wanted = new Set(missing.flatMap((bin) => bin.split(" | ")));
  const useful = requirements.install.filter((spec) => !spec.bins.length || spec.bins.some((bin) => wanted.has(bin)));
  return KINDS.flatMap((kind) => useful.filter((spec) => spec.kind === kind)).find((spec) => findExecutable(MANAGER[spec.kind], searchPath)) ?? useful[0];
}

const installing = new Map<string, Promise<void>>();
const failures = new Map<string, string>();

export type SkillDependencyStatus = NonNullable<SkillInfo["dependencies"]>;

/** What the settings page shows; undefined when the skill declares nothing or everything is present. */
export function skillDependencyStatus(file: string): SkillDependencyStatus | undefined {
  const requirements = skillRequirements(file);
  if (!requirements) return undefined;
  if (!osMatches(requirements.os)) return { missing: [], unsupported: true };
  const searchPath = currentPath();
  const missing = missingBins(requirements, searchPath);
  if (!missing.length) { failures.delete(file); return undefined; }
  const spec = chooseSpec(requirements, missing, searchPath);
  return {
    missing,
    ...(spec ? { command: installCommand(spec).join(" ") } : {}),
    ...(installing.has(file) ? { installing: true } : {}),
    ...(failures.has(file) ? { error: failures.get(file) } : {}),
  };
}

export const withDependencyStatus = <T extends { path: string }>(skill: T): T => {
  const dependencies = skillDependencyStatus(skill.path);
  return dependencies ? { ...skill, dependencies } : skill;
};

/** One line for the model when a listed skill cannot run as installed; undefined when it can. */
export function skillAvailabilityNote(file: string): string | undefined {
  const status = skillDependencyStatus(file);
  if (!status) return undefined;
  if (status.unsupported) return `Not supported on ${process.platform}.`;
  const needs = status.missing.map((bin) => `\`${bin}\``).join(", ");
  if (status.installing) return `Qone is installing ${needs}; retry shortly.`;
  return status.command ? `Needs ${needs} (not found). Install first: \`${status.command}\`.` : `Needs ${needs} (not found); install it before use.`;
}

type Runner = (file: string, args: string[], timeout: number) => Promise<string>;

const runFile: Runner = (file, args, timeout) => new Promise((resolve, reject) => {
  // Windows refuses to spawn .cmd/.bat without a shell; every argument passed SAFE_TARGET.
  const viaShell = process.platform === "win32" && /\.(?:cmd|bat)$/i.test(file);
  execFile(viaShell ? `"${file}"` : file, args, { windowsHide: true, timeout, shell: viaShell, env: withCurrentPath(process.env) }, (error, stdout, stderr) => {
    if (error) reject(new Error(`${path.basename(file)} ${args.join(" ")} failed: ${(stderr || error.message).trim().slice(-600)}`));
    else resolve(stdout.trim());
  });
});

/** Where the manager puts executables, so a fresh install is reachable even if that directory is not on PATH. */
async function binDir(kind: Kind, manager: string, run: Runner): Promise<string | undefined> {
  if (kind === "uv") return run(manager, ["tool", "dir", "--bin"], 30_000);
  if (kind === "node") { const prefix = await run(manager, ["prefix", "-g"], 30_000); return process.platform === "win32" ? prefix : path.join(prefix, "bin"); }
  if (kind === "go") { const gobin = await run(manager, ["env", "GOBIN"], 30_000); return gobin || path.join(await run(manager, ["env", "GOPATH"], 30_000), "bin"); }
  return path.join(await run(manager, ["--prefix"], 30_000), "bin");
}

/**
 * Installs what an installed skill declares but this machine lacks: in the background after a skill
 * is installed, or from the settings button. Never rejects; a failure is kept for the settings page
 * until the next attempt, and the skill list tells the model how to finish.
 */
export function installSkillDependencies(file: string, run: Runner = runFile): Promise<void> {
  const active = installing.get(file);
  if (active) return active;
  failures.delete(file);
  const task = (async () => {
    await refreshPath();
    const requirements = skillRequirements(file);
    if (!requirements || !osMatches(requirements.os)) return;
    const searchPath = currentPath();
    const missing = missingBins(requirements, searchPath);
    if (!missing.length) return;
    const bins = missing.join(", ");
    const spec = chooseSpec(requirements, missing, searchPath);
    if (!spec) throw runtimeError("skills.dependencies.noInstaller", { bins });
    const manager = findExecutable(MANAGER[spec.kind], searchPath);
    if (!manager) throw runtimeError("skills.dependencies.noManager", { bins, manager: MANAGER[spec.kind] });
    await run(manager, installCommand(spec).slice(1), INSTALL_TIMEOUT);
    const dir = await binDir(spec.kind, manager, run).catch(() => undefined);
    if (dir && missingBins(requirements, `${currentPath()}${path.delimiter}${dir}`).length < missing.length) addToolDir(dir);
    await refreshPath();
    const left = missingBins(requirements);
    if (left.length) throw runtimeError("skills.dependencies.stillMissing", { command: installCommand(spec).join(" "), bins: left.join(", ") });
    log.info("skill dependency installed", { file, installer: spec.kind, target: spec.target });
  })().catch((error) => {
    failures.set(file, error instanceof Error ? error.message : String(error));
    log.warn("skill dependency install failed", { file, error: String(error) });
  }).finally(() => installing.delete(file));
  installing.set(file, task);
  return task;
}
