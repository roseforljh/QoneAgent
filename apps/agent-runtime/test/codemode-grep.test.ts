import { expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { codemodeGrep, sourcePattern, unclosedGroup } from "../src/codemode-grep";
import { PiAdapter } from "../src/pi-adapter";

test("only restore JS identity escapes with unambiguous literal evidence", () => {
  const code = String.raw`return await tools.grep({pattern:'foo\(|bar\.js'})`;
  expect(sourcePattern(code, "foo(|bar.js")).toBe(String.raw`foo\(|bar\.js`);
  expect(sourcePattern(code, "other(")).toBeUndefined();
  expect(sourcePattern(String.raw`const x = 'a\s*\(\bfoo'`, "as*(\bfoo")).toBe(String.raw`a\s*\(\bfoo`);
  expect(sourcePattern(code + `; const other = 'foo(|bar.js'`, "foo(|bar.js")).toBeUndefined();
  expect(sourcePattern(String.raw`const x = 'a\\('`, "a\\(")).toBeUndefined();
  expect(sourcePattern(String.raw`const x = 'a\n\('`, "a\n(")).toBeUndefined();
  expect(sourcePattern("const x = 'a(' // 'a\\('", "a(")).toBeUndefined();
  expect(sourcePattern("return `a\\(${suffix}`", "a(")).toBeUndefined();
});

test("a provably broken group is restored before grep executes, not by retrying the parent", () => {
  for (const pattern of ["ok(x)", "[(]", "(?x)ok # (", "[a-z&&[(]]", "x\\(", "[abc", "x)("]) {
    expect(unclosedGroup(pattern)).toBe(false);
  }
  expect(unclosedGroup("^(?:foo|bar)[^(]*(")).toBe(true);
  let call: (event: object) => void = () => {};
  codemodeGrep(process.cwd()).extension({ on: (name: string, handler: typeof call) => {
    if (name === "tool_call") call = handler;
  } } as never);
  const code = String.raw`return tools.grep({pattern:'find\(|call\.js'})`;
  call({ toolName: "codemode", toolCallId: "parent", input: { code } });
  const input = { pattern: "find(|call.js", path: "src", glob: "*.ts", limit: 4 };
  call({ toolName: "grep", parentToolCallId: "parent", input });
  expect(input).toEqual({ pattern: String.raw`find\(|call\.js`, path: "src", glob: "*.ts", limit: 4 });
});

test("nested grep repairs only rejected regexes without repeating the script or asking the model", async () => {
  const root = mkdtempSync(join(tmpdir(), "qone-grep-"));
  const previous = process.env.QONE_DATA_DIR;
  process.env.QONE_DATA_DIR = join(root, "data");
  const faux = fauxProvider({ provider: "qone-grep", models: [{ id: "test" }] });
  const adapter = new PiAdapter(() => {});
  const seen: string[] = [];
  try {
    writeFileSync(join(root, "target.txt"), "foo(abc)\nbar.js\nbarXjs\n");
    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerNativeProvider(faux.provider);
    Object.assign(adapter, { modelRuntime: runtime });
    const code = String.raw`return await tools.grep({pattern:'foo\(|bar\.js',path:'target.txt'})`;
    faux.setResponses([
      () => fauxAssistantMessage(fauxToolCall("codemode", { code })),
      (ctx) => {
        seen.push(JSON.stringify(ctx.messages.at(-1)?.content));
        return fauxAssistantMessage(fauxToolCall("codemode", { code: String.raw`return await tools.grep({pattern:'foo\(',literal:true,path:'target.txt'})` }));
      },
      (ctx) => {
        seen.push(JSON.stringify(ctx.messages.at(-1)?.content));
        return fauxAssistantMessage(fauxToolCall("grep", { pattern: "foo(", path: "target.txt" }));
      },
      (ctx) => { seen.push(JSON.stringify(ctx.messages.at(-1)?.content)); return fauxAssistantMessage(fauxText("Done")); },
    ]);
    await adapter.run("nested-grep", "Find", { cwd: root, model: "qone-grep/test", permissionMode: "full" }, () => {});
    expect(seen).toHaveLength(3);
    expect(seen[0]).toContain("foo(abc)");
    expect(seen[0]).toContain("bar.js");
    expect(seen[0]).not.toContain("barXjs");
    expect(seen[0]).toContain("restored");
    expect(seen[1]).toContain("foo(abc)");
    expect(seen[1]).not.toContain("restored");
    expect(seen[2]).toContain("unclosed group");
  } finally {
    await adapter.disposeSession("nested-grep");
    if (previous === undefined) delete process.env.QONE_DATA_DIR; else process.env.QONE_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
