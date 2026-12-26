import { describe, expect, test } from "bun:test";
import os from "node:os";
import { createPowerShellTool, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import type { BackgroundShellJobInfo } from "@qone/protocol";
import { BackgroundShellJobs, BACKGROUND_SHELL_MARKER, type BackgroundNotice } from "../src/background-shell";
import { isSubagentUpdatePrompt } from "../src/subagent-notifications";

const text = (result: unknown) => ((result as { content: { text: string }[] }).content[0]!.text);

function setup(state: { live?: boolean; busy?: number }) {
  const events: { kind: string; notice: Partial<BackgroundNotice>; options?: unknown }[] = [];
  const published: BackgroundShellJobInfo[] = [];
  const jobs = new BackgroundShellJobs({
    queueLive: (_sessionId, prompt) => {
      if (!state.live) return false;
      events.push({ kind: "live", notice: { prompt } });
      return true;
    },
    wake: (_sessionId, notice, options) => {
      if (state.busy && state.busy-- > 0) return false;
      events.push({ kind: "wake", notice, options });
      return true;
    },
    publish: (job) => { published.push(job); },
  });
  const shell = jobs.wrap(createPowerShellTool(os.tmpdir()) as unknown as ToolDefinition, "s1");
  const job = jobs.tool("s1");
  const run = (params: Record<string, unknown>) => shell.execute("call", params as never, undefined, undefined, undefined as never);
  const until = async (done: () => boolean) => { for (let i = 0; i < 400 && !done(); i++) await Bun.sleep(25); };
  return { jobs, run, job, events, published, until };
}

describe("background shell commands", () => {
  test("starting returns a job link; an idle conversation is woken with the result and the starting turn's options", async () => {
    const { jobs, run, events, published, until } = setup({});
    jobs.noteRun("s1", { model: "p/m", permissionMode: "full" });
    const started = await run({ command: "Start-Sleep -Milliseconds 300; 'built ok'", background: true });
    expect(started.details).toEqual({ jobId: published[0]?.id });
    expect(events).toEqual([]);
    expect(published[0]).toMatchObject({ status: "running", command: "Start-Sleep -Milliseconds 300; 'built ok'" });
    await until(() => events.length > 0);
    const [wake] = events;
    expect(wake!.kind).toBe("wake");
    expect(wake!.options).toEqual({ model: "p/m", permissionMode: "full" });
    expect(wake!.notice.prompt).toContain("built ok");
    expect(wake!.notice.prompt).toContain("exited with code 0");
    expect(isSubagentUpdatePrompt({ role: "user", content: [{ type: "text", text: wake!.notice.prompt }] })).toBe(true);
    expect(published.at(-1)).toMatchObject({ status: "exited", exitCode: 0 });
    expect(published.at(-1)!.output).toContain("built ok");
  }, 20_000);

  test("a successful test notice folds passing rows but shell_job still returns the original log", async () => {
    const { jobs, job, events, published, until } = setup({ live: true });
    const log = ["bun test v1.4.4", ...Array.from({ length: 30 }, (_, i) => `(pass) case ${i}`),
      " 30 pass", " 0 fail", "Ran 30 tests across 1 file."].join("\n");
    const shell = jobs.wrap({ ...createPowerShellTool(os.tmpdir()), execute: async () => ({
      content: [{ type: "text", text: log }], structuredContent: { exit_code: 0 }, details: {},
    }) } as ToolDefinition, "s1");
    await shell.execute("call", { command: "bun test", background: true } as never, undefined, undefined, undefined as never);
    await until(() => events.length > 0);
    const jobId = published[0]!.id;
    expect(events[0]!.notice.prompt).toContain("[28 more passed]");
    expect(events[0]!.notice.prompt).toContain(`shell_job jobId=${jobId}`);
    expect(published.at(-1)!.output).toBe(log);
    expect(text(await job.execute("read", { jobId } as never, undefined, undefined, undefined as never))).toContain(log);
  });

  test("a running turn receives the result live; a busy one is retried", async () => {
    const live = setup({ live: true });
    await live.run({ command: "exit 3", background: true });
    await live.until(() => live.events.length > 0);
    expect(live.events[0]!.kind).toBe("live");
    expect(live.events[0]!.notice.prompt).toContain("exited with code 3");

    const busy = setup({ busy: 1 });
    await busy.run({ command: "'x'", background: true });
    await busy.until(() => busy.events.length > 0);
    expect(busy.events[0]!.kind).toBe("wake");
  }, 20_000);

  test("a stopped command reports stopped and is not delivered", async () => {
    const { jobs, run, job, published, events } = setup({});
    const jobId = /jobId=(\w+)/.exec(text(await run({ command: "'started'; Start-Sleep -Seconds 30", background: true })))![1]!;
    expect(text(await job.execute("j", {} as never, undefined, undefined, undefined as never))).toContain(jobId);
    await jobs.stop(jobId);
    expect(published.at(-1)).toMatchObject({ id: jobId, status: "stopped" });
    expect(text(await job.execute("j", { jobId } as never, undefined, undefined, undefined as never))).toStartWith("stopped");
    await Bun.sleep(200);
    expect(events).toHaveLength(0);
  }, 20_000);

  test("a command that goes silent without ending wakes the conversation once, and its result still arrives", async () => {
    const prompts: string[] = [];
    let refuse = true;
    const jobs = new BackgroundShellJobs({
      queueLive: () => false,
      wake: (_sessionId, notice) => { if (refuse) { refuse = false; return false; } prompts.push(notice.prompt); return true; },
      publish: () => {},
    }, undefined, undefined, 1500);
    const shell = jobs.wrap(createPowerShellTool(os.tmpdir()) as unknown as ToolDefinition, "s1");
    await shell.execute("call", { command: "'BEFORE_HANG'; Start-Sleep -Seconds 8; 'AFTER_HANG'", background: true } as never, undefined, undefined, undefined as never);
    for (let i = 0; i < 600 && prompts.length < 2; i++) await Bun.sleep(25);
    expect(prompts).toHaveLength(2);
    expect(prompts[0]).toStartWith(BACKGROUND_SHELL_MARKER);
    expect(prompts[0]).toContain("still running");
    expect(prompts[0]).toContain("BEFORE_HANG");
    expect(prompts[1]).toContain("exited with code 0");
    expect(prompts[1]).toContain("AFTER_HANG");
  }, 20_000);

  test("without background the command runs in the call", async () => {
    const { run, events } = setup({});
    expect(text(await run({ command: "'inline'" }))).toContain("inline");
    expect(events).toHaveLength(0);
  }, 20_000);

  test("unconfirmed live delivery survives cancellation for the next turn and auto-wakes on settlement race", async () => {
    const cancelled = setup({ live: true });
    const started = await cancelled.run({ command: "'CANCELLED_TURN_OK'", background: true });
    expect(text(started)).toContain("Do NOT sleep");
    await cancelled.until(() => cancelled.events.length === 1);
    expect(cancelled.events[0]!.kind).toBe("live");
    // 回合在消费 steering 队列前被用户停止：不立刻强行唤醒，但保留给下一回合注入。
    cancelled.jobs.onRunEnded("s1", "cancelled");
    expect(cancelled.events).toHaveLength(1);
    const pending = cancelled.jobs.pendingPrompt("s1");
    expect(pending.jobIds).toHaveLength(1);
    expect(pending.prompt).toContain("CANCELLED_TURN_OK");
    cancelled.jobs.markDelivered(pending.jobIds);
    expect(cancelled.jobs.pendingPrompt("s1").jobIds).toEqual([]);

    // 模拟收尾竞态窗口：queueLive 返回 true 但回合结束仍未确认消费，完成后应自动 wake。
    const state = { live: true };
    const raceEvents: { kind: string; notice: Partial<BackgroundNotice> }[] = [];
    const raceJobs = new BackgroundShellJobs({
      queueLive: (_sessionId, prompt) => {
        if (!state.live) return false;
        raceEvents.push({ kind: "live", notice: { prompt } });
        return true;
      },
      wake: (_sessionId, notice) => {
        raceEvents.push({ kind: "wake", notice });
        return true;
      },
      publish: () => {},
    });
    const shell = raceJobs.wrap(createPowerShellTool(os.tmpdir()) as unknown as ToolDefinition, "s1");
    await shell.execute("call", { command: "'SETTLE_RACE_OK'", background: true } as never, undefined, undefined, undefined as never);
    for (let i = 0; i < 400 && raceEvents.length < 1; i++) await Bun.sleep(25);
    expect(raceEvents[0]!.kind).toBe("live");
    state.live = false;
    raceJobs.onRunEnded("s1", "completed");
    expect(raceEvents).toHaveLength(2);
    expect(raceEvents[1]!.kind).toBe("wake");
    expect(raceEvents[1]!.notice.prompt).toContain("SETTLE_RACE_OK");
  }, 20_000);

  test("confirmed live delivery or shell_job read does not redeliver, and concurrent async wakes serialize and retry", async () => {
    const wakes: string[] = [];
    let failFirstWake = true;
    const jobs = new BackgroundShellJobs({
      queueLive: () => false,
      wake: async (_sessionId, notice) => {
        await Bun.sleep(40);
        if (failFirstWake) {
          failFirstWake = false;
          return false;
        }
        wakes.push(notice.prompt);
        return true;
      },
      publish: () => {},
    });
    const shell = jobs.wrap(createPowerShellTool(os.tmpdir()) as unknown as ToolDefinition, "s1");
    await Promise.all([
      shell.execute("c1", { command: "'FIRST_OK'", background: true } as never, undefined, undefined, undefined as never),
      shell.execute("c2", { command: "Start-Sleep -Milliseconds 50; 'SECOND_OK'", background: true } as never, undefined, undefined, undefined as never),
    ]);
    for (let i = 0; i < 400 && wakes.length < 2; i++) await Bun.sleep(25);
    expect(wakes).toHaveLength(2);
    expect(wakes.join("\n")).toContain("FIRST_OK");
    expect(wakes.join("\n")).toContain("SECOND_OK");

    // 确认已送达的通知在回合结束时不会再次触发唤醒，且仍在运行的任务会列出提醒。
    const livePrompts: string[] = [];
    const liveWakes: string[] = [];
    const liveJobs = new BackgroundShellJobs({
      queueLive: (_sessionId, prompt) => { livePrompts.push(prompt); return true; },
      wake: (_sessionId, notice) => { liveWakes.push(notice.prompt); return true; },
      publish: () => {},
    });
    const liveShell = liveJobs.wrap(createPowerShellTool(os.tmpdir()) as unknown as ToolDefinition, "s1");
    const jobTool = liveJobs.tool("s1");
    const slow = await liveShell.execute("slow", { command: "Start-Sleep -Seconds 30", background: true } as never, undefined, undefined, undefined as never);
    const slowId = (slow.details as { jobId: string }).jobId;
    await liveShell.execute("fast", { command: "'FAST_OK'", background: true } as never, undefined, undefined, undefined as never);
    for (let i = 0; i < 400 && livePrompts.length < 1; i++) await Bun.sleep(25);
    expect(livePrompts[0]).toContain("FAST_OK");
    expect(livePrompts[0]).toContain(slowId);
    expect(text(await jobTool.execute("check", { jobId: slowId } as never, undefined, undefined, undefined as never))).toContain("do not sleep or poll");
    liveJobs.confirmDeliveredFromText("s1", livePrompts[0]!);
    liveJobs.onRunEnded("s1", "completed");
    expect(liveWakes).toEqual([]);
    await liveJobs.stop(slowId);
  }, 20_000);
});
