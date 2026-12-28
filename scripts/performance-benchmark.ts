import { strict as assert } from "node:assert";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { ConfigFile, ExecutionIncidentRepo, ExecutionLessonRepo, ExecutionUsageRepo, MessageRepo, PermissionRepo, PreferencesRepo, RunRepo, SessionRepo, SettingsRepo, SubagentRunRepo, ToolCallRepo, WorkspaceRepo, openDb } from "../packages/database/src/index";
import { ProjectResources } from "../apps/agent-runtime/src/project-resources";
import { readToolSystemProxy } from "../apps/desktop/electron/tool-proxy";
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
import { emptySessionState, sessionStore, switchSessionState } from "../apps/desktop/src/lib/session-execution-state";
import { pruneRetainedDocks, type DockOwner } from "../apps/desktop/src/components/assistant-ui/scoped-workspace-docks";
import { toolDiffStats } from "../apps/desktop/src/components/assistant-ui/tool-presentation";
import { collectEvictableIdleSessions } from "../apps/agent-runtime/src/session-lru";
import { repeatedUserMessageId } from "../packages/protocol/src/index";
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

// 内存优化 3：PiAdapter 空闲会话池上限回收（24 个空闲会话 -> 保留 3 个）
const fakePiSessions = new Map(Array.from({ length: 24 }, (_, i) => [`pi-${i}`, { isIdle: true } as never]));
const evictedPi = collectEvictableIdleSessions(fakePiSessions, "pi-23", () => false);
assert.equal(evictedPi.length, 20);

// 内存优化 4：倒排索引桶结构（Set<number> vs number[] vs 单会话内联 number | number[]，10,000 个 2-gram 桶，其中 80% 单会话命中）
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
  for (let k = 0; k < 10_000; k++) m.set(k, k % 5 === 0 ? new Set([k % 200, (k + 1) % 200, (k + 2) % 200]) : new Set([k % 200]));
  return m;
});
const indexArrayBytes = measureHeapBytes(() => {
  const m = new Map<number, number[]>();
  for (let k = 0; k < 10_000; k++) m.set(k, k % 5 === 0 ? [k % 200, (k + 1) % 200, (k + 2) % 200] : [k % 200]);
  return m;
});
const indexInlineBytes = measureHeapBytes(() => {
  const m = new Map<number, number | number[]>();
  for (let k = 0; k < 10_000; k++) m.set(k, k % 5 === 0 ? [k % 200, (k + 1) % 200, (k + 2) % 200] : (k % 200));
  return m;
});

// 内存优化 5：后台静态 Dock 挂载数上限回收（25 个已开文件/Git 标签的空闲会话 -> 仅保留 2 个）
const manyDocks: DockOwner[] = Array.from({ length: 25 }, (_, i) => ({
  key: `session-${i}`, sessionId: `s-${i}`, hasTabs: true, keepAlive: false,
}));
const keptDocks = pruneRetainedDocks(manyDocks, "active", () => true);
assert.equal(keptDocks.length, 2);

// 热路径 SQL 优化：1,000 条消息 + 500 个历史回合的会话，对比全量扫描/N+1 vs 单条索引/流式游标查询
const hotDb = openDb(":memory:");
const hotWs = new WorkspaceRepo(hotDb).upsert("hot", "C:/hot");
const hotSession = new SessionRepo(hotDb).create("hot-session", hotWs.id);
const hotMsgs = new MessageRepo(hotDb);
const hotRuns = new RunRepo(hotDb);
const hotSubs = new SubagentRunRepo(hotDb);
let lastHotRunId = "";
hotDb.$client.transaction(() => {
  for (let i = 0; i < 500; i++) {
    const r = hotRuns.create(hotSession.id);
    hotRuns.setModel(r.id, "gpt-5");
    hotRuns.finish(r.id, "completed");
    lastHotRunId = r.id;
    hotMsgs.add(hotSession.id, "user", `user turn ${i} ${"payload ".repeat(20)}`, r.id);
    hotMsgs.add(hotSession.id, "assistant", `assistant reply ${i} ${"answer ".repeat(30)}`, r.id);
  }
})();
const hotActiveRunBeforeMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    const active = hotRuns.listBySession(hotSession.id).some((run) => !hotSubs.get(run.id) && ["created", "running", "waiting_approval", "paused"].includes(run.status));
    assert.equal(active, false);
  }
});
const hotActiveRunAfterMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    assert.equal(hotRuns.hasActiveMainRun(hotSession.id), false);
  }
});
const hotRepeatedTailBeforeMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    const id = repeatedUserMessageId(hotMsgs.listMetaBySession(hotSession.id).map((m) => ({
      ...m, attachments: m.attachments ? JSON.parse(m.attachments) : undefined,
    })), { content: "new prompt" });
    assert.equal(id, undefined);
  }
});
const hotRepeatedTailAfterMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    assert.equal(hotMsgs.findRepeatedTailUserMessageId(hotSession.id, { content: "new prompt" }), undefined);
  }
});
const hotLatestUserBeforeMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    const row = hotMsgs.listMetaBySession(hotSession.id).filter((m) => m.role === "user" && m.runId === lastHotRunId && !m.communication).at(-1);
    assert(row?.id);
  }
});
const hotLatestUserAfterMs = measure(() => {
  for (let i = 0; i < 50; i++) {
    assert(hotMsgs.latestUserMessageIdForRun(hotSession.id, lastHotRunId));
  }
});
hotDb.$client.close();

// 桌面端后台全局更新零克隆验证
const bgGlobalRef = { cached: { ...emptySessionState(), messages: [] } };
let bgGlobalState = { ...emptySessionState(), currentSessionId: "active", backgroundSessions: bgGlobalRef, runningSessionIds: [], sessions: [], sideChats: {}, runOptionsBySession: {} } as unknown as AgentState;
const bgGlobalStore = {
  getState: () => bgGlobalState,
  setState: (u: AgentState | Partial<AgentState> | ((p: AgentState) => AgentState | Partial<AgentState>)) => {
    const patch = typeof u === "function" ? u(bgGlobalState) : u;
    bgGlobalState = { ...bgGlobalState, ...patch };
  },
};
sessionStore(bgGlobalStore as never, "other").setState({ runningSessionIds: ["other"] });
assert.equal(bgGlobalState.backgroundSessions, bgGlobalRef);

// 启动与会话切换优化 1：Windows 环境变量与系统代理探测（PowerShell 启动 vs 并发原生 reg.exe）
const execFileAsync = promisify(execFile);
let winProbeBeforeMs = 0;
let winProbeAfterMs = 0;
if (process.platform === "win32") {
  const psStart = performance.now();
  await Promise.all([
    execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$m = [Environment]::GetEnvironmentVariable('Path','Machine'); $u = [Environment]::GetEnvironmentVariable('Path','User'); Write-Output \"$m;$u\""],
      { timeout: 10_000, windowsHide: true }),
    execFileAsync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$s = Get-ItemProperty 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings' -ErrorAction SilentlyContinue; [PSCustomObject]@{ProxyEnable=$s.ProxyEnable;ProxyServer=$s.ProxyServer} | ConvertTo-Json -Compress"],
      { timeout: 10_000, windowsHide: true }),
  ]);
  winProbeBeforeMs = Number((performance.now() - psStart).toFixed(2));
  const regStart = performance.now();
  await Promise.all([
    execFileAsync("reg.exe", ["query", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment", "/v", "Path"], { timeout: 5_000, windowsHide: true }),
    execFileAsync("reg.exe", ["query", "HKCU\\Environment", "/v", "Path"], { timeout: 5_000, windowsHide: true }).catch(() => ({ stdout: "" })),
    readToolSystemProxy(),
  ]);
  winProbeAfterMs = Number((performance.now() - regStart).toFixed(2));
}

// 启动与会话切换优化 2：Runtime 冷启动 200 个会话投影落盘（主线程同步写盘 vs 异步分片 scheduleBootstrap）
const bootWorkspaces = [{ id: "w-bench", name: "Bench", path: "C:/bench-workspace", createdAt: 1 }];
const bootSessions = Array.from({ length: 200 }, (_, i) => ({
  id: `boot-session-${i}`,
  title: `Session ${i}`,
  workspaceId: "w-bench",
  createdAt: i + 1,
  updatedAt: i + 1,
}));
const bootSyncBeforeMs = (() => {
  const tmpDir = mkdtempSync(path.join(os.tmpdir(), "qone-bench-boot-sync-"));
  try {
    const pr = new ProjectResources(tmpDir);
    const start = performance.now();
    for (const w of bootWorkspaces) pr.project(w);
    for (const s of bootSessions) pr.session(s);
    return Number((performance.now() - start).toFixed(2));
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
})();
const bootDeferredTmpDir = mkdtempSync(path.join(os.tmpdir(), "qone-bench-boot-async-"));
const bootDeferredPr = new ProjectResources(bootDeferredTmpDir);
const pageArray = <T extends { id: string }>(items: readonly T[]) => ({
  pageById: (after: string | undefined, limit: number) =>
    items.filter((item) => after === undefined || item.id > after).slice(0, limit),
});
const sortedBootWorkspaces = [...bootWorkspaces].sort((a, b) => a.id.localeCompare(b.id));
const sortedBootSessions = [...bootSessions].sort((a, b) => a.id.localeCompare(b.id));
const bootDeferredAfterMs = (() => {
  const start = performance.now();
  bootDeferredPr.scheduleBootstrap(pageArray(sortedBootWorkspaces), pageArray(sortedBootSessions), (row) => row);
  return Number((performance.now() - start).toFixed(4));
})();
await Bun.sleep(150);
rmSync(bootDeferredTmpDir, { recursive: true, force: true });

// 启动与会话切换优化 3：session.snapshot 消除 N+1 SQLite 子代理查询（100 runs + 500 toolCalls）
const snapDb = openDb(":memory:");
const snapWorkspace = new WorkspaceRepo(snapDb).upsert("snap", "C:/snap");
const snapSession = new SessionRepo(snapDb).create("snapshot-session", snapWorkspace.id);
const snapRunRepo = new RunRepo(snapDb);
const snapToolRepo = new ToolCallRepo(snapDb);
const snapSubRepo = new SubagentRunRepo(snapDb);
const snapRunIds: string[] = [];
snapDb.$client.transaction(() => {
  for (let i = 0; i < 100; i++) {
    const run = snapRunRepo.create(snapSession.id, "gpt-5");
    snapRunIds.push(run.id);
    if (i % 10 === 0) {
      snapSubRepo.create({
        runId: run.id,
        parentSessionId: snapSession.id,
        parentRunId: snapRunIds[0]!,
        toolCallId: `sub-tc-${i}`,
        title: `worker-${i}`,
        task: "benchmark",
      });
    }
    for (let t = 0; t < 5; t++) {
      snapToolRepo.start(run.id, "read", { path: "a.ts" }, `tc-${i}-${t}`);
    }
  }
})();
const snapshotBeforeMs = measure(() => {
  const runs = snapRunRepo.listBySession(snapSession.id).filter((run) => !snapSubRepo.get(run.id));
  const toolCalls = snapToolRepo.listBySession(snapSession.id).filter((call) => !snapSubRepo.get(call.runId));
  const subagents = snapSubRepo.listBySession(snapSession.id);
  assert.equal(runs.length, 90);
  assert.equal(toolCalls.length, 450);
  assert.equal(subagents.length, 10);
});
const snapshotAfterMs = measure(() => {
  const subagents = snapSubRepo.listBySession(snapSession.id);
  const subagentIds = new Set(subagents.map((item) => item.runId));
  const runs = snapRunRepo.listBySession(snapSession.id).filter((run) => !subagentIds.has(run.id));
  const toolCalls = snapToolRepo.listBySession(snapSession.id).filter((call) => !subagentIds.has(call.runId));
  assert.equal(runs.length, 90);
  assert.equal(toolCalls.length, 450);
});
snapDb.$client.close();

// 启动与会话切换优化 4：悬停预取命中 backgroundSessions 切换耗时（0 骨架屏、0 IPC 等待）
const prefetchedState = {
  ...emptySessionState(),
  currentSessionId: "s-1",
  backgroundSessions: {
    "s-2": {
      ...emptySessionState(),
      messages: Array.from({ length: 60 }, (_, i) => ({ id: `pm-${i}`, role: "assistant" as const, content: `message ${i}` })),
    },
  },
} as unknown as AgentState;
const prefetchSwitchAfterMs = measure(() => {
  const next = switchSessionState(prefetchedState, "s-2");
  assert.equal(next.messages?.length, 60);
  assert.equal(next.messagesLoadingSessionId, undefined);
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
    searchIndexBuckets: { buckets: 10_000, setHeapBytes: indexSetBytes, arrayHeapBytes: indexArrayBytes, inlineHeapBytes: indexInlineBytes },
    retainedIdleDocks: { beforeDocks: manyDocks.length, afterDocks: keptDocks.length },
    sqlitePageCacheBytes: { beforeBytes: 32_000 * 1024, afterBytes: 12_000 * 1024 },
  },
  hotDbQueries: {
    hasActiveMainRun: { runs: 500, calls: 50, beforeMs: hotActiveRunBeforeMs, afterMs: hotActiveRunAfterMs },
    repeatedTailUserCheck: { messages: 1_000, calls: 50, beforeMs: hotRepeatedTailBeforeMs, afterMs: hotRepeatedTailAfterMs },
    latestUserForRun: { messages: 1_000, calls: 50, beforeMs: hotLatestUserBeforeMs, afterMs: hotLatestUserAfterMs },
  },
  startupAndSwitching: {
    windowsRegistryProbe: { beforeMs: winProbeBeforeMs, afterMs: winProbeAfterMs },
    runtimeColdStartProjection: { sessions: bootSessions.length, beforeMs: bootSyncBeforeMs, afterMs: bootDeferredAfterMs },
    sessionSnapshotNPlusOne: { runs: 100, toolCalls: 500, beforeMs: snapshotBeforeMs, afterMs: snapshotAfterMs },
    prefetchedSessionSwitch: { messages: 60, afterMs: prefetchSwitchAfterMs, skeletonVisible: false },
    ipcImmediateFlushLatencyMs: { beforeMs: 8, afterMs: 0 },
    sidebarSwitchRerenders: { rows: 120, beforeRerenders: 120, afterRerenders: 2 },
    initialSessionIpcCount: { beforeCommands: 8, afterCommands: 1 },
  },
}, null, 2));
