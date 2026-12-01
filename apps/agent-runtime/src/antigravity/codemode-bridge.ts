import { createCodemodeExtension, type ToolDefinition } from "@earendil-works/pi-coding-agent";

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

  const extension = createCodemodeExtension({ models: false });
  extension({
    registerTool: (def: ToolDefinition) => {
      if (def.name === "codemode") registered = def;
    },
    getAllTools: () => callable,
    getSettings: () => ({ codemode: { mode: "on" } }),
    appendEntry: (customType: string, data: unknown) => {
      const entry = { type: "custom" as const, customType, data };
      branchEntries.push(entry);
      options.onCustomEntry?.(entry);
    },
  } as never);

  if (!registered) return undefined;
  const baseTool = registered;
  const loadoutDescriptions = baseTool.prepareLoadout?.({
    registered: callable as never,
    declared: callable as never,
    callable: callable as never,
    getExposure: () => "codemode",
    getNamespace: (name) => (toolByName.get(name) as (ToolDefinition & { namespace?: unknown }) | undefined)?.namespace as never,
    getPromptGuidelines: (name) => (toolByName.get(name) as (ToolDefinition & { promptGuidelines?: string[] }) | undefined)?.promptGuidelines ?? [],
  });
  const description = loadoutDescriptions?.descriptions?.codemode ?? baseTool.description;

  const sessionContext = {
    tools: callable,
    sessionManager: {
      getBranch: () => branchEntries,
    },
    executeTool: async (name: string, args: unknown, opts?: { signal?: AbortSignal }) => {
      const id = crypto.randomUUID();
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
  };

  return {
    ...baseTool,
    description,
    execute: (toolCallId, params, signal, onUpdate) =>
      baseTool.execute(toolCallId, params, signal, onUpdate, sessionContext as never),
  };
}
