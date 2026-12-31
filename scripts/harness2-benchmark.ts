import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { unpackText } from "../packages/database/src/index";
import { auditInstalledSkills, measureHarness, ALWAYS_ON_BUDGET_BYTES } from "../apps/agent-runtime/src/harness-surface";
import { createResourceLoader } from "../apps/agent-runtime/src/skills";
import { SYSTEM_PROMPT_MODULES } from "../apps/agent-runtime/src/system-prompt";
import { contrastPairs, EXPERIENCE_MIN_PAIRS, renderContrasts, type TrajectoryCall } from "../apps/agent-runtime/src/memory/memory-experience";
import { subagentContextHandoff, SUBAGENT_INLINE_CONTEXT } from "../apps/agent-runtime/src/subagents";
import { createSelectTool } from "../apps/agent-runtime/src/subagent-select";
import { applyToolExposure } from "../apps/agent-runtime/src/tool-exposure";

// Read-only comparison on this machine's real Qone data. Nothing in ~/.qone is modified;
// handoff files are written to a temporary directory that is removed at the end.
const chars = (text: string) => Array.from(text).length;
const bytes = (text: string) => Buffer.byteLength(text, "utf8");
const quantile = (sorted: number[], p: number) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]! : 0;
const sum = (values: number[]) => values.reduce((a, b) => a + b, 0);
const tokens = (n: number) => Math.round(n / 3.2);

const dbPath = path.join(os.homedir(), ".qone", "runtime", "qone.db");
if (!existsSync(dbPath)) throw new Error(`no local database at ${dbPath}`);
const db = new Database(dbPath, { readonly: true });
const temp = mkdtempSync(path.join(os.tmpdir(), "qone-h2-bench-"));

try {
  // 1. Subagent handoff: every recorded root dispatch, replayed with its real parent context (last 20 messages).
  const dispatches = db.query(`SELECT s.run_id AS id, s.parent_session_id AS sid, r.started_at AS at FROM subagent_runs s JOIN runs r ON r.id = s.run_id WHERE s.parent_subagent_id IS NULL AND s.context_mode = 'snapshot'`).all() as { id: string; sid: string; at: number }[];
  const before: number[] = [], after: number[] = [];
  let spilled = 0, lossless = 0;
  for (const { id, sid, at } of dispatches) {
    const rows = db.query(`SELECT role, content FROM messages WHERE session_id = ? AND created_at <= ? ORDER BY created_at, rowid`).all(sid, at) as { role: string; content: string }[];
    const context = rows.slice(-20).map((m) => `${m.role}: ${m.content}`).join("\n\n");
    const file = path.join(temp, "handoff", `${id}.md`);
    const handoff = subagentContextHandoff(context, file);
    before.push(chars(context.trim()));
    after.push(chars(handoff));
    if (existsSync(file)) {
      spilled++;
      if (readFileSync(file, "utf8") === `${context.trim()}\n`) lossless++;
    }
  }
  before.sort((a, b) => a - b); after.sort((a, b) => a - b);

  // 2. Procedure learning: contrasts in every recorded conversation.
  const sessions = db.query(`SELECT id, workspace_id AS ws FROM sessions`).all() as { id: string; ws: string | null }[];
  let eligible = 0, withAnyFailure = 0, pairsTotal = 0;
  const inputs: number[] = [];
  for (const { id, ws } of sessions) {
    const calls = db.query(`SELECT t.tool_name AS tool, t.status, t.arguments AS args, t.result_summary AS result, t.run_id AS runId FROM tool_calls t JOIN runs r ON r.id = t.run_id WHERE r.session_id = ? ORDER BY t.started_at`).all(id).map((row: any) => ({ ...row, result: row.result === null ? null : unpackText(row.result) })) as TrajectoryCall[];
    if (calls.some((c) => c.status === "failed")) withAnyFailure++;
    const pairs = contrastPairs(calls);
    pairsTotal += pairs.length;
    if (ws && pairs.length >= EXPERIENCE_MIN_PAIRS) {
      eligible++;
      inputs.push(chars(renderContrasts(pairs.slice(-12))));
    }
  }

  // 3. Always-on surface from the real loader: Qone preamble, Qone.md, AGENTS.md, installed skills.
  const cwd = process.cwd();
  const { loader } = await createResourceLoader(cwd);
  const skills = loader.getSkills().skills;
  const options = {
    customPrompt: loader.getSystemPrompt() ?? "", appendSystemPrompt: loader.getAppendSystemPrompt().join("\n\n"),
    contextFiles: loader.getAgentsFiles().agentsFiles, skills, cwd, sections: {},
    selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [],
  };
  const surface = measureHarness(options, [options.customPrompt, options.appendSystemPrompt, ...options.contextFiles.map((f) => f.content)].join("\n\n"));
  const loaderBytes = sum(surface.components.map((c) => c.bytes));
  const preambleGuarded = bytes(SYSTEM_PROMPT_MODULES.map((m) => m.content).join("\n\n"));
  const brokenSkills = auditInstalledSkills(skills);

  // 4. Best-of-N tool: declared vs deferred cost per request.
  const select = createSelectTool({ query: () => undefined, check: () => {}, complete: async () => ({ text: "" }) });
  const declaredBytes = bytes(JSON.stringify({ name: select.name, description: select.description, parameters: select.parameters }));
  const loadout = applyToolExposure([select]);
  const namespaceBytes = bytes(loadout.namespaces);

  const report = {
    generatedAt: new Date().toISOString(),
    subagentHandoff: {
      dispatches: dispatches.length, inlineLimitChars: SUBAGENT_INLINE_CONTEXT,
      before: { p50: quantile(before, 0.5), p90: quantile(before, 0.9), max: before.at(-1) ?? 0, total: sum(before) },
      after: { p50: quantile(after, 0.5), p90: quantile(after, 0.9), max: after.at(-1) ?? 0, total: sum(after) },
      spilled, lossless,
    },
    experience: { sessions: sessions.length, withAnyFailure, contrastPairs: pairsTotal, eligibleSessions: eligible,
      reflectionInputChars: { p50: quantile(inputs.sort((a, b) => a - b), 0.5), max: inputs.at(-1) ?? 0 } },
    surface: { budget: ALWAYS_ON_BUDGET_BYTES, preambleGuardedBytes: preambleGuarded, loaderBytes, components: surface.components, brokenSkills },
    selection: { declaredSchemaBytes: declaredBytes, deferredNamespaceBytes: namespaceBytes, exposure: (loadout.tools[0] as { exposure?: string }).exposure },
  };
  mkdirSync("artifacts", { recursive: true });
  writeFileSync(path.join("artifacts", "harness2-benchmark.json"), `${JSON.stringify(report, null, 2)}\n`);

  const h = report.subagentHandoff;
  const pct = (a: number, b: number) => `${(((b - a) / a) * 100).toFixed(1)}%`;
  console.log(`\n| 指标 | 优化前 | 优化后 | 变化 |\n|---|---|---|---|`);
  console.log(`| 子代理首条消息里的父上下文 p50（字符） | ${h.before.p50} | ${h.after.p50} | ${pct(h.before.p50, h.after.p50)} |`);
  console.log(`| 子代理首条消息里的父上下文 p90（字符） | ${h.before.p90} | ${h.after.p90} | ${pct(h.before.p90, h.after.p90)} |`);
  console.log(`| 子代理首条消息里的父上下文最大值（字符） | ${h.before.max} | ${h.after.max} | ${pct(h.before.max, h.after.max)} |`);
  console.log(`| ${h.dispatches} 次真实派发合计（约 token） | ${tokens(h.before.total)} | ${tokens(h.after.total)} | ${pct(h.before.total, h.after.total)} |`);
  console.log(`| 落盘派发 / 落盘内容与原文一致 | - | ${h.spilled} / ${h.lossless} | |`);
  console.log(`| 能从对比中学流程的会话（≥${EXPERIENCE_MIN_PAIRS} 组对比） | 0 | ${eligible} / ${sessions.length} | |`);
  console.log(`| 常驻内容纳入统计的部分 | system-prompts ${preambleGuarded}B | 全部组件，加载器层 ${loaderBytes}B | |`);
  console.log(`| 已装技能引用了不存在的文件 | 未检查 | ${brokenSkills.length} 个 | |`);
  console.log(`| 择优工具每次请求的常驻成本（字节） | - | ${namespaceBytes}（声明则 ${declaredBytes}） | |`);
  console.log(`\nfull report: artifacts/harness2-benchmark.json`);
} finally {
  db.close();
  rmSync(temp, { recursive: true, force: true });
}
