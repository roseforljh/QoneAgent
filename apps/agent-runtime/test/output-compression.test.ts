import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { mcpOutputLimitExtension } from "../src/mcp-output-limit.js";
import { OutputSpillIndex, SPILL_SEARCH_TOOL } from "../src/output-spill-index.js";
import {
  compactBrowserState,
  compactGitStatus,
  compactGrepOutput,
  extractSimpleShellCommand,
  foldPassedTests,
  stripTerminalNoise,
} from "../src/shell-output-filter.js";
import { compactJsonOutput, encodeToon, stripInlineBase64DataUris } from "../src/toon-encoder.js";

const tempDirs: string[] = [];
const indexes: OutputSpillIndex[] = [];

afterEach(() => {
  for (const idx of indexes.splice(0)) idx.close();
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function createHarness(maxBytes = 4_096) {
  const dir = mkdtempSync(path.join(tmpdir(), "qone-compress-test-"));
  tempDirs.push(dir);
  const spillIndex = new OutputSpillIndex();
  indexes.push(spillIndex);
  type Result = { content: Array<{ type: string; text?: string }>; structuredContent?: unknown };
  let handler!: (event: Record<string, unknown>) => Result | undefined;
  mcpOutputLimitExtension(maxBytes, dir, spillIndex)({
    on: (_event: string, fn: typeof handler) => { handler = fn; },
  } as never);
  return { dir, spillIndex, run: handler };
}

describe("TOON lossless encoding & Headroom SmartCrusher", () => {
  test("encodes uniform object arrays into lossless TOON tables with significant byte savings", () => {
    const data = {
      ok: true,
      records: Array.from({ length: 40 }, (_, i) => ({
        id: `dns-${i + 1}`,
        type: "A",
        name: `edge-${i + 1}.example.com`,
        content: `203.0.113.${(i % 200) + 1}`,
        proxied: i % 2 === 0,
        ttl: 300,
      })),
    };
    const raw = JSON.stringify(data, null, 2);
    const compacted = compactJsonOutput(raw, 50_000)!;
    expect(compacted).toBeDefined();
    expect(compacted.mode).toBe("toon");
    expect(compacted.lossless).toBe(true);
    expect(compacted.text).toContain("records[40]{id,type,name,content,proxied,ttl}:");
    expect(compacted.text).toContain("dns-1,A,edge-1.example.com,203.0.113.1,true,300");
    expect(compacted.text).toContain("dns-40,A,edge-40.example.com,203.0.113.40,false,300");
    expect(Buffer.byteLength(compacted.text, "utf8")).toBeLessThan(Buffer.byteLength(raw, "utf8") * 0.45);
  });

  test("strips inline base64 image noise from firecrawl-like JSON while saving raw output", () => {
    const { dir, run } = createHarness(50_000);
    const svgBase64 = "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciPg==".repeat(60);
    const payload = JSON.stringify({
      success: true,
      data: {
        web: [
          {
            url: "https://example.com/docs",
            title: "Docs",
            description: `Overview\n![logo](data:image/svg+xml;base64,${svgBase64})\nKeep this important note.`,
          },
        ],
      },
    });
    const res = run({
      toolName: "mcp_fc_firecrawl_search",
      toolCallId: "fc-1",
      isError: false,
      content: [{ type: "text", text: payload }],
    })!;
    const out = res.content[0]!.text!;
    expect(out).toContain("[omitted inline image svg+xml,");
    expect(out).toContain("Keep this important note.");
    expect(out.length).toBeLessThan(payload.length * 0.3);
    expect(readFileSync(path.join(dir, "fc-1.txt"), "utf8")).toBe(payload);
  });

  test("SmartCrusher preserves first/last, 100% of error items, numeric outliers, and indexes full JSON in FTS5", async () => {
    const { dir, spillIndex, run } = createHarness(3_072);
    const events = Array.from({ length: 200 }, (_, i) => ({
      id: i + 1,
      node: `node-${(i % 10) + 1}`,
      status: i === 77 ? 502 : i === 133 ? 500 : 200,
      latency_ms: i === 95 ? 9850 : 24 + (i % 5),
      level: i === 77 || i === 133 ? "error" : "info",
      message: i === 77
        ? "ERR_UPSTREAM_TLS_RESET on ru-edge-07"
        : i === 133
          ? "CRITICAL_DB_POOL_EXHAUSTED"
          : `healthcheck ok tick ${i}`,
    }));
    const raw = JSON.stringify({ cluster: "prod-eu", events });
    expect(Buffer.byteLength(raw, "utf8")).toBeGreaterThan(20_000);

    const res = run({
      toolName: "mcp_cf_query_logs",
      toolCallId: "crush-1",
      isError: false,
      content: [{ type: "text", text: raw }],
    })!;
    const out = res.content[0]!.text!;
    expect(out).toContain("smart-crushed TOON");
    expect(out).toContain("ERR_UPSTREAM_TLS_RESET on ru-edge-07");
    expect(out).toContain("CRITICAL_DB_POOL_EXHAUSTED");
    expect(out).toContain("9850");
    expect(out).toContain("omitted");
    expect(out).toContain(SPILL_SEARCH_TOOL);
    expect(Buffer.byteLength(out, "utf8")).toBeLessThan(Buffer.byteLength(raw, "utf8") * 0.25);

    // 原文完整落盘，且单行大 JSON 已被切片进 FTS5，单轮即可搜回被折叠的中间普通条目
    expect(readFileSync(path.join(dir, "crush-1.txt"), "utf8")).toBe(raw);
    const search = spillIndex.search("tick 112", { spillId: "crush-1", maxTokens: 500 });
    expect(search.results.length).toBeGreaterThan(0);
    expect(search.results[0]!.content).toContain("healthcheck ok tick 112");
  });

  test("encodeToon preserves special characters safely without ambiguity", () => {
    const encoded = encodeToon({
      title: "a, b",
      empty: "",
      quoted: "true",
      rows: [
        { k: "a,1", v: "ok" },
        { k: "b", v: "null" },
      ],
    });
    expect(encoded).toContain('empty: ""');
    expect(encoded).toContain('quoted: "true"');
    expect(encoded).toContain('"a,1",ok');
    expect(encoded).toContain('b,"null"');
  });

  test("stripInlineBase64DataUris ignores short URIs and non-image text", () => {
    const short = "data:image/png;base64,abc123";
    expect(stripInlineBase64DataUris(short).strippedCount).toBe(0);
  });
});

describe("RTK shell & grep semantic filters", () => {
  test("extractSimpleShellCommand strips Set-Location/cd/encoding prefixes while rejecting compound pipelines", () => {
    expect(extractSimpleShellCommand("Set-Location -LiteralPath admin; bun test tests/a.test.ts")).toBe("bun test tests/a.test.ts");
    expect(extractSimpleShellCommand("[Console]::OutputEncoding=[Text.Encoding]::UTF8; cd C:/repo; git status")).toBe("git status");
    expect(extractSimpleShellCommand("set -eu; cd /opt/app; cargo test")).toBe("cargo test");
    expect(extractSimpleShellCommand("bun test; Get-Content tests.log")).toBeUndefined();
    expect(extractSimpleShellCommand("git status | Select-String foo")).toBeUndefined();
  });

  test("folds bun test passed output even when prefixed with Set-Location", () => {
    const passes = Array.from({ length: 80 }, (_, i) => `(pass) suite > case ${i} [1.0ms]`);
    const log = ["bun test v1.4.4", "", ...passes, "", " 80 pass", " 0 fail", "Ran 80 tests across 1 file."].join("\n");
    const folded = foldPassedTests("Set-Location -LiteralPath admin; bun test tests/api.test.ts", log, "C:/tmp/out.txt")!;
    expect(folded).toContain("[78 more passed]");
    expect(folded).toContain("80 pass");
    expect(folded.length).toBeLessThan(log.length * 0.25);
  });

  test("compacts verbose git status losslessly", () => {
    const raw = [
      "On branch main",
      "Your branch is up to date with 'origin/main'.",
      "",
      "Changes not staged for commit:",
      '  (use "git add <file>..." to update what will be committed)',
      '  (use "git restore <file>..." to discard changes in working directory)',
      "\tmodified:   apps/agent-runtime/src/mcp-output-limit.ts",
      "\tmodified:   apps/agent-runtime/src/output-spill-index.ts",
      "",
      "Untracked files:",
      '  (use "git add <file>..." to include in what will be committed)',
      "\tapps/agent-runtime/src/toon-encoder.ts",
      "",
      'no changes added to commit (use "git add" and/or "git commit -a")',
    ].join("\n");
    const compacted = compactGitStatus("git -C C:/repo status", raw)!;
    expect(compacted).toBeDefined();
    expect(compacted).toContain("On branch main");
    expect(compacted).toContain("apps/agent-runtime/src/mcp-output-limit.ts");
    expect(compacted).toContain("apps/agent-runtime/src/toon-encoder.ts");
    expect(compacted).not.toContain('use "git add');
    expect(compacted.length).toBeLessThan(raw.length * 0.7);
  });

  test("groups grep/rg output by file path (including Windows drive paths) and protects minified lines", () => {
    const repeated = Array.from({ length: 12 }, (_, i) =>
      `C:/Users/demo/project/apps/agent-runtime/src/memory/memory-consolidator.ts:${i + 10}: const item${i} = compute(${i});`,
    );
    const minified = `apps/desktop/binaries/qone-runtime.mjs:31071:${"var x=1;".repeat(500)}`;
    const raw = [...repeated, minified].join("\n");
    const grouped = compactGrepOutput(raw)!;
    expect(grouped).toBeDefined();
    expect(grouped.groupedFiles).toBe(2);
    expect(grouped.truncatedLongLines).toBe(1);
    expect(grouped.text).toContain("C:/Users/demo/project/apps/agent-runtime/src/memory/memory-consolidator.ts:\n  10: const item0");
    expect(grouped.text).toContain("[line truncated: 4000 chars]");
    expect(grouped.text.length).toBeLessThan(raw.length * 0.35);
  });

  test("strips ANSI escape codes and overwrites progress bar frames", () => {
    const raw = "\x1b[32mBuilding...\x1b[0m\n10% [==  ]\r50% [====]\r100% [====] Done!\n";
    const res = stripTerminalNoise(raw);
    expect(res.changed).toBe(true);
    expect(res.text).toBe("Building...\n100% [====] Done!\n");
  });

  test("unwraps and filters server_exec stdout while keeping structuredContent intact", () => {
    const { run } = createHarness(8_192);
    const grepLines = Array.from({ length: 25 }, (_, i) =>
      `web/components/dashboard/wangsu-panel-auto.ts:${100 + i}:   <div class="ws-stat" data-id="${i}">value</div>`,
    ).join("\n");
    const structured = { exit_code: 0, stdout: grepLines, stderr: "" };
    const rawJson = JSON.stringify(structured);
    const res = run({
      toolName: "server_exec",
      toolCallId: "ssh-1",
      input: { server: "prod", command: "grep -nE 'ws-stat' web/components/dashboard/wangsu-panel-auto.ts" },
      isError: false,
      content: [{ type: "text", text: rawJson }],
      structuredContent: structured,
    })!;
    expect(res).toBeDefined();
    expect(res.structuredContent).toBe(structured);
    expect(res.content[0]!.text!).toContain("[exit_code=0]");
    expect(res.content[0]!.text!).toContain("web/components/dashboard/wangsu-panel-auto.ts:");
    expect(res.content[0]!.text!.length).toBeLessThan(rawJson.length * 0.55);
  });

  test("never touches read/edit tools, errored results, or nested codemode sub-calls", () => {
    const { run } = createHarness(512);
    const bigJson = JSON.stringify(Array.from({ length: 30 }, (_, i) => ({ id: i, name: `item-${i}` })));
    expect(run({ toolName: "read", toolCallId: "r1", isError: false, content: [{ type: "text", text: bigJson }] })).toBeUndefined();
    expect(run({ toolName: "server_read_file", toolCallId: "r2", isError: false, content: [{ type: "text", text: bigJson }] })).toBeUndefined();
    expect(run({ toolName: "grep", toolCallId: "g1", isError: true, content: [{ type: "text", text: bigJson }] })).toBeUndefined();
    expect(run({ toolName: "mcp_fc_search", toolCallId: "m1", parentToolCallId: "cm-1", isError: false, content: [{ type: "text", text: bigJson }] })).toBeUndefined();
  });

  test("compactBrowserState strips empty wrapper tags losslessly while preserving interactive elements and text", () => {
    const wrappers = Array.from({ length: 12 }, (_, i) => `${"  ".repeat(i + 2)}<div />`).join("\n");
    const raw = [
      "URL: https://example.com/",
      "title: Example",
      "viewport: 1280x800",
      "---",
      "<body />",
      "  <svg />",
      "  <div id=header />",
      wrappers,
      `${"  ".repeat(14)}[2]<a href=/login />`,
      `${"  ".repeat(15)}Sign in now`,
      wrappers,
      `${"  ".repeat(14)}[3]<button />`,
      `${"  ".repeat(15)}Submit`,
    ].join("\n");
    const compacted = compactBrowserState(raw)!;
    expect(compacted).toBeDefined();
    expect(compacted).toContain("URL: https://example.com/");
    expect(compacted).toContain("<div id=header />");
    expect(compacted).toContain("[2]<a href=/login />");
    expect(compacted).toContain("Sign in now");
    expect(compacted).toContain("[3]<button />");
    expect(compacted).not.toContain("<svg />");
    expect(compacted.length).toBeLessThan(raw.length * 0.5);
  });
});
