import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_MAX_BYTES, formatSize, truncateHead, type CodemodeToolDetails, type ExtensionFactory, type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import { sharedOutputSpillIndex, SPILL_SEARCH_TOOL, type IndexedSpillSummary, type OutputSpillIndex } from "./output-spill-index.js";
import { compactBrowserState, compactGrepOutput, filterShellOutput, foldPassedTests } from "./shell-output-filter.js";
import { toolOutputDirectory } from "./tool-session.js";
import { compactJsonOutput, stripInlineBase64DataUris } from "./toon-encoder.js";

export { foldPassedTests };

type Part = { type: string; text?: string };

const STRUCTURED_OR_WEB_TOOLS = new Set([
  "tool_search",
  "qone_memory",
  "inspect_subagent",
  "list_subagents",
]);

function head(text: string, maxBytes: number): string {
  const lines = truncateHead(text, { maxBytes, maxLines: Number.MAX_SAFE_INTEGER });
  if (lines.content) return lines.content;
  // 单行超长文本（常见于压缩 JSON）：在字节预算内按字符安全截断
  let cut = text.slice(0, maxBytes);
  while (Buffer.byteLength(cut, "utf8") > maxBytes) cut = cut.slice(0, Math.floor(cut.length * 0.9));
  return cut;
}

function shellCommand(event: ToolResultEvent): unknown {
  if (event.toolName === "powershell" || event.toolName === "bash") return event.input?.command;
  // Pi 只记录 JSON 预览，参数不完整时跳过语义折叠
  const calls = (event.details as CodemodeToolDetails | undefined)?.calls;
  if (calls?.length !== 1 || (calls[0].name !== "powershell" && calls[0].name !== "bash") || calls[0].status !== "ok") return;
  try { return JSON.parse(calls[0].args).command; } catch { return; }
}

function writeSpillFile(directory: string, seed: string, text: string): { file: string; spillId: string } | undefined {
  let spillId = seed.replace(/[^a-zA-Z0-9_-]/g, "_");
  let file = path.join(directory, `${spillId}.txt`);
  try {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
    return { file, spillId };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return undefined;
    // 部分模型提供方会复用 toolCallId，绝不覆盖已有落盘内容
    spillId = randomUUID();
    file = path.join(directory, `${spillId}.txt`);
    try {
      writeFileSync(file, text, { flag: "wx", mode: 0o600 });
      return { file, spillId };
    } catch {
      return undefined;
    }
  }
}

function spillAndIndex(
  directory: string,
  seed: string,
  sourceTool: string,
  rawText: string,
  spillIndex: OutputSpillIndex,
): { file: string; spillId: string; indexed: IndexedSpillSummary } | undefined {
  const saved = writeSpillFile(directory, seed, rawText);
  if (!saved) return undefined;
  const indexed = spillIndex.index(saved.spillId, saved.file, sourceTool, rawText);
  return { ...saved, indexed };
}

function formatSpillHint(indexed: IndexedSpillSummary): string {
  return indexed.tocLine
    ? `\n[${indexed.tocLine} | Search indexed chunks with ${SPILL_SEARCH_TOOL} (spill_id="${indexed.spillId}")]`
    : `\n[Search indexed output with ${SPILL_SEARCH_TOOL} (spill_id="${indexed.spillId}")]`;
}

function isMcpOrStructuredTarget(event: ToolResultEvent): string | undefined {
  if (event.toolName === "call_tool") {
    const target = event.input?.name;
    if (typeof target === "string" && (target.startsWith("mcp_") || target.startsWith("mcp:"))) return target;
    return undefined;
  }
  if (
    event.toolName.startsWith("mcp_")
    || event.toolName.startsWith("mcp:")
    || event.toolName.startsWith("qone_browser_")
    || STRUCTURED_OR_WEB_TOOLS.has(event.toolName)
  ) {
    return event.toolName;
  }
  return undefined;
}

/** 处理 powershell / bash / codemode 单壳命令的 RTK 语义压缩与测试折叠。 */
function compactShellEvent(
  event: ToolResultEvent,
  maxBytes: number,
  directory: string,
  spillIndex: OutputSpillIndex,
) {
  if (event.isError) return;
  const cmd = shellCommand(event);
  if (typeof cmd !== "string") return;

  const isCodemode = event.toolName === "codemode";
  const targetPart = isCodemode
    ? event.content.find((part) => part.type === "text" && !part.text.startsWith("Script completed\n"))
    : event.content.find((part) => part.type === "text");
  if (targetPart?.type !== "text" || !targetPart.text) return;

  const rawText = targetPart.text;
  const pendingFile = path.join(directory, `shell-${randomUUID()}.txt`);
  const filtered = filterShellOutput(cmd, rawText, pendingFile);

  if (filtered) {
    if (filtered.filter === "test-fold") {
      try {
        mkdirSync(directory, { recursive: true, mode: 0o700 });
        writeFileSync(pendingFile, rawText, { flag: "wx", mode: 0o600 });
      } catch {
        return;
      }
      spillIndex.index(path.basename(pendingFile, ".txt"), pendingFile, event.toolName, rawText);
      return {
        content: event.content.map((part) => (part === targetPart ? { ...targetPart, text: filtered.text } : part)),
        structuredContent: event.structuredContent,
      };
    }

    let nextText = filtered.text;
    const rawBytes = Buffer.byteLength(rawText, "utf8");
    const nextBytes = Buffer.byteLength(nextText, "utf8");
    if (filtered.needsSpillNotice || nextBytes > maxBytes) {
      const saved = spillAndIndex(directory, `shell-${randomUUID()}`, event.toolName, rawText, spillIndex);
      if (!saved) return;
      const body = nextBytes > maxBytes ? head(nextText, maxBytes) : nextText;
      const notice = `\n\n[Full output (${formatSize(rawBytes)}): ${saved.file}]${formatSpillHint(saved.indexed)}`;
      nextText = body.length + notice.length < rawText.length ? `${body}${notice}` : rawText;
      if (nextText === rawText) return;
    }
    return {
      content: event.content.map((part) => (part === targetPart ? { ...targetPart, text: nextText } : part)),
      structuredContent: event.structuredContent,
    };
  }

  // 对非 bun test 的结构化 JSON 命令输出（如 curl / gh --json / docker inspect）应用 TOON 无损压缩
  if (!isCodemode && !/^bun[ \t]+test\b/.test(cmd.trim())) {
    const compacted = compactJsonOutput(rawText, maxBytes);
    if (compacted) {
      const rawBytes = Buffer.byteLength(rawText, "utf8");
      if (compacted.lossless && Buffer.byteLength(compacted.text, "utf8") <= maxBytes) {
        return {
          content: event.content.map((part) => (part === targetPart ? { ...targetPart, text: compacted.text } : part)),
          structuredContent: event.structuredContent,
        };
      }
      const saved = spillAndIndex(directory, `shell-${randomUUID()}`, event.toolName, rawText, spillIndex);
      if (!saved) return;
      const shown = Buffer.byteLength(compacted.text, "utf8") > maxBytes ? head(compacted.text, maxBytes) : compacted.text;
      const notice = `\n\n[Output compressed (${compacted.mode}, ${formatSize(Buffer.byteLength(shown, "utf8"))} of ${formatSize(rawBytes)}). Full output: ${saved.file}]${formatSpillHint(saved.indexed)}`;
      const finalText = shown.length + notice.length < rawText.length ? `${shown}${notice}` : rawText;
      if (finalText === rawText) return;
      return {
        content: event.content.map((part) => (part === targetPart ? { ...targetPart, text: finalText } : part)),
        structuredContent: event.structuredContent,
      };
    }
  }
  return;
}

/** 处理内置 grep 工具结果：同文件分组 + 超长压缩单行保护 + 超预算 FTS5 索引。 */
function compactGrepEvent(
  event: ToolResultEvent,
  maxBytes: number,
  directory: string,
  spillIndex: OutputSpillIndex,
) {
  if (event.isError) return;
  const parts = event.content as Part[];
  const text = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
  if (!text) return;
  const grouped = compactGrepOutput(text);
  const rawBytes = Buffer.byteLength(text, "utf8");

  if (!grouped && rawBytes <= maxBytes) return;
  const candidate = grouped?.text ?? text;
  const candBytes = Buffer.byteLength(candidate, "utf8");

  if (grouped?.lossless && candBytes <= maxBytes) {
    return {
      content: [{ type: "text" as const, text: candidate }, ...event.content.filter((part) => part.type !== "text")],
      structuredContent: event.structuredContent,
    };
  }

  const saved = spillAndIndex(directory, event.toolCallId, "grep", text, spillIndex);
  if (!saved) return;
  const shown = candBytes > maxBytes ? head(candidate, maxBytes) : candidate;
  const notice = `[Output truncated: showing ${formatSize(Buffer.byteLength(shown, "utf8"))} of ${formatSize(rawBytes)}. Full output: ${saved.file}]${formatSpillHint(saved.indexed)}`;
  const combined = `${shown}\n\n${notice}`;
  if (combined.length >= text.length && candBytes <= maxBytes) return;
  return {
    content: [{ type: "text" as const, text: combined }, ...event.content.filter((part) => part.type !== "text")],
    structuredContent: event.structuredContent,
  };
}

/** 处理 SSH server_exec 结果：解包 JSON 双重转义并对 stdout 应用 RTK / TOON 压缩，保留 structuredContent 原样。 */
function compactServerExecEvent(
  event: ToolResultEvent,
  maxBytes: number,
  directory: string,
  spillIndex: OutputSpillIndex,
) {
  if (event.isError) return;
  const parts = event.content as Part[];
  const rawText = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
  const rawBytes = Buffer.byteLength(rawText, "utf8");
  if (rawBytes < 400) return;

  let parsed: { exit_code?: unknown; stdout?: unknown; stderr?: unknown; timed_out?: unknown; truncated?: unknown };
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return;
  }
  if (!parsed || typeof parsed !== "object" || parsed.exit_code !== 0 || typeof parsed.stdout !== "string") return;

  const cmd = event.input?.command;
  const stdoutRaw = parsed.stdout;
  const stderrRaw = typeof parsed.stderr === "string" ? parsed.stderr : "";
  const pendingFile = path.join(directory, `ssh-${randomUUID()}.txt`);
  let stdout = stdoutRaw;
  let lossy = false;

  const filtered = filterShellOutput(cmd, stdoutRaw, pendingFile);
  if (filtered) {
    stdout = filtered.text;
    lossy = !filtered.lossless;
  } else {
    const jsonCompacted = compactJsonOutput(stdoutRaw, maxBytes);
    if (jsonCompacted) {
      stdout = jsonCompacted.text;
      lossy = !jsonCompacted.lossless;
    }
  }

  const metaFlags = [
    "exit_code=0",
    ...(parsed.timed_out ? ["timed_out=true"] : []),
    ...(parsed.truncated ? ["truncated=true"] : []),
  ].join(" ");
  const unwrapped = stderrRaw
    ? `[${metaFlags}]\n${stdout}\n[stderr]\n${stderrRaw}`
    : `[${metaFlags}]\n${stdout}`;
  const unwrappedBytes = Buffer.byteLength(unwrapped, "utf8");

  if (!lossy && unwrappedBytes <= maxBytes) {
    const saved = rawBytes - unwrappedBytes;
    const hasEscapedNoise = stdoutRaw.includes("\n") || stdoutRaw.includes('"');
    if (saved < 32 || (!hasEscapedNoise && saved / rawBytes < 0.1)) return;
    return {
      content: [{ type: "text" as const, text: unwrapped }, ...event.content.filter((part) => part.type !== "text")],
      structuredContent: event.structuredContent,
    };
  }

  const saved = spillAndIndex(directory, event.toolCallId, "server_exec", rawText, spillIndex);
  if (!saved) return;
  const body = unwrappedBytes > maxBytes ? head(unwrapped, maxBytes) : unwrapped;
  const notice = `\n\n[Full output (${formatSize(rawBytes)}): ${saved.file}]${formatSpillHint(saved.indexed)}`;
  const finalText = body.length + notice.length < rawText.length ? `${body}${notice}` : `${head(rawText, maxBytes)}${notice}`;
  return {
    content: [{ type: "text" as const, text: finalText }, ...event.content.filter((part) => part.type !== "text")],
    structuredContent: event.structuredContent,
  };
}

/**
 * 统一顶层工具输出优化管道：
 * - RTK 风格终端/搜索语义过滤（powershell / bash / codemode / grep / server_exec）；
 * - TOON 无损结构化编码 + Base64 噪声清洗 + Headroom SmartCrusher 异常保真压缩；
 * - Context Mode 风格超长原文无损落盘 + 本地 SQLite FTS5 按块索引（qone_spill_search）。
 * codemode 脚本内部子调用（parentToolCallId 存在）始终保持完整原始结果。
 */
export function mcpOutputLimitExtension(
  maxBytes = DEFAULT_MAX_BYTES,
  fixedDirectory?: string,
  spillIndex: OutputSpillIndex = sharedOutputSpillIndex,
): ExtensionFactory {
  return (pi) => {
    pi.on("tool_result", (event) => {
      if (event.parentToolCallId) return;
      const directory = fixedDirectory ?? toolOutputDirectory();

      if (event.toolName === "powershell" || event.toolName === "bash" || event.toolName === "codemode") {
        return compactShellEvent(event, maxBytes, directory, spillIndex);
      }
      if (event.toolName === "grep") {
        return compactGrepEvent(event, maxBytes, directory, spillIndex);
      }
      if (event.toolName === "server_exec") {
        return compactServerExecEvent(event, maxBytes, directory, spillIndex);
      }

      const name = isMcpOrStructuredTarget(event);
      if (!name) return;

      const parts = event.content as Part[];
      const text = parts.filter((part) => part.type === "text").map((part) => part.text ?? "").join("\n");
      const total = Buffer.byteLength(text, "utf8");

      // 浏览器 DOM 状态快照：先执行无损空包装层折叠与缩进收敛
      if (name === "qone_browser_state") {
        const compactedDom = compactBrowserState(text);
        if (compactedDom) {
          const domBytes = Buffer.byteLength(compactedDom, "utf8");
          if (domBytes <= maxBytes) {
            return {
              content: [{ type: "text" as const, text: compactedDom }, ...event.content.filter((part) => part.type !== "text")],
              structuredContent: event.structuredContent,
            };
          }
          const saved = spillAndIndex(directory, event.toolCallId, name, text, spillIndex);
          if (!saved) return;
          const shown = head(compactedDom, maxBytes);
          const baseNotice = `[Output truncated: DOM-compacted, showing ${formatSize(Buffer.byteLength(shown, "utf8"))} of ${formatSize(total)}. Full output: ${saved.file}]${formatSpillHint(saved.indexed)}`;
          return {
            content: [{ type: "text" as const, text: `${shown}\n\n${baseNotice}` }, ...event.content.filter((part) => part.type !== "text")],
            structuredContent: event.structuredContent,
          };
        }
      }

      // 先尝试结构化 JSON（Base64 清洗 + TOON 无损 + 超预算 SmartCrusher）或纯文本 Base64 清洗
      const jsonCompacted = compactJsonOutput(text, maxBytes);
      const base64Plain = !jsonCompacted ? stripInlineBase64DataUris(text) : undefined;

      // 未超预算场景：仅在无损 TOON 或剥离了大段 Base64 噪声时生效
      if (total <= maxBytes) {
        if (jsonCompacted?.lossless) {
          return {
            content: [{ type: "text" as const, text: jsonCompacted.text }, ...event.content.filter((part) => part.type !== "text")],
            structuredContent: event.structuredContent,
          };
        }
        const cleanedText = jsonCompacted ? jsonCompacted.text : (base64Plain?.strippedCount ? base64Plain.text : undefined);
        if (!cleanedText) return;
        const saved = spillAndIndex(directory, event.toolCallId, name, text, spillIndex);
        if (!saved) return;
        const notice = `\n\n[Inline image base64 stripped; full raw output (${formatSize(total)}): ${saved.file}]`;
        const combined = `${cleanedText}${notice}`;
        if (Buffer.byteLength(combined, "utf8") >= total) return;
        return {
          content: [{ type: "text" as const, text: combined }, ...event.content.filter((part) => part.type !== "text")],
          structuredContent: event.structuredContent,
        };
      }

      // 超预算场景：原文 100% 落盘并写入 SQLite FTS5 索引
      const saved = spillAndIndex(directory, event.toolCallId, name, text, spillIndex);
      if (!saved) return;
      const candidate = jsonCompacted?.text ?? (base64Plain?.strippedCount ? base64Plain.text : text);
      const candBytes = Buffer.byteLength(candidate, "utf8");
      const shown = candBytes > maxBytes ? head(candidate, maxBytes) : candidate;
      const shownBytes = Buffer.byteLength(shown, "utf8");
      const modeLabel = jsonCompacted
        ? jsonCompacted.mode === "smart-crusher"
          ? `smart-crushed TOON, omitted ${jsonCompacted.omittedItems} uniform items, kept ${jsonCompacted.preservedErrors} error items; `
          : `${jsonCompacted.mode}; `
        : "";
      const baseNotice = `[Output truncated: ${modeLabel}showing ${formatSize(shownBytes)} of ${formatSize(total)}. Full output: ${saved.file} (read it with offset/limit or grep it).]`;
      const sectionHint = saved.indexed.tocLine
        ? `\n[${saved.indexed.tocLine} | Search indexed chunks with ${SPILL_SEARCH_TOOL} (spill_id="${saved.spillId}")]`
        : "";
      const combined = `${shown}\n\n${baseNotice}${sectionHint}`;
      const finalText = combined.length < text.length ? combined : `${shown}\n\n${baseNotice}`;
      return {
        content: [{ type: "text" as const, text: finalText }, ...event.content.filter((part) => part.type !== "text")],
        structuredContent: event.structuredContent,
      };
    });
  };
}
