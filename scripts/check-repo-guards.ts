import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";

/** 历史存量超千行源码的棘轮基线（只许减不许增，拆分后删除对应项）。 */
export const DEFAULT_LEGACY_LINE_BASELINES: Record<string, number> = {
  "apps/agent-runtime/src/pi-adapter.ts": 1543,
  "apps/agent-runtime/test/antigravity.test.ts": 1252,
  "packages/database/src/repos.ts": 1209,
  "apps/agent-runtime/src/index.ts": 1146,
  "packages/protocol/src/index.ts": 1088,
  "apps/desktop/src/store-bridge.ts": 1056,
  "apps/desktop/src/store.ts": 1045,
  "apps/agent-runtime/src/runtime-commands.ts": 1009,
};

export interface GuardOptions {
  maxFileLines?: number;
  lineLimitExemptPrefixes?: readonly string[];
  legacyLineBaselines?: Record<string, number>;
  maxSystemPromptsBytes?: number;
}

export interface GuardReport {
  violations: string[];
  notes: string[];
  stats: {
    checkedTsFiles: number;
    systemPromptsBytes: number;
    agentsFilesChecked: number;
  };
}

const IGNORED_DIRS = new Set([
  "node_modules",
  ".git",
  ".test-data",
  "dist",
  "dist-electron",
  "out",
  "release",
  "build",
  "coverage",
  ".vite",
]);

const DEPRECATED_AGENTS_MARKER = "QoneAgent managed: ponytail:start";
const DEFAULT_MAX_FILE_LINES = 1000;
const DEFAULT_MAX_SYSTEM_PROMPTS_BYTES = 10 * 1024;
const DEFAULT_EXEMPT_PREFIXES = ["apps/desktop/src/i18n/"] as const;

function toPosix(filePath: string): string {
  return filePath.replace(/\\/g, "/");
}

function countLines(text: string): number {
  if (!text) return 0;
  const normalized = text.replace(/\r\n/g, "\n");
  const lines = normalized.split("\n");
  return normalized.endsWith("\n") ? lines.length - 1 : lines.length;
}

function walkFiles(dir: string, root: string, onFile: (fullPath: string, relPosix: string) => void): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue;
    const fullPath = path.join(dir, entry.name);
    const relPosix = toPosix(path.relative(root, fullPath));
    if (entry.isDirectory()) {
      walkFiles(fullPath, root, onFile);
    } else if (entry.isFile()) {
      onFile(fullPath, relPosix);
    }
  }
}

export function auditRepoGuards(root: string, options: GuardOptions = {}): GuardReport {
  const maxFileLines = options.maxFileLines ?? DEFAULT_MAX_FILE_LINES;
  const exemptPrefixes = options.lineLimitExemptPrefixes ?? DEFAULT_EXEMPT_PREFIXES;
  const baselines = options.legacyLineBaselines ?? DEFAULT_LEGACY_LINE_BASELINES;
  const maxSystemPromptsBytes = options.maxSystemPromptsBytes ?? DEFAULT_MAX_SYSTEM_PROMPTS_BYTES;

  const violations: string[] = [];
  const notes: string[] = [];
  const seenBaselines = new Set<string>();
  let checkedTsFiles = 0;
  let agentsFilesChecked = 0;

  // 1. 检查 apps/ 与 packages/ 下 TS/TSX 单文件行数上限与历史棘轮基线
  for (const topDir of ["apps", "packages"]) {
    walkFiles(path.join(root, topDir), root, (fullPath, rel) => {
      if (!/\.(ts|tsx)$/.test(rel)) return;
      checkedTsFiles++;
      if (exemptPrefixes.some((prefix) => rel.startsWith(prefix))) return;

      const lines = countLines(readFileSync(fullPath, "utf8"));
      const baseline = baselines[rel];
      if (baseline !== undefined) {
        seenBaselines.add(rel);
        if (lines > baseline) {
          violations.push(`${rel}: ${lines} 行，超过历史棘轮上限 ${baseline} 行（禁止继续膨胀）`);
        } else if (lines <= maxFileLines) {
          notes.push(`${rel}: 已降至 ${lines} 行（≤${maxFileLines}），可从历史基线移除`);
        }
        return;
      }
      if (lines > maxFileLines) {
        violations.push(`${rel}: ${lines} 行，超过单文件上限 ${maxFileLines} 行`);
      }
    });
  }

  for (const rel of Object.keys(baselines)) {
    if (!seenBaselines.has(rel) && !existsSync(path.join(root, rel))) {
      notes.push(`${rel}: 基线文件已不存在，可从历史基线移除`);
    }
  }

  // 2. 检查根目录及子包中的 AGENTS.md 不得包含已废弃的 ponytail 托管块
  const checkAgentsFile = (fullPath: string, rel: string) => {
    if (!existsSync(fullPath) || !statSync(fullPath).isFile()) return;
    agentsFilesChecked++;
    const content = readFileSync(fullPath, "utf8");
    if (content.includes(DEPRECATED_AGENTS_MARKER)) {
      violations.push(`${rel}: 包含已废弃的 "${DEPRECATED_AGENTS_MARKER}" 托管块`);
    }
  };
  checkAgentsFile(path.join(root, "AGENTS.md"), "AGENTS.md");
  for (const topDir of ["apps", "packages"]) {
    walkFiles(path.join(root, topDir), root, (fullPath, rel) => {
      if (path.basename(rel) === "AGENTS.md") checkAgentsFile(fullPath, rel);
    });
  }

  // 3. 检查内置 system-prompts/*.md 总字节预算，防止固定系统提示词回涨
  const promptsDir = path.join(root, "apps", "agent-runtime", "src", "system-prompts");
  let systemPromptsBytes = 0;
  if (existsSync(promptsDir)) {
    for (const entry of readdirSync(promptsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
      systemPromptsBytes += statSync(path.join(promptsDir, entry.name)).size;
    }
    if (systemPromptsBytes > maxSystemPromptsBytes) {
      violations.push(
        `apps/agent-runtime/src/system-prompts: 总计 ${systemPromptsBytes} 字节，超过预算 ${maxSystemPromptsBytes} 字节`,
      );
    }
  }

  // 4. 禁止默认全局指令模板重新夹带 HTML 注释（如大段许可证声明）
  const defaultGlobalFile = path.join(root, "apps", "agent-runtime", "src", "default-global-instructions.md");
  if (existsSync(defaultGlobalFile)) {
    const content = readFileSync(defaultGlobalFile, "utf8");
    if (/<!--[\s\S]*?-->/.test(content)) {
      violations.push("apps/agent-runtime/src/default-global-instructions.md: 包含 HTML 注释，请将归属信息移至 THIRD_PARTY_NOTICES.md");
    }
  }

  return {
    violations,
    notes,
    stats: { checkedTsFiles, systemPromptsBytes, agentsFilesChecked },
  };
}

if (import.meta.main) {
  const report = auditRepoGuards(process.cwd());
  for (const note of report.notes) console.log(`[note] ${note}`);
  if (report.violations.length > 0) {
    for (const violation of report.violations) console.error(`[fail] ${violation}`);
    process.exit(1);
  }
  console.log(
    `[ok] repo guards passed (${report.stats.checkedTsFiles} TS files, ${report.stats.agentsFilesChecked} AGENTS.md, system-prompts ${report.stats.systemPromptsBytes}B)`,
  );
}
