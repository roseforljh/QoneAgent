import { expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";
import { PiAdapter } from "../src/pi-adapter.js";
import { SPILL_SEARCH_TOOL } from "../src/output-spill-index.js";

function toolResultText(message: { content?: unknown } | undefined): string {
  if (!message) return "";
  if (typeof message.content === "string") return message.content;
  if (!Array.isArray(message.content)) return "";
  return message.content
    .filter((p): p is { type: string; text: string } => Boolean(p && typeof p === "object" && (p as { type?: string }).type === "text" && typeof (p as { text?: unknown }).text === "string"))
    .map((p) => p.text)
    .join("\n");
}

test("PiAdapter E2E: grep grouping + Set-Location bun test fold + FTS5 spill search + powershell TOON + lossless read + stable prompt cache", async () => {
  const root = mkdtempSync(join(tmpdir(), "qone-compress-e2e-"));
  const previous = process.env.QONE_DATA_DIR;
  process.env.QONE_DATA_DIR = join(root, "data");
  const faux = fauxProvider({ provider: "qone-compress", models: [{ id: "test" }] });
  const adapter = new PiAdapter(() => {});
  const seenToolResults: string[] = [];
  const seenSystemPrompts: string[] = [];

  try {
    const repeatedFile = Array.from({ length: 18 }, (_, i) => `export const markerRow${i} = "MATCH_TOKEN_E2E_${i}";`).join("\n");
    writeFileSync(join(root, "alpha-service-handler.ts"), `${repeatedFile}\n`, "utf8");

    // 在子目录构造真实可运行的 bun test 用例（60 条通过，中间埋藏唯一标识，验证 Set-Location 前缀折叠 + FTS5 召回）
    const subDir = join(root, "subpkg");
    mkdirSync(subDir, { recursive: true });
    const testCases = Array.from({ length: 60 }, (_, i) => {
      const name = i === 36 ? "handles UNIQUE_CASE_37_SIGNAL route" : `handles routine case #${i + 1}`;
      return `test(${JSON.stringify(name)}, () => { expect(${i}).toBe(${i}); });`;
    }).join("\n");
    writeFileSync(join(subDir, "sample.test.ts"), `import { expect, test } from "bun:test";\n${testCases}\n`, "utf8");

    const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
    runtime.registerNativeProvider(faux.provider);
    Object.assign(adapter, { modelRuntime: runtime });

    faux.setResponses([
      // 第 1 轮：真实 grep 工具 -> RTK 按文件分组
      (ctx) => {
        seenSystemPrompts.push(ctx.systemPrompt ?? "");
        return fauxAssistantMessage(fauxToolCall("grep", { pattern: "MATCH_TOKEN_E2E", path: root }));
      },
      // 第 2 轮：真实 powershell 执行 Set-Location + bun test -> RTK 前缀剥离折叠 + 自动写入 FTS5
      (ctx) => {
        seenSystemPrompts.push(ctx.systemPrompt ?? "");
        seenToolResults.push(toolResultText(ctx.messages.at(-1)));
        return fauxAssistantMessage(fauxToolCall("powershell", { command: "Set-Location -LiteralPath subpkg; bun test sample.test.ts" }));
      },
      // 第 3 轮：通过真实延迟工具 qone_spill_search 从 FTS5 索引单轮召回被折叠的第 37 条测试名
      (ctx) => {
        seenSystemPrompts.push(ctx.systemPrompt ?? "");
        seenToolResults.push(toolResultText(ctx.messages.at(-1)));
        return fauxAssistantMessage(
          fauxToolCall("call_tool", {
            name: SPILL_SEARCH_TOOL,
            arguments: { query: "UNIQUE_CASE_37_SIGNAL", max_tokens: 600 },
          }),
        );
      },
      // 第 4 轮：真实 powershell 输出 30 条同构 JSON -> 无损 TOON 表格自动压缩
      (ctx) => {
        seenSystemPrompts.push(ctx.systemPrompt ?? "");
        seenToolResults.push(toolResultText(ctx.messages.at(-1)));
        const psCmd = "ConvertTo-Json -Depth 4 -InputObject @{ ok = $true; nodes = (1..30 | ForEach-Object { @{ id = \"n$_\"; region = 'eu-west'; status = 'healthy'; latency = (10 + $_) } }) }";
        return fauxAssistantMessage(fauxToolCall("powershell", { command: psCmd }));
      },
      // 第 5 轮：真实 read 读取源码文件 -> 验证绝不被压缩篡改
      (ctx) => {
        seenSystemPrompts.push(ctx.systemPrompt ?? "");
        seenToolResults.push(toolResultText(ctx.messages.at(-1)));
        return fauxAssistantMessage(fauxToolCall("read", { path: join(root, "alpha-service-handler.ts") }));
      },
      // 第 6 轮：收尾
      (ctx) => {
        seenSystemPrompts.push(ctx.systemPrompt ?? "");
        seenToolResults.push(toolResultText(ctx.messages.at(-1)));
        return fauxAssistantMessage(fauxText("All verified."));
      },
    ]);

    await adapter.run("compress-e2e", "Verify compression pipeline end-to-end", {
      cwd: root,
      model: "qone-compress/test",
      permissionMode: "full",
    }, () => {});

    expect(seenToolResults).toHaveLength(5);

    // 1. grep：按文件分组
    const grepResult = seenToolResults[0]!;
    expect(grepResult).toContain("alpha-service-handler.ts:\n  1: export const markerRow0");
    expect(grepResult).not.toContain("alpha-service-handler.ts:17:");

    // 2. Set-Location + bun test：折叠中间 58 条通过项并附 Full output 落盘路径
    const bunTestResult = seenToolResults[1]!;
    expect(bunTestResult).toContain("[58 more passed]");
    expect(bunTestResult).toContain("60 pass");
    expect(bunTestResult).toContain("[Full output:");
    expect(bunTestResult).not.toContain("UNIQUE_CASE_37_SIGNAL");

    // 3. qone_spill_search：从 FTS5 索引单轮找回被折叠的中间测试名
    const spillSearchResult = seenToolResults[2]!;
    expect(spillSearchResult).toContain("UNIQUE_CASE_37_SIGNAL");

    // 4. powershell JSON：无损 TOON 表头编码，完整保留 30 条记录
    const toonResult = seenToolResults[3]!;
    expect(toonResult).toContain("nodes[30]{");
    expect(toonResult).toContain("n1");
    expect(toonResult).toContain("n30");

    // 5. read：原样透传源码
    const readResult = seenToolResults[4]!;
    expect(readResult).toContain('export const markerRow0 = "MATCH_TOKEN_E2E_0";');
    expect(readResult).toContain('export const markerRow17 = "MATCH_TOKEN_E2E_17";');

    // 6. 跨 6 轮系统提示词字节级一致，提示缓存零破坏
    expect(seenSystemPrompts.length).toBe(6);
    for (let i = 1; i < seenSystemPrompts.length; i++) {
      expect(seenSystemPrompts[i]).toBe(seenSystemPrompts[0]);
    }
  } finally {
    await adapter.disposeSession("compress-e2e");
    if (previous === undefined) delete process.env.QONE_DATA_DIR;
    else process.env.QONE_DATA_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  }
}, 45_000);
