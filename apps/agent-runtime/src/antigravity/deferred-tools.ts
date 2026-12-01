import { createToolSearchExtension, type ToolDefinition } from "@earendil-works/pi-coding-agent";

/**
 * Deferred QoneAgent tools for Antigravity, mirroring Pi's on-demand exposure: agy's tool list only
 * carries the declared tools plus these two, and the deferred ones (MCP servers, built-in browser,
 * public web APIs, app media) are found with `tool_search` and run with `call_tool`.
 * agy cannot add tools to a running session, so `call_tool` replaces Pi's "declared on the next call".
 */
export const BRIDGE_TOOL_SEARCH = "tool_search";
export const BRIDGE_CALL_TOOL = "call_tool";

const MAX_DESCRIPTION_CHARS = 1_500;

type ExposedTool = ToolDefinition & { exposure?: string; namespace?: { name: string; description: string } };

export const isDeferredTool = (tool: ToolDefinition): boolean => (tool as ExposedTool).exposure === "deferred";

export const BRIDGE_DISCOVERY_TOOLS = [
  {
    name: BRIDGE_TOOL_SEARCH,
    description: "Search QoneAgent's on-demand tools (MCP servers, built-in browser, public web APIs, app media) by task. Returns matching tool names, descriptions and parameter schemas; run one with call_tool.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "What the tool should do, e.g. \"cloudflare dns records\"." },
        limit: { type: "number", description: "Maximum number of tools to return. Defaults to 8." },
      },
      required: ["query"],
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

/** Rank with Pi's own `tool_search` (BM25 over names, descriptions, schemas and namespaces). */
async function rankDeferred(deferred: readonly ToolDefinition[], query: string, limit?: number): Promise<string[]> {
  let search: ToolDefinition | undefined;
  createToolSearchExtension()({
    registerTool: (definition: ToolDefinition) => { search = definition; },
    getAllTools: () => deferred,
    // Nothing stays loaded between calls: agy keeps no schema, so a repeated search must find the tool again.
    getActiveTools: () => [],
    setActiveTools: () => {},
  } as never);
  if (!search) return [];
  const result = await search.execute("bridge-tool-search", { query, ...(limit !== undefined ? { limit } : {}) } as never, undefined, undefined, undefined as never);
  const loaded = (result as { details?: { loaded?: unknown } }).details?.loaded;
  return Array.isArray(loaded) ? loaded.filter((name): name is string => typeof name === "string") : [];
}

export async function searchDeferredTools(
  deferred: ReadonlyMap<string, ToolDefinition>,
  query: string,
  limit: number | undefined,
  schemaOf: (tool: ToolDefinition) => unknown,
): Promise<string> {
  if (!query.trim()) throw new Error("query must not be empty");
  const names = await rankDeferred([...deferred.values()], query, limit);
  const matches = names.map((name) => deferred.get(name)).filter((tool): tool is ToolDefinition => Boolean(tool));
  if (!matches.length) return "No matching tools found. Try other words for the task.";
  const entries = matches.map((tool) => {
    const description = (tool.description || tool.label || tool.name).trim();
    const capped = description.length > MAX_DESCRIPTION_CHARS ? `${description.slice(0, MAX_DESCRIPTION_CHARS)}…` : description;
    return `## ${tool.name}\n${capped}\nparameters: ${JSON.stringify(schemaOf(tool))}`;
  });
  return `Found ${matches.length} tool${matches.length === 1 ? "" : "s"}. Run one with call_tool { "name": "<tool name>", "arguments": { ... } }.\n\n${entries.join("\n\n")}`;
}

/** Namespace overview for the model, sent once per ACP session and again only when it changes. */
export function formatDeferredToolCatalog(namespaces: string): string {
  if (!namespaces) return "";
  return `<on-demand-tools>\nMore QoneAgent tools are available on demand. Find them by task with mcp_qone_tool_search, then run one with mcp_qone_call_tool (its exact name plus arguments). To combine several calls, use one mcp_qone_codemode script with searchTools(query, { namespace }) and tools[name](args). Available namespaces:\n${namespaces}\n</on-demand-tools>`;
}
