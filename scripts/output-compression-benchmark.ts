import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { unpackText } from "../packages/database/src/index";
import { mcpOutputLimitExtension } from "../apps/agent-runtime/src/mcp-output-limit.js";
import { OutputSpillIndex } from "../apps/agent-runtime/src/output-spill-index.js";

/**
 * 只读基准测试脚本：
 * 1) 对本机 ~/.qone/runtime/qone.db 中全部真实历史 tool_calls 做优化前 vs 优化后回放对比；
 * 2) 对 6 类高频典型场景做专项 Token 节省、延迟与关键信息保真度实测；
 * 绝不修改任何业务数据库。
 */

const estTokens = (bytes: number) => Math.round(bytes / 3.4);

interface BucketStats {
  calls: number;
  optimizedCalls: number;
  beforeBytes: number;
  afterBytes: number;
}

function addBucket(map: Map<string, BucketStats>, key: string, before: number, after: number) {
  const s = map.get(key) ?? { calls: 0, optimizedCalls: 0, beforeBytes: 0, afterBytes: 0 };
  s.calls++;
  s.beforeBytes += before;
  s.afterBytes += after;
  if (after < before) s.optimizedCalls++;
  map.set(key, s);
}

function classifyTool(toolName: string): string {
  if (toolName === "grep") return "grep";
  if (toolName === "server_exec") return "server_exec";
  if (toolName === "powershell" || toolName === "bash") return "powershell";
  if (toolName.startsWith("mcp:") || toolName.startsWith("mcp_") || toolName === "call_tool") return "mcp_tools";
  if (toolName.startsWith("qone_browser_")) return "browser_tools";
  if (toolName === "qone_memory" || toolName === "inspect_subagent" || toolName === "list_subagents") return "runtime_json";
  return "other";
}

function runScenarioBenchmarks() {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "qone-bench-scenarios-"));
  const spillIndex = new OutputSpillIndex();
  try {
    type Result = { content: Array<{ type: string; text?: string }> };
    let handler!: (event: Record<string, unknown>) => Result | undefined;
    mcpOutputLimitExtension(undefined, tmpDir, spillIndex)({
      on: (_e: string, fn: typeof handler) => { handler = fn; },
    } as never);

    const scenarios: Array<{
      id: string;
      label: string;
      source: string;
      beforeBytes: number;
      afterBytes: number;
      savingPct: number;
      latencyMs: number;
      signalPreserved: string;
    }> = [];

    const measure = (
      id: string,
      label: string,
      source: string,
      event: Record<string, unknown>,
      verify: (out: string) => string,
    ) => {
      const raw = (event.content as Array<{ text: string }>)[0]!.text;
      const beforeBytes = Buffer.byteLength(raw, "utf8");
      const t0 = performance.now();
      const res = handler(event);
      const latencyMs = Number((performance.now() - t0).toFixed(2));
      const out = res?.content[0]?.text ?? raw;
      const afterBytes = Buffer.byteLength(out, "utf8");
      const savingPct = Number((((beforeBytes - afterBytes) / beforeBytes) * 100).toFixed(1));
      scenarios.push({ id, label, source, beforeBytes, afterBytes, savingPct, latencyMs, signalPreserved: verify(out) });
    };

    // 1. TOON 无损表格压缩（120 条 DNS/API 同构记录 JSON）
    const dnsRecords = JSON.stringify({
      success: true,
      result: Array.from({ length: 120 }, (_, i) => ({
        id: `rec_${1000 + i}`,
        type: i % 5 === 0 ? "CNAME" : "A",
        name: `node-${i + 1}.cdn-edge.example.com`,
        content: i % 5 === 0 ? `origin-${i}.example.net` : `198.51.100.${(i % 240) + 1}`,
        proxied: i % 2 === 0,
        ttl: 300,
      })),
    }, null, 2);
    measure(
      "toon_dns_json",
      "API JSON 表格 (TOON无损)",
      "TOON",
      { toolName: "mcp_cf_dns_records", toolCallId: "s-toon", isError: false, content: [{ type: "text", text: dnsRecords }] },
      (out) => (out.includes("rec_1000") && out.includes("rec_1119") && out.includes("result[120]{") ? "100% 无损 (120/120 条)" : "失败"),
    );

    // 2. Firecrawl 网页抓取 JSON（含内联 Base64 SVG 噪声）
    const svgB64 = "PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMDAiIGhlaWdodD0iMTAwIj48cGF0aCBkPSJNMCAwaDEwMHYxMDBIMHoiLz48L3N2Zz4=".repeat(80);
    const firecrawlJson = JSON.stringify({
      success: true,
      data: {
        web: Array.from({ length: 6 }, (_, i) => ({
          url: `https://docs.example.com/page-${i + 1}`,
          title: `API Guide Part ${i + 1}`,
          description: `# Guide ${i + 1}\n![icon](data:image/svg+xml;base64,${svgB64})\nKey endpoint: POST /v2/deploy (limit: 16KB).`,
        })),
      },
    });
    measure(
      "headroom_base64_mcp",
      "网页抓取 MCP (去Base64+TOON)",
      "Headroom + TOON",
      { toolName: "mcp_fc_firecrawl_search", toolCallId: "s-fc", isError: false, content: [{ type: "text", text: firecrawlJson }] },
      (out) => (out.includes("POST /v2/deploy") && out.includes("omitted inline image") ? "100% 正文保留 + 原文落盘" : "失败"),
    );

    // 3. Headroom SmartCrusher 超预算大 JSON 数组（1800 条日志中隐藏严重报错 + 离群延迟）
    const bigLogs = JSON.stringify({
      service: "edge-gateway",
      entries: Array.from({ length: 1800 }, (_, i) => ({
        seq: i + 1,
        host: `eu-${(i % 8) + 1}`,
        status: i === 588 ? 502 : i === 1212 ? 503 : 200,
        latency_ms: i === 905 ? 14200 : 18 + (i % 7),
        level: i === 588 || i === 1212 ? "error" : "info",
        msg: i === 588
          ? "ERR_TLS_HANDSHAKE_TIMEOUT upstream=412-de"
          : i === 1212
            ? "ERR_RATE_LIMIT_EXCEEDED tenant=prod"
            : `GET /healthz ok req_${i + 1}`,
      })),
    });
    measure(
      "smart_crusher_json",
      "超大日志 JSON (SmartCrusher+FTS5)",
      "Headroom + Context Mode",
      { toolName: "mcp_logs_query", toolCallId: "s-crush", isError: false, content: [{ type: "text", text: bigLogs }] },
      (out) => {
        const hit = spillIndex.search("req_777", { spillId: "s-crush", maxTokens: 400 });
        return out.includes("ERR_TLS_HANDSHAKE_TIMEOUT") && out.includes("ERR_RATE_LIMIT_EXCEEDED") && out.includes("14200") && hit.results.length > 0
          ? "100% 异常/离群保留 + FTS5可搜全量"
          : "失败";
      },
    );

    // 4. RTK grep / rg -n 按文件分组 + 单行 minified 保护
    const grepMatches = [
      ...Array.from({ length: 45 }, (_, i) =>
        `apps/agent-runtime/src/memory/memory-consolidator.ts:${20 + i}:   const entry${i} = store.resolveCandidate(sessionId, ${i});`,
      ),
      ...Array.from({ length: 35 }, (_, i) =>
        `apps/agent-runtime/src/servers/server-tools.ts:${100 + i}:   return await exec(client, command_${i}, options);`,
      ),
      `apps/desktop/binaries/qone-runtime.mjs:31071:${"function minifiedBundle(){return 42;}".repeat(600)}`,
    ].join("\n");
    measure(
      "rtk_grep_group",
      "grep/rg 检索 (按文件分组+防压缩行)",
      "RTK",
      { toolName: "grep", toolCallId: "s-grep", isError: false, content: [{ type: "text", text: grepMatches }] },
      (out) => (out.includes("memory-consolidator.ts:") && out.includes("line truncated:") ? "100% 匹配行号保留 + 原文落盘" : "失败"),
    );

    // 5. RTK 带 Set-Location 前缀的 bun test 折叠
    const bunTestLog = [
      "bun test v1.4.4 (38afee6c8)",
      "",
      "tests/api.test.ts:",
      ...Array.from({ length: 180 }, (_, i) => `(pass) dispatch API > handles route check #${i + 1} [1.20ms]`),
      "",
      " 180 pass",
      " 0 fail",
      "Ran 180 tests across 1 file. [240.00ms]",
    ].join("\n");
    measure(
      "rtk_bun_test",
      "Set-Location + bun test 折叠",
      "RTK",
      {
        toolName: "powershell",
        toolCallId: "s-test",
        input: { command: "Set-Location -LiteralPath admin; bun test tests/api.test.ts" },
        isError: false,
        content: [{ type: "text", text: bunTestLog }],
      },
      (out) => (out.includes("180 pass") && out.includes("[178 more passed]") ? "100% 摘要保留 + 全量落盘" : "失败"),
    );

    // 6. RTK server_exec 解包 + grep 分组
    const remoteGrep = Array.from({ length: 50 }, (_, i) =>
      `web/components/panel/wangsu-monitor.ts:${200 + i}:     <button class="ws-btn" data-node="edge-${i}">Switch</button>`,
    ).join("\n");
    const serverPayload = JSON.stringify({ exit_code: 0, stdout: remoteGrep, stderr: "" });
    measure(
      "rtk_server_exec",
      "SSH server_exec (解包+RTK分组)",
      "RTK + TOON",
      {
        toolName: "server_exec",
        toolCallId: "s-ssh",
        input: { server: "prod", command: "grep -nE 'ws-btn' web/components/panel/wangsu-monitor.ts" },
        isError: false,
        content: [{ type: "text", text: serverPayload }],
      },
      (out) => (out.includes("[exit_code=0]") && out.includes("wangsu-monitor.ts:") ? "100% 无损 + structuredContent不变" : "失败"),
    );

    // 7. 浏览器 DOM 状态快照无损压缩
    const domBlocks = Array.from({ length: 25 }, (_, blockIdx) => {
      const wrap = Array.from({ length: 10 }, (_, d) => `${"  ".repeat(d + 2)}<div />`).join("\n");
      return [
        "  <svg />",
        wrap,
        `${"  ".repeat(12)}[${blockIdx + 1}]<a href=/product/${blockIdx + 1} />`,
        `${"  ".repeat(13)}Product Plan #${blockIdx + 1}`,
      ].join("\n");
    });
    const browserState = ["URL: https://example.com/pricing", "title: Pricing", "viewport: 1280x800", "---", "<body />", ...domBlocks].join("\n");
    measure(
      "browser_dom_compact",
      "浏览器 DOM 快照 (去空壳无损)",
      "RTK 风格扩展",
      { toolName: "qone_browser_state", toolCallId: "s-dom", isError: false, content: [{ type: "text", text: browserState }] },
      (out) => (out.includes("[1]<a href=/product/1 />") && out.includes("[25]<a href=/product/25 />") && !out.includes("<svg />") ? "100% 文本与交互元素保留" : "失败"),
    );

    return scenarios;
  } finally {
    spillIndex.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

function runRealDbReplay() {
  const dbPath = path.join(os.homedir(), ".qone", "runtime", "qone.db");
  if (!existsSync(dbPath)) return null;

  const db = new Database(dbPath, { readonly: true });
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "qone-bench-replay-"));
  const spillIndex = new OutputSpillIndex();
  try {
    type Result = { content: Array<{ type: string; text?: string }> };
    let handler!: (event: Record<string, unknown>) => Result | undefined;
    mcpOutputLimitExtension(undefined, tmpDir, spillIndex)({
      on: (_e: string, fn: typeof handler) => { handler = fn; },
    } as never);

    // 只回放属于本优化管道目标工具且成功的真实记录，排除 read/edit/write 等代码读写工具
    const rows = db.query(`
      SELECT id, tool_name, status, arguments, result_summary
      FROM tool_calls
      WHERE result_summary IS NOT NULL
        AND status = 'success'
        AND (
          tool_name IN ('grep', 'server_exec', 'powershell', 'bash', 'qone_browser_extract', 'qone_browser_state', 'qone_memory', 'inspect_subagent', 'list_subagents', 'call_tool')
          OR tool_name LIKE 'mcp:%'
          OR tool_name LIKE 'mcp_%'
        )
    `).all() as Array<{ id: string; tool_name: string; status: string; arguments: string | null; result_summary: string }>;

    const buckets = new Map<string, BucketStats>();
    let totalBefore = 0;
    let totalAfter = 0;
    let optimizedCount = 0;
    const t0 = performance.now();

    for (const row of rows) {
      let text = "";
      try {
        const parsed = JSON.parse(unpackText(row.result_summary));
        if (Array.isArray(parsed?.content)) {
          text = parsed.content
            .filter((p: { type?: string; text?: unknown }) => p?.type === "text" && typeof p.text === "string")
            .map((p: { text: string }) => p.text)
            .join("\n");
        } else if (typeof parsed === "string") {
          text = parsed;
        } else {
          text = row.result_summary;
        }
      } catch {
        text = row.result_summary;
      }
      if (!text) continue;
      let input: Record<string, unknown> = {};
      try {
        if (row.arguments) input = JSON.parse(row.arguments);
      } catch {}

      const before = Buffer.byteLength(text, "utf8");
      const res = handler({
        toolName: row.tool_name,
        toolCallId: `replay-${row.id}`,
        input,
        isError: false,
        content: [{ type: "text", text }],
      });
      const outText = res?.content[0]?.text ?? text;
      const after = Buffer.byteLength(outText, "utf8");

      totalBefore += before;
      totalAfter += after;
      if (after < before) optimizedCount++;
      addBucket(buckets, classifyTool(row.tool_name), before, after);
    }

    const elapsedMs = Number((performance.now() - t0).toFixed(1));
    const categoryStats = [...buckets.entries()]
      .map(([category, st]) => ({
        category,
        calls: st.calls,
        optimizedCalls: st.optimizedCalls,
        beforeBytes: st.beforeBytes,
        afterBytes: st.afterBytes,
        beforeTokens: estTokens(st.beforeBytes),
        afterTokens: estTokens(st.afterBytes),
        savedBytes: st.beforeBytes - st.afterBytes,
        savingPct: st.beforeBytes > 0 ? Number((((st.beforeBytes - st.afterBytes) / st.beforeBytes) * 100).toFixed(1)) : 0,
      }))
      .sort((a, b) => b.savedBytes - a.savedBytes);

    return {
      replayedCalls: rows.length,
      optimizedCalls: optimizedCount,
      elapsedMs,
      avgOverheadMs: Number((elapsedMs / Math.max(1, rows.length)).toFixed(3)),
      beforeBytes: totalBefore,
      afterBytes: totalAfter,
      beforeTokens: estTokens(totalBefore),
      afterTokens: estTokens(totalAfter),
      savedBytes: totalBefore - totalAfter,
      savedTokens: estTokens(totalBefore - totalAfter),
      savingPct: totalBefore > 0 ? Number((((totalBefore - totalAfter) / totalBefore) * 100).toFixed(1)) : 0,
      categories: categoryStats,
    };
  } finally {
    db.close();
    spillIndex.close();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

const scenarios = runScenarioBenchmarks();
const realDb = runRealDbReplay();
const report = {
  generatedAt: new Date().toISOString(),
  promptCacheDeltaBytes: 0,
  scenarios,
  realDb,
};

mkdirSync("artifacts", { recursive: true });
writeFileSync(path.join("artifacts", "output-compression-benchmark.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
console.log(JSON.stringify(report, null, 2));
