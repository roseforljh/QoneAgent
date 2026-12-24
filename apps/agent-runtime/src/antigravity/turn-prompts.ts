import { AcpRpcError } from "./acp-client.js";

type PromptBlocks = Array<Record<string, unknown>>;
type PromptResult = { stopReason?: string; usage?: Record<string, unknown> };

const textBlocks = (text: string): PromptBlocks => [{ type: "text", text }];

/** agy bills each prompt separately; a turn costs the sum of its prompts. */
function addUsage(total: Record<string, unknown> | undefined, next: Record<string, unknown> | undefined) {
  if (!total || !next) return next ?? total;
  const sum = { ...total, ...next };
  for (const key of Object.keys(sum)) {
    if (/tokens$/i.test(key) && typeof total[key] === "number" && typeof next[key] === "number") sum[key] = total[key] + next[key];
  }
  return sum;
}

/**
 * The prompts of one turn. agy steers through a second `session/prompt`: it answers the open prompt
 * with `end_turn` at once and carries the work on under the new one. So a turn is over when its
 * last prompt is answered, not its first.
 */
export class TurnPrompts {
  private readonly sent: Array<Promise<PromptResult | Error | undefined>> = [];
  private readonly held: string[] = [];
  private open = 0;
  private started = false;

  constructor(private readonly request: (blocks: PromptBlocks) => Promise<PromptResult>) {}

  /** Prompts were sent that no `settle` has waited for yet. */
  get pending(): boolean { return this.sent.length > 0; }

  send(blocks: PromptBlocks): void {
    this.started = true;
    this.push(blocks);
  }

  /** Add a message to the running work. Held until that work ends while agy cannot take it. */
  steer(message: string, waitingForAnswer: boolean): void {
    if (!this.started || waitingForAnswer) this.held.push(message);
    else this.push(textBlocks(message), message);
  }

  /** The messages agy could not take earlier, as the next prompt. */
  takeHeld(): PromptBlocks | undefined {
    return this.held.length ? textBlocks(this.held.splice(0).join("\n\n")) : undefined;
  }

  /** Waits for every prompt sent, including those steered in meanwhile; the last one ends the work. */
  async settle(): Promise<PromptResult> {
    let last: PromptResult = {};
    for (let next = this.sent.shift(); next; next = this.sent.shift()) {
      const outcome = await next;
      if (outcome instanceof Error) throw outcome;
      if (outcome) last = { ...outcome, usage: addUsage(last.usage, outcome.usage) };
    }
    return last;
  }

  private push(blocks: PromptBlocks, steered?: string): void {
    this.open++;
    this.sent.push(this.request(blocks).then(
      (result) => { this.open--; return result; },
      (error: unknown) => {
        this.open--;
        // Refused while the earlier prompt keeps running, e.g. agy waits for a permission answer.
        if (steered !== undefined && this.open && error instanceof AcpRpcError) { this.held.push(steered); return undefined; }
        return error instanceof Error ? error : new Error(String(error));
      },
    ));
  }
}
