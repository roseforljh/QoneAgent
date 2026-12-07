import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { auditRepoGuards } from "../../../scripts/check-repo-guards";
import { antigravitySystemPrompt, createResourceLoader } from "../src/skills";

const tempDirs: string[] = [];
const originalDataDir = process.env.QONE_DATA_DIR;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (originalDataDir === undefined) delete process.env.QONE_DATA_DIR;
  else process.env.QONE_DATA_DIR = originalDataDir;
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

test("repo guards catch oversized files, baseline growth, legacy AGENTS blocks, prompt bloat, and HTML comments", () => {
  const root = makeTempDir("qone-repo-guards-");
  mkdirSync(path.join(root, "apps/agent-runtime/src/system-prompts"), { recursive: true });
  mkdirSync(path.join(root, "apps/desktop/src/i18n"), { recursive: true });

  // i18n 字典豁免行数限制
  writeFileSync(path.join(root, "apps/desktop/src/i18n/zh-CN.ts"), "export const a = 1;\n".repeat(1200));
  // 普通源码超过 1000 行应报错
  writeFileSync(path.join(root, "apps/agent-runtime/src/oversized.ts"), "export const x = 1;\n".repeat(1005));
  // 棘轮基线文件膨胀超过基线应报错
  writeFileSync(path.join(root, "apps/agent-runtime/src/legacy.ts"), "export const y = 1;\n".repeat(1051));
  // 废弃托管块应报错
  writeFileSync(path.join(root, "AGENTS.md"), "# Rules\n<!-- QoneAgent managed: ponytail:start -->\nold\n");
  // 系统提示词超预算应报错
  writeFileSync(path.join(root, "apps/agent-runtime/src/system-prompts/01-identity.md"), "a".repeat(200));
  // 默认全局指令包含 HTML 注释应报错
  writeFileSync(path.join(root, "apps/agent-runtime/src/default-global-instructions.md"), "# Global\n<!-- license -->\n");

  const report = auditRepoGuards(root, {
    maxFileLines: 1000,
    legacyLineBaselines: { "apps/agent-runtime/src/legacy.ts": 1050 },
    maxSystemPromptsBytes: 100,
  });

  expect(report.violations).toHaveLength(5);
  expect(report.violations.some((v) => v.includes("oversized.ts"))).toBe(true);
  expect(report.violations.some((v) => v.includes("legacy.ts"))).toBe(true);
  expect(report.violations.some((v) => v.includes("AGENTS.md"))).toBe(true);
  expect(report.violations.some((v) => v.includes("system-prompts"))).toBe(true);
  expect(report.violations.some((v) => v.includes("default-global-instructions.md"))).toBe(true);
});

test("repo guards pass on the live repository", () => {
  const repoRoot = path.resolve(import.meta.dir, "../../..");
  const report = auditRepoGuards(repoRoot);
  expect(report.violations).toEqual([]);
});

test("HTML comments in Qone.md are stripped before prompt injection without modifying the file on disk", async () => {
  const dataDir = makeTempDir("qone-strip-comments-data-");
  const cwd = makeTempDir("qone-strip-comments-cwd-");
  process.env.QONE_DATA_DIR = dataDir;
  writeFileSync(
    path.join(dataDir, "Qone.md"),
    "# Global\nKeep code minimal.\n\n<!--\nMIT License\nCopyright 2026\n-->\n",
    "utf8",
  );

  const { loader } = await createResourceLoader(cwd);
  const appended = loader.getAppendSystemPrompt().join("\n\n");
  expect(appended).toContain("Keep code minimal.");
  expect(appended).not.toContain("MIT License");

  const agyPrompt = antigravitySystemPrompt();
  expect(agyPrompt).toContain("Keep code minimal.");
  expect(agyPrompt).not.toContain("MIT License");
});
