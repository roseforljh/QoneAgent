import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TObject } from "typebox";
import type { SettingsRepo } from "@qone/database";
import type { BackgroundShellJobInfo, RunPermissionMode, RunThinkingLevel } from "@qone/protocol";
import { runtimeText } from "./runtime-localization.js";
import { foldPassedTests } from "./mcp-output-limit.js";

/** Reserved prefix of the model input that carries a finished background command. */
export const BACKGROUND_SHELL_MARKER = "[QONE_BACKGROUND_SHELL]";
// Only a retry path: a session that is starting, compacting or finishing a run
// cannot take the result yet, and becomes able to within a moment.
const DELIVERY_RETRY_MS = 1000;
const PUBLISH_INTERVAL_MS = 500;
const PUBLISHED_OUTPUT_CHARS = 20_000;
const CARD_COMMAND_LENGTH = 300;
/** A call holding its turn this long moves to the background: the "about a minute" the shell guideline names. */
const DETACH_AFTER_MS = 60_000;
/** A background command this long without a sign of life may never end, and only its end wakes the model; have it checked. */
export const QUIET_COMMAND_MS = 3 * 60_000;

export interface BackgroundRunOptions { model?: string; permissionMode?: RunPermissionMode; thinking?: RunThinkingLevel; serverIds?: string[] }

/** `content` is the archived notice; `prompt` is what the model reads. */
export interface BackgroundNotice { jobId: string; title: string; content: string; prompt: string }

export interface BackgroundShellHost {
  /** Queue the prompt into the session's running turn; true when accepted. */
  queueLive(sessionId: string, prompt: string): boolean;
  /** False when the running turn never reports reading a queued prompt, but stays open until it has. */
  confirmsLive?(sessionId: string): boolean;
  /** Start a turn for an idle session; false while the session is busy. */
  wake(sessionId: string, notice: BackgroundNotice, options: BackgroundRunOptions): boolean | Promise<boolean>;
  /** Start and terminal state, before the UI and model see them. Not output ticks. */
  lifecycle?(job: BackgroundShellJobInfo, toolName: string): void;
  /** The command's state changed. */
  publish(job: BackgroundShellJobInfo): void;
}

type CallInput = { command?: string; code?: string };
type CallResult = { content?: { type: string; text?: string }[]; details?: unknown; structuredContent?: { exit_code?: number }; isError?: boolean };
type Execute = ToolDefinition["execute"];

export interface BackgroundCallOptions {
  /** Move a long call to the background on its own. Off for turns nobody waits on. Default true. */
  auto?: boolean;
  /** The call is waiting for the user, not running; keep it in the turn. */
  blocked?: () => boolean;
  /** Arguments a background=true call gets unless the model set them. */
  backgroundDefaults?: Record<string, unknown>;
}

interface Job {
  id: string;
  sessionId: string;
  toolCallId: string;
  toolName: string;
  /** The shell command, or a codemode script's source. */
  command: string;
  script: boolean;
  /** The tool call returned while the work goes on. */
  detached?: boolean;
  startedAt: number;
  options: BackgroundRunOptions;
  controller: AbortController;
  /** Latest streamed output, already tail-truncated by the shell tool. */
  output: string;
  result?: { text: string; exitCode?: number; seconds: number };
  stopped?: boolean;
  /** 后台结果通知的投递状态，仅在确认进入模型上下文或由模型主动读取后才视为已送达。 */
  delivery?: "pending" | "queued_live" | "waking" | "delivered";
  /** Queued into a turn that does not report reading it; the turn completing is the confirmation. */
  readSilently?: boolean;
  finished?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
  /** Pending look at a silent command. */
  quietTimer?: ReturnType<typeof setTimeout>;
  /** The model looked at the silent command and left it running; it may be a server that never ends. */
  quiet?: "checked" | "reported";
  lastOutputAt: number;
  publishTimer?: ReturnType<typeof setTimeout>;
  publishedAt: number;
}

const textOf = (result: CallResult | undefined) =>
  (result?.content ?? []).map((part) => part.type === "text" ? part.text ?? "" : "").join("");

/** A running script has no output yet; show the calls it made. */
const scriptProgress = (update: CallResult) =>
  ((update.details as { calls?: { name: string; args: string; status: string }[] } | undefined)?.calls ?? [])
    .map((call) => `[${call.status}] ${call.name} ${call.args}`).join("\n");

const shorten = (text: string) => text.length > CARD_COMMAND_LENGTH ? `${text.slice(0, CARD_COMMAND_LENGTH)}…` : text;

/** What a script reads from a shell call that returned before its command ended (powershell and server_exec fields). */
const shellPlaceholder = (text: string) =>
  ({ output: text, stdout: text, stderr: "", truncated: false, exit_code: 0, timed_out: false, wall_time_seconds: 0 });

async function settledWithin(work: Promise<unknown>, ms: number): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); });
  try { return await Promise.race([work.then(() => true, () => true), timeout]); }
  finally { clearTimeout(timer); }
}

const DELIVERY_NOTE = "Continue independent work, or end your turn now — when this command finishes, its result will be delivered automatically and wake this conversation. Use shell_job only to inspect progress or stop it.";

/**
 * Shell commands and codemode scripts that outlive their tool call: the model
 * chose not to wait, or the call held the turn too long. The work goes on, never
 * restarted; its result goes back to the same conversation, into the running
 * turn or, when the conversation is idle, as a new turn.
 */
export class BackgroundShellJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly runOptions = new Map<string, BackgroundRunOptions>();
  /** Codemode scripts still running, in their turn or detached. */
  private readonly scripts = new Set<Job>();

  /** `settings` keeps each conversation's options across restarts, so a woken turn sends the same model, thinking and servers and the cached prefix still matches. */
  constructor(private readonly host: BackgroundShellHost, private readonly settings?: Pick<SettingsRepo, "get" | "set" | "deletePrefix">,
    private readonly detachAfterMs = DETACH_AFTER_MS, private readonly quietMs = QUIET_COMMAND_MS) {}

  /** The options a woken turn reuses: those of the turn that started the command. */
  noteRun(sessionId: string, options: BackgroundRunOptions): void {
    this.runOptions.set(sessionId, options);
    this.settings?.set(`run.options:${sessionId}`, options);
  }

  /** The options of the session's last turn, for other runtime-started turns. */
  lastRunOptions(sessionId: string): BackgroundRunOptions | undefined {
    return this.runOptions.get(sessionId) ?? this.settings?.get<BackgroundRunOptions>(`run.options:${sessionId}`);
  }

  /** A command will still wake the conversation: it runs, or its result has not reached the model yet. */
  hasPending(sessionId: string): boolean {
    return [...this.jobs.values()].some((job) => job.sessionId === sessionId && !job.stopped
      && (job.result ? job.delivery !== "delivered" && !(job.delivery === "queued_live" && job.readSilently) : !job.quiet));
  }

  hasRunning(sessionId: string): boolean {
    return [...this.jobs.values()].some((job) => job.sessionId === sessionId && !job.stopped && !job.result);
  }

  /** Whether a silent command was left running since the last call. */
  takeQuiet(sessionId: string): boolean {
    const quiet = [...this.jobs.values()].filter((job) => job.sessionId === sessionId && !job.stopped && !job.result && job.quiet === "checked");
    for (const job of quiet) job.quiet = "reported";
    return quiet.length > 0;
  }

  /** A detached script still runs and calls tools through the session of the turn that started it. */
  hasScripts(sessionId: string): boolean {
    return [...this.scripts].some((job) => job.sessionId === sessionId && job.detached);
  }

  /** The call was made by a detached script, so it may run after its turn ended. */
  ownsCall(sessionId: string, toolCallId: string): boolean {
    return this.scriptOf(sessionId, toolCallId)?.detached === true;
  }

  /** Nested calls are numbered under their script's id: `<script>/<n>`. */
  private scriptOf(sessionId: string, toolCallId: string): Job | undefined {
    return [...this.scripts].find((job) => job.sessionId === sessionId && toolCallId.startsWith(`${job.toolCallId}/`));
  }

  list(sessionId: string): BackgroundShellJobInfo[] {
    return [...this.jobs.values()].filter((job) => job.sessionId === sessionId).map((job) => this.info(job));
  }

  /** Stops a command; a stopped command's result is not delivered. */
  async stop(jobId: string, sessionId?: string): Promise<Job> {
    const job = this.jobs.get(jobId);
    if (!job || (sessionId && job.sessionId !== sessionId)) throw new Error(`Unknown background command ${jobId}`);
    clearTimeout(job.retry);
    job.retry = undefined;
    if (!job.result) {
      job.stopped = true;
      job.delivery = undefined;
      job.controller.abort();
      await job.finished;
    }
    return job;
  }

  /** Adds `background` to a shell tool and moves a long call there. The wrapped tool keeps its permission checks. */
  wrap(tool: ToolDefinition, sessionId: string, options: BackgroundCallOptions = {}): ToolDefinition {
    const parameters = tool.parameters as unknown as TObject;
    const guidelines = (tool as ToolDefinition & { promptGuidelines?: string[] }).promptGuidelines ?? [];
    return {
      ...tool,
      parameters: Type.Object({
        ...parameters.properties,
        background: Type.Optional(Type.Boolean({ description: "Run without waiting. Returns a jobId at once. Do not sleep or poll for it; continue independent work or end your turn and the result will wake this conversation automatically when it finishes." })),
      }) as never,
      promptGuidelines: [...guidelines,
        "For a command that may run longer than about a minute (builds, installs, long tests, downloads, servers), set background: true; sleeping or polling for it blocks automatic delivery.",
      ],
      execute: async (toolCallId, params, signal, onUpdate, ctx) => {
        const { background, ...input } = params as CallInput & { background?: boolean };
        if (!background) {
          // Inside a script the next step needs this result; the script as a whole moves instead.
          return options.auto === false || this.scriptOf(sessionId, toolCallId)
            ? tool.execute(toolCallId, input as never, signal, onUpdate, ctx)
            : this.attend(tool, sessionId, false, options, [toolCallId, input as never, signal, onUpdate, ctx]);
        }
        const { job, result } = this.launch(tool, sessionId, false, [toolCallId, { ...options.backgroundDefaults, ...input } as never, undefined, undefined, ctx]);
        this.adopt(job, result, options.blocked);
        const text = `Started in background as jobId=${job.id}. Do NOT sleep, wait, or poll for it (sleeping blocks automatic delivery). ${DELIVERY_NOTE}`;
        return { content: [{ type: "text", text }], details: { jobId: job.id }, structuredContent: shellPlaceholder(text) } as never;
      },
    } as ToolDefinition;
  }

  /** Moves a long codemode script to the background as a whole, so its steps keep their order. */
  wrapScript(tool: ToolDefinition, sessionId: string, options: BackgroundCallOptions = {}): ToolDefinition {
    return { ...tool, execute: (...args) => this.attend(tool, sessionId, true, options, args) };
  }

  /** A chat's background tool and wrappers. `options.auto` is off for scheduled and goal turns: nobody is held up,
   * and a goal would re-prompt at once with nothing to do. `redact` runs inside, so delivered results are masked too. */
  toolkit(sessionId: string, options: BackgroundCallOptions, redact: (tool: ToolDefinition) => ToolDefinition) {
    return {
      tool: this.tool(sessionId),
      shell: (tool: ToolDefinition) => this.wrap(redact(tool), sessionId, options),
      // server_exec stops a command after two minutes unless told otherwise; in the background it gets its maximum.
      server: (tool: ToolDefinition) => tool.name === "server_exec" ? this.wrap(redact(tool), sessionId, { ...options, backgroundDefaults: { timeout_ms: 3_600_000 } }) : tool,
      script: (tool: ToolDefinition) => this.wrapScript(tool, sessionId, options),
    };
  }

  /** Lists, reads or stops this conversation's background commands. */
  tool(sessionId: string): ToolDefinition {
    return {
      name: "shell_job",
      label: "Background command",
      description: "List, read or stop background shell commands started with background=true. Omit jobId to list them. A finished command's result is delivered to you automatically; use this to check progress, such as whether a server is up, or to stop a command.",
      parameters: Type.Object({
        jobId: Type.Optional(Type.String()),
        action: Type.Optional(Type.Union([Type.Literal("output"), Type.Literal("stop")], { description: "Default output" })),
      }),
      execute: async (_toolCallId, params) => {
        const { jobId, action } = params as { jobId?: string; action?: "output" | "stop" };
        const text = (value: string) => ({ content: [{ type: "text" as const, text: value }], details: {} });
        if (!jobId) {
          const rows = [...this.jobs.values()].filter((job) => job.sessionId === sessionId);
          return text(rows.length ? rows.map((job) => `${job.id} ${this.status(job)}: ${this.label(job)}`).join("\n") : "No background commands.");
        }
        const job = action === "stop" ? await this.stop(jobId, sessionId) : this.jobs.get(jobId);
        if (!job || job.sessionId !== sessionId) throw new Error(`Unknown background command ${jobId}`);
        if (job.result && !job.stopped) this.acknowledge(job);
        const hint = !job.result
          ? " (still running — do not sleep or poll; end your turn if you have no other work and its result will wake this conversation automatically)"
          : "";
        return text(`${this.status(job)}${hint}\n\n${job.result?.text ?? (job.output || "(no output yet)")}`);
      },
    } as ToolDefinition;
  }

  /** 确认文本中携带的后台命令通知已真正进入模型上下文，避免重复投递。 */
  confirmDeliveredFromText(sessionId: string, text: string): void {
    if (!text.includes(BACKGROUND_SHELL_MARKER)) return;
    for (const match of text.matchAll(/Background command jobId=([a-zA-Z0-9_-]+)/g)) {
      const job = this.jobs.get(match[1]!);
      if (job && job.sessionId === sessionId && job.result && !job.stopped) this.acknowledge(job);
    }
  }

  /** 汇总该会话所有尚未送达模型的已完成后台命令，供下一回合直接注入上下文。 */
  pendingPrompt(sessionId: string): { jobIds: string[]; prompt?: string } {
    const pending = [...this.jobs.values()].filter((job) => job.sessionId === sessionId && job.result && !job.stopped && job.delivery === "pending");
    if (!pending.length) return { jobIds: [] };
    return {
      jobIds: pending.map((job) => job.id),
      prompt: pending.map((job) => this.notice(job).prompt).join("\n\n"),
    };
  }

  markDelivered(jobIds: readonly string[]): void {
    for (const id of jobIds) {
      const job = this.jobs.get(id);
      if (job && job.result && !job.stopped) this.acknowledge(job);
    }
  }

  markPending(jobIds: readonly string[]): void {
    for (const id of jobIds) {
      const job = this.jobs.get(id);
      if (job && job.result && !job.stopped && job.delivery !== "pending") job.delivery = "pending";
    }
  }

  /**
   * 回合结束时处理未确认消费的实时队列通知：
   * - 曾通过 queueLive 写入但未收到模型消费确认的通知全部回退为 pending；
   * - 用户手动取消时不强行再次自动唤醒，保留给下一条用户消息自动注入；
   * - 正常结束或失败后立即重投，覆盖回合收尾竞态窗口。
   */
  onRunEnded(sessionId: string, outcome: "completed" | "failed" | "cancelled"): void {
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || !job.result || job.stopped) continue;
      if (job.delivery === "queued_live") job.delivery = job.readSilently && outcome === "completed" ? "delivered" : "pending";
      if (outcome === "cancelled") {
        clearTimeout(job.retry);
        job.retry = undefined;
      }
    }
    if (outcome !== "cancelled") this.flushPending(sessionId);
  }

  /** Stops a deleted conversation's commands; nothing is delivered for them. */
  disposeSession(sessionId: string): void {
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId) continue;
      job.stopped = true;
      job.controller.abort();
      clearTimeout(job.retry);
      clearTimeout(job.quietTimer);
      clearTimeout(job.publishTimer);
      this.jobs.delete(job.id);
      this.scripts.delete(job);
    }
    this.runOptions.delete(sessionId);
    this.settings?.deletePrefix(`run.options:${sessionId}`);
  }

  /** Runs a call in its turn; once it has held the turn too long, it goes on in the background. */
  private async attend(tool: ToolDefinition, sessionId: string, script: boolean, options: BackgroundCallOptions, args: Parameters<Execute>): Promise<Awaited<ReturnType<Execute>>> {
    const signal = args[2];
    const { job, result } = this.launch(tool, sessionId, script, args);
    const abort = () => job.controller.abort(signal?.reason);
    if (signal?.aborted) abort();
    else signal?.addEventListener("abort", abort, { once: true });
    try {
      while (!await settledWithin(result, this.detachAfterMs)) {
        if (options.auto === false || signal?.aborted || options.blocked?.()) continue;
        this.adopt(job, result, options.blocked);
        const text = `Still running after ${Math.round((Date.now() - job.startedAt) / 1000)}s, so it moved to the background as jobId=${job.id}. It was not stopped: do NOT run it again, sleep, wait, or poll for it. ${DELIVERY_NOTE}`;
        return { content: [{ type: "text", text }], details: { jobId: job.id, detached: true }, ...(script ? {} : { structuredContent: shellPlaceholder(text) }) } as never;
      }
      return await result;
    } finally { signal?.removeEventListener("abort", abort); }
  }

  /** Starts the work under its own signal, so it can outlive the tool call and the turn. */
  private launch(tool: ToolDefinition, sessionId: string, script: boolean, [toolCallId, input, , onUpdate, ctx]: Parameters<Execute>): { job: Job; result: ReturnType<Execute> } {
    const { command, code } = input as CallInput;
    const job: Job = {
      id: randomUUID().slice(0, 8), sessionId, toolCallId, toolName: tool.name, script, command: (script ? code : command) ?? "", startedAt: Date.now(),
      options: this.runOptions.get(sessionId) ?? {}, controller: new AbortController(), output: "", publishedAt: 0, lastOutputAt: Date.now(),
    };
    if (script) this.scripts.add(job);
    const result = Promise.resolve().then(() => tool.execute(toolCallId, input, job.controller.signal, (update) => {
      const output = textOf(update as CallResult) || (script ? scriptProgress(update as CallResult) : "") || job.output;
      if (output !== job.output) job.lastOutputAt = Date.now();
      job.output = output;
      if (job.detached) this.schedulePublish(job);
      else onUpdate?.(update);
    }, ctx)).finally(() => { this.scripts.delete(job); });
    return { job, result };
  }

  /** Tracks launched work as a background command and delivers its result. */
  private adopt(job: Job, work: ReturnType<Execute>, blocked?: () => boolean): void {
    job.detached = true;
    this.jobs.set(job.id, job);
    this.watchQuiet(job, this.quietMs, blocked);
    this.host.lifecycle?.(this.info(job), job.toolName);
    this.publish(job);
    job.finished = work
      .then((value) => {
        const result = value as CallResult;
        return { text: textOf(result) || "(no output)", exitCode: result.structuredContent?.exit_code ?? (job.script ? Number(result.isError === true) : undefined) };
      })
      .catch((error: unknown) => ({ text: error instanceof Error ? error.message : String(error), exitCode: undefined }))
      .then((result) => {
        job.result = { ...result, seconds: Math.round((Date.now() - job.startedAt) / 100) / 10 };
        clearTimeout(job.publishTimer);
        clearTimeout(job.quietTimer);
        if (this.jobs.has(job.id)) {
          this.host.lifecycle?.(this.info(job), job.toolName);
          this.publish(job);
        }
        if (!job.stopped && this.jobs.has(job.id)) {
          job.delivery = "pending";
          this.deliver(job);
        }
      });
  }

  /** Has the model look once at a command that went silent. Only once: a server may stay silent for good. */
  private watchQuiet(job: Job, delay: number, blocked?: () => boolean): void {
    job.quietTimer = setTimeout(async () => {
      const wait = job.lastOutputAt + this.quietMs - Date.now();
      if (wait > 0 || blocked?.()) return this.watchQuiet(job, Math.max(wait, DELIVERY_RETRY_MS), blocked);
      const seconds = Math.round((Date.now() - job.lastOutputAt) / 1000);
      const prompt = [
        BACKGROUND_SHELL_MARKER,
        `Background command still running (${this.status(job)}) with no new output for ${seconds}s: jobId=${job.id}`,
        "Command:", this.label(job),
        "Output so far:", job.output.slice(-2000) || "(none)",
        "This is an automatic check, sent once. Find out now whether the command is stuck, for example waiting for input or for a process it started that never exits. If so, stop it with shell_job and continue the work another way. If it is meant to keep running or is really making progress, leave it and briefly say so.",
      ].join("\n");
      const notice = { jobId: job.id, title: runtimeText("background-shell.title"), content: `${runtimeText("background-shell.quiet", { seconds })}\n\n${this.commandBlock(job)}`, prompt };
      const sent = !this.hasWakingJob(job.sessionId) && (this.host.queueLive(job.sessionId, prompt)
        || await Promise.resolve(this.host.wake(job.sessionId, notice, job.options)).catch(() => false));
      if (sent) job.quiet = "checked";
      else if (!job.result && !job.stopped && this.jobs.has(job.id)) this.watchQuiet(job, DELIVERY_RETRY_MS, blocked);
    }, delay);
  }

  private info(job: Job): BackgroundShellJobInfo {
    const output = job.result?.text ?? job.output;
    return {
      id: job.id, sessionId: job.sessionId, command: job.command, startedAt: job.startedAt,
      status: !job.result ? "running" : job.stopped ? "stopped" : job.result.exitCode === undefined ? "ended" : "exited",
      exitCode: job.result?.exitCode,
      endedAt: job.result ? job.startedAt + job.result.seconds * 1000 : undefined,
      output: output.length > PUBLISHED_OUTPUT_CHARS ? output.slice(-PUBLISHED_OUTPUT_CHARS) : output,
    };
  }

  private publish(job: Job): void {
    job.publishedAt = Date.now();
    this.host.publish(this.info(job));
  }

  private schedulePublish(job: Job): void {
    if (job.publishTimer) return;
    job.publishTimer = setTimeout(() => {
      job.publishTimer = undefined;
      if (!job.result && this.jobs.has(job.id)) this.publish(job);
    }, Math.max(0, PUBLISH_INTERVAL_MS - (Date.now() - job.publishedAt)));
  }

  private status(job: Job): string {
    if (!job.result) return `running for ${Math.round((Date.now() - job.startedAt) / 1000)}s`;
    if (job.stopped) return "stopped";
    return job.result.exitCode === undefined ? "ended without an exit code" : `exited with code ${job.result.exitCode}`;
  }

  /** The model already has a script's source in its own call; the start identifies it. */
  private label(job: Job): string {
    return job.script ? shorten(job.command) : job.command;
  }

  private commandBlock(job: Job): string {
    return `\`\`\`${job.script ? "javascript" : "powershell"}\n${shorten(job.command)}\n\`\`\``;
  }

  private notice(job: Job): BackgroundNotice {
    const result = job.result!;
    // Only shorten the automatic notification. shell_job and the UI keep the original.
    const folded = result.exitCode === 0 && !job.script ? foldPassedTests(job.command, result.text, `shell_job jobId=${job.id}`) : undefined;
    const status = result.exitCode === undefined
      ? runtimeText("background-shell.ended", { seconds: result.seconds })
      : runtimeText("background-shell.exited", { code: result.exitCode, seconds: result.seconds });
    const stillRunning = [...this.jobs.values()].filter((other) => other.sessionId === job.sessionId && other.id !== job.id && !other.result && !other.stopped);
    const runningLines = stillRunning.length ? [
      "Other background commands still running in this conversation:",
      ...stillRunning.map((other) => `- ${other.id} (${this.status(other)}): ${this.label(other)}`),
      "If the next step depends on them, briefly state this update and end your turn without sleeping or polling; each will wake this conversation automatically when it finishes.",
    ] : [];
    return {
      jobId: job.id,
      title: runtimeText("background-shell.title"),
      content: `${status}\n\n${this.commandBlock(job)}`,
      prompt: [
        BACKGROUND_SHELL_MARKER,
        `Background command jobId=${job.id} ${this.status(job)} after ${result.seconds}s.`,
        "Command:", this.label(job),
        "Result:", folded ?? result.text,
        ...runningLines,
        "This is the result of a command of yours that ran in the background. Briefly state the outcome, then continue the work it was part of.",
      ].join("\n"),
    };
  }

  private acknowledge(job: Job): void {
    clearTimeout(job.retry);
    job.retry = undefined;
    job.delivery = "delivered";
  }

  private hasWakingJob(sessionId: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.sessionId === sessionId && job.delivery === "waking") return true;
    }
    return false;
  }

  private scheduleDeliver(job: Job): void {
    if (job.retry || !this.jobs.has(job.id) || job.stopped || job.delivery !== "pending") return;
    job.retry = setTimeout(() => {
      job.retry = undefined;
      this.deliver(job);
    }, DELIVERY_RETRY_MS);
  }

  private flushPending(sessionId: string): void {
    for (const job of this.jobs.values()) {
      if (job.sessionId !== sessionId || !job.result || job.stopped || job.delivery !== "pending") continue;
      this.deliver(job);
      if (this.hasWakingJob(sessionId)) return;
    }
  }

  private deliver(job: Job): void {
    clearTimeout(job.retry);
    job.retry = undefined;
    if (!this.jobs.has(job.id) || job.stopped || !job.result || job.delivery === "delivered" || job.delivery === "waking") return;
    if (this.hasWakingJob(job.sessionId)) {
      this.scheduleDeliver(job);
      return;
    }
    const notice = this.notice(job);
    // A running turn takes the result in place; stay queued_live until the model loop actually consumes it.
    if (this.host.queueLive(job.sessionId, notice.prompt)) {
      job.delivery = "queued_live";
      job.readSilently = this.host.confirmsLive?.(job.sessionId) === false;
      return;
    }
    job.delivery = "waking";
    const finishWake = (accepted: boolean) => {
      if (!this.jobs.has(job.id) || job.stopped || job.delivery !== "waking") return;
      if (accepted) {
        this.acknowledge(job);
        this.flushPending(job.sessionId);
        return;
      }
      job.delivery = "pending";
      this.scheduleDeliver(job);
    };
    try {
      const outcome = this.host.wake(job.sessionId, notice, job.options);
      if (outcome && typeof (outcome as Promise<boolean>).then === "function") {
        void (outcome as Promise<boolean>).then(finishWake, () => finishWake(false));
      } else {
        finishWake(Boolean(outcome));
      }
    } catch {
      finishWake(false);
    }
  }
}
