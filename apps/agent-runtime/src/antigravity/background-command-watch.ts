import { QUIET_COMMAND_MS } from "../background-shell.js";

const MAX_CHECK_MS = 30 * 60_000;

interface OpenTool { name: string; args: unknown; startedAt: number }

/**
 * agy moves a long `run_command` to the background and wakes the model only when it ends, holding the
 * prompt open meanwhile. A command that never ends (one waiting on a daemon it started, say) would hold
 * the turn forever, so once the model has been idle this long it is asked to look at the command.
 */
export class BackgroundCommandWatch {
  private timer?: ReturnType<typeof setTimeout>;
  private delay: number;

  /** `openTools`: the turn's unfinished calls, or none while the user has to answer something. */
  constructor(private readonly openTools: () => OpenTool[], private readonly remind: (prompt: string) => void, private readonly firstMs = QUIET_COMMAND_MS) {
    this.delay = firstMs;
  }

  /** The model did something; output of a running command does not count. */
  touch(): void {
    if (!this.openTools().length) this.delay = this.firstMs;
    this.schedule();
  }

  stop(): void { clearTimeout(this.timer); }

  private schedule(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.check(), this.delay);
  }

  private check(): void {
    const open = this.openTools();
    // Any other open call means the model is waiting inside its own step, not idle.
    if (open.length && open.every((tool) => tool.name === "run_command")) {
      this.delay = Math.min(this.delay * 2, MAX_CHECK_MS);
      this.remind([
        "[Automatic check, not a user message] You are idle while these background commands are still running:",
        ...open.map((tool) => `- running for ${Math.round((Date.now() - tool.startedAt) / 1000)}s: ${String((tool.args as { command?: unknown } | undefined)?.command ?? "").slice(0, 300)}`),
        "You are only woken when a command ends, and this turn cannot finish while one runs. Check each command's log and processes now.",
        "If it is stuck, or you no longer need it, stop it with manage_task, then finish the work another way. If it is really making progress, end your step and keep waiting; you will be asked again later.",
      ].join("\n"));
    }
    this.schedule();
  }
}
