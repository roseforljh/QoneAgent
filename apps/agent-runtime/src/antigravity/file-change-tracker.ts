import { readFileSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { ToolFileChange } from "@qone/protocol";
import { cleanAcpPath, type AcpLocation } from "./acp-tool-normalizer.js";

const MAX_SNAPSHOT_BYTES = 5 * 1024 * 1024;
const FILE_MUTATION_TOOLS = new Set(["write", "edit", "apply_patch"]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function resolveMutationPath(raw: string, cwd: string): string | undefined {
  const cleaned = cleanAcpPath(raw);
  if (!cleaned) return undefined;
  return path.isAbsolute(cleaned) ? cleaned : path.resolve(cwd, cleaned);
}

/** 提取 ACP 文件修改工具的目标路径（兼容单文件工具与批量 edits 工具）。 */
export function extractAcpMutationPaths(
  toolName: string,
  kind: string | undefined,
  args: unknown,
  cwd: string,
  locations?: readonly AcpLocation[],
): string[] {
  const lower = toolName.toLowerCase();
  const obj = asRecord(args);
  const rawPaths: string[] = [];

  const isMutationTool = FILE_MUTATION_TOOLS.has(lower)
    || (kind ?? "").toLowerCase() === "edit"
    || /apply_edits|write_file|write_to_file|edit_file|replace_file/i.test(lower);

  if (isMutationTool && obj) {
    for (const key of ["path", "Path", "TargetFile", "targetFile", "AbsolutePath", "absolutePath", "filePath", "file_path"]) {
      const val = obj[key];
      if (typeof val === "string" && val.trim()) rawPaths.push(val);
    }
    if (Array.isArray(obj.edits)) {
      const baseDir = typeof obj.cwd === "string" && obj.cwd.trim() ? cleanAcpPath(obj.cwd) : cwd;
      for (const entry of obj.edits) {
        const rec = asRecord(entry);
        if (typeof rec?.path === "string" && rec.path.trim()) {
          const resolved = resolveMutationPath(rec.path, baseDir);
          if (resolved) rawPaths.push(resolved);
        }
      }
    }
  }

  if (isMutationTool && locations?.length) {
    for (const loc of locations) {
      if (typeof loc?.path === "string" && loc.path.trim()) rawPaths.push(loc.path);
    }
  }

  const seen = new Set<string>();
  const resolved: string[] = [];
  for (const raw of rawPaths) {
    const abs = resolveMutationPath(raw, cwd);
    if (!abs) continue;
    const key = process.platform === "win32" ? abs.toLowerCase() : abs;
    if (seen.has(key)) continue;
    seen.add(key);
    resolved.push(abs);
  }
  return resolved;
}

function readUtf8Snapshot(filePath: string): string | null | undefined {
  try {
    const stat = statSync(filePath);
    if (!stat.isFile() || stat.size > MAX_SNAPSHOT_BYTES) return undefined;
    const buf = readFileSync(filePath);
    if (buf.includes(0)) return undefined;
    return buf.toString("utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === "ENOENT") return null;
    return undefined;
  }
}

/** 在工具开始修改磁盘前记录目标文件基线快照，供完成后生成精确 Diff 与增删行统计。 */
export function captureBeforeSnapshots(
  existing: Map<string, string | null>,
  filePaths: readonly string[],
): void {
  for (const filePath of filePaths) {
    if (existing.has(filePath)) continue;
    const content = readUtf8Snapshot(filePath);
    if (content !== undefined) existing.set(filePath, content);
  }
}

/** 对比基线与工具完成后的实际磁盘内容，生成 QoneAgent 标准 `ToolFileChange[]`。 */
export function collectDiskFileChanges(
  beforeSnapshots: ReadonlyMap<string, string | null> | undefined,
): ToolFileChange[] {
  if (!beforeSnapshots?.size) return [];
  const changes: ToolFileChange[] = [];
  for (const [filePath, oldContent] of beforeSnapshots) {
    const newContent = readUtf8Snapshot(filePath);
    if (newContent === undefined) continue;
    if (oldContent === newContent) continue;
    let canonical = filePath;
    if (newContent !== null) {
      try { canonical = realpathSync(filePath); } catch { /* 保持原路径 */ }
    }
    changes.push({ path: canonical, oldContent, newContent });
  }
  return changes;
}
