import os from "node:os";
import type { MessageAttachmentInfo } from "@qone/protocol";
import { afterEach, expect, test } from "bun:test";
import { AntigravityAcpRuntime } from "../src/antigravity/acp-runtime.js";
import { BackgroundCommandWatch } from "../src/antigravity/background-command-watch.js";
import { memoryStore, mockAgy, promptText } from "./antigravity-mock.js";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

/** Runs `message`, steers with `steers` once agy is working, and reports what the turn delivered. */
async function steeredTurn(message: string, steers: string[], attachments?: MessageAttachmentInfo[]) {
  const mock = await mockAgy();
  cleanups.push(mock.cleanup);
  const events: string[] = [];
  const usage: Array<{ input: number; output: number }> = [];
  let final = "";
  let working = () => {};
  const started = new Promise<void>((resolve) => { working = resolve; });
  const runtime = new AntigravityAcpRuntime({
    resolveBinary: async () => mock.launcher, getSandbox: () => false, store: memoryStore(), commandCheckMs: 100,
    hooks: {
      push: (type) => { events.push(type); },
      onMessage: () => working(),
      onAssistantFinal: (_sessionId, _runId, content) => { final = content; },
      usageObserved: (_sessionId, report) => { usage.push({ input: report.input ?? 0, output: report.output ?? 0 }); },
    },
  });
  cleanups.push(() => runtime.disposeAll());
  const run = runtime.run("s", message, { model: "antigravity/m", cwd: os.tmpdir(), runId: "r", eventSessionId: "s", permissionMode: "full" });
  await started;
  for (const steer of steers) expect(await runtime.steer("s", steer, attachments)).toBe(true);
  await run;
  const prompts = (await mock.calls()).filter((call) => call.method === "session/prompt").map(promptText);
  return { events, usage, final, prompts };
}

test("a message steered into a running turn keeps the turn open until agy has handled it", async () => {
  const { events, usage, final, prompts } = await steeredTurn("[long] task", ["peer message"]);
  expect(prompts).toHaveLength(2);
  expect(final).toBe("working;steered:peer message;");
  expect(events.filter((type) => type === "turn.completed")).toHaveLength(1);
  // agy bills each prompt separately, so the turn costs both.
  expect(usage).toEqual([{ input: 200, output: 20 }]);
});

test("a background command that never ends is put to the idle model instead of holding the turn forever", async () => {
  const { events, final, prompts } = await steeredTurn("[hung] task", []);
  expect(prompts).toHaveLength(2);
  expect(prompts[1]).toContain("pg_ctl start");
  expect(final).toStartWith("working;\n\nsteered:");
  expect(events.filter((type) => type === "turn.completed")).toHaveLength(1);
});

test("the idle check backs off, and stays quiet while another tool runs or nothing is open", async () => {
  let open: Array<{ name: string; args: unknown; startedAt: number }> = [];
  let reminders = 0;
  const watch = new BackgroundCommandWatch(() => open, () => { reminders++; }, 40);
  const command = { name: "run_command", args: { command: "x" }, startedAt: Date.now() };
  watch.touch();
  await Bun.sleep(100);
  open = [command, { ...command, name: "server_exec" }];
  await Bun.sleep(100);
  expect(reminders).toBe(0);
  open = [command];
  await Bun.sleep(500); // About 40, 80, 160 ms apart, not every 40.
  watch.stop();
  expect(reminders).toBeGreaterThanOrEqual(2);
  expect(reminders).toBeLessThanOrEqual(4);
});

test("a chat attachment survives a steer held while agy waits for an answer", async () => {
  const { prompts } = await steeredTurn("[asking] task", ["use this"], [{ type: "file", name: "notes.txt", localPath: "notes.txt", mimeType: "text/plain", data: "" }]);
  expect(prompts[1]).toContain("notes.txt");
  expect(prompts[2]).toBe(prompts[1]);
});

test("a message agy refuses while it waits for an answer is sent once that work ends", async () => {
  const { final, prompts } = await steeredTurn("[asking] task", ["peer message"]);
  expect(prompts.slice(1)).toEqual(["peer message", "peer message"]);
  expect(final).toBe("working;first done;peer message");
});
