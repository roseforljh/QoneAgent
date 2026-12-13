import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mcpOutputLimitExtension } from "../src/mcp-output-limit";

const text = (text: string) => ({ type: "text", text });
const image = { type: "image", data: "aW1n", mimeType: "image/png" };
const input = { command: "bun test ./test/output.test.ts" };
const calls = [{ name: "powershell", args: JSON.stringify(input), status: "ok" }];
const passes = Array.from({ length: 200 }, (_, i) => `(pass) suite > handles example ${i} [1.00ms]`);
const log = ["bun test v1.4.4 (38afee6c8)", "", "test/output.test.ts:", ...passes.slice(0, 100),
  "warning: 保留诊断", ...passes.slice(100), "", " 200 pass", " 0 fail", " 200 expect() calls",
  "Ran 200 tests across 1 file. [210.00ms]", ""].join("\r\n");
const structuredContent = { output: log, exit_code: 0, truncated: false };
const event = { toolName: "powershell", toolCallId: "call-1", input, isError: false, content: [text(log)], structuredContent };
let directory: string;
afterEach(() => rmSync(directory, { recursive: true, force: true }));

function setup() {
  directory = mkdtempSync(path.join(tmpdir(), "qone-log-"));
  type Result = { content: { type: string; text: string }[]; structuredContent: unknown };
  let handler!: (event: Record<string, unknown>) => Result | undefined;
  mcpOutputLimitExtension(1024, directory)({ on: (_name: string, fn: typeof handler) => { handler = fn; } } as never);
  return handler;
}

test("only the middle of passing runs is folded; full CRLF transcript is recoverable", () => {
  const run = setup();
  const result = run(event)!;
  const shown = result.content[0].text;
  expect(result.structuredContent).toBe(structuredContent);
  for (const i of [0, 99, 100, 199]) expect(shown).toContain(passes[i]);
  expect(shown.match(/\[98 more passed\]/g)).toHaveLength(2);
  expect(shown).toContain("warning: 保留诊断");
  expect(shown).toContain(log.slice(log.indexOf(" 200 pass")));
  expect(shown.length).toBeLessThan(log.length / 10);
  const file = path.join(directory, readdirSync(directory)[0]);
  expect(shown).toContain(file);
  expect(readFileSync(file, "utf8")).toBe(log);
  expect(run(event)!.content[0].text).not.toContain(file);
});

test("codemode only folds a raw test log after execution; preserves header and media", () => {
  const run = setup();
  const header = text("Script completed\nWall time 0.4 seconds\nOutput:\n");
  const script = { toolName: "codemode", details: { calls }, content: [header, text(log), image] };
  expect(run({ ...event, parentToolCallId: "outer" })).toBeUndefined();
  expect(run({ ...script, parentToolCallId: "outer" })).toBeUndefined();
  expect(run({ ...script, details: { calls: [{ ...calls[0], args: "{..." }] } })).toBeUndefined();
  expect(run({ ...script, details: { calls: [{ ...calls[0], name: "read" }] } })).toBeUndefined();
  const result = run(script)!;
  expect(result.content[0]).toBe(header);
  expect(result.content[1].text).toContain("200 pass");
  expect(result.content[1].text).toContain("Full output:");
  expect(result.content[2]).toBe(image);
});

test("errors, short runs, mismatched counts, file reads, source and JSON pass through unchanged", () => {
  const run = setup();
  for (const extra of [{ isError: true }, { toolName: "read" }, { input: { command: "Get-Content tests.log" } },
    { input: { command: "bun test; Get-Content tests.log" } }]) expect(run({ ...event, ...extra })).toBeUndefined();
  const short = ["bun test v1.4.4", ...passes.slice(0, 3), " 3 pass", " 0 fail", "Ran 3 tests across 1 file."].join("\n");
  for (const raw of [short, log.replace("0 fail", "1 fail"), log.replace("200 pass", "199 pass"),
    log.replace(passes[2], "(fail) example"), log.replace("Ran 200", ""),
    JSON.stringify({ output: log }), "const raw = `" + log + "`", "retrying...\n".repeat(500)]) {
    expect(run({ ...event, content: [text(raw)] })).toBeUndefined();
  }
  expect(readdirSync(directory)).toEqual([]);
});

test("a failed spill never replaces the log", () => {
  const run = setup();
  run(event);
  const file = path.join(directory, readdirSync(directory)[0]);
  mcpOutputLimitExtension(undefined, file)({ on: (_name: string, fn: typeof run) => {
    expect(fn(event)).toBeUndefined();
  } } as never);
});

test("large search schemas are recoverable even if the provider reuses a call ID", () => {
  const run = setup();
  const search = { ...event, toolName: "tool_search", input: { query: "demo" } };
  for (const name of ["first", "second"]) {
    const schema = name.repeat(500);
    const result = run({ ...search, content: [text(schema)] })!;
    expect(result.content[0].text).toContain("Full output:");
    expect(result.content[0].text.length).toBeLessThan(schema.length);
  }
  const saved = readdirSync(directory).map(file => readFileSync(path.join(directory, file), "utf8"));
  expect(saved.sort()).toEqual(["first".repeat(500), "second".repeat(500)]);
});

test("call_tool applies the existing MCP budget only to top-level MCP targets", () => {
  const run = setup();
  const wrapped = { ...event, toolName: "call_tool", input: { name: "mcp_fc_scrape" }, content: [text(log), image] };
  expect(run({ ...wrapped, parentToolCallId: "outer" })).toBeUndefined();
  expect(run({ ...wrapped, toolName: "mcp_fc_scrape", parentToolCallId: "inner" })).toBeUndefined();
  for (const name of ["read", "local_mcp_test", null, 1]) expect(run({ ...wrapped, input: { name } })).toBeUndefined();
  expect(run({ ...wrapped, content: [text("ok")] })).toBeUndefined();
  const result = run(wrapped)!;
  const file = path.join(directory, "call-1.txt");
  expect(result.content[0].text).toContain("Output truncated:");
  expect(result.content[0].text).toContain(file);
  expect(result.content[1]).toBe(image);
  expect(result.structuredContent).toBe(structuredContent);
  expect(readFileSync(file, "utf8")).toBe(log);
});
