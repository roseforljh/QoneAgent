import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { PiAdapter } from "../src/pi-adapter";
import { createAntigravityCodemodeTool } from "../src/antigravity/codemode-bridge";
import { repairStoredHelper } from "../src/codemode-helpers";

const helper = String.raw`async (body,pre='')=>pre+"\n@'\n"+body+"\n'@"`;
const save = (source: string) => "store('py', `" + source + "`);";
const call = `return await eval(load('py'))('body','start');`;
const script = save(helper) + call;
const output = "start\n@'\nbody\n'@";

test("repair only provably invalid stored functions, not arbitrary data or dynamic scripts", () => {
  const fixed = repairStoredHelper(script);
  expect(fixed).not.toBe(script);
  expect(repairStoredHelper(fixed)).toBe(fixed);
  const split = String.raw`x=>x.split(/\r?\n/)`;
  expect(repairStoredHelper(save(split) + call)).toContain(JSON.stringify(split));
  for (const code of [save(helper), save(helper) + "// " + call, script.replace("load('py')", "load('other')"),
    script.replace("eval(", "obj.eval("), script.replace("body+", "${body}+"), save("x=>x+") + call,
    save(helper) + "load('py');" + call, save(helper) + "store('py', 'ok');" + call,
    "const load = x => x;" + script, save(helper) + "try {" + call + "} catch {}",
    save(helper) + "load(key);" + call,
    save(String.raw`x=>x+"\\n"`) + call, save(String.raw`x=>x+"\t\n"`) + call,
    save(String.raw`x=>x;\nother()`) + call, save(String.raw`x=>x // \n`) + call]) {
    expect(repairStoredHelper(code)).toBe(code);
  }
});

test("Antigravity executes the stored helper on the first attempt and retains its exact source", async () => {
  const cm = createAntigravityCodemodeTool({ callableTools: [{ name: "unused", execute: () => { throw Error("unexpected"); } } as never] })!;
  expect(cm.description).toContain("fn.toString()");
  for (const code of [script, call, "return load('py')"]) {
    const result = await cm.execute("fixture", { code }, undefined, undefined, undefined as never);
    expect(result.details).toMatchObject({ calls: [] });
    expect(result.content).toContainEqual({ type: "text", text: expect.stringContaining(code === "return load('py')" ? helper : output) });
  }
});

test("Pi gives the advice up front and executes a broken nested literal once without a failed turn", async () => {
  const root = mkdtempSync(join(tmpdir(), "qone-cm-helper-"));
  const previous = process.env.QONE_DATA_DIR;
  process.env.QONE_DATA_DIR = root;
  const adapter = new PiAdapter(() => {});
  const faux = fauxProvider({ provider: "helper", models: [{ id: "test" }] });
  const seen: unknown[] = [];
  try {
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerNativeProvider(faux.provider);
    Object.assign(adapter, { modelRuntime: runtime });
    faux.setResponses([
      ctx => {
        seen.push(JSON.stringify(ctx.messages));
        return fauxAssistantMessage(fauxToolCall("codemode", { code: script }));
      },
      ctx => { seen.push(ctx.messages.at(-1)); return fauxAssistantMessage(fauxText("Done")); },
    ]);
    await adapter.run("helper", "Run", { cwd: root, model: "helper/test", permissionMode: "full" }, () => {});
    expect(seen[0]).toContain("fn.toString()");
    expect(seen[1]).toMatchObject({ role: "toolResult", toolName: "codemode", isError: false, details: { calls: [] } });
    expect(JSON.stringify(seen[1])).toContain(JSON.stringify(output).slice(1, -1));
  } finally {
    await adapter.disposeSession("helper");
    if (previous === undefined) delete process.env.QONE_DATA_DIR; else process.env.QONE_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30_000);
