// Tool approval policy. This is a gate for model-initiated tools, not an OS
// sandbox: a shell command or third-party tool can perform arbitrary I/O once
// approved. Keep that distinction visible when changing the mode descriptions.

import { isReadOnlyServerCommand } from "./servers/server-command-policy.js";
import { createLogger } from "@qone/shared";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { realpathSync } from "node:fs";
import path from "node:path";
import type { RunPermissionMode } from "@qone/protocol";

const log = createLogger("permission");

export type PermissionDecision = "allow" | "ask" | "deny";

export type ApprovalPolicy = "on-request" | "unless-trusted" | "never";
export type FileSystemAccess = "read-only" | "workspace-write" | "full";
export type NetworkAccess = "restricted" | "enabled";

/**
 * The three UI modes deliberately map to the same two axes used by Codex:
 * approval routing and the effective filesystem/network profile. The wrapper
 * below still provides the product's finer tool-level trust decisions.
 */
export interface PermissionProfile {
  approval: ApprovalPolicy;
  filesystem: FileSystemAccess;
  network: NetworkAccess;
}

export const PERMISSION_PROFILES: Record<RunPermissionMode, PermissionProfile> = {
  ask: { approval: "on-request", filesystem: "read-only", network: "restricted" },
  auto: { approval: "unless-trusted", filesystem: "workspace-write", network: "restricted" },
  full: { approval: "never", filesystem: "full", network: "enabled" },
};

export function permissionProfile(mode: RunPermissionMode = "ask"): PermissionProfile {
  return PERMISSION_PROFILES[mode];
}

export interface PermissionRuleStore {
  get(subjectId: string, permission: string): PermissionDecision | undefined;
}

export interface ToolContext {
  toolName: string;
  args?: unknown;
  workspacePath?: string;
}

export type QoneToolDefinition = ToolDefinition & { qoneToolName?: string };

function logicalToolName(tool: ToolDefinition): string {
  return (tool as QoneToolDefinition).qoneToolName ?? tool.name;
}

const TOOL_PERMISSIONS: Record<string, PermissionDecision> = {
  read: "allow",
  grep: "allow",
  find: "allow",
  ls: "allow",
  present: "allow",
  dispatch_subagent: "allow",
  list_subagents: "allow",
  inspect_subagent: "allow",
  control_subagent: "allow",
  run_subagent_workflow: "allow",
  wait_subagent: "allow",
  message_parent: "allow",

  write: "ask",
  edit: "ask",

  bash: "ask",
  powershell: "ask",

  // SSH servers: reads are free, changes are approved (server_exec is refined in decide()).
  server_read_file: "allow",
  server_open_port: "allow",
  server_exec: "ask",
  server_write_file: "ask",
  server_edit: "ask",
  server_terminal: "ask",
  server_upload: "ask",
  server_download: "ask",
};

// 保护常见凭据目录：非完全访问模式下强制弹窗确认，完全访问模式下尊重用户授权，显式 deny 始终生效。
const PROTECTED_DIR = /(?:^|[/\\])(?:\.ssh|\.aws|\.gnupg)(?:[/\\]|$)/i;

function splitShellTokens(command: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: string | undefined;
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;
    if (quote) {
      if (ch === quote) quote = undefined;
      else current += ch;
    } else if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) { tokens.push(current); current = ""; }
    } else {
      current += ch;
    }
  }
  if (current) tokens.push(current);
  return tokens;
}

/** 仅检测命令行里真实路径形式的凭据目录参数，不误伤正则搜索字面量（如 `\.ssh`）或纯提示文本。 */
function commandTouchesProtectedPath(command: string): boolean {
  for (const raw of splitShellTokens(command)) {
    const token = raw.replace(/^--?[a-z0-9_-]+=/i, "").trim();
    // 跳过以 `\.` 开头的正则转义搜索模式（如 `rg '\.ssh/'`），但不跳过 Windows 路径（如 `C:\Users\u\.ssh\id`）
    if (!token || /^\\\.[^/\\]/.test(token)) continue;
    if (/(?:^|[/\\])(?:\.ssh|\.aws|\.gnupg)[/\\]/i.test(token)
      || /^(?:~|\$HOME|\$env:USERPROFILE|[A-Za-z]:[/\\]|\.{0,2}[/\\])[^\s]*[/\\](?:\.ssh|\.aws|\.gnupg)(?:[/\\]|$)/i.test(token)) {
      return true;
    }
  }
  return false;
}

function touchesProtectedPath(ctx: ToolContext): boolean {
  const pathArg = pathArgument(ctx);
  const args = ctx.args as Record<string, unknown> | undefined;
  const command = typeof args?.command === "string" ? args.command : undefined;
  if (command && commandTouchesProtectedPath(command)) return true;
  if (pathArg) {
    const resolvedPath = canonicalPath(path.resolve(ctx.workspacePath ?? process.cwd(), pathArg));
    if (PROTECTED_DIR.test(resolvedPath.replaceAll("\\", "/"))) return true;
  }
  return false;
}

function canonicalPath(target: string): string {
  try {
    return realpathSync.native(target);
  } catch {
    try {
      return path.join(realpathSync.native(path.dirname(target)), path.basename(target));
    } catch {
      return target;
    }
  }
}

function insideWorkspace(target: string, workspacePath: string): boolean {
  const ws = canonicalPath(path.resolve(workspacePath)).toLowerCase();
  const resolved = canonicalPath(path.resolve(workspacePath, target)).toLowerCase();
  return resolved === ws || resolved.startsWith(`${ws}${path.sep}`);
}

const MUTATING_FILE_TOOLS = new Set(["write", "edit", "qone_douyin_download", "qone_app_download", "server_download"]);
const REMOTE_PATH_TOOLS = new Set(["server_read_file", "server_write_file", "server_edit"]);

function pathArgument(ctx: ToolContext): string | undefined {
  const args = ctx.args as Record<string, unknown> | undefined;
  // Remote server paths are not local files; transfers name their local side explicitly.
  if (REMOTE_PATH_TOOLS.has(ctx.toolName)) return undefined;
  if (ctx.toolName === "server_download") return typeof args?.local_path === "string" ? args.local_path : path.join("downloads", "servers");
  if (ctx.toolName === "server_upload") return typeof args?.local_path === "string" ? args.local_path : undefined;
  const candidate = args?.path ?? args?.file ?? (ctx.toolName === "qone_douyin_download" ? path.join("downloads", "douyin")
    : ctx.toolName === "qone_app_download" ? path.join("downloads", "app")
    : ctx.toolName === "powershell" || ctx.toolName === "bash" ? args?.cwd : undefined);
  return typeof candidate === "string" && candidate.length > 0 ? candidate : undefined;
}

function writesOutsideWorkspace(ctx: ToolContext): boolean {
  const target = pathArgument(ctx);
  return !!(target && ctx.workspacePath && MUTATING_FILE_TOOLS.has(ctx.toolName) && !insideWorkspace(target, ctx.workspacePath));
}

function autoApprovesCapability(ctx: ToolContext, capability: string): boolean {
  if (MUTATING_FILE_TOOLS.has(ctx.toolName)) {
    const target = pathArgument(ctx);
    return capability === "filesystem.write" && !!target && !!ctx.workspacePath && insideWorkspace(target, ctx.workspacePath);
  }
  return false;
}

export function decide(ctx: ToolContext): PermissionDecision {
  const args = ctx.args as Record<string, unknown> | undefined;
  const command = typeof args?.command === "string" ? args.command : undefined;

  if (touchesProtectedPath(ctx)) return "ask";

  const base = ctx.toolName === "server_exec" && command && isReadOnlyServerCommand(command) ? "allow"
    : ctx.toolName === "server_terminal" && args?.action !== "write" && args?.action !== "open" ? "allow"
    : TOOL_PERMISSIONS[ctx.toolName] ?? "ask";

  // cwd resolves relative paths; it is not a read sandbox. Only mutations
  // outside the workspace need boundary approval.
  if (writesOutsideWorkspace(ctx)) return "ask";

  return base;
}

export interface PermissionEvaluation {
  decision: PermissionDecision;
  permissions: string[];
  reason: "protected-path" | "rule" | "workspace" | "approval" | "allowed";
}

/** 显式拒绝规则始终优先；受保护凭据路径在非完全访问模式下要求审批，完全访问模式下尊重用户授权。 */
export function evaluatePermission(
  ctx: ToolContext,
  mode: RunPermissionMode = "ask",
  rules?: PermissionRuleStore,
  declaredPermissions: readonly string[] = [],
): PermissionEvaluation {
  const profile = permissionProfile(mode);
  const declared = [...new Set(declaredPermissions)];
  const basePermissions = permissionNames(ctx.toolName);
  // A plugin's manifest is its capability declaration. Do not add the
  // generic fallback capability when the plugin has declared concrete ones.
  const permissions = [...new Set(
    ctx.toolName.startsWith("plugin:") && declared.length > 0
      ? declared
      : [...basePermissions, ...declared],
  )];
  const subject = permissionSubject(ctx.toolName);
  if (permissions.some((permission) => rules?.get(subject, permission) === "deny")) {
    return { decision: "deny", permissions, reason: "rule" };
  }
  const protectedPath = touchesProtectedPath(ctx);
  if (protectedPath && profile.approval !== "never") {
    return { decision: "ask", permissions, reason: "protected-path" };
  }
  const base = decide(ctx);
  // An explicit allow cannot silently widen workspace-scoped write access.
  // Read/search/list tools may use any path accessible to the runtime user.
  if (writesOutsideWorkspace(ctx) && profile.filesystem !== "full") return { decision: "ask", permissions, reason: "workspace" };

  const needsApproval = permissions.some((permission) => {
    const rule = rules?.get(subject, permission);
    if (rule === "allow") return false;
    if (profile.approval === "never") return false;
    if (profile.approval === "unless-trusted" && autoApprovesCapability(ctx, permission)) return false;
    if (rule === "ask") return true;
    return base === "ask";
  });
  return needsApproval
    ? { decision: "ask", permissions, reason: "approval" }
    : { decision: "allow", permissions, reason: "allowed" };
}

export function toolSource(name: string): "builtin" | "plugin" | "mcp" {
  if (name.startsWith("mcp:")) return "mcp";
  if (name.startsWith("plugin:")) return "plugin";
  return "builtin";
}

export function permissionNames(toolName: string): string[] {
  if (["dispatch_subagent", "run_subagent_workflow", "control_subagent"].includes(toolName)) return ["agent.delegate"];
  if (["inspect_subagent", "wait_subagent", "list_subagents", "message_parent"].includes(toolName)) return ["agent.inspect"];
  if (toolName === "read" || toolName === "grep" || toolName === "find" || toolName === "ls") return ["filesystem.read"];
  if (toolName === "write" || toolName === "edit") return ["filesystem.write"];
  if (toolName === "qone_douyin_download" || toolName === "qone_app_download") return ["filesystem.write", "network.access"];
  if (toolName === "qone_douyin_list_videos" || toolName === "qone_douyin_resolve_author") return ["network.access"];
  if (toolName === "qone_app_inspect" || toolName === "qone_app_list") return ["network.access"];
  if (toolName === "bash" || toolName === "powershell") return ["shell.execute"];
  if (toolName === "server_exec" || toolName === "server_terminal") return ["server.execute"];
  if (toolName === "server_write_file" || toolName === "server_edit" || toolName === "server_upload") return ["server.write"];
  if (toolName === "server_read_file" || toolName === "server_open_port") return ["server.read"];
  if (toolName === "server_download") return ["filesystem.write"];
  if (toolName.startsWith("mcp:")) return ["mcp.execute"];
  return ["tool.execute"];
}

export function permissionName(toolName: string): string {
  return permissionNames(toolName)[0];
}

export function permissionSubject(toolName: string): string {
  if (toolName.startsWith("plugin:")) return `plugin:${toolName.split(":", 3)[1]}`;
  if (toolName.startsWith("mcp:")) return `mcp:${toolName.split(":", 3)[1]}`;
  return "builtin";
}

// --- Pending approvals ---

interface Pending {
  resolve: (approved: boolean) => void;
  toolName: string;
  args: unknown;
  evaluate?: () => PermissionDecision;
}

export class ApprovalQueue {
  private pending = new Map<string, Pending>();

  request(approvalId: string, toolName: string, args: unknown, signal?: AbortSignal, evaluate?: () => PermissionDecision): Promise<boolean> {
    return new Promise((resolve) => {
      const abort = () => {
        if (this.pending.delete(approvalId)) resolve(false);
      };
      this.pending.set(approvalId, {
        resolve: (approved) => {
          signal?.removeEventListener("abort", abort);
          resolve(approved);
        },
        toolName,
        args,
        evaluate,
      });
      if (signal?.aborted) abort();
      else signal?.addEventListener("abort", abort, { once: true });
    });
  }

  approve(id: string): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    p.resolve(true);
    return true;
  }

  reject(id: string): boolean {
    const p = this.pending.get(id);
    if (!p) return false;
    this.pending.delete(id);
    p.resolve(false);
    return true;
  }

  reevaluate(id: string): boolean {
    const decision = this.pending.get(id)?.evaluate?.();
    if (decision === "allow") return this.approve(id);
    if (decision === "deny") return this.reject(id);
    return false;
  }

  list() {
    return [...this.pending.entries()].map(([id, p]) => ({
      id,
      toolName: p.toolName,
      args: p.args,
    }));
  }
}

// Wrap a ToolDefinition so "ask" decisions block until the user answers.
// "deny" blocks immediately. "allow" passes through untouched.
export function withPermission<T extends ToolDefinition>(
  tool: T,
  opts: {
    queue: ApprovalQueue;
    emitApproval: (approvalId: string, toolName: string, args: unknown, toolCallId: string) => void;
    emitResolved?: (approvalId: string, toolCallId: string, approved: boolean) => void;
    workspacePath?: string;
    rules?: PermissionRuleStore;
    mode?: () => RunPermissionMode;
    internal?: boolean;
    isActive?: (toolCallId: string) => boolean;
    /** False once the turn that could show an approval has ended (a background script's later calls). */
    canAsk?: () => boolean;
  }
): T {
  const inner = tool.execute;
  const cancelled = () => ({
    content: [{ type: "text" as const, text: `Tool ${logicalToolName(tool)} cancelled.` }],
    details: { cancelled: true },
    isError: true,
  }) as never;
  return {
    ...tool,
    execute: async (id, params, signal, onUpdate, ctx) => {
      const run = async () => {
        if (signal?.aborted) return cancelled();
        if (opts.isActive && !opts.isActive(id)) throw new Error("run aborted");
        try { return await inner(id, params, signal, onUpdate, ctx); }
        catch (error) { if (signal?.aborted) return cancelled(); throw error; }
      };
      if (signal?.aborted) return cancelled();
      if (opts.isActive && !opts.isActive(id)) throw new Error("run aborted");
      if (opts.internal) return run();
      const context = {
        toolName: logicalToolName(tool),
        args: params,
        workspacePath: opts.workspacePath,
      };
      const evaluate = () => evaluatePermission(
        context,
        opts.mode?.() ?? "ask",
        opts.rules,
        (tool as ToolDefinition & { qonePermissions?: string[] }).qonePermissions ?? [],
      );
      const evaluation = evaluate();
      if (evaluation.decision === "deny") {
        return {
          content: [{ type: "text" as const, text: `Tool ${logicalToolName(tool)} denied by permission policy (${evaluation.reason}).` }],
          details: { denied: true, reason: evaluation.reason },
          isError: true,
        } as never;
      }
      if (evaluation.decision === "ask") {
        if (signal?.aborted) return cancelled();
        if (opts.canAsk && !opts.canAsk()) {
          return {
            content: [{ type: "text" as const, text: `Tool ${logicalToolName(tool)} needs the user's approval, which a background script cannot request after its turn ended. Call it again from the current turn.` }],
            details: { denied: true, reason: "background" },
            isError: true,
          } as never;
        }
        const approvalId = crypto.randomUUID();
        const name = logicalToolName(tool);
        const approval = opts.queue.request(approvalId, name, params, signal, () => evaluate().decision);
        opts.emitApproval(approvalId, name, params, id);
        log.info("tool waiting approval", { tool: name, approvalId });
        const approved = await approval;
        opts.emitResolved?.(approvalId, id, approved);
        if (signal?.aborted) return cancelled();
        if (!approved) {
          return {
            content: [{ type: "text" as const, text: `Tool ${logicalToolName(tool)} rejected by user.` }],
            details: { rejected: true },
            isError: true,
          } as never;
        }
      }

      return run();
    },
  } as T;
}
