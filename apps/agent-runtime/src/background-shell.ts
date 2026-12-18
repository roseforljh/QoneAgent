import { randomUUID } from "node:crypto";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { Type, type TObject } from "typebox";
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

export interface BackgroundRunOptions { model?: string; permissionMode?: RunPermissionMode; thinking?: RunThinkingLevel; serverIds?: string[] }

/** `content` is the archived notice; `prompt` is what the model reads. */
export interface BackgroundNotice { jobId: string; title: string; content: string; prompt: string }

export interface BackgroundShellHost {
  /** Queue the prompt into the session's running turn; true when accepted. */
  queueLive(sessionId: string, prompt: string): boolean;
  /** Start a turn for an idle session; false while the session is busy. */
  wake(sessionId: string, notice: BackgroundNotice, options: BackgroundRunOptions): boolean | Promise<boolean>;
  /** Start and terminal state, before the UI and model see them. Not output ticks. */
  lifecycle?(job: BackgroundShellJobInfo, toolName: string): void;
  /** The command's state changed. */
  publish(job: BackgroundShellJobInfo): void;
}

type ShellInput = { command: string; timeout?: number };
type ShellResult = { content?: { type: string; text?: string }[]; structuredContent?: { exit_code?: number } };

interface Job {
  id: string;
  sessionId: string;
  command: string;
  startedAt: number;
  options: BackgroundRunOptions;
  controller: AbortController;
  /** Latest streamed output, already tail-truncated by the shell tool. */
  output: string;
  result?: { text: string; exitCode?: number; seconds: number };
  stopped?: boolean;
  /** 后台结果通知的投递状态，仅在确认进入模型上下文或由模型主动读取后才视为已送达。 */
  delivery?: "pending" | "queued_live" | "waking" | "delivered";
  finished?: Promise<void>;
  retry?: ReturnType<typeof setTimeout>;
  publishTimer?: ReturnType<typeof setTimeout>;
  publishedAt: number;
}

const textOf = (result: ShellResult | undefined) =>
  (result?.content ?? []).map((part) => part.type === "text" ? part.text ?? "" : "").join("");

/**
 * Shell commands the model chose not to wait for. The command keeps running
 * after the tool call returns; its result goes back to the same conversation,
 * into the running turn or, when the conversation is idle, as a new turn.
 */
export class BackgroundShellJobs {
  private readonly jobs = new Map<string, Job>();
  private readonly runOptions = new Map<string, BackgroundRunOptions>();

  constructor(private readonly host: BackgroundShellHost) {}

  /** The options a woken turn reuses: those of the turn that started the command. */
  noteRun(sessionId: string, options: BackgroundRunOptions): void {
    this.runOptions.set(sessionId, options);
  }

  /** The options of the session's last turn in this runtime, for other runtime-started turns. */
  lastRunOptions(sessionId: string): BackgroundRunOptions | undefined {
    return this.runOptions.get(sessionId);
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

  /** Adds `background` to a shell tool. The wrapped tool keeps its permission checks. */
  wrap(tool: ToolDefinition, sessionId: string): ToolDefinition {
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
        const { background, ...input } = params as ShellInput & { background?: boolean };
        if (!background) return tool.execute(toolCallId, input as never, signal, onUpdate, ctx);
        const job = this.start(tool, sessionId, toolCallId, input, ctx);
        const text = `Started in background as jobId=${job.id}. Do NOT sleep, wait, or poll for it (sleeping blocks automatic delivery). Continue independent work, or end your turn now — when this command finishes, its result will be delivered automatically and wake this conversation. Use shell_job only to inspect progress or stop it.`;
        return { content: [{ type: "text", text }], details: { jobId: job.id }, structuredContent: { output: text, truncated: false, exit_code: 0, wall_time_seconds: 0 } } as never;
      },
    } as ToolDefinition;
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
          return text(rows.length ? rows.map((job) => `${job.id} ${this.status(job)}: ${job.command}`).join("\n") : "No background commands.");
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
      if (job.delivery === "queued_live") job.delivery = "pending";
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
      clearTimeout(job.publishTimer);
      this.jobs.delete(job.id);
    }
    this.runOptions.delete(sessionId);
  }

  private start(tool: ToolDefinition, sessionId: string, toolCallId: string, input: ShellInput, ctx: unknown): Job {
    const job: Job = {
      id: randomUUID().slice(0, 8), sessionId, command: input.command, startedAt: Date.now(),
      options: this.runOptions.get(sessionId) ?? {}, controller: new AbortController(), output: "", publishedAt: 0,
    };
    this.jobs.set(job.id, job);
    this.host.lifecycle?.(this.info(job), tool.name);
    this.publish(job);
    // Not the turn's signal: the command outlives the tool call and the turn.
    job.finished = Promise.resolve().then(() => tool.execute(toolCallId, input as never, job.controller.signal,
      (update) => { job.output = textOf(update as ShellResult) || job.output; this.schedulePublish(job); }, ctx as never))
      .then((result) => ({ text: textOf(result as ShellResult) || "(no output)", exitCode: (result as ShellResult).structuredContent?.exit_code }))
      .catch((error: unknown) => ({ text: error instanceof Error ? error.message : String(error), exitCode: undefined }))
      .then((result) => {
        job.result = { ...result, seconds: Math.round((Date.now() - job.startedAt) / 100) / 10 };
        clearTimeout(job.publishTimer);
        if (this.jobs.has(job.id)) {
          this.host.lifecycle?.(this.info(job), tool.name);
          this.publish(job);
        }
        if (!job.stopped && this.jobs.has(job.id)) {
          job.delivery = "pending";
          this.deliver(job);
        }
      });
    return job;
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

  private commandBlock(job: Job): string {
    const command = job.command.length > CARD_COMMAND_LENGTH ? `${job.command.slice(0, CARD_COMMAND_LENGTH)}…` : job.command;
    return `\`\`\`powershell\n${command}\n\`\`\``;
  }

  private notice(job: Job): BackgroundNotice {
    const result = job.result!;
    // Only shorten the automatic notification. shell_job and the UI keep the original.
    const folded = result.exitCode === 0 ? foldPassedTests(job.command, result.text, `shell_job jobId=${job.id}`) : undefined;
    const status = result.exitCode === undefined
      ? runtimeText("background-shell.ended", { seconds: result.seconds })
      : runtimeText("background-shell.exited", { code: result.exitCode, seconds: result.seconds });
    const stillRunning = [...this.jobs.values()].filter((other) => other.sessionId === job.sessionId && other.id !== job.id && !other.result && !other.stopped);
    const runningLines = stillRunning.length ? [
      "Other background commands still running in this conversation:",
      ...stillRunning.map((other) => `- ${other.id} (${this.status(other)}): ${other.command}`),
      "If the next step depends on them, briefly state this update and end your turn without sleeping or polling; each will wake this conversation automatically when it finishes.",
    ] : [];
    return {
      jobId: job.id,
      title: runtimeText("background-shell.title"),
      content: `${status}\n\n${this.commandBlock(job)}`,
      prompt: [
        BACKGROUND_SHELL_MARKER,
        `Background command jobId=${job.id} ${this.status(job)} after ${result.seconds}s.`,
        "Command:", job.command,
        "Result:", folded ?? result.text,
        ...runningLines,
        "This is the result of a command you started with background=true. Briefly state the outcome, then continue the work it was part of.",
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
