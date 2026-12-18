import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { notFoundUrls } from "./web-access-memory.js";

type Namespace = { name: string; aliases?: readonly string[]; description: string; instructions?: string };

const REACH_TOOLS = new Set(["qone_bilibili_search", "qone_youtube_search", "qone_github_public", "qone_rss_read", "qone_v2ex", "qone_podcast_transcribe"]);
const REACH: Namespace = { name: "reach", description: "Public web data without a browser: GitHub API, V2EX, Bilibili and YouTube search, RSS feeds, podcast transcription" };
const APP_MEDIA: Namespace = { name: "app_media", description: "Download, inspect and list videos from Douyin, Bilibili, YouTube and other video apps" };
const MEMORY_EXPLORE: Namespace = { name: "memory_explore", description: "Browse living topic pages (list_pages, read_page) and run time-bounded or token-budgeted memory search (since, until, max_tokens)" };
const OUTPUT_SEARCH: Namespace = { name: "output_search", description: "Search indexed oversized tool outputs by keyword (qone_spill_search) using SQLite FTS5 + BM25" };
const SUBAGENT_SELECT: Namespace = { name: "subagent_select", description: "Anonymous best-of-N: pick the strongest of several subagent results for the same task, optionally against your own draft (select_subagent_result)" };
const BROWSER: Namespace = { name: "browser", description: "Qone built-in browser and OpenCLI site adapters — use only when web search, direct URL fetch, or service MCPs cannot cover login, anti-bot, or interactive rendering" };
// 已连接的通用网页搜索/抓取 MCP 核心工具直接声明，避免模型因搜不到工具而默认打开浏览器。
// 数组顺序即优先级：搜索、抓取各只直接声明一个，其余同类工具延迟加载，避免每次请求重复携带多套大 schema。
const DIRECT_WEB_MCP_TOOLS = new Set([
  "web_search_exa",
  "web_fetch_exa",
  "firecrawl_search",
  "firecrawl_scrape",
  "tavily_search",
  "tavily_extract",
  "brave_web_search",
  "perplexity_ask",
  "fetch",
]);

type WebKind = "search" | "fetch";

/** Search or single-page fetch MCP tool; crawlers and other bulk tools stay deferred. */
function directWebKind(rawToolName: string, tool: ToolDefinition, externalBrowser?: boolean): WebKind | undefined {
  if (externalBrowser) return undefined;
  const kind = (): WebKind => /search|perplexity_ask/i.test(rawToolName) ? "search" : "fetch";
  if (DIRECT_WEB_MCP_TOOLS.has(rawToolName)) return kind();
  // 按工具命名语义与参数字段自动识别任意网页搜索/抓取 MCP，不再局限于固定工具名表
  const isWebAction = /(?:^|[_-])(?:web[_-]?search|search[_-]?web|web[_-]?fetch|fetch[_-]?url|read[_-]?url|scrape)(?:$|[_-])/i.test(rawToolName);
  if (!isWebAction) return undefined;
  const props = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
  return props && ("url" in props || "urls" in props || "query" in props || "q" in props) ? kind() : undefined;
}

function mcpParts(tool: ToolDefinition) {
  const meta = tool as ToolDefinition & { qoneToolName?: string; qoneExternalBrowserMcp?: boolean };
  if (!meta.qoneToolName?.startsWith("mcp:")) return undefined;
  const parts = meta.qoneToolName.split(":");
  return { server: parts[1]!, rawToolName: parts.slice(2).join(":"), externalBrowser: meta.qoneExternalBrowserMcp };
}

/** One declared web search tool and one declared fetch tool, chosen by DIRECT_WEB_MCP_TOOLS order, then tool order. */
export function directWebToolNames(tools: readonly ToolDefinition[]): Set<string> {
  const priority = [...DIRECT_WEB_MCP_TOOLS];
  const rank = (raw: string) => { const index = priority.indexOf(raw); return index < 0 ? priority.length : index; };
  const chosen = new Map<WebKind, { name: string; rank: number }>();
  for (const tool of tools) {
    const mcp = mcpParts(tool);
    const kind = mcp && directWebKind(mcp.rawToolName, tool, mcp.externalBrowser);
    if (!mcp || !kind) continue;
    const current = chosen.get(kind);
    const candidate = { name: tool.name, rank: rank(mcp.rawToolName) };
    if (!current || candidate.rank < current.rank) chosen.set(kind, candidate);
  }
  return new Set([...chosen.values()].map((entry) => entry.name));
}

function isBuiltInBrowserToolName(name: string): boolean {
  return name.startsWith("qone_browser_") || name.startsWith("qone_opencli_") || name.startsWith("qone_twitter_");
}

const textOfResult = (result: unknown) => {
  const content = (result as { content?: unknown } | undefined)?.content;
  return Array.isArray(content) ? content.map((item) => typeof item?.text === "string" ? item.text : "").join("\n") : "";
};

/** 按域名和路径关键词搜一次，返回同域名下最多 3 个真实链接。 */
async function realUrlsHint(search: ToolDefinition, missing: string[], signal?: AbortSignal): Promise<string | undefined> {
  const parsed = missing.flatMap((url) => { try { return [new URL(url)]; } catch { return []; } });
  const host = parsed[0]?.hostname;
  if (!host) return undefined;
  const words = new Set<string>();
  for (const url of parsed.filter((item) => item.hostname === host)) {
    let path = url.pathname;
    try { path = decodeURIComponent(path); } catch { /* 保留原始路径 */ }
    for (const word of path.split(/[^\p{L}\p{N}]+/u)) if (word.length > 1 && !/^\d+$/.test(word)) words.add(word);
  }
  const query = `site:${host} ${[...words].join(" ")}`.trim();
  const result = await search.execute(`not-found-search-${crypto.randomUUID()}`, { query } as never, signal, undefined, undefined as never);
  const skip = new Set(missing);
  const found = new Set<string>();
  for (const raw of textOfResult(result).match(/https?:\/\/[^\s"'<>)\]]+/g) ?? []) {
    const url = raw.replace(/[),.;!?]+$/, "");
    try { if (new URL(url).hostname !== host || skip.has(url)) continue; } catch { continue; }
    found.add(url);
    if (found.size >= 3) break;
  }
  if (!found.size) return undefined;
  return `These URLs do not exist (likely guessed): ${missing.join(", ")}. Real pages on ${host} from a web search for "${query}":\n${[...found].map((url) => `- ${url}`).join("\n")}`;
}

/**
 * 网页抓取返回“页面不存在”时（多为模型猜错链接），用已声明的网页搜索工具搜一次，把同域名的真实链接附在失败结果后，
 * 模型同一轮就能换用正确链接。只在失败时触发，工具声明不变，不影响提示缓存。
 * 在权限包装之前套用：这次只读搜索由已获批准的抓取触发，不再单独弹审批。
 */
export function withNotFoundSearch(tools: ToolDefinition[]): ToolDefinition[] {
  const directWeb = directWebToolNames(tools);
  const search = tools.find((tool) => {
    const mcp = directWeb.has(tool.name) ? mcpParts(tool) : undefined;
    const props = (tool.parameters as { properties?: Record<string, unknown> } | undefined)?.properties;
    return mcp && directWebKind(mcp.rawToolName, tool, mcp.externalBrowser) === "search" && props && "query" in props;
  });
  if (!search) return tools;
  return tools.map((tool) => {
    const mcp = mcpParts(tool);
    if (!mcp || directWebKind(mcp.rawToolName, tool, mcp.externalBrowser) !== "fetch") return tool;
    return {
      ...tool,
      execute: async (id, params, signal, onUpdate, ctx) => {
        const result = await tool.execute(id, params, signal, onUpdate, ctx);
        const missing = notFoundUrls(params, result);
        if (!missing.length || signal?.aborted) return result;
        const hint = await realUrlsHint(search, missing, signal).catch(() => undefined);
        return hint ? { ...result, content: [...result.content, { type: "text" as const, text: hint }] } : result;
      },
    } as ToolDefinition;
  });
}

/**
 * Which tools stay declared and which load on demand. Core coding, shell,
 * subagent, memory, goal, and direct web search/fetch tools are always declared;
 * built-in browser tools and heavy integrations (MCP servers, SSH servers, app
 * media, public web APIs) are `deferred`: found with `tool_search` or called
 * from codemode scripts, so their schemas cost nothing until they are needed.
 */
export function namespaceFor(tool: ToolDefinition, servers?: Namespace, directWeb?: ReadonlySet<string>): Namespace | undefined {
  const meta = tool as ToolDefinition & { qoneMcpServerName?: string; qoneMcpServerInstructions?: string; qoneExternalBrowserMcp?: boolean };
  const mcp = mcpParts(tool);
  if (mcp) {
    const { server } = mcp;
    if (directWeb ? directWeb.has(tool.name) : directWebKind(mcp.rawToolName, tool, mcp.externalBrowser)) return undefined;
    const displayName = meta.qoneMcpServerName?.trim();
    const label = displayName && displayName !== server ? `${displayName} (${server})` : server;
    const aliases = [...new Set([server, ...(displayName ? [displayName] : [])])];
    const instructions = meta.qoneMcpServerInstructions?.trim() || undefined;
    const prefix = meta.qoneExternalBrowserMcp
      ? `External browser fallback MCP server ${label} (prefer web search/fetch and Qone built-in browser first; use only when built-in browser cannot support the task)`
      : `MCP server ${label}`;
    return {
      name: `mcp_${server.replace(/[^a-zA-Z0-9_]/g, "_")}`,
      aliases,
      description: prefix,
      ...(instructions ? { instructions } : {}),
    };
  }
  if (isBuiltInBrowserToolName(tool.name)) return BROWSER;
  if (REACH_TOOLS.has(tool.name)) return REACH;
  if (tool.name === "qone_memory_explore") return MEMORY_EXPLORE;
  if (tool.name === "qone_spill_search") return OUTPUT_SEARCH;
  if (tool.name === "select_subagent_result") return SUBAGENT_SELECT;
  if (tool.name.startsWith("qone_douyin_") || tool.name.startsWith("qone_app_")) return APP_MEDIA;
  if (tool.name.startsWith("server_") && servers) return servers;
  return undefined;
}

/** `namespaces` feeds Antigravity's prompt; on the Pi path, Pi's own `codemode` prompt section lists them. */
export interface ToolLoadout { tools: ToolDefinition[]; namespaces: string }

const firstSentence = (text: string) => text.trim().split(/(?<=[.!?。])\s|\n/)[0]!.trim().slice(0, 160);
const compactText = (text: string, limit: number) => {
  const normalized = text.replace(/\s+/g, " ").trim();
  return normalized.length > limit ? `${normalized.slice(0, limit)}…` : normalized;
};

/** 按工具名首词分桶并轮询抽样代表性原始工具名，避免大型 MCP 摘要被字母表前几个工具垄断。 */
function representativeToolNames(tools: readonly ToolDefinition[], limit = 12): string[] {
  const rawNames = [...new Set(tools.map((tool) => mcpParts(tool)?.rawToolName).filter((name): name is string => Boolean(name)))];
  const buckets = new Map<string, string[]>();
  for (const name of rawNames) {
    const token = name.toLowerCase().split(/[_-]/).find(Boolean) ?? name.toLowerCase();
    const list = buckets.get(token) ?? [];
    list.push(name);
    buckets.set(token, list);
  }
  for (const list of buckets.values()) list.sort((a, b) => a.length - b.length || a.localeCompare(b));
  const groups = [...buckets.values()];
  const picked: string[] = [];
  for (let round = 0; picked.length < limit; round++) {
    let added = false;
    for (const group of groups) {
      const candidate = group[round];
      if (!candidate) continue;
      picked.push(candidate);
      added = true;
      if (picked.length >= limit) break;
    }
    if (!added) break;
  }
  return picked;
}

/**
 * A server id alone ("mcp-cloudflare-docs") hides what an MCP server can do, so the
 * model never thinks to search it. Prefer server instructions and diverse representative
 * tool names for large servers so the model recognizes core capabilities at a glance.
 */
function mcpDescription(namespace: Namespace, tools: ToolDefinition[]): Namespace {
  const instructions = namespace.instructions ?? tools
    .map((tool) => (tool as ToolDefinition & { qoneMcpServerInstructions?: string }).qoneMcpServerInstructions?.trim())
    .find(Boolean);
  if (tools.length >= 3) {
    const samples = representativeToolNames(tools, 12);
    const sampleText = samples.length ? ` (${tools.length} tools, e.g. ${samples.join(", ")})` : ` (${tools.length} tools)`;
    const overview = instructions
      ? compactText(instructions, 220)
      : compactText([...new Set(tools.map((tool) => firstSentence(tool.description ?? "")).filter(Boolean))].join(" "), 180);
    return {
      ...namespace,
      ...(instructions ? { instructions } : {}),
      description: `${namespace.description}, connected${sampleText}.${overview ? ` ${overview}` : ""}`.trim(),
    };
  }
  const summary = instructions
    ? compactText(instructions, 300)
    : compactText([...new Set(tools.map((tool) => firstSentence(tool.description ?? "")).filter(Boolean))].join(" "), 300);
  return {
    ...namespace,
    ...(instructions ? { instructions } : {}),
    description: `${namespace.description}, connected. ${summary}`.trim(),
  };
}

export function applyToolExposure(tools: ToolDefinition[], servers?: Namespace): ToolLoadout {
  const directWeb = directWebToolNames(tools);
  const members = new Map<string, { namespace: Namespace; tools: ToolDefinition[] }>();
  for (const tool of tools) {
    const namespace = namespaceFor(tool, servers, directWeb);
    if (!namespace) continue;
    const entry = members.get(namespace.name) ?? { namespace, tools: [] };
    entry.tools.push(tool);
    members.set(namespace.name, entry);
  }
  const resolved = new Map([...members].map(([name, { namespace, tools: group }]) =>
    [name, name.startsWith("mcp_") ? mcpDescription(namespace, group) : namespace]));
  const groups = new Map([...resolved].map(([name, namespace]) => [name, namespace.description]));
  const result = tools.map((tool) => {
    const namespace = resolved.get(namespaceFor(tool, servers, directWeb)?.name ?? "");
    if (!namespace) return tool;
    // 延迟加载工具在 tool_search 后才进入活跃列表；移除其 promptSnippet/promptGuidelines，避免次轮重建时改动 systemPrompt 击穿前缀缓存。
    const { promptSnippet: _snippet, promptGuidelines: _guidelines, ...rest } = tool as ToolDefinition & { promptSnippet?: unknown; promptGuidelines?: unknown };
    return { ...rest, exposure: "deferred", namespace } as ToolDefinition;
  });
  return { tools: result, namespaces: [...groups].map(([name, description]) => `- ${name}: ${description}`).join("\n") };
}

/**
 * Tools the transcript declared, in the order they first appeared: names called in
 * assistant `toolCall` blocks and names `tool_search` loaded (`details.loaded`).
 * A rebuilt session re-declares them in this order so the provider-visible tool
 * list, and with it the cached prompt prefix, matches the one before the rebuild.
 */
export function usedToolNames(messages: unknown[]): Set<string> {
  const names = new Set<string>();
  for (const message of messages.flat()) {
    if (!message || typeof message !== "object") continue;
    const { content, toolName, details } = message as { content?: unknown; toolName?: unknown; details?: { loaded?: unknown } };
    if (toolName === "tool_search" && Array.isArray(details?.loaded)) {
      for (const name of details.loaded) if (typeof name === "string") names.add(name);
    }
    if (!Array.isArray(content)) continue;
    for (const block of content) {
      if (block && typeof block === "object" && (block as { type?: unknown }).type === "toolCall" && typeof (block as { name?: unknown }).name === "string") names.add((block as { name: string }).name);
    }
  }
  return names;
}
