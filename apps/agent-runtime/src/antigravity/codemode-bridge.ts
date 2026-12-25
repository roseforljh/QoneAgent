import { createCodemodeExtension, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { CODEMODE_HELPERS, repairStoredHelper } from "../codemode-helpers.js";

export interface AntigravityCodemodeOptions {
  callableTools: readonly ToolDefinition[];
  initialEntries?: readonly unknown[];
  onCustomEntry?: (entry: { type: "custom"; customType: string; data: unknown }) => void;
}

/**
 * 复用 Pi 内置 QuickJS `codemode` 沙箱，使 Antigravity ACP 可在单次脚本中
 * 并发编排 `server_*`、内置浏览器、子代理等全部 QoneAgent 桥接工具，并支持 `store()/load()` 持久化。
 */
export function createAntigravityCodemodeTool(options: AntigravityCodemodeOptions): ToolDefinition | undefined {
  const callable = options.callableTools.filter((tool) => tool.name !== "codemode");
  if (!callable.length) return undefined;

  const branchEntries: unknown[] = [...(options.initialEntries ?? [])];
  const toolByName = new Map(callable.map((tool) => [tool.name, tool]));
  let registered: ToolDefinition | undefined;
  let listTools: ((event: { systemPromptOptions: { sections: Record<string, string> } }) => void) | undefined;

  // An inline budget keeps declarations in the description: ACP turns have no Pi `codemode` prompt section.
  const extension = createCodemodeExtension({ models: false, inlineBudget: 3000 });
  extension({
    registerTool: (def: ToolDefinition) => {
      if (def.name === "codemode") registered = def;
    },
    on: (event: string, handler: typeof listTools) => {
      if (event === "before_agent_start") listTools = handler;
    },
    getAllTools: () => [...callable.map((tool) => ({ ...tool, exposure: "codemode" })), { name: "codemode", exposure: "model-only" }],
    getPendingNamespaces: () => [],
    getActiveTools: () => ["codemode"],
    getSettings: () => ({ codemode: { mode: "on" } }),
    appendEntry: (customType: string, data: unknown) => {
      const entry = { type: "custom" as const, customType, data };
      branchEntries.push(entry);
      options.onCustomEntry?.(entry);
    },
  } as never);

  if (!registered) return undefined;
  const baseTool = registered;
  const sections: Record<string, string> = {};
  listTools?.({ systemPromptOptions: { sections } });
  const description = [baseTool.description, CODEMODE_HELPERS, sections.codemode].filter(Boolean).join("\n\n");

  const contextFor = (callerId: string) => ({
    tools: callable,
    sessionManager: {
      getBranch: () => branchEntries,
    },
    executeTool: async (name: string, args: unknown, opts?: { signal?: AbortSignal }) => {
      // Under the script's id, like Pi's nested calls, so a call can be traced to its script.
      const id = `${callerId}/${crypto.randomUUID()}`;
      const target = toolByName.get(name);
      if (!target) {
        return {
          toolCall: { id, name, arguments: args },
          result: { content: [{ type: "text", text: `Unknown tool: ${name}` }], details: {} },
          isError: true,
        };
      }
      try {
        const result = await target.execute(id, args as never, opts?.signal, undefined, undefined as never);
        const isError = Boolean((result as { isError?: unknown } | undefined)?.isError);
        return {
          toolCall: { id, name, arguments: args },
          result: result ?? { content: [{ type: "text", text: "" }], details: {} },
          isError,
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        return {
          toolCall: { id, name, arguments: args },
          result: { content: [{ type: "text", text: message }], details: {} },
          isError: true,
        };
      }
    },
  });

  return {
    ...baseTool,
    description,
    execute: (toolCallId, params, signal, onUpdate) => {
      const input = params && typeof params === "object" && "code" in params && typeof params.code === "string"
        ? { ...params, code: repairStoredHelper(params.code) } : params;
      return baseTool.execute(toolCallId, input, signal, onUpdate, contextFor(toolCallId) as never);
    },
  };
}
