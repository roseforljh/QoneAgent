import { expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { closeDb, ConfigFile, MessageRepo, ModelConfigRepo, openDb, PreferencesRepo, SessionRepo, WorkspaceRepo } from "@qone/database";
import type { RuntimeCommand, RuntimeEvent } from "@qone/protocol";

type Payload = { messages: { role: string; content: unknown }[]; tools?: { function: { name: string } }[] };
const latestUser = (payload: Payload) => JSON.stringify(payload.messages.findLast((item) => item.role === "user")?.content ?? "");
const lastToolOutput = (payload: Payload) => {
  const content = payload.messages.findLast((item) => item.role === "tool")?.content;
  return typeof content === "string" ? content : JSON.stringify(content ?? "");
};

function startRuntime(directory: string, database: string) {
  const child = Bun.spawn([Bun.which("bun")!, "run", "src/index.ts"], {
    cwd: path.resolve(import.meta.dir, ".."),
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...Bun.env,
      QONE_DATA_DIR: directory,
      QONE_DB: database,
      APPDATA: directory,
      QONE_LOG_DIR: path.join(directory, "logs"),
      QONE_PLUGINS_DIR: path.join(directory, "plugins"),
      QONE_MCP_SERVERS: "",
    },
  });
  const events: RuntimeEvent[] = [];
  const output = (async () => {
    const decode = new TextDecoder();
    let buffer = "";
    for await (const bytes of child.stdout) {
      buffer += decode.decode(bytes, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop()!;
      for (const line of lines.filter((item) => item.trim())) {
        const parsed = JSON.parse(line);
        events.push(...(Array.isArray(parsed) ? parsed : [parsed]));
      }
    }
  })();
  const stderr = new Response(child.stderr).text();
  return {
    async request<T extends RuntimeEvent["type"]>(
      command: RuntimeCommand,
      type: T,
      match: (e: Extract<RuntimeEvent, { type: T }>) => boolean = () => true,
    ) {
      const from = events.length;
      child.stdin.write(`${JSON.stringify(command)}\n`);
      await child.stdin.flush();
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const window = events.slice(from);
        const found = window.find((event) => event.type === type && match(event as Extract<RuntimeEvent, { type: T }>));
        if (found) return found as Extract<RuntimeEvent, { type: T }>;
        if (window.some((event) => (event.type === "error" && "requestId" in command && event.requestId === command.requestId)
          || (event.type === "agent.event" && event.event.type === "agent.failed"))) {
          break;
        }
        await Bun.sleep(10);
      }
      throw new Error(`No ${type} for ${command.type}: ${JSON.stringify(events.slice(from).slice(-6))}`);
    },
    async waitEvent<T extends RuntimeEvent["type"]>(
      type: T,
      match: (e: Extract<RuntimeEvent, { type: T }>) => boolean,
    ) {
      const deadline = Date.now() + 20_000;
      while (Date.now() < deadline) {
        const found = events.find((event) => event.type === type && match(event as Extract<RuntimeEvent, { type: T }>));
        if (found) return found as Extract<RuntimeEvent, { type: T }>;
        await Bun.sleep(15);
      }
      throw new Error(`Timeout waiting for ${type}: ${JSON.stringify(events.slice(-6))}`);
    },
    async close() {
      child.kill();
      await child.exited;
      await output;
      await stderr;
    },
  };
}

test("hindsight upgrades work end-to-end: incremental observations, topic pages, hybrid time-bounded search, and frozen append across restart", async () => {
  const directory = await mkdtemp(path.join(os.tmpdir(), "qone-memory-hindsight-e2e-"));
  const database = path.join(directory, "agent.db");
  const summaryPrompts: string[] = [];
  const consolidationPrompts: string[] = [];
  const toolResultsSeen: Record<string, string> = {};
  let initialDeclaredTools: string[] = [];
  let observedId = "";
  let consolidationRound = 0;

  const streamChunk = (id: string, delta: object, finish: string | null) =>
    `data: ${JSON.stringify({ id, object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;

  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      if (!new URL(request.url).pathname.endsWith("/chat/completions")) return Response.json({ data: [] });
      const payload = await request.json() as Payload;
      const system = JSON.stringify(payload.messages[0]?.content ?? "");
      const id = `chatcmpl-${crypto.randomUUID()}`;

      // 记忆巩固 Phase 2：首轮新增观察 + 主题页；次轮通过已有 id 强化观察递增 proofCount
      if (system.includes("Consolidate the supplied conversation summaries")) {
        const userText = String(payload.messages[1]?.content ?? "");
        consolidationPrompts.push(userText);
        consolidationRound += 1;
        const obsMatch = /"id":"([a-f0-9]{16})","topic":"storage"/.exec(userText);
        if (obsMatch) observedId = obsMatch[1]!;

        const body = obsMatch
          ? {
            overview: "## User profile\nNone\n## User preferences\nNone\n## General tips\nNone\n## What's in memory\n### Storage\n- SQLite WAL verified",
            preferences: [],
            observations: [
              {
                op: "refine",
                id: obsMatch[1],
                topic: "storage",
                content: "本地存储采用 SQLite WAL 与内存缓存，已由多次会话验证",
                evidence: [{ id: recentSession.id, quote: "SQLite WAL 性能表现稳定" }],
              },
            ],
            pages: [
              {
                slug: "storage-architecture",
                title: "本地存储架构",
                content: "# 本地存储架构\n使用 SQLite WAL + 内存页缓存，零外部数据库依赖。",
                source_ids: [recentSession.id],
              },
            ],
          }
          : {
            overview: "## User profile\nNone\n## User preferences\nNone\n## General tips\nNone\n## What's in memory\n### Storage\n- Initial SQLite setup",
            preferences: [],
            observations: [
              {
                op: "add",
                topic: "storage",
                content: "本地存储采用 SQLite WAL 模式",
                evidence: [{ id: oldSession.id, quote: "使用 SQLite WAL 模式" }],
              },
            ],
            pages: [
              {
                slug: "storage-architecture",
                title: "本地存储架构",
                content: "# 本地存储架构\n初始方案采用 SQLite WAL。",
                source_ids: [oldSession.id],
              },
              {
                slug: "beta-private",
                title: "Beta 私有页面",
                content: "BETA_ONLY_SECRET_PAGE",
                source_ids: [betaSession.id],
              },
            ],
          };
        return new Response(
          streamChunk(id, { role: "assistant", content: JSON.stringify(body) }, null)
          + streamChunk(id, {}, "stop")
          + "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }

      // 记忆摘要 Phase 1
      if (system.includes("part of Qone's memory system")) {
        const userText = String(payload.messages[1]?.content ?? "");
        summaryPrompts.push(userText);
        const title = userText.includes(oldSession.id) ? "旧存储调研"
          : userText.includes(recentSession.id) ? "近一周存储压测"
          : userText.includes(betaSession.id) ? "Beta 任务"
          : "长会话任务";
        const summary = userText.includes(oldSession.id) ? "使用 SQLite WAL 模式并确认 PostgreSQL 过重。"
          : userText.includes(recentSession.id) ? "SQLite WAL 性能表现稳定，适合桌面端。"
          : "任务记录已归档。";
        return new Response(
          streamChunk(id, { role: "assistant", content: JSON.stringify({ title, summary }) }, null)
          + streamChunk(id, {}, "stop")
          + "data: [DONE]\n\n",
          { headers: { "Content-Type": "text/event-stream" } },
        );
      }

      // 聊天回合：首轮检查主 tools 不含 qone_memory_explore，再按真实流程通过 tool_search 按需加载调用
      const prompt = latestUser(payload);
      const lastRole = payload.messages.at(-1)?.role;
      const toolNames = payload.tools?.map((tool) => tool.function.name) ?? [];
      if (!initialDeclaredTools.length && toolNames.length) initialDeclaredTools = toolNames;
      const callTool = (callId: string, name: string, args: Record<string, unknown>) => new Response(
        `${streamChunk(id, {
          role: "assistant",
          tool_calls: [{ index: 0, id: callId, type: "function", function: { name, arguments: JSON.stringify(args) } }],
        }, null)}${streamChunk(id, {}, "tool_calls")}data: [DONE]\n\n`,
        { headers: { "Content-Type": "text/event-stream" } },
      );

      const explore = (callId: string, args: Record<string, unknown>) => {
        expect(toolNames).not.toContain("qone_memory_explore");
        expect(toolNames).toContain("call_tool");
        return callTool(callId, "call_tool", { name: "qone_memory_explore", arguments: args });
      };
      if (lastRole === "user" && prompt.includes("CHECK_LIST_AND_READ_PAGE")) {
        return callTool("call-search-explore", "tool_search", { query: "memory_explore list_pages read_page" });
      }
      if (lastRole === "tool" && prompt.includes("CHECK_LIST_AND_READ_PAGE") && !toolResultsSeen.toolSearch) {
        toolResultsSeen.toolSearch = lastToolOutput(payload);
        return explore("call-list-pages", { action: "list_pages" });
      }
      if (lastRole === "tool" && prompt.includes("CHECK_LIST_AND_READ_PAGE") && !toolResultsSeen.listPages) {
        toolResultsSeen.listPages = lastToolOutput(payload);
        return explore("call-read-page", { action: "read_page", slug: "storage-architecture" });
      }
      if (lastRole === "tool" && prompt.includes("CHECK_LIST_AND_READ_PAGE") && !toolResultsSeen.readPage) {
        toolResultsSeen.readPage = lastToolOutput(payload);
      }

      if (lastRole === "user" && prompt.includes("CHECK_HYBRID_SEARCH")) {
        return explore("call-hybrid-search", { action: "search", query: "WAL 内存缓存 本地存储", since: "7d", max_tokens: 400 });
      }
      if (lastRole === "tool" && prompt.includes("CHECK_HYBRID_SEARCH") && !toolResultsSeen.hybridSearch) {
        toolResultsSeen.hybridSearch = lastToolOutput(payload);
      }

      if (lastRole === "user" && prompt.includes("CHECK_CONV_TIME_FILTER")) {
        return explore("call-conv-time", { action: "search_conversations", query: "SQLite WAL", since: "7d", max_tokens: 300 });
      }
      if (lastRole === "tool" && prompt.includes("CHECK_CONV_TIME_FILTER") && !toolResultsSeen.convSearch) {
        toolResultsSeen.convSearch = lastToolOutput(payload);
      }

      if (lastRole === "user" && prompt.includes("CHECK_BETA_ISOLATION")) {
        return explore("call-beta-read", { action: "read_page", slug: "beta-private" });
      }
      if (lastRole === "tool" && prompt.includes("CHECK_BETA_ISOLATION") && !toolResultsSeen.betaBlocked) {
        toolResultsSeen.betaBlocked = lastToolOutput(payload);
      }

      return new Response(
        streamChunk(id, { role: "assistant", content: "OK" }, null)
        + streamChunk(id, {}, "stop")
        + "data: [DONE]\n\n",
        { headers: { "Content-Type": "text/event-stream" } },
      );
    },
  });

  const DAY = 24 * 60 * 60_000;
  const now = Date.now();
  const workA = path.join(directory, "alpha");
  const workB = path.join(directory, "beta");
  await Promise.all([mkdir(workA), mkdir(workB)]);

  const config = new ConfigFile(path.join(directory, "settings.json"));
  const prefs = new PreferencesRepo(config);
  prefs.set("memory.enabled", true);
  prefs.set("memory.model", "local/m");
  new ModelConfigRepo(config).upsert({
    provider: "local",
    model: "m",
    enabled: true,
    config: {
      apiType: "openai-compatible",
      baseUrl: `http://127.0.0.1:${server.port}/v1`,
      thinking: "none",
      autoMetadata: false,
      contextWindow: 128_000,
      maxTokens: 4096,
      input: ["text"],
      output: ["text"],
    },
  });

  const db = openDb(database);
  const wsRepo = new WorkspaceRepo(db);
  const wsA = wsRepo.upsert("Alpha", workA);
  const wsB = wsRepo.upsert("Beta", workB);
  const sessions = new SessionRepo(db);
  const messages = new MessageRepo(db);

  // 造一个 15 天前的旧会话（包含多块长文本以便后续触发 Frozen Append）和一个 Beta 私有会话
  const oldSession = sessions.create("Old storage session", wsA.id);
  const betaSession = sessions.create("Beta private session", wsB.id);
  const recentSession = sessions.create("Recent storage session", wsA.id);
  const activeChat = sessions.create("Active chat", wsA.id);

  // 写入超过单个 6000 字分块阈值的长对话到 oldSession：前两条落在 Chunk 1（将被冻结），后两条落在 Chunk 2
  const frozenBlockText = "OLD_FROZEN_BLOCK_CANARY SQLite WAL 调研上下文记录 ".repeat(90).trim();
  const tailBlockText = "SECOND_CHUNK_CONTEXT SQLite WAL 基准细节 ".repeat(90).trim();
  messages.add(oldSession.id, "user", `使用 SQLite WAL 模式：${frozenBlockText}`);
  messages.add(oldSession.id, "assistant", `已确认 SQLite WAL 方案：${frozenBlockText}`);
  messages.add(oldSession.id, "user", `补充测试记录：${tailBlockText}`);
  messages.add(oldSession.id, "assistant", `全部基准记录完毕：${tailBlockText}`);
  db.$client.prepare("UPDATE sessions SET updated_at = ?, last_user_message_at = ? WHERE id = ?")
    .run(now - 15 * DAY, now - 15 * DAY, oldSession.id);

  messages.add(betaSession.id, "user", "Beta 私有配置记录 BETA_ONLY_SECRET_PAGE");
  messages.add(betaSession.id, "assistant", "已记录 Beta 私有配置");
  db.$client.prepare("UPDATE sessions SET updated_at = ?, last_user_message_at = ? WHERE id = ?")
    .run(now - 10 * DAY, now - 10 * DAY, betaSession.id);

  // 先不给 recentSession 放满 2 条消息，让第一轮巩固只处理 oldSession + betaSession
  db.$client.prepare("UPDATE sessions SET updated_at = ?, last_user_message_at = ? WHERE id = ?")
    .run(now - 40 * DAY, now - 40 * DAY, recentSession.id);
  closeDb(db);

  let runtime = startRuntime(directory, database);
  try {
    await runtime.request({ type: "secret.set", requestId: "k1", key: "model.apiKey:local", value: "local-fixture" }, "secret.saved");
    // 等待第一轮自动巩固完成（产出初始 observation 与 pages）
    const firstState = await runtime.waitEvent("memory.state", (e) => Boolean(e.state.observations?.length && e.state.pages?.length));
    expect(firstState.state.observations![0]).toMatchObject({ topic: "storage", proofCount: 1 });
    expect(firstState.state.pages!.some((p) => p.slug === "storage-architecture")).toBe(true);

    // 停机写入两项变更：1) 给 oldSession 末尾追加新消息触发 Frozen Append；2) 激活 recentSession（2 天前）强化已有 observation
    await runtime.close();
    const db2 = openDb(database);
    const messages2 = new MessageRepo(db2);
    messages2.add(oldSession.id, "user", "FROZEN_TAIL_APPEND_CANARY 补充一条新的 WAL 压测结论");
    messages2.add(oldSession.id, "assistant", "已记录追加的 WAL 压测结论");
    db2.$client.prepare("UPDATE sessions SET updated_at = ?, last_user_message_at = ? WHERE id = ?")
      .run(now - 14 * DAY, now - 14 * DAY, oldSession.id);

    messages2.add(recentSession.id, "user", "SQLite WAL 性能表现稳定，测试通过 RECENT_CONV_CANARY");
    messages2.add(recentSession.id, "assistant", "已确认 SQLite WAL 性能稳定");
    db2.$client.prepare("UPDATE sessions SET updated_at = ?, last_user_message_at = ? WHERE id = ?")
      .run(now - 2 * DAY, now - 2 * DAY, recentSession.id);
    // 将上次总览巩固时间拨回 2 天前，使重启后满足每日巩固节流并触发第二轮增量巩固
    const overviewRow = db2.$client.prepare("SELECT value FROM settings WHERE key = ?").get("memory.overview") as { value?: string } | undefined;
    if (overviewRow?.value) {
      const parsedOverview = JSON.parse(overviewRow.value) as Record<string, unknown>;
      parsedOverview.generatedAt = now - 2 * DAY;
      db2.$client.prepare("UPDATE settings SET value = ? WHERE key = ?").run(JSON.stringify(parsedOverview), "memory.overview");
    }
    closeDb(db2);

    // 重启 runtime：自动恢复持久化状态并增量巩固
    runtime = startRuntime(directory, database);
    await runtime.request({ type: "secret.set", requestId: "k2", key: "model.apiKey:local", value: "local-fixture" }, "secret.saved");
    const secondState = await runtime.waitEvent("memory.state", (e) => (e.state.observations?.[0]?.proofCount ?? 0) >= 2);
    expect(consolidationRound).toBeGreaterThanOrEqual(2);
    expect(observedId).toHaveLength(16);
    expect(secondState.state.observations![0]).toMatchObject({
      id: observedId,
      topic: "storage",
      proofCount: 2,
      content: "本地存储采用 SQLite WAL 与内存缓存，已由多次会话验证",
    });

    // 验证 Frozen Append：第二次处理 oldSession 时使用了增量摘要提示，包含追加尾部内容且不再重传早期冻结块原文
    const oldSessionPrompts = summaryPrompts.filter((text) => text.includes(oldSession.id));
    expect(oldSessionPrompts.length).toBeGreaterThanOrEqual(2);
    expect(oldSessionPrompts.at(-1)).toContain("Earlier frozen summary");
    expect(oldSessionPrompts.at(-1)).toContain("FROZEN_TAIL_APPEND_CANARY");
    expect(oldSessionPrompts.at(-1)).not.toContain("OLD_FROZEN_BLOCK_CANARY");

    // 端到端聊天工具调用验证
    const ask = async (message: string) => {
      await runtime.request(
        { type: "agent.run", requestId: crypto.randomUUID(), sessionId: activeChat.id, message, model: "local/m", permissionMode: "full" },
        "agent.event",
        (event) => event.event.type === "agent.completed" && event.event.sessionId === activeChat.id,
      );
    };

    await ask("CHECK_LIST_AND_READ_PAGE");
    // 首轮声明的主工具列表必须含 qone_memory 且不含 qone_memory_explore（保护旧会话前缀缓存）
    expect(initialDeclaredTools).toContain("qone_memory");
    expect(initialDeclaredTools).not.toContain("qone_memory_explore");
    expect(toolResultsSeen.toolSearch).toContain("qone_memory_explore");
    expect(toolResultsSeen.listPages).toContain("storage-architecture");
    expect(toolResultsSeen.listPages).toContain("beta-private");
    expect(toolResultsSeen.listPages.indexOf("storage-architecture")).toBeLessThan(toolResultsSeen.listPages.indexOf("beta-private"));
    expect(toolResultsSeen.readPage).toContain("零外部数据库依赖");

    await ask("CHECK_HYBRID_SEARCH");
    expect(toolResultsSeen.hybridSearch).toContain("storage-architecture");
    expect(toolResultsSeen.hybridSearch).toContain("proof_count");
    expect(toolResultsSeen.hybridSearch).toContain("token_budget");

    await ask("CHECK_CONV_TIME_FILTER");
    expect(toolResultsSeen.convSearch).toContain("RECENT_CONV_CANARY");
    expect(toolResultsSeen.convSearch).not.toContain("OLD_FROZEN_BLOCK_CANARY");
    expect(toolResultsSeen.convSearch).not.toContain("BETA_ONLY_SECRET_PAGE");

    await ask("CHECK_BETA_ISOLATION");
    expect(toolResultsSeen.betaBlocked).toContain('"ok":true');
    expect(toolResultsSeen.betaBlocked).toContain("BETA_ONLY_SECRET_PAGE");
  } finally {
    await runtime.close();
    server.stop(true);
    await rm(directory, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}, 60_000);
