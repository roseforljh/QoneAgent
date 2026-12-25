import { expect, test } from "bun:test";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { decodeCommand, DEFAULT_SUBAGENT_RUNTIME, DELEGATION_LEVELS } from "@qone/protocol";
import { PiAdapter } from "../src/pi-adapter";
import { delegationGuidance, delegationPolicy } from "../src/subagent-delegation";
import { normalizeSubagentConfig, subagentCatalog } from "../src/subagents";

test("the five delegation levels survive sync; missing or stale levels default to balanced", () => {
  const sync = (delegationLevel?: string) => decodeCommand(JSON.stringify({ type: "subagent.sync", requestId: "sync",
    config: { profiles: [], runtime: { delegationLevel }, updatedAt: 1 } }));
  for (const level of [...DELEGATION_LEVELS, undefined]) {
    const command = sync(level);
    if (command?.type !== "subagent.sync") throw new Error("sync rejected");
    expect(normalizeSubagentConfig(command.config).runtime.delegationLevel).toBe(level ?? "balanced");
  }
  expect(sync("unknown")).toBeNull();
  expect(normalizeSubagentConfig({ runtime: { delegationLevel: "unknown" } }).runtime.delegationLevel).toBe("balanced");
});

test("children and disabled nesting do not inherit required delegation", () => {
  const config = { ...DEFAULT_SUBAGENT_RUNTIME, delegationLevel: "required" as const };
  expect(delegationPolicy(config, { subagentDepth: 1 }).level).toBe("conservative");
  expect(delegationPolicy(config, { subagentDepth: config.maxDepth }).level).toBe("off");
  expect(delegationPolicy({ ...config, allowNested: false }, { subagentRunId: "child" }).level).toBe("off");
});

test("same-session switches, per-turn opt-out and bounded required retries use actual model calls", async () => {
  const config = normalizeSubagentConfig({});
  const faux = fauxProvider({ provider: "delegation", models: [{ id: "test" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const adapter = new PiAdapter(() => {});
  Object.assign(adapter, { modelRuntime: runtime });
  adapter.setSubagentPolicy(() => config.runtime);
  const dispatched: string[] = [];
  adapter.setSubagentDispatcher(async input => { dispatched.push(input.title); return "started"; });
  adapter.setSubagentController({
    catalog: () => subagentCatalog(config), list: () => [], finalize: () => ({ ok: true, missing: [] }),
    dependencyStatus: () => ({ blocking: [], unacknowledged: [], authorized: true, hasCurrentChild: false }),
  } as never);
  const run = (request: string, internalTurn = false) => adapter.run("levels", request, { model: "delegation/test", cwd: process.cwd(), permissionMode: "full", internalTurn }, () => {});
  const done = () => fauxAssistantMessage(fauxText("done"));
  try {
    for (const level of DELEGATION_LEVELS) {
      config.runtime.delegationLevel = level;
      const request = level === "required" ? "这次不要调用子代理" : "检查代码";
      let tools = new Map<string, string>();
      faux.setResponses([context => {
        tools = new Map(getCurrentTools(context.messages).map(tool => [tool.name, tool.description]));
        return level === "required" ? fauxAssistantMessage(fauxToolCall("finalize_response", { resolvedSubagentRunIds: [], userOptOut: request })) : done();
      }, done()]);
      await run(request);
      expect(tools.has("run_subagent_workflow")).toBe(level !== "off");
      if (level === "off") expect(tools.has("dispatch_subagent")).toBe(false);
      else expect(tools.get("dispatch_subagent")).toContain(delegationGuidance[level]);
    }
    let attempts = 0;
    faux.setResponses(Array.from({ length: 5 }, () => () => { attempts++; return done(); }));
    await expect(run("检查下一项")).rejects.toThrow("仍未调用子代理");
    expect(attempts).toBe(4);
    // 系统自动唤醒的轮次不强制委派，但工具声明不变，否则会击穿提示缓存。
    let description = "";
    faux.setResponses([context => {
      description = getCurrentTools(context.messages).find(tool => tool.name === "dispatch_subagent")!.description;
      return done();
    }]);
    await run("后台命令已完成", true);
    expect(description).toContain(delegationGuidance.required);
    expect(dispatched).toEqual([]);
  } finally {
    await adapter.disposeSession("levels");
  }
}, 15_000);
