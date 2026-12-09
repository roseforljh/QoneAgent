import { strict as assert } from "node:assert";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { ConfigFile, ExecutionIncidentRepo, ExecutionLessonRepo, ExecutionUsageRepo, MessageRepo, PermissionRepo, PreferencesRepo, RunRepo, SessionRepo, SettingsRepo, WorkspaceRepo, openDb } from "../packages/database/src/index";
import { SequencedEventJournal } from "../packages/shared/src/event-bus";
import { persistedToolResult, type RuntimeEvent, type SubagentRunInfo } from "../packages/protocol/src/index";
import { createSubagentPublisher } from "../apps/agent-runtime/src/subagent-publisher";
import { hybridSearch, type RetrievalDocument } from "../apps/agent-runtime/src/memory/memory-retrieval";
import { SideConversationService } from "../apps/agent-runtime/src/side-conversation";
import { ExecutionStats } from "../apps/agent-runtime/src/execution-stats";
import { ExecutionRecorder } from "../apps/agent-runtime/src/execution-recorder";
import { assistantMessageContent } from "../apps/desktop/src/lib/assistant-message-parts";
import { contentFingerprint } from "../apps/desktop/src/lib/content-fingerprint";
import { createMessageConverter, type MessageConversionContext } from "../apps/desktop/src/lib/runtime-message-converter";
import { measureConversationRail } from "../apps/desktop/src/lib/conversation-rail-layout";
import { splitMarkdownBlocks, type MarkdownBlockState } from "../apps/desktop/src/lib/markdown-blocks";
import { emptySessionState, switchSessionState } from "../apps/desktop/src/lib/session-execution-state";
import { toolDiffStats } from "../apps/desktop/src/components/assistant-ui/tool-presentation";
import { collectEvictableIdleSessions } from "../apps/agent-runtime/src/session-lru";
import type { AgentState, ChatMessage } from "../apps/desktop/src/store";

// Synthetic, local measurements. This script opens no browser and changes no
// application database. Fixture sizes describe workloads, not product limits.
function measure(operation: () => unknown, repeats = 5) {
  operation();
  const times = Array.from({ length: repeats }, () => {
    Bun.gc(true);
    const start = performance.now();
    operation();
    return performance.now() - start;
  }).sort((a, b) => a - b);
  return Number(times[Math.floor(times.length / 2)]!.toFixed(2));
}

const journalSize = 2_000;
const eventCount = 200_000;
const journalBeforeMs = measure(() => {
  const events: { sequence: number }[] = [];
  for (let sequence = 0; sequence < eventCount; sequence++) {
    events.push({ sequence });
    if (events.length > journalSize) events.splice(0, events.length - journalSize);
  }
  assert.equal(events[0]!.sequence, eventCount - journalSize);
});
const journalAfterMs = measure(() => {
  const journal = new SequencedEventJournal<{ sequence: number }>(0, journalSize);
  for (let index = 0; index < eventCount; index++) journal.record((sequence) => ({ sequence }));
  assert.equal(journal.replay()[0]!.sequence, eventCount - journalSize);
});

const db = openDb(":memory:");
const sessions = new SessionRepo(db);
const messages = new MessageRepo(db);
const workspace = new WorkspaceRepo(db).upsert("benchmark", "C:/synthetic-performance-fixture");
const sessionCount = 200;
const messagesPerSession = 100;
db.$client.transaction(() => {
  for (let index = 0; index < sessionCount; index++) {
    const session = sessions.create(`chat ${index}`, workspace.id);
    db.$client.prepare("UPDATE sessions SET updated_at = ? WHERE id = ?").run(index, session.id);
    for (let message = 0; message < messagesPerSession; message++) messages.add(
      session.id, "assistant", `${index % 3 === 0 && message === 0 ? "性能" : "普通"} ${"content ".repeat(128)}`,
      undefined, undefined, undefined, undefined,
      [{ type: "tool-call", toolCallId: `${index}:${message}`, toolName: "read", args: { path: "fixture" }, result: "saved result ".repeat(160), messageSequence: message }],
    );
  }
})();
const searchBefore = (query: string) => {
  const needle = query.toLocaleLowerCase();
  const results: string[] = [];
  for (const session of sessions.list()) {
    if (session.title.toLocaleLowerCase().includes(needle)
      || messages.listBySession(session.id).some((message) => message.content.toLocaleLowerCase().includes(needle))) results.push(session.id);
    if (results.length >= 50) break;
  }
  return results;
};
const search = ["性能", "不存在的查询"].map((query) => {
  assert.deepEqual(sessions.search(query).map((item) => item.session.id), searchBefore(query));
  return { query, beforeMs: measure(() => searchBefore(query)), afterMs: measure(() => sessions.search(query)) };
});
const settingsRepo = new SettingsRepo(db);
const sideService = new SideConversationService(db);
const allSessions = sessions.list();
settingsRepo.set(`side-chat:${allSessions[0]!.id}`, { parentSessionId: allSessions[1]!.id, boundaryMessageId: "b1" });
const sideBeforeMs = measure(() => {
  let count = 0;
  for (const s of allSessions) {
    const row = db.$client.database.prepare("SELECT value FROM settings WHERE key = ?").get(`side-chat:${s.id}`) as { value: string } | undefined;
    if (row && JSON.parse(row.value)) count++;
  }
  assert.equal(count, 1);
});
const sideAfterMs = measure(() => {
  let count = 0;
  for (const s of allSessions) {
    if (sideService.metadata(s.id)) count++;
  }
  assert.equal(count, 1);
});

// 执行统计 SQL 聚合基准（10,000 条请求记录，对比拉全量 JS 聚合 vs SQLite GROUP BY）
const usageRepo = new ExecutionUsageRepo(db);
const incidentRepo = new ExecutionIncidentRepo(db);
const lessonRepo = new ExecutionLessonRepo(db);
const runRepo = new RunRepo(db);
const statsTmpDir = mkdtempSync(path.join(os.tmpdir(), "qone-bench-cfg-"));
const cfgFile = new ConfigFile(path.join(statsTmpDir, "settings.json"), undefined, { reloadBeforeWrite: false });
const prefsRepo = new PreferencesRepo(cfgFile);
const permRepo = new PermissionRepo(cfgFile);
for (let i = 0; i < 200; i++) permRepo.set(`mcp:server-${i}`, `tool-${i}`, "allow");
const nowTs = Date.now();
const usageRows = Array.from({ length: 10_000 }, (_, i) => ({
  requestKey: `req-${i}`,
  sessionId: allSessions[i % allSessions.length]!.id,
  at: nowTs - (i % 86_400_000),
  source: i % 5 === 0 ? "memory" : "chat",
  provider: i % 2 === 0 ? "openai" : "anthropic",
  model: i % 2 === 0 ? "gpt-5" : "claude-4",
  cache: "reported",
  input: 1200 + (i % 500),
  output: 300 + (i % 100),
  cacheRead: 800,
  cacheWrite: 100,
}));
usageRepo.addMany(usageRows);
const statsService = new ExecutionStats({
  usage: usageRepo,
  incidents: incidentRepo,
  lessons: lessonRepo,
  prefs: prefsRepo,
  models: () => [],
  recorder: new ExecutionRecorder(incidentRepo, runRepo, () => false),
  onChange: () => {},
  onError: (err) => { throw err; },
}, () => nowTs);
const statsBeforeMs = measure(() => {
  const rows = usageRepo.list(nowTs - 30 * 86_400_000, nowTs + 1);
  let totalReq = 0;
  for (const row of rows) totalReq += row.input > 0 ? 1 : 0;
  assert.equal(totalReq, 10_000);
});
const statsAfterMs = measure(() => {
  const period = statsService.period("30d");
  assert.equal(period.total.requests, 10_000);
});

// 权限配置高频读取基准（5,000 次校验，对比整段 structuredClone vs 嵌套原始值直读）
const permBeforeMs = measure(() => {
  let allowed = 0;
  for (let i = 0; i < 5_000; i++) {
    const entries = cfgFile.read<Record<string, Record<string, string>>>("permissions") ?? {};
    if (entries["mcp:server-100"]?.["tool-100"] === "allow") allowed++;
  }
  assert.equal(allowed, 5_000);
});
const permAfterMs = measure(() => {
  let allowed = 0;
  for (let i = 0; i < 5_000; i++) {
    if (permRepo.get("mcp:server-100", "tool-100") === "allow") allowed++;
  }
  assert.equal(allowed, 5_000);
});
rmSync(statsTmpDir, { recursive: true, force: true });
db.$client.close();

const historySize = 1_200;
const updates = 100;
const history: ChatMessage[] = Array.from({ length: historySize }, (_, index) => ({
  id: `message-${index}`, role: "assistant", runId: `run-${index}`, createdAt: index, content: "answer",
  parts: [...Array.from({ length: 8 }, (_, part) => ({
    type: "tool-call" as const, toolCallId: `tool-${index}-${part}`, toolName: "read",
    args: { path: `src/module-${part}.ts`, context: "argument ".repeat(40) },
    result: "complete", messageSequence: part,
  })), { type: "text", text: "answer", messageSequence: 9 }],
}));
const context: MessageConversionContext = {
  imagePreviews: {}, toolCallsByRun: new Map(), imageWindows: new Map(), childImagesByRun: new Map(),
  running: true, imageModel: false,
};
const convert = createMessageConverter();
const first = history.map((message) => convert(message, context));
assert(history.every((message, index) => convert(message, context) === first[index]));
const conversionBeforeMs = measure(() => {
  for (let update = 0; update < updates; update++) history.map((message) => ({
    id: message.id, role: "assistant", createdAt: new Date(message.createdAt!),
    content: assistantMessageContent(message, [], false), status: { type: "complete", reason: "stop" },
  }));
});
const conversionAfterMs = measure(() => {
  for (let update = 0; update < updates; update++) history.map((message) => convert(message, context));
});

let measurements = 0;
const blocks = Array.from({ length: 10_000 }, (_, index) => ({
  dataset: { turnId: String(index) },
  getBoundingClientRect: () => { measurements++; return { top: index * 100, bottom: (index + 1) * 100 }; },
}));
for (const block of blocks) { if (block.getBoundingClientRect().top >= 900_500) break; }
const railBeforeMeasurements = measurements;
measurements = 0;
assert.deepEqual(measureConversationRail(blocks, { top: 900_000, bottom: 900_500 }, 900_001), {
  activeId: "9000", visibleIds: ["9000", "9001", "9002", "9003", "9004"],
});
const railAfterMeasurements = measurements;

const child: SubagentRunInfo = {
  id: "child", parentSessionId: "session", parentRunId: "parent", toolCallId: "tool", title: "worker", task: "task",
  status: "running", startedAt: 1, content: "", parts: [],
  messages: Array.from({ length: 100 }, (_, index) => ({
    id: `saved-${index}`, role: "assistant", sequence: index, content: "saved history ".repeat(80), createdAt: index,
  })),
};
let loads = 0;
const events: RuntimeEvent[] = [];
const publisher = createSubagentPublisher({ load: () => { loads++; return child; }, send: (event) => events.push(event), intervalMs: 1 });
publisher.publish(child.id);
let streamed = "";
let subagentBeforeBytes = 0;
for (let window = 0; window < 20; window++) {
  for (let delta = 0; delta < 50; delta++) {
    streamed += "字";
    publisher.append(child.id, "字");
  }
  subagentBeforeBytes += Buffer.byteLength(JSON.stringify({ type: "subagent.updated", subagent: { ...child, streaming: streamed } }));
  await Bun.sleep(10);
}
publisher.dispose();
const deltas = events.filter((event) => event.type === "subagent.streaming");
assert.equal(deltas.map((event) => event.delta).join(""), streamed);
assert.equal(loads, 1);
const subagentAfterBytes = deltas.reduce((size, event) => size + Buffer.byteLength(JSON.stringify(event)), 0);

// 记忆混合检索基准（1000 篇文档，对比每次全量分词/512维向量扫描 vs 倒排索引+稀疏向量缓存）
const memoryDocs: RetrievalDocument[] = Array.from({ length: 1_000 }, (_, i) => ({
  id: `doc-${i}`,
  text: i % 100 === 0
    ? `数据库性能优化方案第 ${i} 期：通过 SQLite WAL、倒排索引和缓存降低延迟。`
    : `常规项目记录 ${i}：模块架构与接口调试说明 ${"alpha beta gamma ".repeat(12)}`,
  timestamp: 1_700_000_000_000 + i * 60_000,
  priority: i % 5,
}));
const naiveHybridSearch = (docs: readonly RetrievalDocument[], query: string) => {
  const needle = query.trim().toLocaleLowerCase();
  const tok = (t: string) => {
    const out: string[] = [];
    const segs = t.replace(/([a-z0-9])([A-Z])/gu, "$1 $2").toLocaleLowerCase().match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+|[a-z0-9]+/gu);
    if (!segs) return out;
    for (const s of segs) {
      if (/^[a-z0-9]+$/u.test(s)) { out.push(s); continue; }
      const cs = Array.from(s);
      if (cs.length === 1) out.push(cs[0]!);
      else for (let i = 0; i + 1 < cs.length; i++) out.push(cs[i]! + cs[i + 1]!);
    }
    return out;
  };
  const emb = (t: string) => {
    const v = new Float32Array(512);
    for (const tk of tok(t)) {
      let h = 2166136261;
      for (const ch of `t:${tk}`) { h ^= ch.charCodeAt(0); h = Math.imul(h, 16777619); }
      v[(h >>> 0) % 512] = v[(h >>> 0) % 512]! + ((h & 0x80000000) === 0 ? 1 : -1);
    }
    let norm = 0;
    for (let i = 0; i < 512; i++) norm += v[i]! * v[i]!;
    if (norm > 0) { const inv = 1 / Math.sqrt(norm); for (let i = 0; i < 512; i++) v[i] = v[i]! * inv; }
    return v;
  };
  const qv = emb(query);
  const hits: string[] = [];
  for (const d of docs) {
    const dv = emb(d.text);
    let dot = 0;
    for (let i = 0; i < 512; i++) dot += qv[i]! * dv[i]!;
    if (d.text.toLocaleLowerCase().includes(needle) || dot >= 0.3) hits.push(d.id);
  }
  return hits;
};
const memoryBeforeMs = measure(() => {
  assert(naiveHybridSearch(memoryDocs, "SQLite 倒排索引 性能优化").length >= 10);
});
const memoryAfterMs = measure(() => {
  assert(hybridSearch(memoryDocs, "SQLite 倒排索引 性能优化").length >= 10);
});

// Markdown 流式长文档逐块增量切分基准（40 个段落逐字符流式追加）
const mdParagraphs = Array.from({ length: 40 }, (_, i) => `Paragraph ${i}: Streaming markdown response with **bold** and \`inlineCode\` for performance testing.\n\n`).join("");
const mdSteps = 120;
const mdBeforeMs = measure(() => {
  for (let s = 1; s <= mdSteps; s++) {
    const end = mdParagraphs.length - mdSteps + s;
    splitMarkdownBlocks(mdParagraphs.slice(0, end));
  }
});
const mdStartLen = mdParagraphs.length - mdSteps;
const mdInitialState = splitMarkdownBlocks(mdParagraphs.slice(0, mdStartLen)).state;
const mdAfterMs = measure(() => {
  let state: MarkdownBlockState = mdInitialState;
  for (let s = 1; s <= mdSteps; s++) {
    const res = splitMarkdownBlocks(mdParagraphs.slice(0, mdStartLen + s), state);
    state = res.state;
  }
  assert(state.frozen.length >= 38);
});

// 工具结果持久化截断基准（含 200KB fileChanges 的常规工具返回，100 次调用）
const sampleToolPayload = {
  content: [{ type: "text", text: "ok: updated file successfully" }],
  details: {
    fileChanges: [{ path: "src/app.ts", oldContent: "const x = 1;\n".repeat(8_000), newContent: "const x = 2;\n".repeat(8_000) }],
  },
};
const oldPersisted = (val: unknown): unknown => {
  const clone = (v: unknown, keep = false): unknown => {
    if (typeof v === "string") return keep || v.length <= 32_768 ? v : v.slice(0, 32_768);
    if (Array.isArray(v)) return v.map((x) => clone(x, keep));
    if (!v || typeof v !== "object") return v;
    const o: Record<string, unknown> = {};
    for (const [k, e] of Object.entries(v as Record<string, unknown>)) o[k] = clone(e, keep || k === "fileChanges");
    return o;
  };
  const b = clone(val);
  return JSON.stringify(b) === undefined ? "" : b;
};
const toolPersistBeforeMs = measure(() => {
  for (let i = 0; i < 100; i++) assert(oldPersisted(sampleToolPayload));
});
const toolPersistAfterMs = measure(() => {
  for (let i = 0; i < 100; i++) assert.equal(persistedToolResult(sampleToolPayload), sampleToolPayload);
});

// 桌面端大文件变更 Diff 统计基准（500 行文件在 50 次工具流式刷新期间重复统计）
const diffOld = Array.from({ length: 500 }, (_, i) => `export const line_${i} = ${i};`).join("\n");
const diffNew = Array.from({ length: 500 }, (_, i) => i % 25 === 0 ? `export const line_${i} = ${i + 1};` : `export const line_${i} = ${i};`).join("\n");
const diffPresentation = { kind: "diff" as const, name: "src/big.ts", oldFile: { content: diffOld }, newFile: { content: diffNew } };
let diffNonce = 0;
const diffStatsBeforeMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    // 每轮变更尾部不同注释，模拟未缓存时每次刷新都重新执行 Myers diffLines。
    const res = toolDiffStats({
      kind: "diff",
      name: "src/big.ts",
      oldFile: { content: `${diffOld}\n// before-${++diffNonce}` },
      newFile: { content: `${diffNew}\n// before-${diffNonce}` },
    });
    assert.equal(res?.added, 20);
  }
});
const diffStatsAfterMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    const res = toolDiffStats(diffPresentation);
    assert.equal(res?.added, 20);
  }
});

// 内存优化 1：后台切换会话 LRU 回收（30 个各含 200KB 消息历史的空闲会话）
const sessionPayload = "M".repeat(200_000);
let bgState = { ...emptySessionState(), currentSessionId: "s-0", backgroundSessions: {} } as unknown as AgentState;
for (let i = 0; i < 30; i++) {
  bgState = { ...bgState, messages: [{ id: `m-${i}`, role: "assistant", content: `${i}:${sessionPayload}` }] };
  const next = switchSessionState(bgState, `s-${i + 1}`);
  bgState = { ...bgState, ...next, currentSessionId: `s-${i + 1}` };
}
const bgBeforeCount = 30;
const bgAfterCount = Object.keys(bgState.backgroundSessions).length;
assert.equal(bgAfterCount, 4);
const bgBeforeBytes = bgBeforeCount * sessionPayload.length;
const bgAfterBytes = Object.values(bgState.backgroundSessions).reduce((sum, s) => sum + s.messages.reduce((mSum, m) => mSum + m.content.length, 0), 0);

// 内存优化 2：Diff/高亮缓存键（64 个 256KB 大文件，全文键 vs 64-bit 指纹键）
const largeFiles = Array.from({ length: 64 }, (_, i) => `// file-${i}\n${"const value = 1234567890;\n".repeat(10_000)}`);
const keyBeforeBytes = largeFiles.reduce((sum, text) => sum + text.length, 0);
const keyAfterBytes = largeFiles.reduce((sum, text) => sum + contentFingerprint(text).length, 0);

// 内存优化 3：PiAdapter 空闲会话池上限回收（24 个空闲会话 -> 保留 6 个）
const fakePiSessions = new Map(Array.from({ length: 24 }, (_, i) => [`pi-${i}`, { isIdle: true } as never]));
const evictedPi = collectEvictableIdleSessions(fakePiSessions, "pi-23", () => false);
assert.equal(evictedPi.length, 17);

// 内存优化 4：倒排索引桶结构（Set<number> vs 紧凑有序 number[]，10,000 个 2-gram 桶）
const measureHeapBytes = (build: () => unknown) => {
  Bun.gc(true);
  const before = process.memoryUsage().heapUsed;
  const holder = build();
  Bun.gc(true);
  const after = process.memoryUsage().heapUsed;
  assert(holder);
  return Math.max(0, after - before);
};
const indexSetBytes = measureHeapBytes(() => {
  const m = new Map<number, Set<number>>();
  for (let k = 0; k < 10_000; k++) m.set(k, new Set([k % 200, (k + 1) % 200, (k + 2) % 200]));
  return m;
});
const indexArrayBytes = measureHeapBytes(() => {
  const m = new Map<number, number[]>();
  for (let k = 0; k < 10_000; k++) m.set(k, [k % 200, (k + 1) % 200, (k + 2) % 200]);
  return m;
});

console.log(JSON.stringify({
  environment: { bun: Bun.version, platform: process.platform, arch: process.arch, timing: "warmup plus median of five runs; milliseconds; synthetic fixtures" },
  journal: { capacity: journalSize, events: eventCount, beforeMs: journalBeforeMs, afterMs: journalAfterMs },
  search: { sessions: sessionCount, messages: sessionCount * messagesPerSession, queries: search },
  sideChatMetadataLookup: { sessions: allSessions.length, beforeMs: sideBeforeMs, afterMs: sideAfterMs },
  executionStatsAggregation: { usageRows: usageRows.length, beforeMs: statsBeforeMs, afterMs: statsAfterMs },
  permissionLookup: { lookups: 5_000, rules: 200, beforeMs: permBeforeMs, afterMs: permAfterMs },
  persistedToolResult: { iterations: 100, payloadBytes: 208_000, beforeMs: toolPersistBeforeMs, afterMs: toolPersistAfterMs },
  toolDiffStats: { lines: 500, refreshes: 50, beforeMs: diffStatsBeforeMs, afterMs: diffStatsAfterMs },
  memoryHybridSearch: { documents: memoryDocs.length, beforeMs: memoryBeforeMs, afterMs: memoryAfterMs },
  markdownStreaming: { chars: mdParagraphs.length, streamSteps: mdSteps, beforeMs: mdBeforeMs, afterMs: mdAfterMs },
  messageConversion: { savedMessages: historySize, updates, beforeMs: conversionBeforeMs, afterMs: conversionAfterMs, reusedSavedMessages: first.length },
  conversationRail: { turns: blocks.length, beforeMeasurements: railBeforeMeasurements, afterMeasurements: railAfterMeasurements },
  subagentTransport: { windows: 20, deltas: 1_000, savedMessages: child.messages!.length,
    beforeBytes: subagentBeforeBytes, afterBytes: subagentAfterBytes, snapshotLoadsDuringStreaming: loads - 1 },
  memoryFootprint: {
    backgroundSessions: { beforeSessions: bgBeforeCount, afterSessions: bgAfterCount, beforeBytes: bgBeforeBytes, afterBytes: bgAfterBytes },
    cacheKeys: { files: largeFiles.length, beforeBytes: keyBeforeBytes, afterBytes: keyAfterBytes },
    piIdleSessionPool: { beforeSessions: fakePiSessions.size, afterSessions: fakePiSessions.size - evictedPi.length },
    searchIndexBuckets: { buckets: 10_000, beforeHeapBytes: indexSetBytes, afterHeapBytes: indexArrayBytes },
    sqlitePageCacheBytes: { beforeBytes: 32_000 * 1024, afterBytes: 12_000 * 1024 },
  },
}, null, 2));
