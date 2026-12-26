import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AcpSessionRecord, AcpSessionStore } from "../src/antigravity/acp-runtime.js";

export type AcpCall = { method: string; params: { sessionId?: string; prompt?: Array<{ text?: string }>; _meta?: unknown; mcpServers?: unknown[] } };

/**
 * Minimal agy stand-in for tests: session/new and session/resume, every call logged to a file,
 * and each prompt echoed back as the agent's reply with agy's usage_update (used/size).
 * A prompt containing "[long]" keeps working. As agy 1.5+ does, the next prompt then ends it with
 * end_turn at once and carries the work on; with "[asking]" the next prompt is refused instead.
 * "[hung]" is "[long]" with a background run_command that never ends.
 */
export async function mockAgy(eligibilityError?: string): Promise<{ launcher: string; calls: () => Promise<AcpCall[]>; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qone-agy-mock-"));
  const logPath = path.join(dir, "calls.jsonl");
  const script = path.join(dir, "mock.mjs");
  await writeFile(script, `
import readline from "node:readline";
import { appendFileSync } from "node:fs";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
const eligibilityError = ${JSON.stringify(eligibilityError)};
if (process.argv[2] === "-p") {
  if (eligibilityError) send({ status: "ERROR", error: eligibilityError });
  process.exit(eligibilityError ? 1 : 0);
}
const login = process.argv[2] === "login";
let choosingPlan = false;
let open;
if (process.argv[2] === "--version") { console.log("1.6.0"); process.exit(0); }
if (login) {
  if (process.argv[3] !== "--no-browser" || process.argv.length !== 4) process.exit(2);
  console.log("http://127.0.0.1/onboarding\\nhttps://accounts.google.com.example.org/not-google");
  process.stdout.write("  https://accounts.google.com/o/oauth2/auth?state=");
  setImmediate(() => console.log("mock&scope=test\\n"));
}
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (login) {
    if (choosingPlan) process.exit(line === "2" ? 0 : 1);
    if (line === "consumer-example" || line === "consumer-no-url") {
      if (process.env.AGY_UNIFIED_LOGIN !== "false") process.exit(2);
      if (line === "consumer-example") process.exit(0);
      console.error("Error: Your current account is not eligible for Antigravity. Verify your account to continue.");
      process.exit(1);
    }
    if (line === "verify-example") {
      console.error("Error: Your current account is not eligible for Antigravity. Verify your account to continue.");
      process.stderr.write("Verify account: https://accounts.google.com/signin/");
      process.stderr.write("continue?example=a%2Bb&step=2", () => process.exit(1));
      return;
    }
    if (line !== "https://antigravity.google/callback?code=mock&state=mock") {
      console.error("Rejected code: " + line);
      process.exit(1);
    }
    choosingPlan = true;
    console.log("Select a plan for test@example.com:\\n  1. Personal\\n  2. Team");
    process.stdout.write("Enter plan num");
    setImmediate(() => process.stdout.write("ber (1-2, or q to cancel): "));
    return;
  }
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) return;
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new" && eligibilityError) return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: eligibilityError } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-" + process.pid } });
  if (msg.method === "session/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt.map((block) => block.text || "").join("");
    const say = (value) => send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: value } } } });
    const end = (id) => send({ jsonrpc: "2.0", id, result: { stopReason: "end_turn", usage: { inputTokens: 100, outputTokens: 10 } } });
    if (open?.asking) {
      const id = open.id;
      open = undefined;
      send({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "Can't add this prompt to session: waiting for a permission or question answer" } });
      setTimeout(() => { say("first done;"); end(id); }, 50);
      return;
    }
    if (open) {
      end(open.id);
      open = undefined;
      setTimeout(() => { say("steered:" + text + ";"); end(msg.id); }, 50);
      return;
    }
    if (text.includes("[hung]")) send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "tool_call", toolCallId: "hung", name: "run_command", kind: "execute", status: "in_progress", rawInput: { CommandLine: "pg_ctl start" } } } });
    if (text.includes("[long]") || text.includes("[asking]") || text.includes("[hung]")) {
      open = { id: msg.id, asking: text.includes("[asking]") };
      return say("working;");
    }
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text } } } });
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "usage_update", used: 20000 + text.length, size: 1048576 } } });
    return send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
  if (msg.id !== undefined) send({ jsonrpc: "2.0", id: msg.id, result: {} });
});
`, "utf8");
  const launcher = process.platform === "win32" ? path.join(dir, "agy.cmd") : path.join(dir, "agy.sh");
  if (process.platform === "win32") await writeFile(launcher, `@echo off\r\n"${process.execPath}" "${script}" %*\r\n`, "utf8");
  else await writeFile(launcher, `#!/usr/bin/env sh\nexec "${process.execPath}" "${script}" "$@"\n`, { mode: 0o755 });
  const calls = async () => (await readFile(logPath, "utf8").catch(() => "")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as AcpCall);
  return { launcher, calls, cleanup: () => rm(dir, { recursive: true, force: true }).catch(() => undefined) };
}

export function memoryStore(): AcpSessionStore & { records: Map<string, AcpSessionRecord> } {
  const records = new Map<string, AcpSessionRecord>();
  return { records, get: (id) => records.get(id), set: (id, record) => { if (record) records.set(id, record); else records.delete(id); } };
}

export const promptText = (call: AcpCall | undefined) => (call?.params.prompt ?? []).map((block) => block.text ?? "").join("");
