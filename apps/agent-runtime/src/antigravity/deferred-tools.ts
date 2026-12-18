import { createToolSearchExtension, type ToolDefinition } from "@earendil-works/pi-coding-agent";

/**
 * Fixed discovery protocol shared by Antigravity and Pi main chats. Search results belong in
 * the transcript, not in the request's cached tool declarations.
 */
export const BRIDGE_TOOL_SEARCH = "tool_search";
export const BRIDGE_CALL_TOOL = "call_tool";

const MAX_DESCRIPTION_CHARS = 1_500;
const MAX_BROWSE_INSTRUCTIONS_CHARS = 1_500;
const DEFAULT_BROWSE_LIMIT = 40;

type ToolNamespaceMeta = { name: string; aliases?: readonly string[]; description?: string; instructions?: string };
type ExposedTool = ToolDefinition & { exposure?: string; namespace?: ToolNamespaceMeta; qoneToolName?: string };

export const isDeferredTool = (tool: ToolDefinition): boolean => (tool as ExposedTool).exposure === "deferred";

export const BRIDGE_DISCOVERY_TOOLS = [
  {
    name: BRIDGE_TOOL_SEARCH,
    description: "Search QoneAgent's on-demand tools (MCP servers, built-in browser, public web APIs, app media) by task using English keywords, or pass namespace to filter/browse a specific MCP server's tools. Returns matching tool names, descriptions and parameter schemas; run one with call_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What the tool should do in English keywords (e.g. \"decompile binary\", \"cloudflare dns records\") or an exact tool name. Omit or pass \"*\" when browsing a namespace." },
        namespace: { type: "string", description: "Optional namespace name or alias (e.g. \"mcp_mcp_rea\", \"REA\", \"browser\") to restrict search or browse a compact index of its tools." },
        limit: { type: "number", description: "Maximum number of tools to return. Defaults to 8 for search (40 when browsing a namespace)." },
      },
      required: [],
    },
  },
  {
    name: BRIDGE_CALL_TOOL,
    description: "Run an on-demand QoneAgent tool found with tool_search. Pass its exact name and the arguments its parameter schema describes.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Exact tool name returned by tool_search." },
        arguments: { type: "object", description: "Arguments for the tool, matching its parameter schema.", additionalProperties: true },
      },
      required: ["name"],
    },
  },
] as const;

type Searchable = Pick<ToolDefinition, "name" | "description" | "parameters" | "exposure"> & {
  label?: string;
  namespace?: ToolNamespaceMeta;
  qoneToolName?: string;
};

const normalizeId = (value: string) => value.trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
const firstLine = (text: string) => text.replace(/\r?\n+/g, " ").trim().slice(0, 160);

function rawToolNameOf(tool: Searchable): string | undefined {
  if (!tool.qoneToolName?.startsWith("mcp:")) return undefined;
  return tool.qoneToolName.split(":").slice(2).join(":") || undefined;
}

function namespaceKeys(ns: ToolNamespaceMeta | undefined): string[] {
  if (!ns) return [];
  const keys = new Set<string>();
  const add = (value: string | undefined) => {
    if (!value) return;
    const normalized = normalizeId(value);
    if (normalized) keys.add(normalized);
  };
  add(ns.name);
  if (ns.name.startsWith("mcp_")) {
    const stripped = ns.name.slice(4);
    add(stripped);
    if (stripped.startsWith("mcp_")) add(stripped.slice(4));
  }
  for (const alias of ns.aliases ?? []) {
    add(alias);
    if (alias.toLowerCase().startsWith("mcp-") || alias.toLowerCase().startsWith("mcp_")) add(alias.slice(4));
  }
  return [...keys];
}

function filterByNamespace<T extends Searchable>(tools: readonly T[], namespaceQuery: string): T[] {
  const target = normalizeId(namespaceQuery);
  if (!target) return [];
  const exact = tools.filter((tool) => namespaceKeys(tool.namespace).includes(target));
  if (exact.length) return exact;
  return tools.filter((tool) => namespaceKeys(tool.namespace).some((key) => key.includes(target)));
}

/** Rank with Pi's own `tool_search` (BM25 over names, descriptions, schemas and namespaces). */
async function rankDeferred(deferred: readonly Searchable[], query: string, limit?: number): Promise<string[]> {
  let search: ToolDefinition | undefined;
  createToolSearchExtension()({
    registerTool: (definition: ToolDefinition) => { search = definition; },
    getAllTools: () => deferred,
    // No promoted declarations: a later search must still find the same tool.
    getActiveTools: () => [],
    setActiveTools: () => {},
  } as never);
  if (!search) return [];
  const result = await search.execute("bridge-tool-search", { query, ...(limit !== undefined ? { limit } : {}) } as never, undefined, undefined, undefined as never);
  const loaded = (result as { details?: { loaded?: unknown } }).details?.loaded;
  return Array.isArray(loaded) ? loaded.filter((name): name is string => typeof name === "string") : [];
}

export async function searchDeferredTools<T extends Searchable>(
  deferred: ReadonlyMap<string, T>,
  query: string | undefined,
  limit: number | undefined,
  schemaOf: (tool: T) => unknown,
  namespace?: string,
): Promise<{ text: string; names: string[] }> {
  const q = (query ?? "").trim();
  const ns = (namespace ?? "").trim();
  if (!q && !ns) throw new Error("query or namespace must not be empty");

  const allTools = [...deferred.values()];
  const availableNamespaces = [...new Set(allTools.map((tool) => tool.namespace?.name).filter((name): name is string => Boolean(name)))];
  const scoped = ns ? filterByNamespace(allTools, ns) : allTools;
  if (ns && !scoped.length) {
    return {
      names: [],
      text: `No tools found in namespace "${ns}".${availableNamespaces.length ? ` Available namespaces: ${availableNamespaces.join(", ")}.` : ""}`,
    };
  }

  // 仅指定 namespace（或 query="*"）时返回紧凑工具清单与服务端 instructions，避免大型 MCP 一次性输出超大 schema。
  if (ns && (!q || q === "*")) {
    const max = limit !== undefined && Number.isInteger(limit) && limit > 0 ? limit : DEFAULT_BROWSE_LIMIT;
    const shown = scoped.slice(0, max);
    const nsMeta = shown[0]?.namespace;
    const nsName = nsMeta?.name ?? ns;
    const instructions = nsMeta?.instructions?.trim();
    const cappedInstructions = instructions && instructions.length > MAX_BROWSE_INSTRUCTIONS_CHARS
      ? `${instructions.slice(0, MAX_BROWSE_INSTRUCTIONS_CHARS)}…`
      : instructions;
    const lines = shown.map((tool) => `- ${tool.name}: ${firstLine(tool.description || tool.label || tool.name)}`);
    const header = `Namespace ${nsName} (${scoped.length} tool${scoped.length === 1 ? "" : "s"}${shown.length < scoped.length ? `, showing ${shown.length}` : ""}). Call tool_search with an exact tool name or English query to inspect parameters, then run one with call_tool.`;
    const parts = [header, ...(cappedInstructions ? [`Instructions: ${cappedInstructions}`] : []), lines.join("\n")];
    return { names: shown.map((tool) => tool.name), text: parts.join("\n\n") };
  }

  const exactMatches = scoped.filter((tool) => tool.name === q || rawToolNameOf(tool) === q);
  let names: string[];
  if (limit === undefined && exactMatches.length === 1) {
    names = [exactMatches[0]!.name];
  } else {
    const ranked = await rankDeferred(scoped, q, limit);
    const merged = [...exactMatches.map((tool) => tool.name), ...ranked.filter((name) => !exactMatches.some((tool) => tool.name === name))];
    names = limit !== undefined && Number.isInteger(limit) && limit > 0 ? merged.slice(0, limit) : merged;
  }

  const matches = names.map((name) => deferred.get(name)).filter((tool): tool is T => Boolean(tool));
  if (!matches.length) {
    const hint = availableNamespaces.length
      ? ` Try English keywords, or pass namespace to browse (available: ${availableNamespaces.join(", ")}).`
      : " Try English keywords for the task.";
    return { names, text: `No matching tools found.${hint}` };
  }
  const entries = matches.map((tool) => {
    const description = (tool.description || tool.label || tool.name).trim();
    const capped = description.length > MAX_DESCRIPTION_CHARS ? `${description.slice(0, MAX_DESCRIPTION_CHARS)}…` : description;
    return `## ${tool.name}\n${capped}\nparameters: ${JSON.stringify(schemaOf(tool))}`;
  });
  return { names, text: `Found ${matches.length} tool${matches.length === 1 ? "" : "s"}. Run one with call_tool { "name": "<tool name>", "arguments": { ... } }.\n\n${entries.join("\n\n")}` };
}

/** Namespace overview for the model, sent once per ACP session and again only when it changes. */
export function formatDeferredToolCatalog(namespaces: string): string {
  if (!namespaces) return "";
  return `<on-demand-tools>\nMore QoneAgent tools are available on demand. When a task fits a namespace below, prefer its specialized tools over ad-hoc shell scripts: find tools with mcp_qone_tool_search (use English keywords or pass namespace to browse a compact index), then run one with mcp_qone_call_tool (its exact name plus arguments). To combine several calls, use one mcp_qone_codemode script with api({ query, namespace }) and tools[name](args). Available namespaces:\n${namespaces}\n</on-demand-tools>`;
}
