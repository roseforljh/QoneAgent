import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { stripVTControlCharacters } from "node:util";
import { runtimeError } from "../runtime-localization.js";
import { spawnAntigravityCli } from "./acp-client.js";
import { resolveAntigravityChildEnv } from "./proxy-env.js";
import { googleVerificationUrl } from "@qone/protocol";

/** CLI output can echo the user's code or callback. Only expose known failure categories. */
export function antigravityLoginError(output: string, exit: number | null) {
  if (/VALIDATION_REQUIRED|verify (?:your )?account[: ]|account verification required/i.test(output)) return runtimeError("antigravity.loginVerify");
  if (/no plan found for this account/i.test(output)) return runtimeError("antigravity.loginNoPlan");
  if (/not eligible|account ineligible|eligibility check failed/i.test(output)) return runtimeError("antigravity.loginEligibility");
  if (/billing plan selection is required|enter plan number|select a plan(?: for .*)?:/i.test(output)) return runtimeError("antigravity.loginPlan");
  if (/no authorization code was entered|login cancelled: no input/i.test(output)) return runtimeError("antigravity.loginInput");
  if (/state mismatch|invalid state|did not contain an authorization code|no authorization code/i.test(output)) return runtimeError("antigravity.loginCallback");
  if (/\binvalid_grant\b/i.test(output)) return runtimeError("antigravity.loginGrant");
  if (/failed to save credentials|failed to persist selected plan|failed to (?:store|save|write|persist).*token|keyring.*failed/i.test(output)) return runtimeError("antigravity.loginStorage");
  if (/\baccess_denied\b|\badmin_policy_enforced\b|\bpermission_denied\b|\b403 forbidden\b/i.test(output)) return runtimeError("antigravity.loginDenied");
  if (/proxyconnect|connectex|dial tcp|no such host|timeout|timed out|deadline exceeded|x509:|tls:|connection reset|unexpected EOF/i.test(output)) return runtimeError("antigravity.loginNetwork");
  if (/failed to check available plans|failed to acquire token for selected plan|unified sign-in returned no session|session changed while switching billing plan/i.test(output)) return runtimeError("antigravity.loginPlanCheck");
  if (/failed to fetch user info|userinfo returned status/i.test(output)) return runtimeError("antigravity.loginProfile");
  if (/token exchange failed|no refresh token/i.test(output)) return runtimeError("antigravity.loginExchange");
  return runtimeError("antigravity.loginFailed", { exit: exit ?? "–" });
}

/** The URL and the code belong to the same agy process (it holds the PKCE verifier). */
export class AntigravityLogin {
  private child?: ChildProcessWithoutNullStreams;
  private waiting = false;
  private submitted = false;
  private planCount = 0;
  private readonly abort = new AbortController();
  private resume?: () => void;
  get signal() { return this.abort.signal; }
  get cancelled() { return this.signal.aborted; }

  constructor(readonly requestId: string) {}

  submit(code: string): void {
    if (!this.waiting || this.submitted || this.cancelled || !this.child) return;
    this.submitted = true;
    // Unified login may ask for a plan on the same stdin after exchanging the code.
    this.child.stdin.write(`${code}\n`);
  }

  selectPlan(index: number): void {
    if (!this.child || this.cancelled || !Number.isInteger(index) || index < 1 || index > this.planCount) return;
    this.planCount = 0;
    this.child.stdin.end(`${index}\n`);
  }

  async waitForVerification(notify: () => void): Promise<void> {
    if (this.cancelled) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await new Promise<void>((resolve, reject) => {
        this.resume = resolve;
        timer = setTimeout(() => reject(runtimeError("antigravity.loginTimeout")), 300_000);
        notify();
      });
    } finally {
      clearTimeout(timer);
      this.resume = undefined;
    }
  }

  confirmVerification(): void { this.resume?.(); }

  cancel(): void {
    this.abort.abort();
    this.resume?.();
    this.stop();
  }

  private stop(): void {
    // Also close stdin for launchers that wrap agy in a Windows batch file.
    this.child?.stdin.destroy();
    this.child?.kill();
  }

  async run(binaryPath: string, onUrl: (url: string) => void, onPlans: (plans: string[]) => void, consumerLogin: boolean): Promise<{ verificationUrl?: string } | undefined> {
    const { env } = await resolveAntigravityChildEnv();
    if (this.cancelled) return;
    // Consumer OAuth stores the authorized account before checking eligibility. Unified login discards it on a 403.
    if (consumerLogin) env.AGY_UNIFIED_LOGIN ??= "false";
    const child = this.child = spawnAntigravityCli(binaryPath, ["login", "--no-browser"], env);
    let failure: Error | undefined;
    let diagnostics = "";
    let verificationUrl: string | undefined;
    const fail = (error: Error) => {
      failure ??= error;
      this.stop();
    };
    const timer = setTimeout(() => fail(runtimeError("antigravity.loginTimeout")), 180_000);
    try {
      const exit = await new Promise<number | null>((resolve) => {
        child.once("close", resolve);
        child.once("error", (error) => { failure = error; });
        child.stdin.once("error", () => fail(runtimeError("antigravity.loginInput")));
        let plans: string[] | undefined;
        const readLine = (line: string) => {
          if (this.cancelled || failure) return;
          const text = stripVTControlCharacters(line).trim();
          if (!this.waiting && text.startsWith("https://accounts.google.com/") && URL.canParse(text)) {
            this.waiting = true;
            onUrl(text);
            return;
          }
          const output = `${diagnostics}\n${text}`;
          diagnostics = output.slice(-4096);
          if (!this.submitted) return;
          verificationUrl ??= googleVerificationUrl(output);
          if (/^Select a plan(?: for .+)?:$/i.test(text)) plans = [];
          if (!plans) return;
          const option = /^(\d+)\.\s+(.+)$/.exec(text);
          if (option && Number(option[1]) === plans.length + 1) plans.push(text);
          const prompt = /^Enter plan number \(1-(\d+)[^)]*\):$/i.exec(text);
          if (!prompt) return;
          if (!plans.length || plans.length !== Number(prompt[1])) return fail(runtimeError("antigravity.loginPlan"));
          this.planCount = plans.length;
          onPlans(plans);
          plans = undefined;
        };
        for (const input of [child.stdout, child.stderr]) {
          // Unlike the OAuth URL, agy's interactive plan prompt has no trailing newline.
          let tail = "";
          input.setEncoding("utf8");
          input.on("data", (chunk: string) => {
            const lines = (tail + chunk).split(/\r?\n/);
            tail = lines.pop()!;
            for (const line of lines) readLine(line);
            if (/^\s*Enter plan number .*:\s*$/i.test(stripVTControlCharacters(tail))) {
              readLine(tail);
              tail = "";
            }
          });
          input.once("end", () => { if (tail) readLine(tail); });
        }
      });
      if (this.cancelled) return;
      if (failure) throw failure;
      if (!this.waiting) throw runtimeError("antigravity.loginNoUrl");
      if (verificationUrl) return { verificationUrl };
      if (!this.submitted || exit !== 0) {
        const error = antigravityLoginError(diagnostics, exit);
        if (this.submitted && error.code === "antigravity.loginVerify") return {};
        throw error;
      }
      return undefined;
    } finally {
      clearTimeout(timer);
      this.child = undefined;
    }
  }
}
