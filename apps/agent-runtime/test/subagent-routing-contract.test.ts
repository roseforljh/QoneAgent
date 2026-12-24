import { describe, expect, test } from "bun:test";
import { Check } from "typebox/value";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { streamSimple as streamResponses } from "@earendil-works/pi-ai/api/openai-responses";
import { streamSimple as streamCodex } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getCurrentTools } from "@earendil-works/pi-ai/utils/transcript";
import { CAPABILITY_IDS, ECC_BUILTIN_SUBAGENTS } from "@qone/protocol";
import { PiAdapter } from "../src/pi-adapter";
import { normalizeSubagentConfig, subagentCatalog, subagentRoster } from "../src/subagents";

const token = `header.${Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test-account" } })).toString("base64url")}.signature`;

describe("model-facing subagent routing contract", () => {
  for (const api of ["openai-responses", "openai-codex-responses"] as const) {
    test(`${api} exposes an explicit temporary target and valid neutral values when fields are required`, async () => {
      const faux = fauxProvider({ provider: `routing-${api}`, models: [{ id: "model" }] });
      const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
      runtime.registerNativeProvider(faux.provider);
      let captured: any;
      faux.setResponses([async context => {
        const model = { ...faux.getModel(), api, baseUrl: api === "openai-responses" ? "https://example.test/v1" : "https://chatgpt.com/backend-api" };
        const options = {
          apiKey: api === "openai-responses" ? "test-key" : token,
          onPayload: (payload: unknown) => { captured = payload; throw new Error("capture only; no network request"); },
        };
        const stream = api === "openai-responses" ? streamResponses(model as never, context, options) : streamCodex(model as never, context, options);
        await stream.result();
        return fauxAssistantMessage(fauxText("ok"));
      }]);
      const adapter = new PiAdapter(() => {});
      (adapter as unknown as { modelRuntime: ModelRuntime }).modelRuntime = runtime;
      adapter.setSubagentDispatcher(async () => "unused");
      const catalog = subagentCatalog(normalizeSubagentConfig({ runtime: { temporaryModelId: "provider/general" } }));
      adapter.setSubagentController({ catalog: () => catalog, list: () => [] } as never);
      const sessionId = `routing-${api}`;
      try {
        await adapter.run(sessionId, "审查代码", { cwd: process.cwd(), model: `${faux.provider.id}/model`, permissionMode: "full" }, () => {});
        const tool = captured.tools.find((tool: any) => tool.name === "dispatch_subagent");
        expect(tool.description).toContain('capability="temporary"');
        expect(tool.description).toContain("temporary general agent");
        expect(tool.description).toContain("Choose a media capability only");
        expect(tool.parameters.required).toEqual(["title", "task", "reason", "expectedResult"]);
        const choices = tool.parameters.properties.capability.anyOf;
        expect(choices.filter((option: any) => option.const).map((option: any) => option.const)).toEqual(["temporary", ...CAPABILITY_IDS]);
        expect(choices.some((option: any) => option.type === "null")).toBe(true);
        expect(tool.parameters.properties.capability.default).toBeUndefined();
        expect(Check(tool.parameters, { title: "审查", task: "review", reason: "需要独立审查", expectedResult: "返回审查结论" })).toBe(true);
        // Some gateways require every declared field. The captured wire schema must
        // still offer a general-agent route rather than force a media enum choice.
        const requiredSchema = { ...tool.parameters, required: Object.keys(tool.parameters.properties) };
        const fullArgs = { title: "审查", task: "review", reason: "需要独立审查", expectedResult: "返回审查结论", capability: "temporary", subagentId: null, mediaPath: "", background: true };
        expect(Check(requiredSchema, fullArgs)).toBe(true);
        expect(Check(requiredSchema, { ...fullArgs, capability: null, subagentId: "reviewer" })).toBe(true);
        const workflow = captured.tools.find((tool: any) => tool.name === "run_subagent_workflow");
        const step = workflow.parameters.properties.steps.items;
        expect(step.properties.capability).toEqual(tool.parameters.properties.capability);
        expect(Check(step, { id: "review", title: "审查", task: "review", ...catalog.temporary.selection, subagentId: null, dependsOn: [] })).toBe(true);
        expect(captured.tools.find((tool: any) => tool.name === "list_subagents").description).toContain("only for work no saved specialist fits");
      } finally { await adapter.disposeSession(sessionId); }
    });
  }

  test("declares every enabled specialist to the model and refreshes only when the roster changes", async () => {
    const faux = fauxProvider({ provider: "routing-roster", models: [{ id: "model" }] });
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerNativeProvider(faux.provider);
    const bundled = (name: string) => ({ ...ECC_BUILTIN_SUBAGENTS.find(agent => agent.name === name)!, modelId: "", enabled: true, updatedAt: 1 });
    const profiles = [
      bundled("code-reviewer"), bundled("code-architect"), { ...bundled("planner"), enabled: false },
      { id: "custom-1", name: "文案", instructions: "撰写\n应用商店文案", modelId: "", enabled: true, updatedAt: 1 },
      { id: "builtin:imageGeneration", name: "绘图", instructions: "画图", modelId: "provider/image", enabled: true, updatedAt: 1 },
    ];
    let config = normalizeSubagentConfig({ profiles });
    const adapter = new PiAdapter(() => {});
    (adapter as unknown as { modelRuntime: ModelRuntime }).modelRuntime = runtime;
    adapter.setSubagentDispatcher(async () => "unused");
    adapter.setSubagentPolicy(() => config.runtime);
    adapter.setSubagentController({ catalog: () => subagentCatalog(config), list: () => [] } as never);
    const sessions = (adapter as unknown as { sessions: Map<string, unknown> }).sessions;
    const run = async () => {
      let description = "";
      faux.setResponses([context => {
        description = getCurrentTools(context.messages).find(tool => tool.name === "dispatch_subagent")!.description;
        return fauxAssistantMessage(fauxText("ok"));
      }]);
      await adapter.run("routing-roster", "规划", { cwd: process.cwd(), model: "routing-roster/model", permissionMode: "full", serverIds: [] }, () => {});
      return { description, session: sessions.get("routing-roster") };
    };
    try {
      const first = await run();
      expect(first.description).toContain("- builtin:ecc:code-reviewer: Expert code review specialist.");
      expect(first.description).toContain("- builtin:ecc:code-architect: Designs feature architectures");
      expect(first.description).toContain("- custom-1 (文案): 撰写 应用商店文案");
      expect(first.description).toContain("Configured media capabilities: imageGeneration.");
      expect(first.description).not.toContain("builtin:ecc:planner");
      expect(first.description).not.toContain("Prompt Defense Baseline");

      // A model change is not part of the roster: same session, same cached prefix.
      config = normalizeSubagentConfig({ profiles: profiles.map(profile => ({ ...profile, modelId: "provider/other" })) });
      const sameRoster = await run();
      expect(sameRoster.session).toBe(first.session);
      expect(sameRoster.description).toBe(first.description);

      config = normalizeSubagentConfig({ profiles: profiles.map(profile => ({ ...profile, enabled: true })) });
      expect((await run()).description).toContain("- builtin:ecc:planner: Expert planning specialist");
    } finally { await adapter.disposeSession("routing-roster"); }
  });

  test("the roster stays bounded when the whole bundled catalog is enabled", () => {
    const config = normalizeSubagentConfig({ profiles: ECC_BUILTIN_SUBAGENTS.map(agent => ({ ...agent, modelId: "", enabled: true, updatedAt: 1 })) });
    const roster = subagentRoster(subagentCatalog(config));
    for (const agent of ECC_BUILTIN_SUBAGENTS) expect(roster).toContain(`- ${agent.id}: `);
    expect(roster.length).toBeLessThan(9_000);
    expect(subagentRoster(undefined)).toBe("");
  });

  test("Pi executes explicit temporary and nullable profile selections without substituting a media target", async () => {
    const faux = fauxProvider({ provider: "routing-execution", models: [{ id: "model" }] });
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerNativeProvider(faux.provider);
    const inputs: unknown[] = [];
    faux.setResponses([
      fauxAssistantMessage(fauxToolCall("dispatch_subagent", { title: "审查", task: "review", reason: "需要独立审查", expectedResult: "返回审查结论", capability: "temporary", subagentId: null, mediaPath: "", background: true })),
      fauxAssistantMessage(fauxToolCall("dispatch_subagent", { title: "审查", task: "review", reason: "需要独立审查", expectedResult: "返回审查结论", capability: null, subagentId: "reviewer", mediaPath: "", background: true })),
      fauxAssistantMessage(fauxText("done")),
    ]);
    const adapter = new PiAdapter(() => {});
    (adapter as unknown as { modelRuntime: ModelRuntime }).modelRuntime = runtime;
    adapter.setSubagentDispatcher(async input => { inputs.push(input); return "started"; });
    try {
      await adapter.run("routing-execution", "审查", { runId: "parent-run", cwd: process.cwd(), model: "routing-execution/model", permissionMode: "full" }, () => {});
      expect(inputs).toHaveLength(2);
      expect(inputs[0]).toMatchObject({ capability: "temporary", subagentId: null, fallbackModel: "routing-execution/model", parentRunId: "parent-run" });
      expect(inputs[1]).toMatchObject({ capability: null, subagentId: "reviewer" });
    } finally { await adapter.disposeSession("routing-execution"); }
  });
});
