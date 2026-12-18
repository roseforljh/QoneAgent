import { expect, test } from "bun:test";
import { ModelRuntime, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall, type FauxResponseFactory } from "@earendil-works/pi-ai/providers/faux";
import { Type } from "typebox";
import { PiAdapter } from "../src/pi-adapter";
import { applyToolExposure, usedToolNames, withNotFoundSearch } from "../src/tool-exposure";
import { searchDeferredTools } from "../src/antigravity/deferred-tools";

test("durable sessions retain search results without promoting tools or duplicating the catalog", async () => {
  const faux = fauxProvider({ provider: "tool-exposure-restore", models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const history: { role: string; content: string; createdAt: number; rawMessage: unknown }[] = [];
  const adapter = new PiAdapter(event => {
    if (event.type !== "message.completed") return;
    const rawMessage = (event.payload as { message: { role: string; content: unknown } }).message;
    if (["user", "assistant", "toolResult"].includes(rawMessage.role)) history.push({ role: rawMessage.role, content: "", rawMessage, createdAt: Date.now() });
  }, { serverTools: () => [makeTool(async () => ({ content: [{ type: "text", text: "result" }], details: {} }))] }, undefined, () => history);
  Object.assign(adapter, { modelRuntime: runtime });
  faux.setResponses([
    fauxAssistantMessage(fauxToolCall("tool_search", { query: "SSH server execute command" })),
    fauxAssistantMessage(fauxToolCall("call_tool", { name: "server_exec", arguments: { command: "read only" } })),
    fauxAssistantMessage(fauxText("first result")),
    context => {
      expect((adapter as any).sessions.get("restore").getActiveToolNames()).not.toContain("server_exec");
      const outputs = context.messages.filter(message => message.role === "toolResult");
      expect(JSON.stringify(outputs[0]?.content)).toContain("server_exec");
      expect(outputs[1]?.content).toEqual([{ type: "text", text: "result" }]);
      const user = context.messages.findLast(message => message.role === "user");
      expect(JSON.stringify(user?.content)).not.toContain("on-demand-tools");
      expect(JSON.stringify(context.messages.filter(message => message.role === "system"))).toContain("- servers: SSH servers");
      expect(JSON.stringify(context.messages)).toContain("first result");
      return fauxAssistantMessage(fauxText("restored result"));
    },
  ]);
  const options = { model: "tool-exposure-restore/model", cwd: process.cwd(), permissionMode: "full" as const };
  try {
    await adapter.run("restore", "discover a tool", options, () => {});
    expect(adapter.hasSession("restore")).toBe(false);
    await adapter.run("restore", "continue", options, () => {});
    expect(adapter.hasSession("restore")).toBe(false);
    // A pre-upgrade search result still grants its old direct declaration on restore.
    const legacy = history.find(item => item.role === "toolResult")!;
    legacy.rawMessage = { ...legacy.rawMessage as object, details: { loaded: ["server_exec"] } };
    faux.appendResponses([
      () => {
        expect((adapter as any).sessions.get("restore").getActiveToolNames()).toContain("server_exec");
        return fauxAssistantMessage(fauxToolCall("server_exec", { command: "read only" }));
      },
      context => {
        expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "server_exec", isError: false });
        return fauxAssistantMessage(fauxText("legacy tool works"));
      },
    ]);
    await adapter.run("restore", "continue legacy session", options, () => {});
  } finally { await adapter.disposeSession("restore"); }
});

const makeTool = (execute: ToolDefinition["execute"]): ToolDefinition => ({
  name: "server_exec", label: "SSH command", description: "Execute an SSH server command",
  parameters: Type.Object({ command: Type.String() }), execute,
});

test("exact discovery stays repeatable, preserves media, and cannot route direct tools", async () => {
  const faux = fauxProvider({ provider: "stable-search", models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const image = { type: "image" as const, mimeType: "image/png", data: "aW1n" };
  const adapter = new PiAdapter(() => {});
  Object.assign(adapter, { modelRuntime: runtime });
  const tool = { ...makeTool(async () => ({ content: [image], details: {} })), name: "qone_browser_capture" };
  await adapter.setCustomTools([tool, { ...tool, name: "qone_browser_capture_more" }]);
  faux.setResponses([
    ...Array.from({ length: 2 }, () => fauxAssistantMessage(fauxToolCall("tool_search", { query: tool.name }))),
    fauxAssistantMessage(fauxToolCall("call_tool", { name: tool.name, arguments: { command: "fixture" } })),
    fauxAssistantMessage(fauxToolCall("call_tool", { name: "ls", arguments: {} })),
    context => {
      const results = context.messages.filter(message => message.role === "toolResult");
      for (const result of results.slice(0, 2)) {
        expect(JSON.stringify(result.content)).toContain(tool.name);
        expect(JSON.stringify(result.content)).not.toContain("qone_browser_capture_more");
      }
      expect(results[2]?.content).toEqual([image]);
      expect(results[3]).toMatchObject({ isError: true });
      return fauxAssistantMessage(fauxText("done"));
    },
  ]);
  try {
    await adapter.run("stable", "test", { model: "stable-search/model", cwd: process.cwd(), permissionMode: "full" }, () => {});
  } finally { await adapter.disposeSession("stable"); }
});

test("integrations defer their schemas and restore only tools used in history", () => {
  const tool = { ...makeTool(async () => ({ content: [], details: {} })), promptSnippet: "deferred snippet", promptGuidelines: ["deferred rule"] };
  const direct = { ...makeTool(async () => ({ content: [], details: {} })), name: "read", promptSnippet: "direct snippet", promptGuidelines: ["direct rule"] };
  const loadout = applyToolExposure([tool, direct], { name: "servers", description: "SSH servers" });
  expect(loadout.tools[0]!.exposure).toBe("deferred");
  expect((loadout.tools[0] as { promptSnippet?: unknown }).promptSnippet).toBeUndefined();
  expect((loadout.tools[0] as { promptGuidelines?: unknown }).promptGuidelines).toBeUndefined();
  expect(loadout.tools[1]!.exposure).toBeUndefined();
  expect((loadout.tools[1] as { promptSnippet?: unknown }).promptSnippet).toBe("direct snippet");
  expect((loadout.tools[1] as { promptGuidelines?: unknown }).promptGuidelines).toEqual(["direct rule"]);
  expect(loadout.namespaces).toContain("- servers: SSH servers");
  expect(loadout.namespaces).not.toContain("server_exec");
  const mcpTool = { ...tool, name: "mcp_fixture_read_record", qoneToolName: "mcp:fixture:read_record" };
  const mcp = applyToolExposure([mcpTool]);
  expect(mcp.namespaces).toContain("- mcp_fixture: MCP server fixture");
  expect(mcp.namespaces).toContain("MCP server fixture, connected. Execute an SSH server command");
  expect(mcp.namespaces).not.toContain(mcpTool.name);
  expect(applyToolExposure([mcpTool, { ...mcpTool, name: "mcp_fixture_search", qoneToolName: "mcp:fixture:search" }]).namespaces).toBe(mcp.namespaces);
  expect(usedToolNames([null, { content: "text" }, { content: [{ type: "toolCall", name: "server_exec" }, { type: "text", text: "read" }] }])).toEqual(new Set(["server_exec"]));
  expect([...usedToolNames([{ role: "toolResult", toolName: "tool_search", details: { loaded: ["qone_app_list", "server_exec"] } }, { content: [{ type: "toolCall", name: "server_exec" }, { type: "toolCall", name: "qone_rss_read" }] }])]).toEqual(["qone_app_list", "server_exec", "qone_rss_read"]);
});

test("a not-found fetch appends real same-host URLs from one web search", async () => {
  const queries: string[] = [];
  const search = {
    name: "mcp_claude-1_web_search_exa", qoneToolName: "mcp:claude-1:web_search_exa", label: "search", description: "Search the web.",
    parameters: Type.Object({ query: Type.String() }),
    execute: async (_id: string, args: { query: string }) => {
      queries.push(args.query);
      return { content: [{ type: "text", text: "Title: A\nURL: https://d.example/guides/configure-mcp-servers\nTitle: B\nURL: https://other.example/x\nURL: https://d.example/guides/mcp-elicitation." }], details: {} };
    },
  } as unknown as ToolDefinition;
  const fetchTool = (text: string, isError: boolean) => ({
    name: "mcp_claude-1_web_fetch_exa", qoneToolName: "mcp:claude-1:web_fetch_exa", label: "fetch", description: "Fetch pages.",
    parameters: Type.Object({ urls: Type.Array(Type.String()) }),
    execute: async () => ({ content: [{ type: "text", text }], details: {}, isError }),
  }) as unknown as ToolDefinition;
  const missing = "Error fetching URL(s): https://d.example/guides/configure-mcp: CRAWL_NOT_FOUND; https://d.example/workspace/mcp/overview: CRAWL_NOT_FOUND";
  const [, fetch] = withNotFoundSearch([search, fetchTool(missing, true)]);
  const result = await fetch!.execute("1", { urls: ["https://d.example/guides/configure-mcp", "https://d.example/workspace/mcp/overview"] } as never, undefined, undefined, undefined as never);
  expect(queries).toEqual(["site:d.example guides configure mcp workspace overview"]);
  expect(result.content[0]).toEqual({ type: "text", text: missing });
  const hint = (result.content[1] as { text: string }).text;
  expect(hint).toContain("- https://d.example/guides/configure-mcp-servers\n- https://d.example/guides/mcp-elicitation");
  expect(hint).not.toContain("other.example");
  // 其他失败与成功都不触发搜索。
  for (const [text, isError] of [["Error fetching URL(s): https://d.example/a: SOURCE_NOT_AVAILABLE", true], ["page body", false]] as const) {
    const [, other] = withNotFoundSearch([search, fetchTool(text, isError)]);
    const plain = await other!.execute("2", { urls: ["https://d.example/a"] } as never, undefined, undefined, undefined as never);
    expect(plain.content).toHaveLength(1);
  }
  expect(queries).toHaveLength(1);
});

test("defers built-in browser tools while keeping direct web search/fetch MCP tools declared and naming MCP servers clearly", () => {
  const dummy: ToolDefinition["execute"] = async () => ({ content: [], details: {} });
  const browserOpen: ToolDefinition = {
    name: "qone_browser_open", label: "Open", description: "Open built-in browser",
    parameters: Type.Object({ url: Type.String() }), execute: dummy,
  };
  const exaSearch = {
    name: "mcp_claude_123_web_search_exa",
    qoneToolName: "mcp:claude-123:web_search_exa",
    qoneMcpServerName: "exa",
    label: "Exa search",
    description: "Search the web for any topic.",
    parameters: Type.Object({ query: Type.String() }),
    execute: dummy,
  };
  const exaAgent = {
    name: "mcp_claude_123_agent_run",
    qoneToolName: "mcp:claude-123:agent_run",
    qoneMcpServerName: "exa",
    label: "Exa agent",
    description: "Run an Exa research agent.",
    parameters: Type.Object({ query: Type.String() }),
    execute: dummy,
  };
  const playwrightTool = {
    name: "mcp_claude_pw_browser_navigate",
    qoneToolName: "mcp:claude-pw:browser_navigate",
    qoneMcpServerName: "playwright",
    qoneExternalBrowserMcp: true,
    label: "Playwright navigate",
    description: "Navigate external browser.",
    parameters: Type.Object({ url: Type.String() }),
    execute: dummy,
  };
  const customWebSearch = {
    name: "mcp_custom_search_web",
    qoneToolName: "mcp:custom:search_web",
    qoneMcpServerName: "SearXNG",
    label: "Search web",
    description: "Search web pages.",
    parameters: Type.Object({ query: Type.String() }),
    execute: dummy,
  };
  const loadout = applyToolExposure([browserOpen, exaSearch, exaAgent, playwrightTool, customWebSearch]);
  expect((loadout.tools[0] as { exposure?: string }).exposure).toBe("deferred");
  expect((loadout.tools[1] as { exposure?: string }).exposure).toBeUndefined();
  expect((loadout.tools[2] as { exposure?: string }).exposure).toBe("deferred");
  expect((loadout.tools[3] as { exposure?: string }).exposure).toBe("deferred");
  // Exa already supplies the declared search tool; a second search provider loads on demand.
  expect((loadout.tools[4] as { exposure?: string }).exposure).toBe("deferred");
  expect(loadout.namespaces).toContain("- browser:");
  expect(loadout.namespaces).toContain("MCP server exa (claude-123), connected.");
  expect(loadout.namespaces).toContain("External browser fallback MCP server playwright (claude-pw)");
  expect((applyToolExposure([customWebSearch]).tools[0] as { exposure?: string }).exposure).toBeUndefined();
});

test("declares one web search and one fetch tool across providers; crawlers stay deferred", () => {
  const dummy: ToolDefinition["execute"] = async () => ({ content: [], details: {} });
  const mcp = (server: string, raw: string, props: Record<string, ReturnType<typeof Type.String>>) => ({
    name: `mcp_${server}_${raw}`, qoneToolName: `mcp:${server}:${raw}`, label: raw, description: raw,
    parameters: Type.Object(props), execute: dummy,
  }) as ToolDefinition;
  const tools = [
    mcp("fc", "firecrawl_scrape", { url: Type.String() }),
    mcp("fc", "firecrawl_search", { query: Type.String() }),
    mcp("fc", "firecrawl_crawl", { url: Type.String() }),
    mcp("exa", "web_search_exa", { query: Type.String() }),
    mcp("exa", "web_fetch_exa", { urls: Type.String() }),
  ];
  const exposure = applyToolExposure(tools).tools.map((tool) => (tool as { exposure?: string }).exposure ?? "direct");
  expect(exposure).toEqual(["deferred", "deferred", "deferred", "direct", "direct"]);
  expect(applyToolExposure(tools.slice(0, 3)).tools.map((tool) => (tool as { exposure?: string }).exposure ?? "direct"))
    .toEqual(["direct", "direct", "deferred"]);
});

test("Codemode discovers a deferred MCP tool and filters a batch in one model round trip", async () => {
  const faux = fauxProvider({ provider: "qone-batch", models: [{ id: "model" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  const adapter = new PiAdapter(() => {});
  Object.assign(adapter, { modelRuntime: runtime });
  const ids = [1, 2, 3];
  const tool = {
    name: "mcp_fixture_read_record", qoneToolName: "mcp:fixture:read_record", label: "Read record",
    description: "Read a fixture record by numeric ID", parameters: Type.Object({ id: Type.Number() }),
    execute: async (_callId: string, { id }: { id: number }) => ({
      content: [{ type: "text" as const, text: JSON.stringify({ key: `record-${id}`, notes: "background-note ".repeat(200) }) }],
    }),
  };
  await adapter.setCustomTools([tool]);
  const calls = ids.map(id => fauxToolCall("call_tool", { name: tool.name, arguments: { id } }));
  const discover = () => fauxAssistantMessage(fauxToolCall("tool_search", { query: "read fixture record" }));
  const batch = fauxAssistantMessage(fauxToolCall("codemode", { code: `
    const [tool] = await searchTools("read fixture record", { namespace: "mcp_fixture", limit: 1 });
    const rows = await Promise.all(${JSON.stringify(ids)}.map(id => tools[tool.name]({ id })));
    return rows.map(row => JSON.parse(row).key);
  ` }));
  const reports = [];
  for (const [mode, steps] of Object.entries({
    serial: [discover(), ...calls.map(call => fauxAssistantMessage(call))],
    parallel: [discover(), fauxAssistantMessage(calls)],
    codemode: [batch],
  })) {
    const requests: string[] = [];
    faux.setResponses([
      ...steps.map<FauxResponseFactory>((step, index) => context => {
        const messages = JSON.stringify(context.messages);
        if (index === 0) expect(messages).not.toContain(tool.name);
        requests.push(messages);
        return step;
      }),
      context => {
        const messages = JSON.stringify(context.messages);
        for (const id of ids) expect(messages).toContain(`record-${id}`);
        expect(messages.includes("background-note")).toBe(mode !== "codemode");
        requests.push(messages);
        return fauxAssistantMessage(fauxText("done"));
      },
    ]);
    try {
      await adapter.run(mode, "Find the keys of fixture records 1, 2 and 3", { model: "qone-batch/model", cwd: process.cwd(), permissionMode: "full" }, () => {});
    } finally { await adapter.disposeSession(mode); }
    reports.push({ mode, requests: requests.length, messageBytes: requests.reduce((sum, request) => sum + Buffer.byteLength(request), 0) });
  }
  expect(reports.map(report => report.requests)).toEqual([5, 3, 2]);
  expect(reports[2]!.messageBytes).toBeLessThan(reports[1]!.messageBytes);
  console.info("Tool batch fixture (serialized model messages):", JSON.stringify(reports));
});

test("fixed search and codemode use live approval modes without promoting deferred tools", async () => {
  const faux = fauxProvider({ provider: "qone-tool-exposure", models: [{ id: "test" }] });
  const runtime = await ModelRuntime.create({ refreshOnCreate: false, allowModelNetwork: false });
  runtime.registerNativeProvider(faux.provider);
  let executions = 0;
  let approvals = 0;
  let reject = false;
  const failures: string[] = [];
  const scripts: string[] = [];
  let adapter: PiAdapter;
  adapter = new PiAdapter((event) => {
    const payload = event.payload as any;
    if (event.type === "approval.requested") {
      approvals++;
      expect(payload.toolName).toBe("server_exec");
      // Changing the composer's mode must release an already waiting nested call.
      if (reject) adapter.reject(payload.approvalId);
      else adapter.setPermissionMode("exposure", "full");
    }
    if (event.type === "tool.failed") failures.push(JSON.stringify(payload));
    if (event.type === "tool.completed" && payload.toolName === "codemode") scripts.push(JSON.stringify(payload.result));
  }, { serverTools: () => [makeTool(async () => { executions++; return { content: [{ type: "text", text: "executed" }], details: {} }; })] });
  Object.assign(adapter, { modelRuntime: runtime });
  const active = () => (adapter as any).sessions.get("exposure").getActiveToolNames() as string[];
  faux.setResponses([
    () => {
      expect(active()).toContain("tool_search");
      expect(active()).toContain("codemode");
      expect(active()).not.toContain("server_exec");
      return fauxAssistantMessage(fauxToolCall("codemode", { code: 'return await tools.server_exec({command: "restart service"});' }));
    },
    fauxAssistantMessage(fauxText("script done")),
    () => {
      expect(active()).not.toContain("server_exec");
      return fauxAssistantMessage(fauxToolCall("tool_search", { query: "SSH server execute command" }));
    },
    () => {
      expect(active()).not.toContain("server_exec");
      expect(active()).toContain("call_tool");
      return fauxAssistantMessage(fauxToolCall("call_tool", { name: "server_exec", arguments: { command: "restart service" } }));
    },
    fauxAssistantMessage(fauxText("search done")),
    fauxAssistantMessage(fauxToolCall("codemode", { code: 'return await tools.server_exec({command: "restart service"});' })),
    fauxAssistantMessage(fauxText("auto done")),
  ]);
  const options = { cwd: process.cwd(), model: "qone-tool-exposure/test" };
  try {
    await adapter.run("exposure", "execute in script", { ...options, permissionMode: "ask" }, () => {});
    expect(approvals).toBe(1);
    expect(executions).toBe(1);
    await adapter.run("exposure", "find SSH tool", { ...options, permissionMode: "full" }, () => {});
    expect(approvals).toBe(1);
    expect(executions).toBe(2);
    await adapter.run("exposure", "execute again", { ...options, permissionMode: "auto" }, () => {});
    expect(approvals).toBe(2);
    expect(executions).toBe(3);
    expect(scripts).toHaveLength(2);
    expect(scripts.every((result) => result.includes("executed"))).toBe(true);
    expect(failures).toEqual([]);
    reject = true;
    faux.appendResponses([
      fauxAssistantMessage(fauxToolCall("codemode", { code: 'return await tools.server_exec({command: "restart service"});' })),
      fauxAssistantMessage(fauxText("rejected")),
    ]);
    await adapter.run("exposure", "reject this call", { ...options, permissionMode: "ask" }, () => {});
    expect(approvals).toBe(3);
    expect(executions).toBe(3);
    faux.appendResponses([
      fauxAssistantMessage(fauxToolCall("call_tool", { name: "server_exec", arguments: { command: "restart service" } })),
      context => {
        expect(context.messages.at(-1)).toMatchObject({ role: "toolResult", toolName: "call_tool", isError: true });
        return fauxAssistantMessage(fauxText("denied"));
      },
    ]);
    await adapter.run("exposure", "reject deferred call", { ...options, permissionMode: "ask" }, () => {});
    expect(approvals).toBe(4);
    expect(executions).toBe(3);
  } finally {
    await adapter.disposeSession("exposure");
  }
}, 60_000);

test("large MCP summaries surface server instructions and diverse representative tool names", () => {
  const dummy: ToolDefinition["execute"] = async () => ({ content: [], details: {} });
  const rea = (raw: string, description: string): ToolDefinition => ({
    name: `mcp_mcp_rea_${raw}`,
    qoneToolName: `mcp:mcp-rea:${raw}`,
    qoneMcpServerName: "REA",
    qoneMcpServerInstructions: "Reverse engineer binaries, Electron apps, APKs and firmware.",
    label: raw,
    description,
    parameters: Type.Object({ path: Type.String() }),
    execute: dummy,
  } as ToolDefinition);
  const tools = [
    rea("add_type_definition", "Add C struct definitions to the database."),
    rea("add_bookmark_note", "Add a bookmark note."),
    rea("add_extra_comment", "Add an extra comment."),
    rea("open_binary", "Open a local executable or archive."),
    rea("analyze_javascript_application", "Analyze an Electron ASAR or JavaScript app."),
    rea("decompile_all", "Export pseudocode for analyzed functions."),
  ];
  const loadout = applyToolExposure(tools);
  expect(loadout.namespaces).toContain("MCP server REA (mcp-rea), connected (6 tools, e.g.");
  expect(loadout.namespaces).toContain("open_binary");
  expect(loadout.namespaces).toContain("analyze_javascript_application");
  expect(loadout.namespaces).toContain("decompile_all");
  expect(loadout.namespaces).toContain("Reverse engineer binaries, Electron apps, APKs and firmware.");
  const ns = (loadout.tools[0] as ToolDefinition & { namespace?: { aliases?: readonly string[]; instructions?: string } }).namespace;
  expect(ns?.aliases).toEqual(["mcp-rea", "REA"]);
  expect(ns?.instructions).toBe("Reverse engineer binaries, Electron apps, APKs and firmware.");
});

test("searchDeferredTools supports namespace browsing, filtered search, raw exact lookup, and empty-hit hints", async () => {
  const dummy: ToolDefinition["execute"] = async () => ({ content: [], details: {} });
  const rea = (raw: string, description: string): ToolDefinition => ({
    name: `mcp_mcp_rea_${raw}`,
    qoneToolName: `mcp:mcp-rea:${raw}`,
    qoneMcpServerName: "REA",
    qoneMcpServerInstructions: "Use open_binary or analyze_javascript_application first.",
    label: raw,
    description,
    parameters: Type.Object({ path: Type.String() }),
    execute: dummy,
  } as ToolDefinition);
  const notes: ToolDefinition = {
    name: "mcp_notes_open_note",
    qoneToolName: "mcp:notes:open_note",
    qoneMcpServerName: "Notes",
    label: "open_note",
    description: "Open a markdown note.",
    parameters: Type.Object({ id: Type.String() }),
    execute: dummy,
  } as ToolDefinition;
  const loadout = applyToolExposure([
    rea("open_binary", "Open a local binary for reverse engineering."),
    rea("analyze_javascript_application", "Analyze an Electron ASAR application."),
    rea("decompile_all", "Decompile analyzed procedures to pseudocode."),
    notes,
  ]);
  const deferred = new Map(loadout.tools.map((tool) => [tool.name, tool]));

  // 按别名浏览紧凑目录，包含服务端 instructions 且不展开参数 JSON schema
  const browse = await searchDeferredTools(deferred, undefined, undefined, (tool) => tool.parameters, "REA");
  expect(browse.names).toHaveLength(3);
  expect(browse.text).toContain("Namespace mcp_mcp_rea (3 tools)");
  expect(browse.text).toContain("Instructions: Use open_binary or analyze_javascript_application first.");
  expect(browse.text).toContain("- mcp_mcp_rea_open_binary:");
  expect(browse.text).not.toContain("parameters:");

  // 限定 namespace 搜索时不返回其他 MCP 的工具
  const filtered = await searchDeferredTools(deferred, "open", 5, (tool) => tool.parameters, "mcp-rea");
  expect(filtered.names).toContain("mcp_mcp_rea_open_binary");
  expect(filtered.names).not.toContain("mcp_notes_open_note");

  // 原始 MCP 工具名精确直达
  const rawExact = await searchDeferredTools(deferred, "open_binary", undefined, (tool) => tool.parameters);
  expect(rawExact.names).toEqual(["mcp_mcp_rea_open_binary"]);

  // 中文词未命中时给出英文搜索和可用 namespace 引导
  const miss = await searchDeferredTools(deferred, "逆向 反编译", undefined, (tool) => tool.parameters);
  expect(miss.names).toEqual([]);
  expect(miss.text).toContain("English keywords");
  expect(miss.text).toContain("mcp_mcp_rea");
  expect(miss.text).toContain("mcp_notes");
});
