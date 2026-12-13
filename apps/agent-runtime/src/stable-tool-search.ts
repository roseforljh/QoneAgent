import type { ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { BRIDGE_DISCOVERY_TOOLS, searchDeferredTools } from "./antigravity/deferred-tools.js";

/** Never promote search hits to declarations: on providers without native incremental
 * tool loading that would invalidate the cached prefix of the entire conversation. */
export const stableToolSearch: ExtensionFactory = (pi) => {
  const [search, call] = BRIDGE_DISCOVERY_TOOLS;
  const deferred = () => pi.getAllTools().filter(tool => tool.exposure === "deferred");
  pi.registerTool({
    name: search.name, label: search.name, description: search.description,
    parameters: Type.Unsafe<{ query: string; limit?: number }>(search.inputSchema),
    exposure: "model-only", reachesTools: () => "all",
    async execute(_id, { query, limit }) {
      const tools = deferred();
      // An exact lookup only needs one schema. Explicit limits still request ranked alternatives.
      const exact = limit === undefined && tools.find(tool => tool.name === query.trim());
      const candidates = new Map((exact ? [exact] : tools).map(tool => [tool.name, tool]));
      const { text, names } = await searchDeferredTools(candidates, query, limit, tool => tool.parameters);
      // No details.loaded: legacy sessions alone restore promoted tool declarations.
      return { content: [{ type: "text", text }], details: { matches: names } };
    },
  });
  pi.registerTool({
    name: call.name, label: call.name, description: call.description,
    parameters: Type.Unsafe<{ name: string; arguments?: Record<string, unknown> }>(call.inputSchema),
    exposure: "model-only", reachesTools: input => [String(input.name)],
    async execute(_id, { name, arguments: args }, _signal, _update, ctx) {
      if (!deferred().some(tool => tool.name === name)) throw new Error(`Not an on-demand tool: ${name}. Check tool_search or use the declared tool directly.`);
      // Same validation, approvals, cancellation and nested events as codemode. Return
      // native content (including images) without echoing the nested call's UI details.
      const { result, isError } = await ctx.executeTool(name, args ?? {});
      return { content: result.content, details: {}, isError, terminate: result.terminate };
    },
  });
};
