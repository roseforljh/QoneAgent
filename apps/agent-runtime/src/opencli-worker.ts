import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export type WorkerResult = { code: number; stdout: string; stderr: string };
type Launch = { command: string; args: string[]; env: Record<string, string | undefined> };

const IDLE_MS = 60_000;

/** One OpenCLI process that runs page commands one after another (`qone-entry.mjs serve`): JSON lines in, JSON lines out. */
class OpenCliWorker {
  private readonly child: ChildProcess;
  private pending?: { resolve: (value: WorkerResult) => void; reject: (error: Error) => void };
  private startupError = "";
  alive = true;

  constructor(launch: Launch) {
    this.child = spawn(launch.command, launch.args, { env: launch.env as NodeJS.ProcessEnv, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    this.child.stderr!.on("data", (chunk) => { this.startupError = `${this.startupError}${chunk}`.slice(-2_000); });
    this.child.stdin!.on("error", () => undefined);
    this.child.once("error", (error) => this.fail(error));
    this.child.once("close", () => this.fail(new Error(`The browser command process ended unexpectedly. ${this.startupError}`.trim())));
    createInterface({ input: this.child.stdout! }).on("line", (line) => {
      const current = this.pending;
      this.pending = undefined;
      try { current?.resolve(JSON.parse(line)); } catch (error) { current?.reject(error as Error); }
    });
  }

  private fail(error: Error): void {
    this.alive = false;
    this.pending?.reject(error);
    this.pending = undefined;
  }

  run(args: string[], env: Record<string, string | undefined>): Promise<WorkerResult> {
    return new Promise((resolve, reject) => {
      this.pending = { resolve, reject };
      this.child.stdin!.write(`${JSON.stringify({ args, env })}\n`);
    });
  }

  stop(): void {
    this.alive = false;
    this.child.kill();
  }
}

/**
 * Starting OpenCLI costs about 0.2 s, more than most page commands take. Finished processes wait here for the next command.
 * Each runs one command at a time, so conversations working in parallel use separate ones.
 */
export class OpenCliWorkerPool {
  private readonly idle: { worker: OpenCliWorker; timer: ReturnType<typeof setTimeout> }[] = [];

  constructor(private readonly launch: () => Launch) {}

  async run(args: string[], env: Record<string, string | undefined>, timeout: number, signal: AbortSignal | undefined, timedOut: () => Error): Promise<WorkerResult> {
    signal?.throwIfAborted();
    const worker = this.take();
    let stop: () => void = () => undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const interrupted = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(timedOut()), timeout);
      stop = () => reject(signal!.reason);
      signal?.addEventListener("abort", stop, { once: true });
    });
    try {
      const result = await Promise.race([worker.run(args, env), interrupted]);
      this.keep(worker);
      return result;
    } catch (error) {
      // It may still be acting on the page; the next command gets a fresh process.
      worker.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener("abort", stop);
    }
  }

  private take(): OpenCliWorker {
    for (let entry = this.idle.pop(); entry; entry = this.idle.pop()) {
      clearTimeout(entry.timer);
      if (entry.worker.alive) return entry.worker;
    }
    return new OpenCliWorker(this.launch());
  }

  private keep(worker: OpenCliWorker): void {
    if (!worker.alive) return;
    const timer = setTimeout(() => {
      const index = this.idle.findIndex((entry) => entry.worker === worker);
      if (index >= 0) this.idle.splice(index, 1);
      worker.stop();
    }, IDLE_MS);
    timer.unref?.();
    this.idle.push({ worker, timer });
  }

  stop(): void {
    for (const { worker, timer } of this.idle.splice(0)) { clearTimeout(timer); worker.stop(); }
  }
}
