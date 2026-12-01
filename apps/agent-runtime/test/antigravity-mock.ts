import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AcpSessionRecord, AcpSessionStore } from "../src/antigravity/acp-runtime.js";

export type AcpCall = { method: string; params: { sessionId?: string; prompt?: Array<{ text?: string }>; _meta?: unknown; mcpServers?: unknown[] } };

/**
 * Minimal agy stand-in for tests: session/new and session/resume, every call logged to a file,
 * and each prompt echoed back as the agent's reply with agy's usage_update (used/size).
 */
export async function mockAgy(): Promise<{ launcher: string; calls: () => Promise<AcpCall[]>; cleanup: () => Promise<void> }> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qone-agy-mock-"));
  const logPath = path.join(dir, "calls.jsonl");
  const script = path.join(dir, "mock.mjs");
  await writeFile(script, `
import readline from "node:readline";
import { appendFileSync } from "node:fs";
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (!msg.method) return;
  appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ method: msg.method, params: msg.params }) + "\\n");
  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { sessionCapabilities: { resume: {} } } } });
  if (msg.method === "session/new") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "acp-" + process.pid } });
  if (msg.method === "session/resume") return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });
  if (msg.method === "session/prompt") {
    const text = msg.params.prompt.map((block) => block.text || "").join("");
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
