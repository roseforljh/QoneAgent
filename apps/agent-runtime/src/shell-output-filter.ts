/**
 * 原生 RTK（Rust Token Killer）风格终端与搜索输出语义过滤器。
 * 零外部二进制依赖，严格遵守 Never-Worse 原则与退出码/错误信号完整保留，
 * 仅作用于顶层进入 LLM 上下文的命令与搜索输出。
 */

const ANSI_ESCAPE_RE = /[\u001b\u009b]\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const SAFE_PREFIX_PATTERNS: readonly RegExp[] = [
  /^Set-Location\b[^;&|]+;\s*/i,
  /^Push-Location\b[^;&|]+;\s*/i,
  /^cd\b[^;&|]+(?:;\s*|&&\s*)/i,
  /^sl\b[^;&|]+;\s*/i,
  /^\[Console\]::OutputEncoding\s*=[^;&|]+;\s*/i,
  /^\$OutputEncoding\s*=[^;&|]+;\s*/i,
  /^chcp\s+\d+(?:\s*>\s*\$null|\s*2>&1|\s*\|?\s*Out-Null)?\s*;\s*/i,
  /^set\s+-[a-zA-Z]+(?:\s+-o\s+pipefail)?\s*;\s*/,
];

// 匹配 grep / rg / git grep 输出行：支持 Windows 盘符路径（C:/a/b.ts:12:text）与上下文行（a.ts-11-text）
const GREP_LINE_RE = /^((?:[A-Za-z]:[\\/])?[^:\r\n]+?)([:-])(\d+)\2(.*)$/;
const MAX_GREP_CONTENT_CHARS = 600;
const GREP_TRUNCATE_HEAD_CHARS = 360;

/**
 * 剥离安全的前导目录切换/编码设置语句（如 `Set-Location admin; bun test`），
 * 若剩余部分包含复合管道或后续命令连接符则返回 undefined，防止误过滤多命令输出。
 */
export function extractSimpleShellCommand(command: unknown): string | undefined {
  if (typeof command !== "string") return undefined;
  let current = command.trim();
  if (!current) return undefined;
  for (let i = 0; i < 4; i++) {
    let matched = false;
    for (const pattern of SAFE_PREFIX_PATTERNS) {
      const next = current.replace(pattern, "");
      if (next !== current) {
        current = next.trim();
        matched = true;
        break;
      }
    }
    if (!matched) break;
  }
  if (!current) return undefined;
  // 含管道、重定向或后续复合命令时不套用单命令专属语义过滤器
  if (/[|;&<>`]/.test(current) || current.includes("\n")) return undefined;
  return current;
}

/** 剥离 ANSI 转义序列与终端覆写型 `\r` 进度条中间帧，无损保留最终可读文本。 */
export function stripTerminalNoise(text: string): { text: string; changed: boolean } {
  const hasAnsi = ANSI_ESCAPE_RE.test(text);
  ANSI_ESCAPE_RE.lastIndex = 0;
  // 检测独立的 \r（排除正常的 \r\n Windows 换行）
  const hasBareCr = /\r(?!\n)/.test(text);
  if (!hasAnsi && !hasBareCr) return { text, changed: false };

  let out = hasAnsi ? text.replace(ANSI_ESCAPE_RE, "") : text;
  if (hasBareCr) {
    out = out
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) => {
        if (!line.includes("\r")) return line;
        const frames = line.split("\r");
        for (let i = frames.length - 1; i >= 0; i--) {
          if (frames[i]!.trim().length > 0) return frames[i]!;
        }
        return "";
      })
      .join("\n");
  }
  return { text: out, changed: out !== text };
}

/**
 * 折叠已校验通过的测试输出，保留所有诊断信息、文件标题与底部摘要，
 * 绝不处理文件读取、复合脚本或计数不匹配的日志。
 */
export function foldPassedTests(command: unknown, log: string, fullOutput: string): string | undefined {
  const simple = extractSimpleShellCommand(command);
  if (!simple) return undefined;

  // 1. Bun test 全通过折叠（保持与既有行为与断言 100% 一致）
  if (log.startsWith("bun test v") && /^bun[ \t]+test(?:[ \t]+[\w./\\:@=-]+)*$/.test(simple)) {
    const lines = log.split("\n");
    const shown: string[] = [];
    let passed = 0;
    for (let i = 0; i < lines.length;) {
      const first = i;
      shown.push(lines[i++]!);
      if (!lines[first]!.startsWith("(pass) ")) continue;
      while (lines[i]?.startsWith("(pass) ")) i++;
      passed += i - first;
      // 保留每段通过用例的首尾邻居，便于定位紧邻的诊断或分组标题
      if (i - first > 2) shown.push(`[${i - first - 2} more passed]`);
      if (i - first > 1) shown.push(lines[i - 1]!);
    }
    if (
      !lines.some((line) => line.trim() === `${passed} pass`)
      || !lines.some((line) => line.trim() === "0 fail")
      || !/^Ran \d+ tests? across /m.test(log)
    ) {
      return undefined;
    }
    const text = `${shown.join("\n")}\n[Full output: ${fullOutput}]`;
    return text.length < log.length ? text : undefined;
  }

  // 2. Cargo test 全通过折叠
  if (/^cargo[ \t]+test(?:\s|$)/.test(simple) && /test result: ok\.\s+\d+ passed;\s+0 failed;/m.test(log)) {
    const lines = log.split("\n");
    const shown: string[] = [];
    let folded = 0;
    for (let i = 0; i < lines.length;) {
      if (!/^test .+ \.\.\. ok\r?$/.test(lines[i]!)) {
        shown.push(lines[i++]!);
        continue;
      }
      const start = i;
      while (i < lines.length && /^test .+ \.\.\. ok\r?$/.test(lines[i]!)) i++;
      const count = i - start;
      if (count > 2) {
        shown.push(lines[start]!);
        shown.push(`[${count - 2} more passed]`);
        shown.push(lines[i - 1]!);
        folded += count - 2;
      } else {
        for (let k = start; k < i; k++) shown.push(lines[k]!);
      }
    }
    if (folded === 0) return undefined;
    const text = `${shown.join("\n")}\n[Full output: ${fullOutput}]`;
    return text.length < log.length ? text : undefined;
  }

  // 3. Go test -v 全通过折叠
  if (/^go[ \t]+test(?:\s|$)/.test(simple) && !/^--- FAIL:/m.test(log) && /^PASS\r?$/m.test(log)) {
    const lines = log.split("\n");
    const shown: string[] = [];
    let folded = 0;
    for (let i = 0; i < lines.length;) {
      if (!/^(?:=== RUN|--- PASS:)\s+/.test(lines[i]!)) {
        shown.push(lines[i++]!);
        continue;
      }
      const start = i;
      while (i < lines.length && /^(?:=== RUN|--- PASS:)\s+/.test(lines[i]!)) i++;
      const count = i - start;
      if (count > 4) {
        shown.push(`[${count} passed test lines folded]`);
        folded += count;
      } else {
        for (let k = start; k < i; k++) shown.push(lines[k]!);
      }
    }
    if (folded === 0) return undefined;
    const text = `${shown.join("\n")}\n[Full output: ${fullOutput}]`;
    return text.length < log.length ? text : undefined;
  }

  return undefined;
}

/**
 * RTK `git status` 紧凑化：剔除固定的 `(use "git ...")` 英文教学提示与冗余空行，
 * 100% 无损保留分支名、远端同步信息及全部变更文件路径。
 */
export function compactGitStatus(command: unknown, log: string): string | undefined {
  const simple = extractSimpleShellCommand(command);
  if (!simple) return undefined;
  if (!/^git(?:\s+-C\s+(?:'[^']*'|"[^"]*"|\S+))*\s+status(?:\s+.*)?$/.test(simple)) return undefined;
  if (/(?:^|\s)(?:-s|--short|--porcelain|-z)(?:\s|=|$)/.test(simple)) return undefined;
  if (!/^(?:On branch |HEAD detached|Not currently on any branch)/m.test(log)) return undefined;

  const out: string[] = [];
  for (const rawLine of log.replace(/\r\n/g, "\n").split("\n")) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;
    if (/^\(use "git [^"]+"[^)]*\)$/.test(trimmed)) continue;
    if (trimmed === 'no changes added to commit (use "git add" and/or "git commit -a")') continue;
    if (trimmed === 'nothing added to commit but untracked files present (use "git add" to track)') continue;
    if (rawLine.startsWith("\t")) {
      out.push(`  ${trimmed}`);
    } else {
      out.push(trimmed);
    }
  }
  const compacted = out.join("\n");
  const saved = log.length - compacted.length;
  if (saved < 80 || saved / log.length < 0.15) return undefined;
  return compacted;
}

export interface CompactGrepResult {
  text: string;
  groupedFiles: number;
  truncatedLongLines: number;
  lossless: boolean;
}

/**
 * RTK `grep` / `rg -n` 按文件分组 + 单行压缩文件（如 `.min.js`/`.js.map`）长度保护。
 * 同文件相邻匹配行提取公共路径为组头，100% 保留文件路径、行号、匹配/上下文分隔符与代码文本。
 */
export function compactGrepOutput(log: string): CompactGrepResult | undefined {
  if (log.length < 300) return undefined;
  const lines = log.replace(/\r\n/g, "\n").split("\n");
  let matchLines = 0;
  let nonEmpty = 0;

  interface ParsedRow {
    file?: string;
    sep?: string;
    lineNo?: string;
    rest?: string;
    raw: string;
  }

  const parsed: ParsedRow[] = [];
  for (const line of lines) {
    if (line.trim().length > 0) nonEmpty++;
    const m = GREP_LINE_RE.exec(line);
    if (m) {
      matchLines++;
      parsed.push({ file: m[1]!, sep: m[2]!, lineNo: m[3]!, rest: m[4]!, raw: line });
    } else {
      parsed.push({ raw: line });
    }
  }

  if (matchLines < 4 || (nonEmpty > 0 && matchLines / nonEmpty < 0.55)) return undefined;

  const out: string[] = [];
  let currentFile: string | undefined;
  let groupedFiles = 0;
  let truncatedLongLines = 0;

  for (const row of parsed) {
    if (row.file === undefined) {
      currentFile = undefined;
      out.push(row.raw);
      continue;
    }
    if (row.file !== currentFile) {
      currentFile = row.file;
      groupedFiles++;
      out.push(`${currentFile}:`);
    }
    let rest = row.rest ?? "";
    if (rest.length > MAX_GREP_CONTENT_CHARS) {
      truncatedLongLines++;
      rest = `${rest.slice(0, GREP_TRUNCATE_HEAD_CHARS)} ... [line truncated: ${rest.length} chars]`;
    }
    out.push(`  ${row.lineNo}${row.sep}${rest}`);
  }

  const compacted = out.join("\n");
  const savedBytes = Buffer.byteLength(log, "utf8") - Buffer.byteLength(compacted, "utf8");
  const rawBytes = Buffer.byteLength(log, "utf8");
  const savedRatio = rawBytes > 0 ? savedBytes / rawBytes : 0;

  if (truncatedLongLines > 0 || (savedBytes >= 120 && savedRatio >= 0.12)) {
    return {
      text: compacted,
      groupedFiles,
      truncatedLongLines,
      lossless: truncatedLongLines === 0,
    };
  }
  return undefined;
}

export interface ShellFilterResult {
  text: string;
  filter: "test-fold" | "git-status" | "grep-group" | "terminal-noise";
  lossless: boolean;
  needsSpillNotice: boolean;
}

function isGrepLikeCommand(command: unknown): boolean {
  if (typeof command !== "string") return false;
  // 支持 `Set-Location ...; rg -n ...`、`git status --short; rg -n ...`、`grep -nE ...`
  return /(?:^|[;&|]\s*)(?:rg|grep|git\s+grep|Select-String)\b/i.test(command.trim());
}

/**
 * 对顶层 shell 命令输出按优先级执行安全语义过滤：
 * 1) ANSI / 进度条噪声剥离；
 * 2) 已验证通过测试输出折叠；
 * 3) `git status` 紧凑化；
 * 4) `rg`/`grep`/`git grep` 按文件分组与单行压缩产物保护。
 */
export function filterShellOutput(command: unknown, rawLog: string, fullOutputHint: string): ShellFilterResult | undefined {
  const noise = stripTerminalNoise(rawLog);
  const clean = noise.text;

  const foldedTest = foldPassedTests(command, clean, fullOutputHint);
  if (foldedTest) {
    return { text: foldedTest, filter: "test-fold", lossless: false, needsSpillNotice: false };
  }

  const gitStatus = compactGitStatus(command, clean);
  if (gitStatus) {
    return { text: gitStatus, filter: "git-status", lossless: true, needsSpillNotice: false };
  }

  if (isGrepLikeCommand(command)) {
    const grouped = compactGrepOutput(clean);
    if (grouped) {
      return {
        text: grouped.text,
        filter: "grep-group",
        lossless: grouped.lossless,
        needsSpillNotice: !grouped.lossless,
      };
    }
  }

  if (noise.changed && rawLog.length - clean.length >= 64) {
    return { text: clean, filter: "terminal-noise", lossless: true, needsSpillNotice: false };
  }

  return undefined;
}

const EMPTY_DOM_WRAPPER_RE = /^<(?:div|span|section|article|main|header|footer|aside|nav|ul|ol|li|p|figure|picture|svg|g|path|defs|clipPath|use|rect|circle|polygon|symbol|linearGradient|stop)\s*\/>$/i;

/**
 * 浏览器 DOM 状态快照无损压缩：
 * 剔除无交互编号（[N]）、无属性、无文本的纯空结构包装层（如连环嵌套空 `<div />` / `<svg />`），
 * 并用缩进栈重建紧凑 2 空格层级，100% 保留页面元信息、所有文本节点与全部交互元素编号。
 */
export function compactBrowserState(text: string): string | undefined {
  const sepIdx = text.indexOf("\n---\n");
  if (sepIdx < 0) return undefined;
  const header = text.slice(0, sepIdx + 5);
  const body = text.slice(sepIdx + 5);
  if (body.length < 400) return undefined;

  const lines = body.replace(/\r\n/g, "\n").split("\n");
  const out: string[] = [];
  const indentStack: number[] = [];

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (EMPTY_DOM_WRAPPER_RE.test(trimmed)) continue;

    const rawIndent = line.length - line.trimStart().length;
    while (indentStack.length > 0 && indentStack[indentStack.length - 1]! >= rawIndent) {
      indentStack.pop();
    }
    const level = indentStack.length;
    indentStack.push(rawIndent);
    out.push(`${"  ".repeat(level)}${trimmed}`);
  }

  const compacted = `${header}${out.join("\n")}`;
  const rawBytes = Buffer.byteLength(text, "utf8");
  const nextBytes = Buffer.byteLength(compacted, "utf8");
  if (rawBytes - nextBytes < 120 || (rawBytes - nextBytes) / rawBytes < 0.12) return undefined;
  return compacted;
}
