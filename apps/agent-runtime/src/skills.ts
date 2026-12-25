import { runtimeError } from "./runtime-localization";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  DefaultResourceLoader,
  createCodemodeExtension,
  createToolSearchExtension,
  parseFrontmatter,
  type Skill,
  type ResourceLoader,
  type ExtensionFactory,
  type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { readSystemPrompt } from "./system-prompt.js";
import { qonePiStateDir, qoneSkillsDir, qoneBuiltinSkillsDir, qoneSkillCacheDir, qoneSettingsPath } from "@qone/shared";
import { globalInstructionsPath, readGlobalInstructions } from "./global-instructions.js";
import { workspaceInstructions } from "./workspace-instructions.js";
import { toolPromptContextExtension } from "./tool-prompt-context.js";
import { stableToolSearch } from "./stable-tool-search.js";
import { mcpOutputLimitExtension } from "./mcp-output-limit.js";
import { harnessSurfaceExtension } from "./harness-surface.js";
import { assertUserSkillName, isBuiltinSkillName } from "./builtin-skills/identity.js";
import { SKILL_PUBLISHER_FILE } from "./skill-catalog.js";
import { listBuiltinSkills } from "./builtin-skills/manager.js";
import { withDependencyStatus } from "./skill-dependencies.js";
import eccResources from "./builtin-subagents/ecc-resources.json";
import { syncedSkills, saveSyncedSkills } from "./claude-code/skills";
import type { SkillInfo } from "@qone/protocol";
export type { SkillInfo } from "@qone/protocol";

export function qoneAgentDir(): string {
  return qonePiStateDir();
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_SKILL_CONTENT_BYTES = 2 * 1024 * 1024;

const materializedEccRoots = new Map<string, string[]>();
const ECC_INDEX_NAME = "ecc-reference-index";
const MAX_SKILL_DESCRIPTION = 1024;

/**
 * Subagents get one index skill instead of every ECC skill: listing all of them put
 * their descriptions into each subagent request. The index names every topic, so the
 * model still matches a task to it, then reads the specific SKILL.md path it lists.
 */
function eccIndexSkill(root: string, skills: { name: string; description: string; file: string }[]): string {
  const prefix = "Reference skill index. Read it when a task involves any of: ";
  const names = skills.map((skill) => skill.name).join(", ");
  const description = prefix.length + names.length + 1 <= MAX_SKILL_DESCRIPTION
    ? `${prefix}${names}.` : `${prefix}${names.slice(0, MAX_SKILL_DESCRIPTION - prefix.length - 1)}…`;
  return [
    "---", `name: ${ECC_INDEX_NAME}`, `description: ${JSON.stringify(description)}`, "---", "",
    "# Reference skills", "",
    "Read the SKILL.md of each skill that matches the task before applying it.", "",
    ...skills.map((skill) => `- **${skill.name}**: ${skill.description}\n  ${path.join(root, skill.file)}`),
    "",
  ].join("\n");
}

async function ensureEccReferenceSkills(): Promise<string[]> {
  const root = path.join(qoneBuiltinSkillsDir(), "ecc-reference", eccResources.revision);
  const cached = materializedEccRoots.get(root);
  if (cached && existsSync(root)) return cached.slice();
  const paths = new Set<string>();
  const ensuredDirs = new Set<string>();
  const indexed: { name: string; description: string; file: string }[] = [];
  for (const [relative, content] of Object.entries(eccResources.files)) {
    const destination = path.resolve(root, relative.replaceAll("/", path.sep));
    if (destination !== root && !destination.startsWith(`${root}${path.sep}`)) throw new Error("Invalid ECC reference path");
    const dir = path.dirname(destination);
    if (!ensuredDirs.has(dir)) {
      await mkdir(dir, { recursive: true });
      ensuredDirs.add(dir);
    }
    if (!existsSync(destination)) await writeFile(destination, content, "utf8");
    if (relative.startsWith("skills/") && relative.endsWith("/SKILL.md")) {
      const frontmatter = parseFrontmatter(content).frontmatter as { name?: unknown; description?: unknown };
      const name = typeof frontmatter.name === "string" ? frontmatter.name : path.basename(dir);
      const description = typeof frontmatter.description === "string" ? frontmatter.description.replace(/\s+/g, " ").trim() : "";
      indexed.push({ name, description, file: relative.replaceAll("/", path.sep) });
    }
  }
  const indexDir = path.join(root, ECC_INDEX_NAME);
  await mkdir(indexDir, { recursive: true });
  const index = eccIndexSkill(root, indexed);
  const indexFile = path.join(indexDir, "SKILL.md");
  if (!existsSync(indexFile) || readFileSync(indexFile, "utf8") !== index) await writeFile(indexFile, index, "utf8");
  paths.add(indexDir);
  const list = [...paths];
  materializedEccRoots.set(root, list);
  return list.slice();
}

export async function deleteLocalSkill(skillId: string): Promise<void> {
  assertUserSkillName(skillId);
  const imported = syncedSkills();
  const { skills } = await createResourceLoader(process.cwd());
  const skill = skills.find(skill => skill.id === skillId && !skill.builtin);
  if (!skill) throw new Error(`Unknown skill: ${skillId}`);
  if (imported.some(item => item.path === skill.path)) {
    // Imported resources belong to Claude Code; remove Qone's registration only.
    saveSyncedSkills(imported.filter(item => item.path !== skill.path));
    return;
  }
  const root = path.resolve(qoneSkillsDir());
  const directory = path.dirname(path.resolve(skill.path));
  if (path.dirname(directory) !== root || path.basename(skill.path) !== "SKILL.md") throw new Error("Skill is outside the installed skills directory");
  await rm(directory, { recursive: true });
}

export async function installLocalSkill(content: string): Promise<SkillInfo> {
  return writeSkillContent(content);
}

function isEditableLocalSkillPath(filePath: string, importedPaths: ReadonlySet<string>): boolean {
  if (importedPaths.has(filePath)) return false;
  const root = path.resolve(qoneSkillsDir());
  const directory = path.dirname(path.resolve(filePath));
  return path.dirname(directory) === root && path.basename(filePath) === "SKILL.md";
}

function formatSkillContent(
  name: string,
  description: string,
  instructions: string,
  existingFrontmatter?: Record<string, unknown>,
): string {
  const lines = [
    "---",
    `name: ${name}`,
    `description: ${JSON.stringify(description.replace(/[\r\n]+/g, " "))}`,
  ];
  if (existingFrontmatter) {
    for (const [key, value] of Object.entries(existingFrontmatter)) {
      if (key === "name" || key === "description" || value === undefined) continue;
      lines.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  lines.push("---", "", instructions, "");
  return lines.join("\n");
}

function normalizeSkillFormInput(name: string, description: string, instructions: string) {
  const normalizedName = name.trim().toLowerCase();
  const normalizedDescription = description.trim();
  const normalizedInstructions = instructions.trim();
  if (!SKILL_NAME.test(normalizedName)) throw runtimeError("skills.skill_names_may_only_contain_lowercase_letters_numbers_and", {});
  if (!normalizedDescription) throw runtimeError("skills.the_skill_description_cannot_be_empty", {});
  if (!normalizedInstructions) throw runtimeError("skills.the_skill_instructions_cannot_be_empty", {});
  return { name: normalizedName, description: normalizedDescription, instructions: normalizedInstructions };
}

async function validateStagedSkill(content: string, expectedName?: string): Promise<{ staging: string; skill: Skill }> {
  if (!content.trim() || Buffer.byteLength(content, "utf8") > MAX_SKILL_CONTENT_BYTES) throw runtimeError("skills.the_skill_file_is_empty_or_exceeds_2_mb", {});
  const agentDir = qoneAgentDir();
  const cacheDir = qoneSkillCacheDir();
  await mkdir(cacheDir, { recursive: true });
  const staging = await mkdtemp(path.join(cacheDir, ".skill-import-"));
  try {
    const skillFile = path.join(staging, "SKILL.md");
    await writeFile(skillFile, content, "utf8");
    const loaded = new DefaultResourceLoader({
      cwd: staging,
      agentDir,
      noSkills: true,
      noContextFiles: true,
      additionalSkillPaths: [staging],
      noExtensions: true,
    });
    await loaded.reload();
    const skill = loaded.getSkills().skills[0];
    if (!skill || loaded.getSkills().skills.length !== 1) throw runtimeError("skills.invalid_skill_file_format", {});
    if (!SKILL_NAME.test(skill.name)) throw runtimeError("skills.skill_names_may_only_contain_lowercase_letters_numbers_and", {});
    if (expectedName && skill.name !== expectedName) throw runtimeError("skills.the_skill_name_does_not_match_the_creation_form", {});
    assertUserSkillName(skill.name);
    return { staging, skill };
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
}

export async function createLocalSkill(name: string, description: string, instructions: string): Promise<SkillInfo> {
  const normalized = normalizeSkillFormInput(name, description, instructions);
  const content = formatSkillContent(normalized.name, normalized.description, normalized.instructions);
  return writeSkillContent(content, normalized.name);
}

export async function readLocalSkill(skillId: string): Promise<{ skill: SkillInfo; instructions: string; editable: boolean }> {
  const importedPaths = new Set(syncedSkills().map((item) => item.path));
  const { skills } = await createResourceLoader(process.cwd());
  const skill = skills.find((item) => item.id === skillId);
  if (!skill) throw runtimeError("skills.skill_not_found", { p0: skillId });
  const raw = readFileSync(skill.path, "utf8");
  const { body } = parseFrontmatter(raw);
  const editable = !skill.builtin && isEditableLocalSkillPath(skill.path, importedPaths);
  return { skill, instructions: body, editable };
}

export async function updateLocalSkill(
  skillId: string,
  name: string,
  description: string,
  instructions: string,
): Promise<SkillInfo> {
  assertUserSkillName(skillId);
  const normalized = normalizeSkillFormInput(name, description, instructions);
  assertUserSkillName(normalized.name);
  const importedPaths = new Set(syncedSkills().map((item) => item.path));
  const { skills } = await createResourceLoader(process.cwd());
  const existing = skills.find((item) => item.id === skillId && !item.builtin);
  if (!existing) throw runtimeError("skills.skill_not_found", { p0: skillId });
  if (!isEditableLocalSkillPath(existing.path, importedPaths)) {
    throw runtimeError("skills.only_installed_local_skills_can_be_edited", {});
  }
  const currentDirectory = path.dirname(path.resolve(existing.path));
  const root = path.resolve(qoneSkillsDir());
  const targetDirectory = path.join(root, normalized.name);
  const renamed = normalized.name !== skillId;
  if (renamed && existsSync(targetDirectory)) {
    throw runtimeError("skill-catalog.skill_is_already_installed", { p0: normalized.name });
  }
  const existingFrontmatter = parseFrontmatter(readFileSync(existing.path, "utf8")).frontmatter;
  const content = formatSkillContent(normalized.name, normalized.description, normalized.instructions, existingFrontmatter);
  const { staging, skill: validated } = await validateStagedSkill(content, normalized.name);
  await rm(staging, { recursive: true, force: true });

  // 改名时先移动目录再原子写入 SKILL.md，失败时回滚目录，保证附加资源不丢失
  if (renamed) await rename(currentDirectory, targetDirectory);
  const finalDirectory = renamed ? targetDirectory : currentDirectory;
  const targetFile = path.join(finalDirectory, "SKILL.md");
  const tempFile = path.join(finalDirectory, `.SKILL.md.${crypto.randomUUID()}.tmp`);
  try {
    await writeFile(tempFile, content, "utf8");
    await rename(tempFile, targetFile);
  } catch (error) {
    await rm(tempFile, { force: true }).catch(() => {});
    if (renamed) await rename(targetDirectory, currentDirectory).catch(() => {});
    throw error;
  }
  return {
    id: validated.name,
    name: validated.name,
    description: validated.description,
    path: targetFile,
    ...installedSource(targetFile),
  };
}

async function writeSkillContent(content: string, expectedName?: string): Promise<SkillInfo> {
  const skillsDir = qoneSkillsDir();
  const { staging, skill } = await validateStagedSkill(content, expectedName);
  try {
    const destination = path.join(skillsDir, skill.name);
    if (existsSync(destination)) throw runtimeError("skill-catalog.skill_is_already_installed", { p0: skill.name });
    await mkdir(skillsDir, { recursive: true });
    await rename(staging, destination);
    return { id: skill.name, name: skill.name, description: skill.description, path: path.join(destination, "SKILL.md") };
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/**
 * Keep skill discovery on Pi's ResourceLoader. The wrapper only exposes a
 * product-facing catalog for the GUI and persistence; it does not create a
 * second skill format.
 */
export async function createResourceLoader(cwd: string, additionalInstructions?: string, enableCodemode = false, includeEccReferences = false, extraExtensions: ExtensionFactory[] = []): Promise<{
  loader: ResourceLoader;
  skills: SkillInfo[];
}> {
  const agentDir = qoneAgentDir();
  const ownSkills = qoneSkillsDir();
  const builtinSkills = await listBuiltinSkills();
  const eccReferencePaths = includeEccReferences ? await ensureEccReferenceSkills() : [];
  const importedSkills = syncedSkills().filter(skill => existsSync(skill.path));
  const loader = new DefaultResourceLoader({
    cwd,
    agentDir,
    // Pi's default discovery also includes project and package skills.
    // QoneAgent only loads skills installed in its own data directory.
    noSkills: true,
    noContextFiles: true,
    // Suppress Pi's SYSTEM.md / APPEND_SYSTEM.md discovery. The eight modules
    // supply the fixed preamble, before any variable context sections.
    systemPrompt: "",
    systemPromptOverride: () => readSystemPrompt(),
    appendSystemPrompt: [],
    agentsFilesOverride: () => ({ agentsFiles: workspaceInstructions(cwd) }),
    additionalSkillPaths: [
      ...builtinSkills.filter((skill) => skill.enabled).map((skill) => path.dirname(skill.path)),
      ...(existsSync(ownSkills) ? [ownSkills] : []),
      ...importedSkills.filter(skill => !isBuiltinSkillName(skill.name)).map(skill => skill.path),
      ...eccReferencePaths,
    ],
    // A manually copied user skill cannot override a reserved built-in name,
    // including while the built-in is disabled.
    skillsOverride: (base) => ({
      ...base,
      skills: base.skills.filter((skill) => !isBuiltinSkillName(skill.name) || builtinSkills.some((builtin) => builtin.enabled && builtin.path === skill.filePath)),
    }),
    noExtensions: true,
    extensionFactories: [...extensionFactories(enableCodemode), ...extraExtensions],
    // Qone.md is user-level global guidance. It stays separate from Qone's
    // built-in rules so updating the file never replaces product behavior.
    appendSystemPromptOverride: () => {
      const instructions = promptGlobalInstructions();
      return [
        qoneConfigurationGuide(),
        ...(instructions ? [`## Qone.md\n\n${instructions}`] : []),
        ...(additionalInstructions ? [additionalInstructions] : []),
        ...importedSkills.filter(skill => skill.pluginRoot).map(skill => `For the imported skill "${skill.name}", resolve \${CLAUDE_PLUGIN_ROOT} as ${JSON.stringify(skill.pluginRoot)}. Relative resources stay in its original directory.`),
        ...builtinSkills.filter((skill) => !skill.enabled).map((skill) => `The built-in skill "${skill.name}" is disabled. Do not apply its instructions, including its section in Qone.md and instructions previously loaded in conversation history.`),
      ];
    },
  });
  await loader.reload();
  return { loader, skills: [...builtinSkills, ...loader.getSkills().skills.filter((skill) => !isBuiltinSkillName(skill.name)).map(toInfo)] };
}

/** 注入模型前剥离 Qone.md 中的 HTML 注释（如旧默认文件末尾的许可证声明），避免每轮浪费上下文。 */
function promptGlobalInstructions(): string {
  return readGlobalInstructions().replace(/<!--[\s\S]*?-->/g, "").trim();
}

/**
 * QoneAgent's part of the system prompt for Antigravity sessions: the same Qone.md and configuration
 * guide Pi appends. agy loads the workspace's AGENTS.md on its own.
 */
export function antigravitySystemPrompt(): string {
  const instructions = promptGlobalInstructions();
  return [qoneConfigurationGuide(), ...(instructions ? [`## Qone.md\n\n${instructions}`] : [])].join("\n\n");
}

/** Tells the agent it configures Qone by editing files, which the app applies the moment they are saved. */
export function qoneConfigurationGuide(): string {
  // The details are needed only for configuration tasks; keep them out of every request.
  const file = path.join(qoneAgentDir(), "qone-configuration.md");
  const details = qoneConfigurationDetails();
  if (writtenConfigurationGuide !== `${file}\n${details}`) {
    if (!existsSync(file) || readFileSync(file, "utf8") !== details) {
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, details, "utf8");
    }
    writtenConfigurationGuide = `${file}\n${details}`;
  }
  return [
    "## Configuring Qone",
    `To install, change or remove an MCP service, a skill or a Qone setting, edit Qone's files directly with your file tools; every save applies immediately, so never ask the user to restart or to open Settings. Read ${file} first for the file locations, formats and rules.`,
  ].join("\n");
}

let writtenConfigurationGuide: string | undefined;

function qoneConfigurationDetails(): string {
  return [
    "# Configuring Qone",
    "",
    "When the user asks you to install, change or remove an MCP service, a skill or a Qone setting, edit these files directly with your file tools. Qone applies every save immediately and updates its interface; never ask the user to restart or to open Settings.",
    `- ${qoneSettingsPath()}: JSON object. "mcpServers" maps an id to { "name", "command", "args", "env" } for local services or { "type": "http" | "sse", "url", "headers" } for remote ones (Claude Code's mcpServers shape); "disabled": true keeps a service configured but off. Saving a new or changed entry connects it; deleting an entry removes the service. Write API keys as plain values in "env"/"headers": Qone moves them into encrypted storage and leaves "$mcp.env:..." references, which you must keep unchanged. "models", "permissions" and "preferences" hold the other settings; keep keys you are not changing.`,
    '- "models" maps "provider/model" to { "provider", "model", "apiType", "baseUrl", ...model options }; model API keys must use the existing encrypted Models settings, never put them in this object. "permissions" maps a subject ("builtin" or "mcp:<id>") to permission decisions ("allow", "ask", "deny").',
    '- "preferences" supports "compaction.settings": { "autoCompactionEnabled": boolean, "compactionThreshold": 50–95 }, "memory.enabled": boolean, "skills.builtin.<name>": { "enabled": boolean, "revision": existing revision }, and "subagents.config" (profiles/routing/runtime such as delegationLevel (off, conservative, balanced, proactive, required), maxConcurrent, timeoutMs, tokenBudget, allowNested, maxDepth, backgroundEnabled). Inspect the current file before changing a setting; do not invent option names.',
    `- ${qoneSkillsDir()}/<name>/SKILL.md (frontmatter "name" and "description", then the instructions, plus any files it needs): the skill is available at once. Delete the folder to uninstall.`,
    `- ${globalInstructionsPath()}: the user's global instructions (Qone.md).`,
    "Edit only what was asked, keep the JSON valid (an invalid file is ignored until fixed), and read the file back afterwards to confirm the change.",
  ].join("\n");
}

// Pi runs two scripts at a time across all sessions. A script waiting on a long command in the
// background keeps its slot, so two of them would block codemode everywhere.
process.env.PI_CODEMODE_MAX_WORKERS ??= "16";

type WrapTool = (tool: ToolDefinition) => ToolDefinition;

function extensionFactories(enableCodemode: boolean | "stable", wrapCodemode?: WrapTool): ExtensionFactory[] {
  const search = enableCodemode === "stable" ? stableToolSearch : createToolSearchExtension();
  const codemode = createCodemodeExtension({ models: false });
  const wrapped: ExtensionFactory = !wrapCodemode ? codemode : (pi) => codemode(Object.create(pi, {
    registerTool: { value: (tool: ToolDefinition) => pi.registerTool(wrapCodemode(tool)) },
  }));
  return [toolPromptContextExtension, mcpOutputLimitExtension(), ...(enableCodemode ? [wrapped, search] : [])];
}

/**
 * Pi keeps one extension runtime per loader and rebinds it to whichever session
 * bound last, so a loader shared by concurrent sessions would make tool_search
 * and codemode act on another session's tools. Each session gets its own
 * extensions; skills, prompts and instructions stay shared.
 */
export async function sessionResourceLoader(shared: ResourceLoader, cwd: string, enableCodemode: boolean | "stable" = true, extensions: ExtensionFactory[] = [], extraExtensions: ExtensionFactory[] = [], wrapCodemode?: WrapTool): Promise<ResourceLoader> {
  const own = new DefaultResourceLoader({
    cwd, agentDir: qoneAgentDir(), noSkills: true, noContextFiles: true, noPromptTemplates: true, noThemes: true,
    // The surface report runs last so it measures the sections every other extension added.
    noExtensions: true, systemPrompt: "", appendSystemPrompt: [], extensionFactories: [...extensionFactories(enableCodemode, wrapCodemode), ...extensions, ...extraExtensions, harnessSurfaceExtension],
  });
  await own.reload();
  return {
    getExtensions: () => own.getExtensions(),
    getSkills: () => shared.getSkills(),
    getPrompts: () => shared.getPrompts(),
    getThemes: () => shared.getThemes(),
    getAgentsFiles: () => shared.getAgentsFiles(),
    getSystemPrompt: () => shared.getSystemPrompt(),
    getSystemPromptSource: () => shared.getSystemPromptSource(),
    getAppendSystemPrompt: () => shared.getAppendSystemPrompt(),
    getAppendSystemPromptSources: () => shared.getAppendSystemPromptSources(),
    extendResources: (paths) => shared.extendResources(paths),
    reload: async (options) => { await shared.reload(options); await own.reload(options); },
  };
}

function toInfo(skill: Skill): SkillInfo {
  return withDependencyStatus({
    id: skill.name,
    name: skill.name,
    description: skill.description,
    path: skill.filePath,
    ...installedSource(skill.filePath),
  });
}

const publisherMetaCache = new Map<string, { mtimeMs: number; value: Pick<SkillInfo, "source" | "revision"> }>();

/** Read the origin recorded at install time so the UI can show the publisher. */
function installedSource(filePath: string): Pick<SkillInfo, "source" | "revision"> {
  const metaFile = path.join(path.dirname(filePath), SKILL_PUBLISHER_FILE);
  try {
    const mtimeMs = statSync(metaFile).mtimeMs;
    const cached = publisherMetaCache.get(metaFile);
    if (cached && cached.mtimeMs === mtimeMs) return cached.value;
    const meta = JSON.parse(readFileSync(metaFile, "utf8")) as { source?: unknown; revision?: unknown };
    const value: Pick<SkillInfo, "source" | "revision"> = {
      ...(typeof meta.source === "string" ? { source: meta.source } : {}),
      ...(typeof meta.revision === "string" ? { revision: meta.revision } : {}),
    };
    if (publisherMetaCache.size > 256) publisherMetaCache.clear();
    publisherMetaCache.set(metaFile, { mtimeMs, value });
    return value;
  } catch {
    publisherMetaCache.delete(metaFile);
    return {};
  }
}
