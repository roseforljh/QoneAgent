import { existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MemoryExperienceInfo } from "@qone/protocol";
import experiencePrompt from "./prompts/experience.md" with { type: "text" };
import { failureReason, type Reason } from "../execution-recorder.js";
import { validateSkillTree } from "../harness-surface.js";
import { redactMemory, takeChars, type MemoryStore } from "./memory-store.js";
import { migrateExperiences, rankExperiences, reviseExperience, sameProcedure } from "./experience-lifecycle.js";
import { tokenize } from "./memory-retrieval.js";

/**
 * Procedure-level learning, between learned call fixes (one tool call) and memory facts
 * (what was said). A conversation teaches a procedure only where it holds a contrast: a
 * failed attempt and the later attempt of the same tool that succeeded. Without one, the
 * model would only be grading itself, so no reflection runs at all.
 */
export interface TrajectoryCall { tool: string; status: string; args: string | null; result: string | null; runId?: string }
export interface ContrastPair { tool: string; reason: Reason; failed: string; error: string; succeeded: string }
export type ExperienceEntry = MemoryExperienceInfo;
/** What the model or the validator knows of an old entry: the body when it was shown, the slug alone otherwise. */
type ExistingExperience = Pick<ExperienceEntry, "slug" | "description"> & Partial<Pick<ExperienceEntry, "skill" | "evidence" | "lesson" | "updatedAt">>;
export interface ExperienceOptions {
  /** Where the on-demand SKILL.md projections are written. */
  root: string;
  trajectory(sessionId: string): TrajectoryCall[];
  workspaceName?(workspaceId: string): string | undefined;
}

// Call mechanics (quoting, regex, edit targets) are learned per call by learned-fixes.
// Permission, transport and cancellation are not mistakes. What remains is procedure.
const PROCEDURAL: ReadonlySet<Reason> = new Set(["nonzero-exit", "unclassified", "missing-command", "missing-path", "db-column", "script-import", "timeout"]);
export const EXPERIENCE_MIN_PAIRS = 2;
export { EXPERIENCES_PER_WORKSPACE } from "./experience-lifecycle.js";
const MAX_PAIRS = 12;
const ARG_LIMIT = 600;
const ERROR_LIMIT = 600;
const USER_MESSAGES = 8;
const USER_LIMIT = 400;
const SLUG = /^[a-z0-9][a-z0-9-]{2,63}$/;

const squash = (text: string) => text.replace(/\s+/gu, " ").trim();

function argsText(raw: string | null): string {
  let value: unknown = raw;
  try { value = JSON.parse(raw ?? "null"); } catch { /* Keep the raw text. */ }
  const text = value && typeof value === "object"
    ? Object.entries(value as Record<string, unknown>).map(([key, item]) => `${key}: ${typeof item === "string" ? item : JSON.stringify(item)}`).join("\n")
    : String(value ?? "");
  return redactMemory(takeChars(text, ARG_LIMIT));
}

function resultValue(raw: string | null): unknown {
  try { return JSON.parse(raw ?? "null"); } catch { return raw; }
}

function errorText(value: unknown): string {
  const content = (value as { content?: { type?: string; text?: string }[] } | null)?.content;
  let text = Array.isArray(content) ? content.map((part) => part.type === "text" && !part.text?.startsWith("Execution tip:") ? part.text ?? "" : "").join("\n") : String(value ?? "");
  // Remote (server_exec) results are JSON text; quote the decoded output, not its escaped form.
  if (text.trimStart().startsWith("{")) try {
    const parsed = JSON.parse(text) as { stderr?: unknown; stdout?: unknown } | null;
    const decoded = [parsed?.stderr, parsed?.stdout].filter((part): part is string => typeof part === "string" && Boolean(part.trim())).join("\n");
    if (decoded) text = decoded;
  } catch { /* Not a structured payload. */ }
  return redactMemory(Array.from(text.trim()).slice(-ERROR_LIMIT).join(""));
}

/** Words that name no object: they match every attempt and every entry equally, so they carry no evidence. */
const NOISE = new Set([
  "the", "and", "for", "with", "from", "into", "that", "this", "not", "but", "are", "was", "were", "has", "have", "had", "can", "will", "you", "your", "all", "any",
  "command", "args", "argument", "arguments", "error", "errors", "failed", "failure", "success", "succeeded", "output", "result", "exit", "code", "line", "file", "path",
  "value", "text", "true", "false", "null", "json", "type", "status", "stdout", "stderr", "powershell", "bash", "shell", "terminal", "codemode", "server_exec",
]);

/** What an attempt was working on: binaries, files, tables, hosts — plus CJK bigrams, since words there are not space-separated. */
function anchors(text: string): Set<string> {
  return new Set(tokenize(text).filter(token => !NOISE.has(token) && !/^\d+$/u.test(token)
    && (token.length >= 3 || (token.length === 2 && /\p{Script=Han}/u.test(token)))));
}

/** The first word of an argument, past its own key name: the binary or script an attempt ran. */
function verbOf(text: string): string {
  const line = text.match(/^command: .+$/mu)?.[0] ?? text.split("\n").find((item) => item.trim()) ?? "";
  const word = line.replace(/^[\w-]+:\s*/u, "").trim().split(/\s+/u)[0] ?? "";
  return (word.split(/[\\/]/u).pop() ?? "").replace(/\.[^.]*$/u, "").toLowerCase().replace(/[^\p{L}\p{N}_-]/gu, "");
}

/**
 * Two attempts address the same object only when they share what they operate on, not just the tool.
 * `psql … country` → `psql … p.country` is a correction; `ls /opt/shop/conf` → `git status` is two
 * unrelated commands that happened to use the same tool.
 * ponytail: token overlap between the two inputs; extract per-tool targets if unrelated pairs still get through.
 */
function sameObject(failed: string, succeeded: string): boolean {
  const target = (text: string) => {
    const command = text.match(/^command: (.+)$/mu)?.[1];
    // Shared transport options, CLI verbs and subcommands are not the object of a correction.
    return anchors(command ? command.replace(/^\S+\s+\w+\s+(?=\S)/u, "") : text.replace(/^\w+: /gmu, ""));
  };
  const before = target(failed), after = target(succeeded);
  const shared = [...before].filter((token) => after.has(token));
  if (!shared.length) return false;
  const verb = verbOf(failed);
  // Same command with a change to its target: they must share something beyond the command itself.
  if (verb && verb === verbOf(succeeded)) return shared.some((token) => token !== verb);
  // Different command: only an almost unchanged input, such as a wrapper or flag swapped around one path.
  return shared.length / new Set([...before, ...after]).size >= 0.6;
}

/**
 * Failed procedural calls paired with the later success of the same tool on the same object with a
 * changed input. One success counts once however many failures led to it, and unrelated commands of
 * the same tool never pair. `legacySkip` skips the first N pairs of the older matcher (same tool,
 * next success, changed input), so a cursor stored under it keeps its position.
 */
export function contrastPairs(calls: readonly TrajectoryCall[], legacySkip = 0): ContrastPair[] {
  const successes = new Map<string, number[]>();
  calls.forEach((call, index) => {
    if (call.status !== "success") return;
    const list = successes.get(call.tool);
    if (list) list.push(index); else successes.set(call.tool, [index]);
  });
  const pairs = new Map<number, ContrastPair>();
  let legacy = 0;
  calls.forEach((call, index) => {
    if (call.status !== "failed") return;
    const result = resultValue(call.result);
    const reason = failureReason(result);
    if (!reason || !PROCEDURAL.has(reason)) return;
    const failed = argsText(call.args);
    const later = successes.get(call.tool) ?? [];
    // The older matcher's pair: the next success of the same tool with a changed input.
    const retried = later.find((at) => at > index);
    if (retried === undefined || calls[retried]!.args === call.args) return;
    legacy++;
    if (legacy <= legacySkip) return;
    const fixed = later.find(at => {
      if (at <= index || calls[at]!.runId !== call.runId) return false;
      const succeeded = argsText(calls[at]!.args);
      return succeeded !== failed && sameObject(failed, succeeded);
    });
    if (fixed === undefined) return;
    // A later failure fixed by the same success replaces the earlier one there: one fix, one contrast.
    pairs.set(fixed, { tool: call.tool, reason, failed, error: errorText(result), succeeded: argsText(calls[fixed]!.args) });
  });
  // Review in completion order so a later correction never shifts a previously reviewed pair.
  return [...pairs.keys()].sort((a, b) => a - b).map(index => pairs.get(index)!);
}

export function renderContrasts(pairs: readonly ContrastPair[]): string {
  return pairs.map((pair, index) => [
    `## Contrast ${index + 1}: ${pair.tool} (${pair.reason})`,
    `[ACTION failed]\n${pair.failed}`,
    `[ERROR]\n${pair.error || "(no output)"}`,
    `[ACTION succeeded]\n${pair.succeeded}`,
  ].join("\n")).join("\n\n");
}

function stripFence(text: string) {
  return text.trim().replace(/^```(?:json)?\s*/, "").replace(/\s*```$/, "").trim();
}

export type ExperienceDecision =
  | { action: "keep" }
  | { action: "add" | "refine"; slug: string; description: string; skill: string; lesson: string; evidence: string[]; confidence?: string };

const FAILED_MARK = "[ACTION failed]", ERROR_MARK = "[ERROR]", SUCCESS_MARK = "[ACTION succeeded]";

/** Failure and success text of the contrasts in a material block, so a quote can be tied to a real attempt. */
function contrastEvidence(material: string): { failed: string; succeeded: string } {
  const failed: string[] = [], succeeded: string[] = [];
  let region: "none" | "failed" | "succeeded" = "none";
  for (const line of material.split(/\r?\n/u)) {
    const after = (mark: string) => line.startsWith(mark) ? line.slice(mark.length) : undefined;
    const failedRest = after(FAILED_MARK), errorRest = after(ERROR_MARK), successRest = after(SUCCESS_MARK);
    if (failedRest !== undefined || errorRest !== undefined) { region = "failed"; failed.push(failedRest ?? errorRest!); continue; }
    if (successRest !== undefined) { region = "succeeded"; succeeded.push(successRest); continue; }
    if (line.startsWith("## ")) { region = "none"; continue; }
    if (region === "failed") failed.push(line);
    else if (region === "succeeded") succeeded.push(line);
  }
  return { failed: squash(failed.join("\n")), succeeded: squash(succeeded.join("\n")) };
}

const plainText = (text: string) => squash(text).replace(/[`*]+/gu, "").toLowerCase();

/** Did a refined body keep what the entry already established, or replace it wholesale? */
function carriedOver(old: ExistingExperience, skill: string): boolean {
  const body = plainText(skill);
  const lines = String(old.skill ?? "").split(/\r?\n/u).map(plainText).filter((line) => line.length >= 24);
  const quotes = (old.evidence ?? []).map(plainText).filter((quote) => quote.length >= 12);
  if ([...lines, ...quotes].some((part) => body.includes(part))) return true;
  const before = anchors(String(old.skill ?? ""));
  if (!before.size) return true;
  const after = anchors(skill);
  return [...before].filter((token) => after.has(token)).length / before.size >= 0.5;
}

/** Every problem in one reply, phrased to be returned verbatim as retry feedback. */
export function parseExperience(output: string, evidence: string | readonly ContrastPair[], existing: readonly (string | ExistingExperience)[], refinable?: ReadonlySet<string>): ExperienceDecision {
  let root: Record<string, unknown> | null;
  try { root = JSON.parse(stripFence(output)) as Record<string, unknown> | null; } catch { throw new Error("The reply is not one JSON object."); }
  if (root?.action === "keep") return { action: "keep" };
  if (root?.action !== "add" && root?.action !== "refine") throw new Error('"action" must be "keep", "add" or "refine".');
  const problems: string[] = [];
  const keyed: ExistingExperience[] = existing.map((entry) => typeof entry === "string" ? { slug: entry, description: "" } : entry);
  const slugs = keyed.map((entry) => entry.slug);
  const text = (key: string, min: number, max: number) => {
    const value = typeof root![key] === "string" ? redactMemory(root![key] as string) : "";
    if (value.length < min || value.length > max) problems.push(`"${key}" must be ${min}-${max} characters (got ${value.length}).`);
    return value;
  };
  const slug = typeof root.slug === "string" ? root.slug.trim() : "";
  if (!SLUG.test(slug)) problems.push('"slug" must be 3-64 lowercase letters, digits or "-".');
  else if (root.action === "add" && slugs.includes(slug)) problems.push(`"${slug}" already exists; use "refine" to update it.`);
  else if (root.action === "refine" && !slugs.includes(slug)) problems.push(`There is no existing entry "${slug}" to refine; use "add".`);
  const description = text("description", 1, 200);
  const skill = text("skill", 80, 4_000);
  const lesson = text("lesson", 1, 300);
  const quotes = Array.isArray(root.evidence) ? root.evidence.filter((item): item is string => typeof item === "string").map((item) => item.trim()) : [];
  if (quotes.length < 2 || quotes.length > 4) problems.push('"evidence" must list 2-4 quotes.');
  // At runtime use structured pairs directly; user/tool text cannot forge a section marker.
  const pairs = typeof evidence === "string" ? evidence.split(/^## Contrast \d+:/mu).map(contrastEvidence)
    : evidence.map(pair => ({ failed: squash(`${pair.failed}\n${pair.error}`), succeeded: squash(pair.succeeded) }));
  const haystack = pairs.flatMap(pair => [pair.failed, pair.succeeded]);
  for (const quote of quotes) {
    if (squash(quote).length < 6 || !haystack.some(part => part.includes(squash(quote)))) problems.push(`Evidence quote is not copied verbatim from the material: "${takeChars(quote, 80)}".`);
  }
  if (quotes.length) {
    const cited = quotes.map(squash).filter((quote) => quote.length >= 6);
    if (!pairs.some(pair => cited.some(a => pair.failed.includes(a) && cited.some(b => b !== a && pair.succeeded.includes(b))))) {
      problems.push('"evidence" must quote both a failed attempt or its error and the successful attempt that fixed it; the user\'s own messages are not evidence on their own.');
    }
  }
  if (root.action === "refine" && slug && skill) {
    if (refinable && !refinable.has(slug)) problems.push(`The old body for "${slug}" was not supplied; do not rewrite it.`);
    const old = keyed.find((entry) => entry.slug === slug);
    if (old?.skill) {
      const known = anchors([old.slug, old.description, old.skill, ...(old.evidence ?? [])].join("\n"));
      if (![...anchors(quotes.join("\n"))].some(token => known.has(token))) {
        problems.push(`The cited correction must relate to the previous procedure "${slug}".`);
      }
      if (!carriedOver(old, skill)) {
        problems.push(`Refining "${slug}" must merge what it already establishes: keep its existing steps, facts and evidence in the new "skill" instead of replacing them.`);
      }
    }
  }
  if (slug && description && skill) {
    problems.push(...validateSkillTree(slug, { "SKILL.md": skillFile({ slug, description, skill, lesson, evidence: quotes, sourceIds: [] }) }));
  }
  if (problems.length) throw new Error(problems.join("\n"));
  const confidence = typeof root.confidence === "string" && ["high", "medium", "low"].includes(root.confidence) ? root.confidence : undefined;
  return { action: root.action, slug, description, skill, lesson, evidence: quotes.map(redactMemory), ...(confidence && { confidence }) };
}

export function skillFile(entry: Pick<ExperienceEntry, "slug" | "description" | "skill" | "lesson" | "evidence" | "sourceIds" | "confidence">): string {
  return [
    "---", `name: ${entry.slug}`, `description: ${JSON.stringify(entry.description.replace(/[\r\n]+/g, " "))}`, "---", "",
    entry.skill.trim(), "",
    "## Why this exists",
    `- Lesson: ${entry.lesson}`,
    ...entry.evidence.map((quote) => `- Evidence: ${JSON.stringify(quote)}`),
    ...(entry.sourceIds.length ? [`- Learned from: ${entry.sourceIds.map((id) => `conv:${id}`).join(", ")}${entry.confidence ? ` (confidence: ${entry.confidence})` : ""}`] : []),
    "- Workspace facts above were verified when learned and may be stale; re-check them before relying on them.",
    "",
  ].join("\n");
}

const workspaceDir = (id: string) => `id-${encodeURIComponent(id).replace(/\./g, "%2E")}`;
export const experiencePath = (root: string, entry: Pick<ExperienceEntry, "workspaceId" | "slug">) =>
  path.join(root, workspaceDir(entry.workspaceId), entry.slug, "SKILL.md");

/** Files are a projection of the store: written when changed, removed when retired. */
export function materializeExperiences(root: string, entries: readonly ExperienceEntry[]) {
  const wanted = new Map(entries.filter(entry => entry.stage === "active").map((entry) => [experiencePath(root, entry), skillFile(entry)]));
  for (const [file, content] of wanted) {
    if (existsSync(file) && readFileSync(file, "utf8") === content) continue;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, content, "utf8");
  }
  if (!existsSync(root)) return;
  for (const workspace of readdirSync(root, { withFileTypes: true })) {
    if (!workspace.isDirectory() || !workspace.name.startsWith("id-")) continue;
    const directory = path.join(root, workspace.name);
    for (const slug of readdirSync(directory, { withFileTypes: true })) {
      if (!slug.isDirectory() || !SLUG.test(slug.name)) continue;
      const folder = path.join(directory, slug.name);
      const file = path.join(folder, "SKILL.md");
      if (wanted.has(file) || !existsSync(file)) continue;
      // Retire only Qone projections, never collateral files in a skill directory.
      if (!readFileSync(file, "utf8").startsWith(`---\nname: ${slug.name}\n`)) continue;
      rmSync(file, { force: true });
      if (!readdirSync(folder).length) rmdirSync(folder);
    }
    if (!readdirSync(directory).length) rmdirSync(directory);
  }
}

/** Entries lose sources whose conversations were deleted; an entry with none left is retired. */
export function pruneExperiences(store: MemoryStore, live: ReadonlySet<string>, root: string, now = Date.now()): boolean {
  const entries = store.experiences();
  const remaining = entries.flatMap((entry) => {
    const sourceIds = entry.sourceIds.filter((id) => live.has(id));
    return sourceIds.length ? [sourceIds.length === entry.sourceIds.length ? entry : { ...entry, sourceIds }] : [];
  });
  const next = rankExperiences(migrateExperiences(remaining, now), now);
  const cursor = store.experienceCursor();
  const kept = Object.fromEntries(Object.entries(cursor).filter(([id]) => live.has(id)));
  if (Object.keys(kept).length !== Object.keys(cursor).length) store.setExperienceCursor(kept);
  if (next.length === entries.length && next.every((entry, index) => entry === entries[index])) return false;
  store.setExperiences(next);
  materializeExperiences(root, next);
  return true;
}

type Call = (system: string, user: string, maxTokens: number, shrink?: (fraction: number) => string) => Promise<string>;

export { experiencePrompt };

const RELEVANT_ENTRIES = 3;
const CATALOG_ENTRIES = 8;

/**
 * The workspace's existing entries, bounded: only the few a local match ties to this conversation
 * carry their full body and evidence (so refine can merge them), the rest are a short catalog that
 * cannot grow with the archive.
 */
function existingSection(query: string, workspaceEntries: readonly ExistingExperience[], refinable: Set<string>): string {
  if (!workspaceEntries.length) return "## Existing experience in this workspace\n(none)";
  const wanted = anchors(query);
  const ranked = workspaceEntries.map((entry) => {
    const known = anchors([entry.slug, entry.description, entry.skill ?? "", ...(entry.evidence ?? [])].join("\n"));
    let score = 0;
    for (const token of wanted) if (known.has(token)) score++;
    return { entry, score };
  }).sort((a, b) => b.score - a.score || (b.entry.updatedAt ?? 0) - (a.entry.updatedAt ?? 0) || a.entry.slug.localeCompare(b.entry.slug));
  const matched = ranked.filter((item) => item.score >= 2).slice(0, RELEVANT_ENTRIES).map((item) => item.entry);
  for (const entry of matched) if (entry.skill) refinable.add(entry.slug);
  const rest = ranked.filter((item) => !matched.includes(item.entry)).map((item) => item.entry);
  const catalog = rest.slice(0, CATALOG_ENTRIES);
  const full = (entry: ExistingExperience) => [
    `#### ${entry.slug}`,
    `When to use: ${entry.description}`,
    ...(entry.lesson ? [`Lesson: ${entry.lesson}`] : []),
    `Body:\n${entry.skill?.trim() ?? "(not shown)"}`,
    ...(entry.evidence?.length ? [`Evidence already recorded:\n${entry.evidence.map((quote) => `- ${quote}`).join("\n")}`] : []),
  ].join("\n");
  return [
    "## Existing experience in this workspace",
    "Refine only an entry whose Body is shown here, and merge what it already establishes into the new body. Entries without a Body are catalog only: answer keep, or add under a new slug.",
    ...(matched.length ? [`### Entries you may refine\n\n${matched.map(full).join("\n\n")}`] : []),
    ...(catalog.length ? [`### Catalog only (slug: when to use)\n${catalog.map((entry) => `- ${entry.slug}: ${entry.description}`).join("\n")}`] : []),
    ...(rest.length > catalog.length ? [`(${rest.length - catalog.length} more entries in this workspace are not listed.)`] : []),
  ].join("\n\n");
}

/** The exact reflection request for one conversation, or undefined when it holds too few new contrasts. */
export function buildExperienceInput(pairs: readonly ContrastPair[], reviewed: number, item: { id: string; title: string; workspaceName: string },
  lines: readonly { role: string; content: string }[], summary: string, workspaceEntries: readonly ExistingExperience[]) {
  if (pairs.length - reviewed < EXPERIENCE_MIN_PAIRS) return undefined;
  const selected = pairs.slice(reviewed).slice(-MAX_PAIRS);
  const contrasts = renderContrasts(selected);
  const refinable = new Set<string>();
  const users = lines.filter((line) => line.role === "user" && line.content.trim()).slice(-USER_MESSAGES)
    .map((line) => `- ${redactMemory(takeChars(line.content.trim(), USER_LIMIT))}`).join("\n");
  const material = `## User messages (latest, verbatim; context only, never evidence on their own)\n${users || "(none)"}\n\n## Contrasts\n${contrasts}`;
  const input = [
    `Workspace: ${item.workspaceName}`,
    `Conversation: conv:${item.id} | ${item.title}`,
    `## Conversation summary\n${summary}`,
    material,
    existingSection([item.title, summary, contrasts].join("\n"), workspaceEntries, refinable),
  ].join("\n\n");
  return { input, material, selected, refinable };
}

/**
 * One reflection per settled conversation with at least EXPERIENCE_MIN_PAIRS new contrasts.
 * An invalid reply gets one retry with the validator's own words; a second failure is dropped.
 * "skipped" means no model call was made; the conversation is still marked as seen.
 */
export async function reflectExperience(call: Call, store: MemoryStore, options: ExperienceOptions, version: number,
  item: { id: string; title: string; workspaceId: string }, lines: readonly { role: string; content: string }[], summary: string, now: number): Promise<"skipped" | "kept" | "learned"> {
  const cursor = store.experienceCursor();
  const prior = cursor[item.id];
  const legacy = typeof prior === "number" ? prior : prior?.legacy ?? 0;
  const pairs = contrastPairs(options.trajectory(item.id), legacy);
  const reviewed = typeof prior === "object" ? Math.min(prior.reviewed, pairs.length) : 0;
  const workspaceEntries = store.experiences().filter((entry) => entry.workspaceId === item.workspaceId);
  const source = { id: item.id, title: item.title, workspaceName: options.workspaceName?.(item.workspaceId) ?? item.workspaceId };
  let request = buildExperienceInput(pairs, reviewed, source, lines, summary, workspaceEntries);
  if (!request) {
    // Seen without consuming its contrasts: later ones still add up to a reflection.
    if (typeof prior !== "object") store.setExperienceCursor({ ...cursor, [item.id]: { legacy, reviewed } });
    return "skipped";
  }
  const { selected } = request;
  // Never present a partial procedure as refinable. Keep complete recent failure/success pairs.
  const shrink = (fraction: number) => {
    const count = Math.max(EXPERIENCE_MIN_PAIRS, Math.floor(selected.length * fraction));
    request = buildExperienceInput(selected.slice(-count), 0, source, lines.slice(-Math.ceil(USER_MESSAGES * fraction)), summary, [])!;
    return request.input + feedback;
  };
  let decision: ExperienceDecision | undefined;
  let feedback = "";
  for (let attempt = 0; attempt < 2 && !decision; attempt++) {
    const output = await call(experiencePrompt, request.input + feedback, 2_500, shrink);
    if (!store.authorized(version)) return "kept";
    try { decision = parseExperience(output, request.selected, workspaceEntries, request.refinable); }
    catch (error) { feedback = `\n\n# YOUR PREVIOUS REPLY WAS REJECTED\n\n${(error as Error).message}\n\nReturn one corrected JSON object.`; }
  }
  store.setExperienceCursor({ ...store.experienceCursor(), [item.id]: { legacy, reviewed: pairs.length } });
  if (!decision || decision.action === "keep") return "kept";
  const { action: _action, ...fields } = decision;
  const fresh: ExperienceEntry = { ...fields, workspaceId: item.workspaceId, sourceIds: [item.id], createdAt: now, updatedAt: now };
  // Feedback can arrive while reflection awaits the model. Merge with the current record, not the prompt snapshot.
  const current = store.experiences();
  const old = current.find(entry => entry.workspaceId === item.workspaceId && entry.slug === fresh.slug)
    ?? current.find(entry => sameProcedure(entry, fresh));
  // An alias proposed as add did not go through the merge validator. Reinforce, but never replace the old procedure.
  const entry = old ? reviseExperience(old, old.slug === fresh.slug ? fresh : { ...fresh, skill: old.skill, description: old.description, lesson: old.lesson }) : fresh;
  const next = rankExperiences([entry, ...current.filter(existing => existing !== old)], now);
  store.setExperiences(next);
  materializeExperiences(options.root, next);
  return "learned";
}
