import { runtimeText, runtimeError } from "./runtime-localization";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isEmbeddedOnlySite, isSecureServiceUrl, type BrowserDownload, type BrowserSyncStatus } from "@qone/protocol";
import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ffmpegExecutable, ytDlpExecutable } from "./reach-channels.js";
import { findSite, siteMatchesHost } from "@qone/protocol";
import { browserScreenshotResult, browserVisualOutput, MAX_WEB_IMAGE_BYTES } from "./web-image.js";
import { currentBrowserSessionId, withBrowserSessionId, type AppOpenCliBridge } from "./app-opencli-bridge.js";
import { pinPageScript, scrollAreaScript, scrollScript, type ScrollAreaView, type ScrollDirection } from "./browser-page-scripts.js";
import { OpenCliWorkerPool } from "./opencli-worker.js";
import { decodePng, encodePng } from "./png-strips.js";
import { compactBrowserState } from "./shell-output-filter.js";

// Source directory in development; the bundle's own directory (binaries) when packaged.
const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));

const SESSION = "qone";
const COMMAND_TIMEOUT = 90_000;
const BROWSER_WAIT_MAX_SECONDS = 60;

/** Models scale taller images down until text is unreadable. */
const MAX_INLINE_IMAGE_HEIGHT = 8_000;
/** CSS pixels. The joined picture is held in memory uncompressed, at up to twice this many rows. */
const MAX_LONG_PAGE = 20_000;

type CommandResult = { stdout: string; stderr: string; saved?: { path: string; width: number; height: number; complete: boolean } };
type ScreenshotOptions = { target?: string; annotate?: boolean; long?: boolean; screens?: number };
/** One conversation's place in the browser: its own command queue and the page it is driving. */
type BrowserTask = {
  sessionId?: string;
  pending: Promise<unknown>;
  operations: AbortController;
  page?: { requestId: string; url?: string };
};

function screenshotResult(shot: CommandResult, markdown?: string) {
  if (shot.saved) {
    const { path: file, width, height, complete } = shot.saved;
    const note = [markdown, `Long screenshot, ${width}x${height} px${complete ? "" : ", more content remains"}, saved to ${file}. Send this file when the user wants the screenshot; use qone_browser_extract to read long text.`].filter(Boolean).join("\n");
    if (shot.stdout) return browserScreenshotResult(shot.stdout, note);
    return { content: [{ type: "text" as const, text: note }], structuredContent: note, details: {} };
  }
  return browserScreenshotResult(shot.stdout, markdown);
}

export type EmbeddedOpenCliRunner = (
  site: string,
  args: string[],
  timeout?: number,
  signal?: AbortSignal,
  allowBrowserPages?: boolean,
) => Promise<CommandResult>;

/** OpenCLI follows sysexits.h; 69 (EX_UNAVAILABLE) means the built-in browser target is unavailable. */

export class OpenCliError extends Error {
  constructor(message: string, readonly exitCode: number | null, readonly stdout = "") { super(message); }
}

/** OpenCLI's hints name its own CLI and leave the matching candidates on stdout; the model needs Qone's tool names and the candidates. */
export function browserCommandError(error: OpenCliError): OpenCliError {
  let candidates = "";
  try {
    const detail = (JSON.parse(error.stdout) as { error?: { candidates?: unknown[] } }).error;
    if (detail?.candidates?.length && !error.message.includes('"candidates"')) candidates = `\nCandidates: ${JSON.stringify(detail.candidates)}`;
  } catch { /* No structured detail. */ }
  return new OpenCliError(`${error.message.replace(/`?\b(?:opencli )?browser (state|find|type|fill|click|open)\b(?: --css)?`?/g, "qone_browser_$1")}${candidates}`, error.exitCode, error.stdout);
}

type OpenCliArgument = {
  name: string;
  type?: string;
  required?: boolean;
  positional?: boolean;
  choices?: string[];
  default?: unknown;
  help?: string;
};

type OpenCliCommand = {
  command: string;
  site: string;
  name: string;
  description: string;
  access?: string;
  strategy?: string;
  browser?: boolean;
  args?: OpenCliArgument[];
  siteSession?: string | null;
};

type OpenCliFormat = "json" | "yaml" | "table" | "plain" | "md" | "csv";

const OPENCLI_CATALOG_TTL = 5 * 60_000;
const MAX_TOOL_OUTPUT = 80_000;

/** 按站点配置拦截仅支持内置页面桥接的站点，避免写死站点名。 */
export function assertOpenCliRoute(args: readonly string[]): void {
  if ((args[0] && isEmbeddedOnlySite(args[0])) || args.some((arg) =>
    (arg.match(/https?:\/\/[^\s"'<>]+/gi) ?? []).some(isEmbeddedOnlySite))) {
    throw runtimeError("browser-sync.douyin_embedded_route_required", {});
  }
}

export function runOpenCli(args: string[], timeout = COMMAND_TIMEOUT, signal?: AbortSignal, extraEnv?: Record<string, string | undefined>, allowBrowserPages = false): Promise<CommandResult> {
  if (!allowBrowserPages) assertOpenCliRoute(args);
  // Every execution entry except the private catalog reader must carry the
  // endpoint prepared by AppOpenCliBridge. Without this fail-closed guard,
  // OpenCLI can fall back to its own Browser Bridge and reach the user's browser.
  if (!extraEnv?.OPENCLI_CDP_ENDPOINT?.trim()) throw new Error("OpenCLI requires Qone's built-in browser target");
  return runOpenCliProcess(args, timeout, signal, extraEnv);
}

function openCliLaunch(args: string[], extraEnv?: Record<string, string | undefined>) {
  const launch = bundledOpenCli(args);
  if (!launch) throw new Error("Bundled OpenCLI is unavailable; refusing to start an unbound external browser");
  const toolDirectories = [...new Set([ytDlpExecutable(), ffmpegExecutable()].filter((value): value is string => Boolean(value)).map((value) => path.dirname(value)))];
  // CI skips OpenCLI's blocking update check.
  return { ...launch, env: { ...process.env, ...extraEnv, ...launch.env, NO_COLOR: "1", CI: "1", PATH: [...toolDirectories, process.env.PATH].filter(Boolean).join(path.delimiter) } };
}

function openCliResult(code: number | null, stdout: string, stderr: string): CommandResult {
  if (code === 0) return { stdout: stdout.trim(), stderr: stderr.trim() };
  throw new OpenCliError((stderr || stdout || runtimeText("browser-sync.opencli_exit_code", { p0: code })).trim(), code, stdout);
}

const operationTimedOut = () => runtimeError("browser-sync.opencli_operation_timed_out", {});

function runOpenCliProcess(args: string[], timeout: number, signal?: AbortSignal, extraEnv?: Record<string, string | undefined>): Promise<CommandResult> {
  const launch = openCliLaunch(args, extraEnv);
  return new Promise((resolve, reject) => {
    const child = spawn(launch.command, launch.args, {
      cwd: process.cwd(), env: launch.env, windowsHide: true, signal,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    const timer = timeout > 0 ? setTimeout(() => { child.kill(); reject(operationTimedOut()); }, timeout) : undefined;
    child.stdout.on("data", (chunk) => { stdout += String(chunk); });
    child.stderr.on("data", (chunk) => { stderr += String(chunk); });
    child.once("error", (error) => { if (timer) clearTimeout(timer); reject(error); });
    child.once("close", (code) => {
      if (timer) clearTimeout(timer);
      try { resolve(openCliResult(code, stdout, stderr)); } catch (error) { reject(error); }
    });
  });
}

export function normalizeBrowserWaitValue(kind: string, value: string): string {
  if (kind !== "time") return value;
  const seconds = Number(value.trim());
  if (!Number.isFinite(seconds) || seconds < 0) throw new Error("Browser time waits must be a non-negative number of seconds");
  return String(Math.min(Math.floor(seconds), BROWSER_WAIT_MAX_SECONDS));
}

/** Positional values follow `--`, so text such as "-5" is not read as an option. */
function pageCommand(name: string, positionals: (string | undefined)[], options: Record<string, string | number | undefined> = {}): string[] {
  const flags = Object.entries(options).flatMap(([key, value]) => value === undefined || value === "" ? [] : [`--${key}=${value}`]);
  const values = positionals.filter((value): value is string => value !== undefined);
  return [name, ...flags, ...(values.length ? ["--", ...values] : [])];
}

/** The JSON envelope escapes every line break; hand the model plain Markdown and say how to read on. */
export function formatExtractedPage(stdout: string): string {
  let page: { url?: string; title?: string; total_chars?: number; end?: number; next_start_char?: number | null; content?: unknown };
  try { page = JSON.parse(stdout); } catch { return stdout; }
  if (typeof page?.content !== "string") return stdout;
  const more = page.next_start_char ? `\n\n[Showing up to character ${page.end} of ${page.total_chars}. Continue with start=${page.next_start_char}.]` : "";
  return `URL: ${page.url ?? ""}\nTitle: ${page.title ?? ""}\n\n${page.content}${more}`;
}

export function bundledOpenCli(args: string[]): { command: string; args: string[]; env: Record<string, string> } | undefined {
  // The desktop shell passes its Electron binary; a standalone dev runtime uses the system Node.
  const node = process.env.QONE_NODE_EXECUTABLE || "node";
  const roots = [
    moduleDirectory,
    path.resolve(moduleDirectory, "../../desktop/binaries"),
    path.join(process.cwd(), "apps", "desktop", "binaries"),
  ];
  for (const root of roots) {
    const entry = path.join(root, "opencli", "qone-entry.mjs");
    if (existsSync(entry)) return { command: node, args: [entry, ...args], env: { ELECTRON_RUN_AS_NODE: "1" } };
  }
  return undefined;
}

export function createEmbeddedOpenCliRunner(bridge: AppOpenCliBridge): EmbeddedOpenCliRunner {
  return (site, args, timeout = COMMAND_TIMEOUT, signal, allowBrowserPages = false) => {
    const target = site === "browser" ? args.find((arg) => /^https?:\/\//i.test(arg)) : openCliTargetUrl(site, args);
    if (!target) throw new Error(`No built-in browser target is available for ${site}`);
    return runEmbeddedOpenCli(bridge, site, args, target, timeout, signal, allowBrowserPages);
  };
}

async function runEmbeddedOpenCli(
  bridge: AppOpenCliBridge,
  site: string,
  args: string[],
  target: string,
  timeout: number,
  signal?: AbortSignal,
  allowBrowserPages = false,
): Promise<CommandResult> {
  const prepared = await bridge.prepare(site, target, signal);
  try {
    const targetPattern = openCliTargetPattern(site, target);
    const env = { OPENCLI_CDP_ENDPOINT: prepared.endpoint, OPENCLI_CDP_TARGET: targetPattern };
    return await runOpenCli(args, timeout, signal, env, allowBrowserPages);
  } finally {
    bridge.release(prepared.requestId);
  }
}

function result(value: CommandResult): { content: [{ type: "text"; text: string }] } {
  // Dialogs the page opened during the command were answered automatically; the model has to know how.
  const dialogs = value.stdout ? value.stderr.split("\n").filter((line) => line.startsWith("[dialog]")) : [];
  const text = [value.stdout || value.stderr || runtimeText("browser-sync.done"), ...dialogs].join("\n");
  return { content: [{ type: "text", text: text.length > MAX_TOOL_OUTPUT ? runtimeText("browser-sync.output_truncated", { p0: text.slice(0, MAX_TOOL_OUTPUT) }) : text }] };
}

export function loginRequiredResult(error: unknown, site?: string): { content: [{ type: "text"; text: string }] } | undefined {
  if (!(error instanceof OpenCliError) || error.exitCode !== 77) return undefined;
  return result({
    stdout: JSON.stringify({
      status: "login_required",
      site: site || undefined,
      scope: "operation",
      detail: error.message,
      next: "Only this operation requires sign-in. If the task is to read a supplied link, follow the direct URL reading policy before asking the user to sign in. If sign-in is necessary for the requested task, tell the user to sign in on the page shown in Qone's built-in browser and end the turn; retry after the user confirms. Sign-in state is kept for later sessions.",
    }),
    stderr: "",
  });
}

export function parseOpenCliCatalog(text: string): OpenCliCommand[] {
  const parsed: unknown = JSON.parse(text);
  if (!Array.isArray(parsed)) throw runtimeError("browser-sync.invalid_opencli_command_registry_format", {});
  return parsed.flatMap((item) => {
    if (!item || typeof item !== "object") return [];
    const value = item as Record<string, unknown>;
    if (typeof value.command !== "string" || typeof value.site !== "string" || typeof value.name !== "string") return [];
    const args = Array.isArray(value.args)
      ? value.args.flatMap((arg) => {
          if (!arg || typeof arg !== "object" || typeof (arg as Record<string, unknown>).name !== "string") return [];
          const option = arg as Record<string, unknown>;
          return [{
            name: option.name as string,
            type: typeof option.type === "string" ? option.type : undefined,
            required: typeof option.required === "boolean" ? option.required : undefined,
            positional: typeof option.positional === "boolean" ? option.positional : undefined,
            choices: Array.isArray(option.choices) ? option.choices.filter((choice): choice is string => typeof choice === "string") : undefined,
            default: option.default,
            help: typeof option.help === "string" ? option.help : undefined,
          } satisfies OpenCliArgument];
        })
      : undefined;
    return [{
      command: value.command,
      site: value.site,
      name: value.name,
      description: typeof value.description === "string" ? value.description : "",
      access: typeof value.access === "string" ? value.access : undefined,
      strategy: typeof value.strategy === "string" ? value.strategy : undefined,
      browser: typeof value.browser === "boolean" ? value.browser : undefined,
      args,
      siteSession: typeof value.siteSession === "string" ? value.siteSession : value.siteSession === null ? null : undefined,
    } satisfies OpenCliCommand];
  });
}

function hasCliOption(args: string[], ...names: string[]): boolean {
  return args.some((arg) => names.includes(arg) || names.some((name) => arg.startsWith(`${name}=`)));
}

export function buildOpenCliCommandArgs(value: {
  site: string;
  command: string;
  args?: string[];
  format?: OpenCliFormat;
  window?: "foreground" | "background";
  siteSession?: "ephemeral" | "persistent";
  keepTab?: boolean;
  profile?: string;
}): string[] {
  const site = value.site.trim();
  const command = value.command.trim();
  if (!/^[a-z0-9][a-z0-9_-]*$/i.test(site) || !/^[a-z0-9][a-z0-9_-]*$/i.test(command)) {
    throw runtimeError("browser-sync.opencli_site_and_command_may_only_contain_letters_numbers", {});
  }
  const args = [...(value.args ?? [])];
  if (!hasCliOption(args, "--format", "-f")) args.push("--format", value.format ?? "json");
  if (value.window && !hasCliOption(args, "--window")) args.push("--window", value.window);
  if (value.siteSession && !hasCliOption(args, "--site-session")) args.push("--site-session", value.siteSession);
  if (typeof value.keepTab === "boolean" && !hasCliOption(args, "--keep-tab")) args.push("--keep-tab", String(value.keepTab));
  if (value.profile?.trim() && !hasCliOption(args, "--profile")) args.push("--profile", value.profile.trim());
  return [site, command, ...args];
}

export function compactOpenCliCatalog(commands: OpenCliCommand[], site?: string, query?: string, limit = 40): unknown {
  const normalizedSite = site?.trim().toLowerCase();
  const normalizedQuery = query?.trim().toLowerCase() ?? "";
  const keywords = [...new Set(normalizedQuery.split(/[^\p{L}\p{N}]+/u).filter(Boolean))];
  const filtered = commands.flatMap((command) => {
    if (normalizedSite && command.site.toLowerCase() !== normalizedSite) return [];
    const name = command.name.toLowerCase();
    const text = `${normalizedSite ? "" : command.site} ${name} ${command.description}`.toLowerCase();
    const score = keywords.reduce((total, word) => total + (name === word ? 3 : name.includes(word) ? 2 : text.includes(word) ? 1 : 0), 0);
    return !keywords.length || score > 0 ? [{ command, score: score + (normalizedQuery === name ? 1 : 0) }] : [];
  }).sort((a, b) => b.score - a.score);
  if (!normalizedSite && !normalizedQuery) {
    const sites = new Map<string, number>();
    for (const { command } of filtered) sites.set(command.site, (sites.get(command.site) ?? 0) + 1);
    return { totalCommands: commands.length, sites: [...sites.entries()].map(([name, count]) => ({ name, count })) };
  }
  return {
    totalMatches: filtered.length,
    commands: filtered.slice(0, Math.max(1, Math.min(limit, 100))).map(({ command }) => ({
      site: command.site,
      command: command.name,
      description: command.description,
      access: command.access,
      strategy: command.strategy,
      browser: command.browser,
      siteSession: command.siteSession,
      args: command.args?.map((arg) => ({ name: arg.name, type: arg.type, required: arg.required, positional: arg.positional, choices: arg.choices, default: arg.default, help: arg.help })),
    })),
  };
}

export class BrowserSyncService {
  private statusValue: BrowserSyncStatus;
  /** Conversations drive separate pages, so one that waits or closes its page must not hold up or cancel another. */
  private readonly tasks = new Map<string | undefined, BrowserTask>();
  /** Downloads a wait has already returned. Outlives the tasks: pages keep their download list across turns. */
  private readonly reportedDownloads = new Set<string>();
  private readonly workers = new OpenCliWorkerPool(() => openCliLaunch(["serve"]));
  private openCliCatalog?: { loadedAt: number; commands: OpenCliCommand[] };
  private openCliCatalogPromise?: Promise<OpenCliCommand[]>;

  constructor(private readonly changed: (status: BrowserSyncStatus) => void,
    private readonly toolsChanged: () => Promise<void>, private readonly appOpenCliBridge?: AppOpenCliBridge) {
    this.statusValue = { phase: "ready", targetConnected: false };
  }

  status(): BrowserSyncStatus { return { ...this.statusValue }; }

  tools(): ToolDefinition[] {
    const tabId = Type.Optional(Type.String({ description: "Optional tab id from qone_browser_tabs to target a specific built-in browser tab; defaults to the active tab." }));
    const element = Type.String({ description: "Ref number from qone_browser_state or qone_browser_find, or a CSS selector." });
    const locator = {
      target: Type.Optional(element),
      text: Type.Optional(Type.String({ description: "Instead of target: visible text the element contains. Must match exactly one element." })),
      role: Type.Optional(Type.String({ description: "Instead of target: semantic role such as button, link or textbox." })),
      name: Type.Optional(Type.String({ description: "Instead of target: accessible name the element contains." })),
      nth: Type.Optional(Type.Integer({ minimum: 0, description: "0-based match to use when a CSS target matches several elements." })),
    };
    const action = {
      returnState: Type.Optional(Type.Boolean({ description: "Also wait for the page to settle and return its new state, saving separate wait and state calls." })),
      dialog: Type.Optional(Type.Union([Type.Literal("accept"), Type.Literal("dismiss")], { description: "Answer for a confirm() or prompt() this action opens. Default dismiss." })),
      tabId,
    };
    return [
      this.openCliDiscoverTool(),
      this.openCliRunTool(),
      this.browserCommand("qone_browser_state", "Read the current page state from Qone's built-in browser. Defaults to the active tab; pass tabId from qone_browser_tabs to inspect another tab.", Type.Object({ tabId }), () => ["state"]),
      this.browserCommand("qone_browser_open", "Open the exact URL in Qone's built-in browser when direct fetch is unavailable or insufficient, or the task requires rendered state or interaction.", Type.Object({ url: Type.String(), ...action }), (value) => ["open", value.url]),
      this.browserCommand("qone_browser_click", "Click a visible element in Qone's built-in browser. Pass target, or locate it by text, role or name; text stays valid when a re-rendered page has invalidated refs.", Type.Object({ ...locator, ...action }), ({ target, nth, text, role, name }) => pageCommand("click", [target], { nth, text, role, name })),
      this.browserCommand("qone_browser_hover", "Move the mouse over an element in Qone's built-in browser to open hover menus and tooltips.", Type.Object({ ...locator, ...action }), ({ target, nth, text, role, name }) => pageCommand("hover", [target], { nth, text, role, name })),
      this.browserCommand("qone_browser_fill", "Replace the value of an input in Qone's built-in browser.", Type.Object({ target: element, text: Type.String(), ...action }), (value) => pageCommand("fill", [value.target, value.text])),
      this.browserCommand("qone_browser_type", "Click an element in Qone's built-in browser and type text into it.", Type.Object({ target: element, text: Type.String(), ...action }), (value) => pageCommand("type", [value.target, value.text])),
      this.browserCommand("qone_browser_select", "Choose an option of a <select> dropdown in Qone's built-in browser by its text or value.", Type.Object({ target: element, option: Type.String(), ...action }), (value) => pageCommand("select", [value.target, value.option])),
      this.browserCommand("qone_browser_upload", "Attach local files to a file input in Qone's built-in browser. This hands the files to the website.", Type.Object({ target: element, files: Type.Array(Type.String({ description: "Absolute local path" }), { minItems: 1 }), ...action }), (value) => pageCommand("upload", [value.target, ...value.files])),
      this.browserCommand("qone_browser_keys", "Press a key or chord in Qone's built-in browser, for example Enter, Escape, Tab, PageDown, ArrowDown or Control+a. The focused element receives it.", Type.Object({ key: Type.String(), ...action }), (value) => pageCommand("keys", [value.key])),
      this.browserCommand("qone_browser_back", "Go back one page in the history of Qone's built-in browser.", Type.Object(action), () => ["back"]),
      this.browserScrollTool(element, action),
      this.browserCommand("qone_browser_find", "Find elements in Qone's built-in browser by CSS selector, visible text, role or accessible name. Returns refs for the other browser tools; much smaller than the full page state.", Type.Object({ css: Type.Optional(Type.String()), text: locator.text, role: locator.role, name: locator.name, limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })), tabId }), ({ css, text, role, name, limit }) => pageCommand("find", [], { css, text, role, name, limit })),
      this.browserCommand("qone_browser_eval", "Run JavaScript in the page of Qone's built-in browser and return its JSON-serializable result; promises are awaited. Use it for structured reads such as tables, lists and attributes.", Type.Object({ script: Type.String({ description: "An expression, for example [...document.querySelectorAll('tr')].map(row => row.innerText)" }), tabId }), (value) => pageCommand("eval", [value.script])),
      this.browserWaitTool(tabId),
      // OpenCLI 的 `get text` 必须带元素 target，不能读整页；整页正文统一走 qone_browser_extract。
      this.browserCommand("qone_browser_get", "Read the current page URL or title from Qone's built-in browser. Use qone_browser_extract for page text.", Type.Object({ property: Type.Union([Type.Literal("url"), Type.Literal("title")]), tabId }), (value) => ["get", value.property]),
      this.browserExtractTool(),
      this.browserScreenshotTool(),
      this.browserTabsTool(),
      this.browserCloseTool(),
      this.twitterCommand("qone_twitter_search", "Read adapter search results as structured data.", Type.Object({ query: Type.String(), limit: Type.Optional(Type.Integer()) }), (value) => ["twitter", "search", value.query, "--limit", String(value.limit ?? 20)]),
      this.twitterCommand("qone_twitter_tweets", "Read an account's latest posts as structured data.", Type.Object({ username: Type.Optional(Type.String()), limit: Type.Optional(Type.Integer()) }), (value) => ["twitter", "tweets", ...(value.username ? [value.username] : []), "--limit", String(value.limit ?? 20)]),
      this.twitterCommand("qone_twitter_profile", "Read an account profile as structured data.", Type.Object({ username: Type.Optional(Type.String()) }), (value) => ["twitter", "profile", ...(value.username ? [value.username] : [])]),
      this.twitterCommand("qone_twitter_timeline", "Read the signed-in account timeline as structured data.", Type.Object({ type: Type.Optional(Type.Union([Type.Literal("for-you"), Type.Literal("following")])), limit: Type.Optional(Type.Integer()) }), (value) => ["twitter", "timeline", "--type", value.type ?? "for-you", "--limit", String(value.limit ?? 20)]),
      this.twitterCommand("qone_twitter_trending", "Read trending topics as structured data.", Type.Object({ limit: Type.Optional(Type.Integer()) }), (value) => ["twitter", "trending", "--limit", String(value.limit ?? 20)]),
    ];
  }

  private openCliDiscoverTool(): ToolDefinition {
    return {
      name: "qone_opencli_discover",
      label: "OpenCLI · discover adapters",
      description: "Discover available site adapter commands for structured or account operations. Pass a site and operation keywords, then use the returned command and args with qone_opencli_run. Commands run through Qone's built-in browser profile.",
      parameters: Type.Object({
        site: Type.Optional(Type.String()),
        query: Type.Optional(Type.String()),
        limit: Type.Optional(Type.Integer()),
        refresh: Type.Optional(Type.Boolean()),
      }),
      execute: async (_id: string, value: { site?: string; query?: string; limit?: number; refresh?: boolean }) => {
        if (value.site && isEmbeddedOnlySite(value.site)) assertOpenCliRoute([value.site]);
        const commands = await this.loadOpenCliCatalog(Boolean(value.refresh));
        return result({ stdout: JSON.stringify(compactOpenCliCatalog(commands, value.site, value.query, value.limit), null, 2), stderr: "" }) as never;
      },
    } as ToolDefinition;
  }

  private openCliRunTool(): ToolDefinition {
    return {
      name: "qone_opencli_run",
      label: "OpenCLI · site adapter",
      description: "Run a site adapter through Qone's built-in browser profile for structured operations, authenticated data, account pages, or explicit browser-session work. Use qone_opencli_discover first when the command or parameters are unknown. Pass raw adapter arguments in order without the executable name.",
      parameters: Type.Object({
        site: Type.String(),
        command: Type.String(),
        args: Type.Optional(Type.Array(Type.String())),
        format: Type.Optional(Type.Union([Type.Literal("json"), Type.Literal("yaml"), Type.Literal("table"), Type.Literal("plain"), Type.Literal("md"), Type.Literal("csv")])),
        window: Type.Optional(Type.Union([Type.Literal("foreground"), Type.Literal("background")])),
        siteSession: Type.Optional(Type.Union([Type.Literal("ephemeral"), Type.Literal("persistent")])),
        keepTab: Type.Optional(Type.Boolean()),
        profile: Type.Optional(Type.String()),
      }),
      execute: async (_id: string, value: { site: string; command: string; args?: string[]; format?: OpenCliFormat; window?: "foreground" | "background"; siteSession?: "ephemeral" | "persistent"; keepTab?: boolean; profile?: string }, signal?: AbortSignal) => {
        const args = buildOpenCliCommandArgs(value);
        try { return result(await this.exclusive((owner) => this.runOpenCliAdapter(value.site, args, owner), signal)) as never; }
        catch (error) { return (loginRequiredResult(error, value.site) ?? Promise.reject(error)) as never; }
      },
    } as ToolDefinition;
  }

  private async loadOpenCliCatalog(force = false): Promise<OpenCliCommand[]> {
    const now = Date.now();
    if (!force && this.openCliCatalog && now - this.openCliCatalog.loadedAt < OPENCLI_CATALOG_TTL) return this.openCliCatalog.commands;
    if (!force && this.openCliCatalogPromise) return this.openCliCatalogPromise;
    const load = runOpenCliProcess(["list", "--format", "json"], COMMAND_TIMEOUT).then(({ stdout }) => {
      const commands = parseOpenCliCatalog(stdout).filter((command) => !isEmbeddedOnlySite(command.site));
      if (!commands.length) throw runtimeError("browser-sync.opencli_returned_no_available_adapter_commands", {});
      this.openCliCatalog = { loadedAt: Date.now(), commands };
      return commands;
    });
    this.openCliCatalogPromise = load;
    try { return await load; }
    finally { if (this.openCliCatalogPromise === load) this.openCliCatalogPromise = undefined; }
  }

  private browserCommand(name: string, description: string, parameters: ReturnType<typeof Type.Object>, args: (value: any) => string[]): ToolDefinition {
    return {
      name, label: `OpenCLI · ${name.replace("qone_browser_", "")}`, description, parameters,
      execute: async (_id: string, value: any, signal?: AbortSignal) => {
        try { return result(await this.runBrowserCommand(args(value), signal, value?.tabId, value)) as never; }
        catch (error) { return (loginRequiredResult(error, this.browserSite()) ?? Promise.reject(error)) as never; }
      },
    } as ToolDefinition;
  }

  private browserScrollTool(element: ReturnType<typeof Type.String>, action: Record<string, any>): ToolDefinition {
    const directions = (["up", "down", "left", "right", "top", "bottom"] as const).map((value) => Type.Literal(value));
    return {
      name: "qone_browser_scroll",
      label: "OpenCLI · scroll",
      description: "Scroll Qone's built-in browser and wait for lazily loaded content. Without target it scrolls the page or its main scroll area; with target it scrolls the list, chat or panel containing that element; target without direction brings the element into view. The result reports the pixels moved and what remains before and after; moved 0 means that end is reached.",
      parameters: Type.Object({
        direction: Type.Optional(Type.Union(directions)),
        target: Type.Optional(element),
        amount: Type.Optional(Type.Integer({ minimum: 1, description: "Pixels; defaults to most of one screen." })),
        ...action,
      }),
      execute: async (_id: string, value: { direction?: ScrollDirection; target?: string; amount?: number; returnState?: boolean; tabId?: string }, signal?: AbortSignal) => {
        if (!value.direction && !value.target) throw new Error("Pass direction, target, or both");
        try {
          const output = await this.runBrowserCommand(pageCommand("eval", [scrollScript(value)]), signal, value.tabId, value);
          const failure = /^\{\s*"error": (".*")/.exec(output.stdout);
          if (failure) throw new Error(JSON.parse(failure[1]!));
          return result(output) as never;
        } catch (error) { return (loginRequiredResult(error, this.browserSite()) ?? Promise.reject(error)) as never; }
      },
    } as ToolDefinition;
  }

  private browserWaitTool(tabId: any): ToolDefinition {
    const kinds = (["selector", "text", "time", "xhr", "download"] as const).map((value) => Type.Literal(value));
    return {
      name: "qone_browser_wait",
      label: "OpenCLI · wait",
      description: "Wait for a browser condition such as text, selector, time, network response, or download. For kind=time, value is seconds, capped at 60, and returns early once the page stops changing. For kind=download, value is part of the file name (empty for any) and the result has the saved path.",
      parameters: Type.Object({ kind: Type.Union(kinds), value: Type.String(), timeout: Type.Optional(Type.Integer({ minimum: 1, maximum: BROWSER_WAIT_MAX_SECONDS, description: "Seconds to wait for anything but time. Default 10, download 60." })), tabId }),
      execute: async (_id: string, value: { kind: string; value: string; timeout?: number; tabId?: string }, signal?: AbortSignal) => {
        try {
          if (value.kind === "download") return result(await this.waitForDownload(value.value, value.timeout ?? BROWSER_WAIT_MAX_SECONDS, signal, value.tabId)) as never;
          const args = pageCommand("wait", [value.kind, normalizeBrowserWaitValue(value.kind, value.value)], { timeout: value.timeout && value.timeout * 1000 });
          return result(await this.runBrowserCommand(args, signal, value.tabId)) as never;
        } catch (error) { return (loginRequiredResult(error, this.browserSite()) ?? Promise.reject(error)) as never; }
      },
    } as ToolDefinition;
  }

  private browserScreenshotTool(): ToolDefinition {
    return {
      name: "qone_browser_screenshot",
      label: "OpenCLI · screenshot",
      description: "Capture the visible part of the page in Qone's built-in browser as PNG, one element with target, for example an image in a chat, or the full page or chat history with long; in codemode use image(await tools.qone_browser_screenshot({})). Use only for visual inspection.",
      outputSchema: browserVisualOutput,
      parameters: Type.Object({
        target: Type.Optional(Type.String({ description: "Capture only this element: ref number or CSS selector. Shows its visible part when it is larger than the page area." })),
        annotate: Type.Optional(Type.Boolean({ description: "Capture the viewport with ref numbers drawn on the elements, ready for click." })),
        long: Type.Optional(Type.Boolean({ description: "Long screenshot saved as one PNG file: the whole page from top to bottom with its lazy images, or, where a chat or list scrolls inside the page (target picks which), that area joined screen by screen from its current position to its end, or upwards when it is at the end." })),
        screens: Type.Optional(Type.Integer({ minimum: 1, maximum: 40, description: "With long: most screens to join in an inner scroll area. Default 10." })),
        tabId: Type.Optional(Type.String({ description: "Optional tab id from qone_browser_tabs to capture a specific tab." })),
      }),
      execute: async (_id, value: ScreenshotOptions & { tabId?: string }, signal) => {
        try { return screenshotResult(await this.runBrowserCommand(["screenshot"], signal, value?.tabId, value)); }
        catch (error) { return (loginRequiredResult(error, this.browserSite()) ?? Promise.reject(error)) as never; }
      },
    } as ToolDefinition;
  }

  private browserExtractTool(): ToolDefinition {
    return {
      name: "qone_browser_extract",
      label: "OpenCLI · extract",
      description: "Extract readable Markdown from Qone's built-in browser; in codemode an included screenshot is shown with image(page) and page.note holds the Markdown. Without a screenshot the result is text. Open the URL first or pass tabId from qone_browser_tabs.",
      outputSchema: browserVisualOutput,
      parameters: Type.Object({
        includeScreenshot: Type.Optional(Type.Boolean({ description: "Also capture the visible part of the page; only when visual inspection is required" })),
        selector: Type.Optional(Type.String({ description: "CSS selector to extract only one part of the page." })),
        start: Type.Optional(Type.Integer({ minimum: 0, description: "Character offset to continue a long page from, as given by the previous result." })),
        tabId: Type.Optional(Type.String({ description: "Optional tab id from qone_browser_tabs to extract a specific tab." })),
      }),
      execute: async (_id, value: { includeScreenshot?: boolean; selector?: string; start?: number; tabId?: string }, signal) => {
        try {
          const { extracted, screenshot } = await this.runBrowserExtraction(value, signal);
          const { content } = result({ ...extracted, stdout: formatExtractedPage(extracted.stdout) });
          const markdown = content[0].text;
          if (!screenshot) return { content, structuredContent: markdown, details: {} };
          try {
            return screenshotResult(screenshot, markdown);
          } catch (error) {
            const warning = `Page screenshot was unavailable; page images were not inspected. ${String(error)}`;
            return { content: [...content, { type: "text" as const, text: warning }], structuredContent: `${markdown}\n${warning}`, details: {} };
          }
        } catch (error) {
          return (loginRequiredResult(error, this.browserSite()) ?? Promise.reject(error)) as never;
        }
      },
    } as ToolDefinition;
  }

  private twitterCommand(name: string, description: string, parameters: ReturnType<typeof Type.Object>, args: (value: any) => string[]): ToolDefinition {
    return {
      name, label: `OpenCLI · ${name.replace("qone_twitter_", "Twitter ")}`, description, parameters,
      execute: async (_id: string, value: any, signal?: AbortSignal) => {
        try { return result(await this.runTwitterCommand(args(value), signal)) as never; }
        catch (error) { return (loginRequiredResult(error, "twitter") ?? Promise.reject(error)) as never; }
      },
    } as ToolDefinition;
  }

  private browserTabsTool(): ToolDefinition {
    return {
      name: "qone_browser_tabs",
      label: "OpenCLI · tabs",
      description: "List all existing tabs available to this conversation in Qone's built-in browser (including user-opened tabs, with active flag) without opening a page or showing the browser panel. Pass any tab id as tabId to other qone_browser_* tools to inspect or act on that tab.",
      parameters: Type.Object({}),
      execute: async (_id, _value, signal) => {
        if (!this.appOpenCliBridge) throw new Error("Built-in browser bridge is unavailable");
        const tabs = await this.appOpenCliBridge.listTabs(signal);
        return result({ stdout: JSON.stringify(tabs, null, 2), stderr: "" }) as never;
      },
    } as ToolDefinition;
  }

  private browserCloseTool(): ToolDefinition {
    return {
      name: "qone_browser_close",
      label: "OpenCLI · close",
      description: "Close the current (or specified tabId) Qone built-in browser page and release its task session.",
      parameters: Type.Object({ tabId: Type.Optional(Type.String({ description: "Optional tab id from qone_browser_tabs to close a specific tab." })) }),
      execute: async (_id, value: { tabId?: string }, signal) => {
        await this.closePage(value?.tabId, signal);
        return result({ stdout: runtimeText("browser-sync.built_in_browser_page_closed"), stderr: "" }) as never;
      },
    } as ToolDefinition;
  }

  private task(): BrowserTask {
    const sessionId = currentBrowserSessionId();
    let task = this.tasks.get(sessionId);
    if (!task) this.tasks.set(sessionId, task = { sessionId, pending: Promise.resolve(), operations: new AbortController() });
    return task;
  }

  private exclusive<T>(work: (signal: AbortSignal, task: BrowserTask) => Promise<T>, signal?: AbortSignal): Promise<T> {
    const task = this.task();
    const owner = signal ? AbortSignal.any([signal, task.operations.signal]) : task.operations.signal;
    const next = task.pending.then(() => {
      owner.throwIfAborted();
      return withBrowserSessionId(task.sessionId, () => work(owner, task));
    });
    task.pending = next.catch(() => undefined);
    return next;
  }

  async initialize(): Promise<void> {
    await this.toolsChanged();
  }

  async connect(): Promise<BrowserSyncStatus> {
    return this.exclusive(() => this.connectInner());
  }

  async openUrl(url: string): Promise<void> {
    if (!isSecureServiceUrl(url)) throw new Error("Browser navigation requires an HTTPS URL");
    await this.runBrowserCommand(["open", url]);
  }

  async currentUrl(): Promise<string> {
    const result = await this.runBrowserCommand(["get", "url"]);
    const url = result.stdout.trim();
    if (!url) throw new Error("Browser returned an empty URL");
    return url;
  }

  /** With a session id, lets go of the page that conversation was driving; without one, stops every conversation's browser work. */
  async release(close = false, sessionId?: string): Promise<void> {
    if (sessionId) return this.releasePage(this.tasks.get(sessionId), close);
    for (const task of this.tasks.values()) {
      task.operations.abort();
      this.releasePage(task, close);
    }
    this.tasks.clear();
    this.update({ phase: "ready", targetConnected: false, lastError: undefined, errorCode: undefined });
  }

  private releasePage(task: BrowserTask | undefined, close: boolean, tabId?: string): void {
    const page = task?.page;
    if (task) task.page = undefined;
    if (page || tabId) this.appOpenCliBridge?.release(page?.requestId ?? crypto.randomUUID(), close, tabId);
  }

  private async closePage(tabId?: string, signal?: AbortSignal): Promise<void> {
    const task = this.task();
    // The page handle ends with each turn; without it the active tab is the current page.
    const target = tabId ?? (task.page ? undefined : (await this.appOpenCliBridge?.listTabs(signal))?.find((tab) => tab.active)?.id);
    task.operations.abort();
    this.tasks.delete(task.sessionId);
    this.releasePage(task, true, target);
  }

  private async connectInner(): Promise<BrowserSyncStatus> {
    this.update({ phase: "connecting", lastError: undefined, errorCode: undefined });
    this.update({ phase: "ready", targetConnected: true, lastError: undefined, errorCode: undefined });
    await this.toolsChanged();
    return this.status();
  }

  private runBrowserCommand(args: string[], signal?: AbortSignal, tabId?: string, options: ScreenshotOptions & { returnState?: boolean; dialog?: "accept" | "dismiss" } = {}): Promise<CommandResult> {
    return this.exclusive(async (owner, task) => {
      const url = args[0] === "open" ? args[1] : undefined;
      if (args[0] === "open" && (!url || !/^https?:\/\//i.test(url) || !URL.canParse(url))) {
        throw new Error("Browser navigation requires an HTTP or HTTPS URL");
      }
      if (!this.statusValue.targetConnected) await this.connectInner();
      const done = args[0] === "screenshot"
        ? await this.captureScreenshot(task, owner, tabId, options)
        : await this.runEmbeddedBrowser(task, args, owner, { url, tabId, env: { QONE_DIALOG: options.dialog } });
      if (!options.returnState) return done;
      // The action already happened: a failed state read must not make the model repeat it.
      try {
        // open has already waited for the page to settle.
        if (!url) await this.runEmbeddedBrowser(task, ["wait", "time", "2"], owner, { tabId });
        const state = await this.runEmbeddedBrowser(task, ["state"], owner, { tabId });
        return { ...done, stdout: `${done.stdout}\n\n${compactBrowserState(state.stdout) ?? state.stdout}` };
      } catch (error) {
        owner.throwIfAborted();
        return { ...done, stdout: `${done.stdout}\n\nThe action ran, but the new page state is unavailable: ${String(error)}` };
      }
    }, signal);
  }

  private waitForDownload(name: string, seconds: number, signal?: AbortSignal, tabId?: string): Promise<CommandResult> {
    return this.exclusive(async (owner, task) => {
      const deadline = Date.now() + seconds * 1000;
      const key = (item: BrowserDownload) => `${item.startedAt} ${item.path}`;
      for (;;) {
        const { downloads = [] } = await this.preparePage(task, owner, { tabId });
        const found = downloads.filter((item) => item.file.toLowerCase().includes(name.trim().toLowerCase()) && !this.reportedDownloads.has(key(item))).at(-1);
        if (found && found.state !== "progressing") {
          this.reportedDownloads.add(key(found));
          if (found.state === "failed") throw new Error(`Download failed: ${found.file}`);
          return { stdout: JSON.stringify(found, null, 2), stderr: "" };
        }
        if (Date.now() >= deadline) throw new Error(found ? `Still downloading ${found.file} after ${seconds}s; wait again` : `No download matching "${name}" started within ${seconds}s`);
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
    }, signal);
  }

  private runBrowserExtraction(value: { includeScreenshot?: boolean; selector?: string; start?: number; tabId?: string }, signal?: AbortSignal): Promise<{ extracted: CommandResult; screenshot?: CommandResult }> {
    return this.exclusive(async (owner, task) => {
      if (!this.statusValue.targetConnected) await this.connectInner();
      const { tabId } = value;
      const extracted = await this.runEmbeddedBrowser(task, pageCommand("extract", [], { selector: value.selector, start: value.start }), owner, { tabId });
      if (value.includeScreenshot !== true) return { extracted };
      try {
        return { extracted, screenshot: await this.captureScreenshot(task, owner, tabId) };
      } catch {
        owner.throwIfAborted();
        return { extracted };
      }
    }, signal);
  }

  private runTwitterCommand(args: string[], signal?: AbortSignal): Promise<CommandResult> {
    return this.exclusive((owner) => this.runOpenCliAdapter("twitter", [...args, "--format", "json"], owner), signal);
  }

  private browserSite(task = this.tasks.get(currentBrowserSessionId())): string | undefined {
    if (!task?.page?.url) return undefined;
    try { return new URL(task.page.url).hostname; }
    catch { return undefined; }
  }

  private async runOpenCliAdapter(site: string, args: string[], signal?: AbortSignal): Promise<CommandResult> {
    const target = openCliTargetUrl(site, args);
    if (!target) throw new Error(`No built-in browser target is available for ${site}`);
    return this.runEmbeddedOpenCli(site, args, target, signal);
  }

  private async runEmbeddedOpenCli(site: string, args: string[], target: string, signal?: AbortSignal, allowBrowserPages = false): Promise<CommandResult> {
    if (!this.appOpenCliBridge) throw new Error("Built-in browser bridge is unavailable");
    return runEmbeddedOpenCli(this.appOpenCliBridge, site, args, target, COMMAND_TIMEOUT, signal, allowBrowserPages);
  }

  private async preparePage(task: BrowserTask, signal: AbortSignal, { url, tabId, repaint }: { url?: string; tabId?: string; repaint?: true }) {
    if (!this.appOpenCliBridge) throw new Error("Built-in browser bridge is unavailable");
    signal.throwIfAborted();
    const reuseRequestId = task.page?.requestId;
    // 只有显式打开才带目标 URL，其余操作默认复用当前活跃标签，或按 tabId 定位指定标签。
    const prepared = await this.appOpenCliBridge.prepare("browser", url, signal, reuseRequestId, tabId, repaint);
    if (signal.aborted) {
      if (!reuseRequestId) this.appOpenCliBridge.release(prepared.requestId);
      signal.throwIfAborted();
    }
    task.page = { requestId: reuseRequestId ?? prepared.requestId, url: prepared.url ?? url };
    // 上一步操作让页面发起了通行密钥登录（已被内置浏览器拒绝），继续操作只会白等，直接报需要登录。
    if (prepared.loginRequired === "passkey") throw new OpenCliError("The page asked for a passkey sign-in. Qone's built-in browser cannot use passkeys, so the request was rejected; the user has to sign in on this page with another method.", 77);
    return prepared;
  }

  private async runEmbeddedBrowser(task: BrowserTask, args: string[], signal: AbortSignal, options: { url?: string; tabId?: string; env?: Record<string, string | undefined> } = {}): Promise<CommandResult> {
    const prepared = await this.preparePage(task, signal, options);
    return this.runOnPage(prepared.endpoint, task, args, signal, options.env);
  }

  private async runOnPage(endpoint: string, task: BrowserTask, args: string[], signal: AbortSignal, env?: Record<string, string | undefined>): Promise<CommandResult> {
    try {
      const { code, stdout, stderr } = await this.workers.run(["browser", SESSION, ...args], { ...env, OPENCLI_CDP_ENDPOINT: endpoint, OPENCLI_CDP_TARGET: this.browserSite(task) }, COMMAND_TIMEOUT, signal, operationTimedOut);
      return openCliResult(code, stdout, stderr);
    } catch (error) {
      throw error instanceof OpenCliError ? browserCommandError(error) : error;
    }
  }

  private async captureScreenshot(task: BrowserTask, signal: AbortSignal, tabId?: string, options: ScreenshotOptions = {}): Promise<CommandResult> {
    if (options.long) return this.captureLong(task, signal, tabId, options);
    return this.capturePage(task, signal, tabId, { QONE_SCREENSHOT_TARGET: options.target }, options.annotate && !options.target ? ["--annotate"] : []);
  }

  private async capturePage(task: BrowserTask, signal: AbortSignal, tabId?: string, env: Record<string, string | undefined> = {}, flags: string[] = []): Promise<CommandResult> {
    for (let attempt = 0; ; attempt++) {
      const { endpoint } = await this.preparePage(task, signal, { tabId, ...(attempt ? { repaint: true } : {}) });
      try {
        return await this.runOnPage(endpoint, task, ["screenshot", ...flags], signal, env);
      } catch (error) {
        if (attempt >= 2 || !(error instanceof OpenCliError) || !error.message.includes("[screenshot_stalled]")) throw error;
      }
    }
  }

  /** Chromium's own capture beyond the viewport returns one screen, or never returns, for pages in a WebContentsView; join screens instead. */
  private async captureLong(task: BrowserTask, signal: AbortSignal, tabId?: string, { target, screens = 10 }: ScreenshotOptions = {}): Promise<CommandResult> {
    const { endpoint } = await this.preparePage(task, signal, { tabId });
    const evaluate = async <T extends object>(script: string): Promise<T> => {
      const value = JSON.parse((await this.runOnPage(endpoint, task, pageCommand("eval", [script]), signal)).stdout) as T & { error?: string };
      if (value.error) throw new Error(value.error);
      return value;
    };
    const { page, after, ...clip } = await evaluate<ScrollAreaView>(scrollAreaScript(target));
    const capture = async () => decodePng(Buffer.from((await this.capturePage(task, signal, tabId, page ? {} : { QONE_SCREENSHOT_CLIP: JSON.stringify(clip) })).stdout, "base64"));
    const strips: Buffer[] = [];
    let pixels = 0;
    let complete = true;
    try {
      const first = await capture();
      pixels = first.width;
      strips.push(first.rgb);
      const up = !page && after <= 1;
      // The whole page was already scrolled through once, so its screens only need to be painted.
      const quiet = page ? 60 : undefined;
      const most = page ? Math.floor(MAX_LONG_PAGE / clip.height) : screens;
      for (let screen = 1; page ? after > 1 : true; screen++) {
        if (screen >= most) { complete = false; break; }
        if (page) await evaluate(pinPageScript("next"));
        const step = await evaluate<{ moved: number; before: number; after: number }>(scrollScript({ direction: up ? "up" : "down", target: "[data-qone-scroll-area]", amount: clip.height - clip.height % 4 }, quiet));
        if (step.moved) {
          const shot = await capture();
          if (shot.width !== pixels) throw new Error("The page changed its width during the long screenshot");
          const bytes = Math.min(shot.height, Math.round(Math.abs(step.moved) * shot.height / clip.height)) * pixels * 3;
          if (up) strips.unshift(shot.rgb.subarray(0, bytes));
          else strips.push(shot.rgb.subarray(shot.rgb.length - bytes));
        }
        // Older or newer items may arrive only after the end was reached; then there is more to scroll.
        if ((up ? step.before : step.after) <= 1) break;
      }
    } finally {
      if (page) await evaluate(pinPageScript("end")).catch(() => undefined);
    }
    const png = encodePng(pixels, strips);
    const rows = png.readUInt32BE(20);
    const directory = path.join(tmpdir(), "qone-screenshots");
    await mkdir(directory, { recursive: true });
    const file = path.join(directory, `long-screenshot-${Date.now()}.png`);
    await writeFile(file, png);
    return {
      stdout: rows <= MAX_INLINE_IMAGE_HEIGHT && png.length <= MAX_WEB_IMAGE_BYTES ? png.toString("base64") : "",
      stderr: "", saved: { path: file, width: pixels, height: rows, complete },
    };
  }

  private update(patch: Partial<BrowserSyncStatus>) {
    this.statusValue = { ...this.statusValue, ...patch };
    this.changed(this.status());
  }

}

function openCliTargetPattern(site: string, target: string): string {
  return findSite(site)?.host ?? new URL(target).hostname;
}

function openCliTargetUrl(site: string, args: string[]): string | undefined {
  const target = findSite(site);
  for (const arg of args) {
    if (!/^https?:\/\//i.test(arg)) continue;
    try {
      const parsed = new URL(arg);
      if (target && siteMatchesHost(target.appId, parsed.hostname)) return parsed.toString();
    } catch { /* Use the site home when an adapter argument is not a URL. */ }
  }
  return target?.homeUrl;
}
