import { existsSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { formatSkillsForPrompt, parseFrontmatter, type ExtensionFactory, type NormalizedBuildSystemPromptOptions, type Skill } from "@earendil-works/pi-coding-agent";
import { createLogger } from "@qone/shared";

const log = createLogger("harness-surface");

/**
 * Everything in the system prompt is paid on every request. The sum, not one file,
 * is what competes with the model's own output budget, so it is measured as one surface.
 * Exceeding the budget never blocks a run: user-owned text (Qone.md, AGENTS.md, skills)
 * is the user's choice. It is reported with the largest components so it can be trimmed.
 */
export const ALWAYS_ON_BUDGET_BYTES = 40 * 1024;

export type HarnessOwner = "qone" | "user" | "runtime";
export interface HarnessComponent { name: string; owner: HarnessOwner; bytes: number }
export interface HarnessReport { totalBytes: number; budget: number; overBudget: boolean; components: HarnessComponent[] }

const OWNERS: Record<string, HarnessOwner> = {
  preamble: "qone", addendum: "user", project_context: "user", skills: "user",
  tool_guidance: "runtime", codemode: "runtime", execution_environment: "runtime", model: "runtime", cwd: "runtime",
};
const bytes = (text: string) => Buffer.byteLength(text, "utf8");

/** Per-component sizes of the rendered prompt; `total` is the prompt Pi actually sends. */
export function measureHarness(options: NormalizedBuildSystemPromptOptions, total: string, budget = ALWAYS_ON_BUDGET_BYTES): HarnessReport {
  const parts: Record<string, string> = {
    preamble: options.customPrompt ?? "",
    addendum: options.appendSystemPrompt,
    project_context: options.contextFiles.map((file) => file.content).join("\n\n"),
    skills: options.skills.length ? formatSkillsForPrompt(options.skills) : "",
    cwd: options.cwd,
    ...options.sections,
  };
  const components = Object.entries(parts)
    .filter(([, text]) => text)
    .map(([name, text]) => ({ name, owner: OWNERS[name] ?? "runtime", bytes: bytes(text) }))
    .sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name));
  const totalBytes = bytes(total);
  return { totalBytes, budget, overBudget: totalBytes > budget, components };
}

const SKILL_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/;
const MAX_DESCRIPTION = 1024;
// Relative resources a skill tells the agent to open or run; absolute paths and URLs are out of scope.
const RESOURCE_REF = /(?<![\w:/.\\-])((?:scripts|references|assets|templates)\/[\w.-]+(?:\/[\w.-]+)*\.[A-Za-z0-9]+)/g;

/** Relative resource paths a SKILL.md names, deduplicated in order of appearance. */
export function skillResourceRefs(body: string): string[] {
  return [...new Set([...body.matchAll(RESOURCE_REF)].map((match) => match[1]!))];
}

/**
 * Every problem in a skill tree at once, as actionable prose. A skill whose description is
 * missing is dropped at load, and one that names a helper it does not ship fails when used;
 * both fail silently, so they are caught where the skill is written.
 */
export function validateSkillTree(name: string, files: Record<string, string>): string[] {
  const problems: string[] = [];
  const source = files["SKILL.md"];
  if (!SKILL_NAME.test(name)) problems.push(`skill name "${name}" must be lowercase letters, digits and "-" (at most 64 characters)`);
  if (source === undefined) return [...problems, "SKILL.md is missing"];
  const { frontmatter, body } = parseFrontmatter(source) as { frontmatter: Record<string, unknown>; body: string };
  if (frontmatter.name !== undefined && frontmatter.name !== name) problems.push(`frontmatter name "${String(frontmatter.name)}" must equal the directory name "${name}"`);
  const description = typeof frontmatter.description === "string" ? frontmatter.description.trim() : "";
  if (!description) problems.push("frontmatter needs a non-empty description; without it the skill is dropped at load");
  else if (description.length > MAX_DESCRIPTION) problems.push(`description is ${description.length} characters; keep it under ${MAX_DESCRIPTION}`);
  if (!body.trim()) problems.push("SKILL.md has no instructions after the frontmatter");
  for (const ref of skillResourceRefs(body)) {
    if (!(ref in files)) problems.push(`SKILL.md names ${ref} but the skill does not ship that file`);
  }
  return problems;
}

const parsedRefs = new Map<string, { mtimeMs: number; refs: string[] }>();

/** Installed skills that name a resource missing on disk. Parsing is cached by file time; existence is checked every time. */
export function auditInstalledSkills(skills: readonly Pick<Skill, "name" | "filePath">[]): { name: string; problems: string[] }[] {
  const out: { name: string; problems: string[] }[] = [];
  for (const skill of skills) {
    let mtimeMs: number;
    try { mtimeMs = statSync(skill.filePath).mtimeMs; } catch { continue; }
    let entry = parsedRefs.get(skill.filePath);
    if (entry?.mtimeMs !== mtimeMs) {
      entry = { mtimeMs, refs: skillResourceRefs(parseFrontmatter(readFileSync(skill.filePath, "utf8")).body) };
      parsedRefs.set(skill.filePath, entry);
    }
    const directory = path.dirname(skill.filePath);
    const problems = entry.refs.filter((ref) => !existsSync(path.join(directory, ref))).map((ref) => `names ${ref}, which does not exist in ${directory}`);
    if (problems.length) out.push({ name: skill.name, problems });
  }
  return out;
}

/** Registered last, so it sees every section the other extensions added. It never edits the prompt. */
export const harnessSurfaceExtension: ExtensionFactory = (pi) => {
  let reported = "";
  pi.on("before_agent_start", (event) => {
    const report = measureHarness(event.systemPromptOptions, event.systemPrompt);
    const broken = auditInstalledSkills(event.systemPromptOptions.skills);
    const key = JSON.stringify([report.overBudget && report.components.slice(0, 3), broken]);
    if (key === reported || (!report.overBudget && !broken.length)) return;
    reported = key;
    if (report.overBudget) log.warn("always-on prompt over budget", { totalBytes: report.totalBytes, budget: report.budget, largest: report.components.slice(0, 3) });
    if (broken.length) log.warn("installed skills name missing resources", { skills: broken });
  });
};
