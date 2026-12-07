import { ACTIVITY_TITLE_MAX_LENGTH, ACTIVITY_TITLE_TOOL, type ToolFileChange } from "@qone/protocol";
import type { AcpPermissionOption, AcpPermissionRequest } from "./acp-client.js";
import { stripQoneBridgeToolPrefix } from "./mcp-bridge.js";

const PROTECTED_PATH_RE = /(?:^|[/\\])(?:\.ssh|\.aws|\.gnupg)(?:[/\\]|$)/i;

/**
 * 将官方 `agy acp` 推送的工具名与参数规范化为 QoneAgent 前端时间线可直接渲染的标准格式。
 * 仅做展示层事件映射，不修改任何 ACP 工具调用行为。
 */

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function firstNonEmptyString(values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim()) return value.trim();
  }
  return undefined;
}

/** 规范化 ACP 偶尔返回的 `/C:/path/to/file` 形式 Windows 路径。 */
export function cleanAcpPath(raw: string): string {
  const trimmed = raw.trim();
  if (/^\/[A-Za-z]:[\\/]/.test(trimmed)) return trimmed.slice(1);
  return trimmed;
}

const TOOL_NAME_MAP: Record<string, string> = {
  read_file: "read",
  view_file: "read",
  view_file_outline: "read",
  view_code_item: "read",
  write_file: "write",
  write_to_file: "write",
  edit_file: "edit",
  replace_file_content: "edit",
  multi_replace_file_content: "edit",
  grep_search: "grep",
  ripgrep: "grep",
  find_by_name: "find",
  list_dir: "ls",
  list_directory: "ls",
  search_web: "web_search",
  google_search: "web_search",
  read_url_content: "qone_web_read",
  fetch_url: "qone_web_read",
  execute_command: "run_command",
  update_focus: ACTIVITY_TITLE_TOOL,
};

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

/** 剥离官方 agy run_command 返回文本前的元信息头，保留原始 stdout/stderr。 */
export function cleanAcpCommandOutput(text: string): string {
  if (!text) return text;
  const match = /^(?:Created At:[^\n]*\r?\n)?(?:Completed At:[^\n]*\r?\n)?(?:Command exited with code -?\d+\.?\r?\n)?\r?\n?Command output:\r?\n([\s\S]*)$/i.exec(text);
  return match ? (match[1] ?? "") : text;
}

export function normalizeAcpToolName(rawName: string | undefined, kind?: string): string {
  const name = stripQoneBridgeToolPrefix((rawName ?? "").trim());
  if (name) {
    const mapped = TOOL_NAME_MAP[name.toLowerCase()];
    if (mapped) return mapped;
    return name;
  }
  switch ((kind ?? "").toLowerCase()) {
    case "execute": return "run_command";
    case "read": return "read";
    case "edit": return "edit";
    case "search": return "grep";
    default: return "tool";
  }
}

export interface AcpLocation {
  path?: string;
  line?: number;
}

/** 保留原始参数字段，同时补齐 QoneAgent 工具卡片识别的标准小写字段（command/path/pattern/query）。 */
export function normalizeAcpToolArgs(
  toolName: string,
  rawInput: unknown,
  title?: string,
  locations?: readonly AcpLocation[],
): Record<string, unknown> {
  const base: Record<string, unknown> = asRecord(rawInput) ? { ...asRecord(rawInput) } : {};
  const locationPath = locations?.find((item) => typeof item?.path === "string" && item.path.trim())?.path;
  const cleanTitle = typeof title === "string" && title.trim() ? title.trim() : undefined;
  const lower = toolName.toLowerCase();

  if (lower === ACTIVITY_TITLE_TOOL) {
    const rawTitle = firstNonEmptyString([base.title, base.Title, base.focus, base.Focus, cleanTitle]);
    if (rawTitle) {
      const compact = rawTitle.replace(/\s+/gu, " ").trim();
      base.title = compact.length > ACTIVITY_TITLE_MAX_LENGTH
        ? compact.slice(0, ACTIVITY_TITLE_MAX_LENGTH).trim()
        : compact;
    }
    return base;
  }

  if (lower === "qone_web_read") {
    const url = firstNonEmptyString([base.url, base.Url, base.URL, cleanTitle]);
    if (url && typeof base.url !== "string") base.url = url;
    return base;
  }

  if (lower === "run_command" || lower === "bash" || lower === "powershell" || lower === "shell") {
    const command = firstNonEmptyString([
      base.command,
      base.CommandLine,
      base.commandLine,
      base.command_line,
      base.cmd,
      base.Cmd,
      base.script,
      base.code,
      cleanTitle,
    ]);
    if (command && typeof base.command !== "string") base.command = command;
    const cwd = firstNonEmptyString([base.cwd, base.Cwd, base.WorkingDirectory, base.workingDirectory]);
    if (cwd && typeof base.cwd !== "string") base.cwd = cleanAcpPath(cwd);
    return base;
  }

  if (lower === "read" || lower === "write" || lower === "edit" || lower === "ls") {
    const rawPath = firstNonEmptyString([
      base.path,
      base.Path,
      base.TargetFile,
      base.targetFile,
      base.AbsolutePath,
      base.absolutePath,
      base.filePath,
      base.file_path,
      base.DirectoryPath,
      base.directoryPath,
      locationPath,
      cleanTitle?.replace(/^File\s+/i, ""),
    ]);
    if (rawPath && typeof base.path !== "string") base.path = cleanAcpPath(rawPath);
    if (lower === "read") {
      const startLine = positiveInt(base.offset ?? base.StartLine ?? base.startLine ?? base.start_line);
      const endLine = positiveInt(base.EndLine ?? base.endLine ?? base.end_line);
      if (startLine !== undefined && typeof base.offset !== "number") base.offset = startLine;
      if (startLine !== undefined && endLine !== undefined && endLine >= startLine && typeof base.limit !== "number") {
        base.limit = endLine - startLine + 1;
      }
    } else if (lower === "write") {
      const content = typeof base.content === "string"
        ? base.content
        : typeof base.Content === "string"
          ? base.Content
          : typeof base.CodeContent === "string"
            ? base.CodeContent
            : undefined;
      if (content !== undefined && typeof base.content !== "string") base.content = content;
    } else if (lower === "edit") {
      const oldText = typeof base.oldText === "string"
        ? base.oldText
        : typeof base.Target === "string"
          ? base.Target
          : typeof base.TargetContent === "string"
            ? base.TargetContent
            : typeof base.old_string === "string"
              ? base.old_string
              : undefined;
      const newText = typeof base.newText === "string"
        ? base.newText
        : typeof base.Replacement === "string"
          ? base.Replacement
          : typeof base.ReplacementContent === "string"
            ? base.ReplacementContent
            : typeof base.new_string === "string"
              ? base.new_string
              : undefined;
      if (oldText !== undefined && typeof base.oldText !== "string") base.oldText = oldText;
      if (newText !== undefined && typeof base.newText !== "string") base.newText = newText;
      if (!Array.isArray(base.edits) && Array.isArray(base.ReplacementChunks)) {
        const edits = base.ReplacementChunks
          .map(asRecord)
          .filter((chunk): chunk is Record<string, unknown> =>
            typeof chunk?.TargetContent === "string" && typeof chunk?.ReplacementContent === "string")
          .map((chunk) => ({ oldText: chunk.TargetContent as string, newText: chunk.ReplacementContent as string }));
        if (edits.length > 0) base.edits = edits;
      }
    }
    return base;
  }

  if (lower === "grep" || lower === "find" || lower === "glob" || lower === "web_search") {
    const pattern = firstNonEmptyString([
      base.pattern,
      base.Pattern,
      base.query,
      base.Query,
      base.SearchPattern,
      base.searchPattern,
      cleanTitle,
    ]);
    if (pattern) {
      if (lower === "web_search") {
        if (typeof base.query !== "string") base.query = pattern;
      } else if (typeof base.pattern !== "string") {
        base.pattern = pattern;
      }
    }
    const rawPath = firstNonEmptyString([
      base.path,
      base.Path,
      base.SearchPath,
      base.searchPath,
      base.SearchDirectory,
      base.searchDirectory,
      base.DirectoryPath,
      locationPath,
    ]);
    if (rawPath && typeof base.path !== "string") base.path = cleanAcpPath(rawPath);
    return base;
  }

  if (lower === "invoke_subagent") {
    const label = firstNonEmptyString([base.Role, base.role, base.TypeName, base.typeName, cleanTitle]);
    if (label && typeof base.name !== "string") base.name = label;
    return base;
  }

  if (lower === "update_steps" && Array.isArray(base.steps)) {
    const steps = base.steps.map(asRecord).filter((item): item is Record<string, unknown> => Boolean(item));
    const active = steps.find((item) => item.status === "in_progress") ?? steps.at(-1);
    const titleText = firstNonEmptyString([active?.title, cleanTitle]);
    if (titleText && typeof base.name !== "string") base.name = titleText;
    return base;
  }

  if (locationPath && typeof base.path !== "string") {
    base.path = cleanAcpPath(locationPath);
  }
  if (cleanTitle && !firstNonEmptyString([base.path, base.command, base.pattern, base.query, base.url, base.name])) {
    base.name = cleanTitle;
  }
  return base;
}

export function isAcpToolTerminalStatus(status: string): "completed" | "failed" | undefined {
  const lower = status.trim().toLowerCase();
  if (lower === "completed" || lower === "done" || lower === "success") return "completed";
  if (lower === "failed" || lower === "error" || lower === "cancelled" || lower === "canceled") return "failed";
  return undefined;
}

/**
 * 从 ACP 工具结果（`content` 中的 diff 块或文件写/改参数）提取 QoneAgent 标准 `ToolFileChange[]`，
 * 使桌面端自动渲染文件变更卡片、增删行统计与 Diff 预览组件。
 */
export function extractAcpFileChanges(
  toolName: string,
  kind: string | undefined,
  args: unknown,
  content: unknown,
  rawOutput: unknown,
): ToolFileChange[] {
  const changes: ToolFileChange[] = [];
  const seenPaths = new Set<string>();

  const pushChange = (change: ToolFileChange) => {
    const cleaned = cleanAcpPath(change.path);
    if (!cleaned || seenPaths.has(cleaned)) return;
    seenPaths.add(cleaned);
    changes.push({ ...change, path: cleaned });
  };

  // 1. 优先读取 ACP 标准 `type: "diff"` 内容块。
  const items = Array.isArray(content) ? content : content ? [content] : [];
  for (const item of items) {
    const block = asRecord(item);
    if (!block) continue;
    if (block.type === "diff" && typeof block.path === "string" && block.path.trim()) {
      const oldContent = typeof block.oldText === "string" ? block.oldText : null;
      const newContent = typeof block.newText === "string" ? block.newText : "";
      pushChange({ path: block.path, oldContent, newContent });
    }
  }
  if (changes.length > 0) return changes;

  // 2. 仅针对文件写入/编辑类工具做参数回退提取，绝不为只读工具伪造变更。
  const lowerName = toolName.toLowerCase();
  const isMutation = lowerName === "write" || lowerName === "edit" || lowerName === "apply_patch"
    || (kind ?? "").toLowerCase() === "edit";
  if (!isMutation) return [];

  const argsObj = asRecord(args);
  const targetPath = firstNonEmptyString([
    argsObj?.path,
    argsObj?.Path,
    argsObj?.TargetFile,
    argsObj?.AbsolutePath,
    argsObj?.filePath,
  ]);
  if (!targetPath) return [];

  const rawObj = asRecord(rawOutput);
  const patch = firstNonEmptyString([rawObj?.diff, rawObj?.patch]);
  if (patch) {
    pushChange({ path: targetPath, patch });
    return changes;
  }

  if (lowerName === "edit") {
    const oldText = typeof argsObj?.Target === "string"
      ? argsObj.Target
      : typeof argsObj?.TargetContent === "string"
        ? argsObj.TargetContent
        : typeof argsObj?.oldText === "string"
          ? argsObj.oldText
          : typeof argsObj?.old_string === "string"
            ? argsObj.old_string
            : undefined;
    const newText = typeof argsObj?.Replacement === "string"
      ? argsObj.Replacement
      : typeof argsObj?.ReplacementContent === "string"
        ? argsObj.ReplacementContent
        : typeof argsObj?.newText === "string"
          ? argsObj.newText
          : typeof argsObj?.new_string === "string"
            ? argsObj.new_string
            : undefined;
    if (oldText !== undefined && newText !== undefined) {
      pushChange({ path: targetPath, oldContent: oldText, newContent: newText });
    } else if (Array.isArray(argsObj?.edits)) {
      const edits = argsObj.edits
        .map(asRecord)
        .filter((item): item is Record<string, unknown> => typeof item?.oldText === "string" && typeof item?.newText === "string");
      if (edits.length > 0) {
        pushChange({
          path: targetPath,
          oldContent: edits.map((item) => item.oldText as string).join("\n"),
          newContent: edits.map((item) => item.newText as string).join("\n"),
        });
      }
    }
    return changes;
  }

  if (lowerName === "write") {
    const newText = typeof argsObj?.Content === "string"
      ? argsObj.Content
      : typeof argsObj?.CodeContent === "string"
        ? argsObj.CodeContent
        : typeof argsObj?.content === "string"
          ? argsObj.content
          : undefined;
    if (newText !== undefined) {
      pushChange({ path: targetPath, oldContent: null, newContent: newText });
    }
  }
  return changes;
}

/** 从 ACP 内容块（text / content / diff）递归提取纯文本。 */
export function extractAcpContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map(extractAcpContentText).filter(Boolean).join("\n");
  }
  const obj = asRecord(content);
  if (!obj) return "";
  if (obj.type === "text" && typeof obj.text === "string") return obj.text;
  if (obj.type === "content" && obj.content) return extractAcpContentText(obj.content);
  if (obj.type === "diff") {
    // The diff carries whole files for the change view (kept in details.fileChanges); agy's model only
    // learns that the edit happened, so the transcript must not grow by a full file per edit.
    return typeof obj.path === "string" && obj.path ? `Edited ${obj.path}` : "";
  }
  if (typeof obj.text === "string") return obj.text;
  return "";
}

/** 将 ACP 工具输出整理为 QoneAgent 标准的 `{ content, isError?, details? }` 结构。 */
export function formatAcpToolResult(
  toolName: string,
  rawOutput: unknown,
  content: unknown,
  isError: boolean,
  fileChanges?: readonly unknown[],
): { content: Array<{ type: "text"; text: string }>; isError?: boolean; details?: unknown } {
  const rawRecord = asRecord(rawOutput);
  const rawOutputText = typeof rawOutput === "string"
    ? rawOutput
    : typeof rawRecord?.output === "string"
      ? rawRecord.output
      : rawOutput !== undefined && rawOutput !== null
        ? JSON.stringify(rawOutput, null, 2)
        : "";
  const rawText = extractAcpContentText(content) || rawOutputText;
  const text = toolName === "run_command" ? cleanAcpCommandOutput(rawText) : rawText;
  const hasFileChanges = Boolean(fileChanges?.length);
  const details = hasFileChanges
    ? (rawRecord ? { ...rawRecord, fileChanges } : { ...(rawOutput !== undefined && rawOutput !== null ? { rawOutput } : {}), fileChanges })
    : (rawOutput !== undefined && rawOutput !== null ? rawOutput : undefined);
  return {
    content: [{ type: "text", text: text || (isError ? "Tool execution failed" : "Done") }],
    ...(isError ? { isError: true } : {}),
    ...(details !== undefined ? { details } : {}),
  };
}

export function pickAcpPermissionOption(options: AcpPermissionOption[], approve: boolean): AcpPermissionOption | undefined {
  if (approve) {
    return options.find((item) => item.kind === "allow_once")
      ?? options.find((item) => item.kind === "allow_always")
      ?? options.find((item) => /allow|approve|yes/i.test(`${item.kind ?? ""} ${item.name}`));
  }
  return options.find((item) => item.kind === "reject_once")
    ?? options.find((item) => item.kind === "reject_always")
    ?? options.find((item) => /reject|deny|cancel|no/i.test(`${item.kind ?? ""} ${item.name}`));
}

export function isAcpAutoSafeToolKind(request: AcpPermissionRequest): boolean {
  const kind = (request.toolCall.kind ?? "").toLowerCase();
  if (kind !== "read" && kind !== "search" && kind !== "think") return false;
  for (const location of request.toolCall.locations ?? []) {
    if (location.path && PROTECTED_PATH_RE.test(location.path.replaceAll("\\", "/"))) return false;
  }
  const serialized = typeof request.toolCall.rawInput === "string"
    ? request.toolCall.rawInput
    : request.toolCall.rawInput ? JSON.stringify(request.toolCall.rawInput) : "";
  return !serialized || !PROTECTED_PATH_RE.test(serialized.replaceAll("\\", "/"));
}
