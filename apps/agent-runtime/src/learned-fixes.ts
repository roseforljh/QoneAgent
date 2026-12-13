import { createHash } from "node:crypto";
import type { ToolCallEvent, ToolResultEvent } from "@earendil-works/pi-coding-agent";
import { failureReason, toolLabel } from "./execution-recorder.js";
import type { ExecutionStats } from "./execution-stats.js";
import { permissionNames } from "./permissions.js";

export type LearnedFix = { from: string; to: string };
export type Options = Record<string, boolean | number>;
export type FixMemory = Pick<ExecutionStats, "saveFix" | "fixes" | "saveOptions" | "options">;

// No tool- or error-specific rules. A lesson is the part of a failed call that the
// error itself quoted, and that the model changed in its next successful call of
// the same tool. Names and paths are abstracted, so only the structure is reused.
const NAME = /[\w.-]+(?:[\\/][\w.-]+)*/g;
const NAME_PATTERN = String.raw`[\w.-]+(?:[\\/][\w.-]+)*`;
const MAX_TOKENS = 400, MAX_FROM = 2, MAX_TO = 6, MAX_CHARS = 160;

const inputText = (input: Record<string, unknown>) =>
  Object.values(input).filter((value): value is string => typeof value === "string").join("\n");
const tokens = (text: string) => text.replace(/([;|])(?=\s|$)/g, " $1").split(/\s+/).filter(Boolean);
const outputText = (event: ToolResultEvent) => event.content
  .map(part => part.type === "text" && !/^(?:Execution tip|Repeated failure):/.test(part.text) ? part.text : "")
  .join("\n").replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "").slice(-8_000);
export const shape = (text: string) => text.replace(NAME, "\0");

/** Structure key: names abstracted, repeated list items collapsed. */
export const fixKey = (from: string) => shape(from).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
  .replace(/((?:\\.|[^\\\0])\0)\1+/g, "(?:$1)+");

export const fixPattern = (from: string) =>
  new RegExp(String.raw`(?:^|\s)${fixKey(from).replaceAll("\0", NAME_PATTERN)}(?=\s|$)`);

/** The error must quote a structural character of this text, not merely a name
 * that could appear in unrelated output. */
export function cited(text: string, output: string) {
  const width = Math.min(8, text.length);
  for (let i = 0; i < text.length; i++) {
    if (/[\w.\-/\\]/.test(text[i]!)) continue;
    for (let start = Math.max(0, i - width + 1); start <= i && start + width <= text.length; start++) {
      if (output.includes(text.slice(start, start + width))) return true;
    }
  }
  return false;
}

function hunks(a: string[], b: string[]) {
  const table = Array.from({ length: a.length + 1 }, () => new Uint16Array(b.length + 1));
  for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) {
    table[i]![j] = a[i] === b[j] ? table[i + 1]![j + 1]! + 1 : Math.max(table[i + 1]![j]!, table[i]![j + 1]!);
  }
  const changes: { from: string[]; to: string[] }[] = [];
  let i = 0, j = 0, current: { from: string[]; to: string[] } | undefined;
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) { current = undefined; i++; j++; continue; }
    if (!current) changes.push(current = { from: [], to: [] });
    if (j < b.length && (i === a.length || table[i]![j + 1]! >= table[i + 1]![j]!)) current.to.push(b[j++]!);
    else current.from.push(a[i++]!);
  }
  return { common: table[0]![0]!, changes };
}

/** A name plus syntax (`x*`, `a/{b,c}`), not a renamed value or a lone bracket. */
const structural = (text: string) => {
  const skeleton = shape(text);
  return skeleton.includes("\0") && /[^\0,;'"\s]/.test(skeleton);
};

const prefix = (a: string, b: string) => { let i = 0; while (i < a.length && a[i] === b[i]) i++; return i; };

/** Retries often rewrite neighbouring words too. Keep the one token the error quoted,
 * and its replacement: the tokens sharing its name, plus the flags/arguments after them. */
function narrow(change: { from: string[]; to: string[] }, error: string) {
  if (change.from.length <= MAX_FROM) return change;
  const quoted = change.from.filter(token => structural(token) && cited(token, error) &&
    change.to.some(next => prefix(next, token) >= 8));
  if (quoted.length !== 1) return;
  const from = quoted[0]!;
  const start = change.to.findIndex(token => prefix(token, from) >= 8);
  if (start < 0) return;
  let end = start + 1;
  while (end < change.to.length && (prefix(change.to[end]!, from) >= 8 || /^-/.test(change.to[end]!) || /^-/.test(change.to[end - 1]!))) end++;
  return { from: [from], to: change.to.slice(start, end) };
}

export function learn(failed: string, error: string, succeeded: string): LearnedFix[] {
  const a = tokens(failed), b = tokens(succeeded);
  if (!a.length || !b.length || a.length > MAX_TOKENS || b.length > MAX_TOKENS) return [];
  const { common, changes } = hunks(a, b);
  // A different task is not a correction of the failed call.
  if (common < 2 || common * 2 < Math.min(a.length, b.length)) return [];
  return changes.flatMap(change => narrow(change, error) ?? [])
    .filter(change => change.from.length && change.from.length <= MAX_FROM && change.to.length && change.to.length <= MAX_TO)
    .map(change => ({ from: change.from.join(" "), to: change.to.join(" ") }))
    .filter(fix => fix.from.length <= MAX_CHARS && fix.to.length <= MAX_CHARS &&
      structural(fix.from) && shape(fix.from) !== shape(fix.to) && cited(fix.from, error));
}

/** Same workspace, tool and arguments. Only this hash is stored, never the arguments. */
export const callKey = (cwd: string, tool: string, input: Record<string, unknown>) => createHash("sha256")
  .update(JSON.stringify([cwd, tool, Object.entries(input).sort(([a], [b]) => a.localeCompare(b))])).digest("hex");

/** The retry kept every argument and only set or changed switches (booleans, numbers). */
export function optionChange(failed: Record<string, unknown>, succeeded: Record<string, unknown>): Options | undefined {
  const set: Options = {};
  for (const [key, value] of Object.entries(succeeded)) {
    if (JSON.stringify(failed[key]) === JSON.stringify(value)) continue;
    if (typeof value !== "boolean" && typeof value !== "number") return;
    if (failed[key] !== undefined && typeof failed[key] !== typeof value) return;
    set[key] = value;
  }
  if (Object.keys(failed).some(key => !(key in succeeded))) return;
  return Object.keys(set).length ? set : undefined;
}

// Applying a correction before execution is only for tools that cannot change anything.
const readOnly = (tool: string) => permissionNames(tool).every(name => name === "filesystem.read");

/** Per run: the last failure of each tool waits for its corrected success. */
export class LearnedFixes {
  private failures = new Map<string, { text: string; error: string; at: number; input: Record<string, unknown> }>();
  private hinted = new Set<string>();
  private applied = false;

  /** Returns a note the first time an exact call is corrected in this run. */
  prepare(event: ToolCallEvent, cwd: string, memory: FixMemory): string | undefined {
    if (!readOnly(event.toolName)) return;
    const set = memory.options(toolLabel(event.toolName), callKey(cwd, event.toolName, event.input));
    if (!set) return;
    Object.assign(event.input, set);
    if (this.applied) return;
    this.applied = true;
    return `Applied a correction verified earlier for this exact call (${Object.entries(set).map(([k, v]) => `${k}: ${v}`).join(", ")}).`;
  }

  failed(event: ToolResultEvent, memory: FixMemory): string | undefined {
    if (!failureReason(event)) return;
    const text = tokens(inputText(event.input)).join(" ");
    const error = outputText(event);
    this.failures.set(event.toolName, { text, error, at: Date.now(), input: structuredClone(event.input) });
    if (!text) return;
    for (const fix of memory.fixes(toolLabel(event.toolName))) {
      if (this.hinted.has(fix.from)) continue;
      const match = fixPattern(fix.from).exec(text)?.[0].trim();
      if (!match || !cited(match, error)) continue;
      this.hinted.add(fix.from);
      return `A similar failure was fixed before by replacing \`${fix.from}\` with \`${fix.to}\`.`;
    }
  }

  succeeded(event: ToolResultEvent, cwd: string, provider: string, model: string, memory: FixMemory) {
    const before = this.failures.get(event.toolName);
    if (!before) return;
    this.failures.delete(event.toolName);
    const set = readOnly(event.toolName) ? optionChange(before.input, event.input) : undefined;
    if (set) memory.saveOptions(provider, model, toolLabel(event.toolName), callKey(cwd, event.toolName, before.input), set, before.at);
    for (const fix of learn(before.text, before.error, tokens(inputText(event.input)).join(" "))) {
      memory.saveFix(provider, model, toolLabel(event.toolName), fix, before.at);
    }
  }
}
