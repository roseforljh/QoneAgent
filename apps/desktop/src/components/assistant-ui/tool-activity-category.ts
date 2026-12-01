import { toolFileChanges } from "@qone/protocol";

export type ToolActivityCategory = "file-change" | "exploration" | "command" | "integration" | "web-search" | "tool";

const FILE_CHANGE_TOOLS = new Set(["edit", "edit_file", "write", "write_file", "write_to_file", "apply_patch"]);
const EXPLORATION_TOOLS = new Set(["read", "read_file", "grep", "grep_search", "find", "find_by_name", "glob", "ls", "list_dir", "qone_video_use_file"]);
const COMMAND_TOOLS = new Set(["bash", "powershell", "shell", "sh", "exec", "run", "run_command", "codemode"]);
const BUILTIN_INTEGRATION_TOOLS = new Set(["qone_web_read", "qone_github_public"]);

export function isCommandTool(part: { toolName: string }): boolean {
  return COMMAND_TOOLS.has(part.toolName.toLowerCase());
}

export function toolActivityCategory(toolName: string, result?: unknown): ToolActivityCategory {
  if (FILE_CHANGE_TOOLS.has(toolName)) return "file-change";
  if (EXPLORATION_TOOLS.has(toolName)) return "exploration";
  if (isCommandTool({ toolName })) return "command";
  if (toolName === "web_search") return "web-search";
  return result !== undefined && toolFileChanges(result).length > 0 ? "file-change" : "tool";
}

export function isIntegrationTool(toolName: string): boolean {
  return toolName.startsWith("mcp:") || toolName.startsWith("mcp_") || BUILTIN_INTEGRATION_TOOLS.has(toolName);
}
