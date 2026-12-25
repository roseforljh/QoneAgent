import { expect, test } from "bun:test";
import os from "node:os";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { ModelRuntime, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { BackgroundShellJobs, type BackgroundCallOptions, type BackgroundNotice } from "../src/background-shell";
import { PiAdapter } from "../src/pi-adapter";

const text = (result: unknown) => (result as { content: { text: string }[] }).content.map((part) => part.text).join("");
const until = async (done: () => boolean) => { for (let i = 0; i < 600 && !done(); i++) await Bun.sleep(25); };

function setup(detachAfterMs = 40) {
  const notices: BackgroundNotice[] = [];
  const jobs = new BackgroundShellJobs({
    queueLive: () => false,
    wake: (_sessionId, notice) => { notices.push(notice); return true; },
    publish: () => {},
  }, undefined, detachAfterMs);
  let runs = 0;
  const slow = (ms: number) => ({ name: "server_exec", label: "", description: "", parameters: { properties: {} },
    execute: async (_id: string, _input: unknown, signal?: AbortSignal) => {
      runs++;
      for (let left = ms; left > 0 && !signal?.aborted; left -= 10) await Bun.sleep(10);
      return { content: [{ type: "text", text: signal?.aborted ? "aborted" : "finished" }], structuredContent: { exit_code: 0 }, details: {} };
    } }) as unknown as ToolDefinition;
  const call = (ms: number, options?: BackgroundCallOptions, signal?: AbortSignal, id = "call") =>
    jobs.wrap(slow(ms), "s", options).execute(id, { command: "deploy" } as never, signal, undefined, undefined as never);
  return { jobs, notices, call, slow, runs: () => runs };
}

test("a long call moves to the background without restarting and delivers its result", async () => {
  const { call, notices, runs } = setup();
  const result = await call(200);
  expect(result.details).toMatchObject({ detached: true });
  expect(text(result)).toContain("do NOT run it again");
  await until(() => notices.length > 0);
  expect(notices[0]!.prompt).toContain("finished");
  expect(runs()).toBe(1);
});

test("a call stays in its turn when it is quick, unattended, waiting for the user, or stopped", async () => {
  const { call, notices } = setup();
  expect(text(await call(10))).toBe("finished");
  expect(text(await call(120, { auto: false }))).toBe("finished");
  expect(text(await call(120, { blocked: () => true }))).toBe("finished");
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 15);
  expect(text(await call(5_000, {}, stop.signal))).toBe("aborted");
  expect(notices).toEqual([]);
});

test("a script moves as a whole; the commands it awaits are not cut short, and stopping the turn does not reach it", async () => {
  const { jobs, notices, slow } = setup();
  const nested = jobs.wrap(slow(150), "s");
  const seen: string[] = [];
  const script = jobs.wrapScript({ name: "codemode", execute: async (id: string, _input: unknown, signal?: AbortSignal) => {
    for (const step of [1, 2]) seen.push(text(await nested.execute(`${id}/${step}`, { command: "step" } as never, signal, undefined, undefined as never)));
    return { content: [{ type: "text", text: "script done" }], details: {} };
  } } as unknown as ToolDefinition, "s");
  const turn = new AbortController();
  const result = await script.execute("script", { code: "steps" } as never, turn.signal, undefined, undefined as never);
  expect(result.details).toMatchObject({ detached: true });
  expect(jobs.ownsCall("s", "script/2")).toBe(true);
  expect(jobs.ownsCall("other", "script/2")).toBe(false);
  turn.abort();
  await until(() => notices.length > 0);
  expect(seen).toEqual(["finished", "finished"]);
  expect(notices).toHaveLength(1);
  expect(notices[0]!.prompt).toContain("exited with code 0");
  expect(jobs.hasScripts("s")).toBe(false);
});

test("a result queued into a turn that never confirms reading it is delivered once", async () => {
  const sent: string[] = [];
  const jobs = new BackgroundShellJobs({
    queueLive: () => { sent.push("live"); return true; }, confirmsLive: () => false,
    wake: () => { sent.push("wake"); return true; }, publish: () => {},
  }, undefined, 20);
  await jobs.wrap(setup().slow(60), "s").execute("call", { command: "x" } as never, undefined, undefined, undefined as never);
  await until(() => sent.length > 0);
  jobs.onRunEnded("s", "completed");
  expect(sent).toEqual(["live"]);
});

test("a codemode script outlives its turn: later steps run in order, keep permissions and store(), then wake the chat", async () => {
  const faux = fauxProvider({ provider: "qone-detach", models: [{ id: "test" }] });
  let toolResult = "";
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("codemode", { code: `
      const first = await tools.powershell({ command: "Start-Sleep -Milliseconds 1500; 'STEP_ONE'" });
      const second = await tools.powershell({ command: "'STEP_TWO'" });
      store("steps", 2);
      return first.output + second.output;
    ` })),
    (context) => { toolResult = JSON.stringify(context.messages.at(-1)); return fauxAssistantMessage(fauxText("waiting")); },
  ]);
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const entries: unknown[] = [];
  const open = new Set<string>();
  // Restoring messages makes the adapter dispose the session after every turn, as the app does.
  const adapter = new PiAdapter(() => {}, {
    onCustomEntry: (_sessionId, entry) => { entries.push(entry); },
    onTool: (_sessionId, _runId, phase, _name, _args, _result, toolCallId) => {
      if (phase === "start") open.add(toolCallId!);
      if (phase === "end") open.delete(toolCallId!);
    },
  }, undefined, () => []);
  Object.assign(adapter, { modelRuntime: runtime });
  const notices: BackgroundNotice[] = [];
  const jobs = new BackgroundShellJobs({
    queueLive: () => false,
    wake: (sessionId, notice) => {
      if (adapter.activeRunId(sessionId)) return false;
      notices.push(notice);
      return true;
    },
    publish: () => {},
  }, undefined, 300);
  adapter.setBackgroundShell(jobs);
  try {
    await adapter.run("detach", "deploy", { cwd: os.tmpdir(), model: "qone-detach/test", permissionMode: "full" }, () => {});
    expect(toolResult).toContain("moved to the background");
    expect(notices).toEqual([]);
    expect(open.size).toBe(0);
    await until(() => notices.length > 0);
    expect(notices[0]!.prompt).toMatch(/STEP_ONE[\s\S]*STEP_TWO/);
    expect(notices[0]!.prompt).toContain("exited with code 0");
    expect(entries).toContainEqual(expect.objectContaining({ customType: "codemode-store" }));
  } finally {
    jobs.disposeSession("detach");
    await adapter.disposeSession("detach");
  }
}, 30_000);
