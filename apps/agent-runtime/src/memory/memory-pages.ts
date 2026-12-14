import { createHash } from "node:crypto";
import type { MemoryPageInfo } from "@qone/protocol";
import { redactMemory, takeChars } from "./memory-store.js";

const MAX_PAGES = 24;
const MAX_PAGE_TITLE = 80;
const MAX_PAGE_CONTENT = 2_400;

export interface PageSourceRef {
  id: string;
  workspaceId?: string;
}

const clean = (text: string) => text.replace(/\s+/gu, " ").trim();

/** 生成稳定的主题页面 slug，兼容英文、数字与中文标题。 */
export function toPageSlug(raw: string): string {
  const ascii = raw
    .normalize("NFKC")
    .toLocaleLowerCase()
    .replace(/[^a-z0-9\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]+/gu, "-")
    .replace(/^-+|-+$/g, "");
  if (ascii && ascii.length <= 48) return ascii;
  const prefix = Array.from(ascii).slice(0, 24).join("").replace(/-+$/g, "");
  const suffix = createHash("sha256").update(raw).digest("hex").slice(0, 8);
  return prefix ? `${prefix}-${suffix}` : `page-${suffix}`;
}

/**
 * 合并模型输出的常驻主题页面：
 * - 未被本次更新提及但仍有有效来源的页面予以保留；
 * - 显式传入 content 为空或 retire=true 可删除旧页面；
 * - 校验并过滤 source_ids，按来源自动推导或收敛 workspaceId。
 */
export function applyPageUpdates(
  existing: readonly MemoryPageInfo[],
  updates: unknown,
  sources: ReadonlyMap<string, PageSourceRef>,
  now: number,
): MemoryPageInfo[] {
  const bySlug = new Map<string, MemoryPageInfo>(
    existing.map((page) => [page.slug, { ...page, sourceIds: [...page.sourceIds] }]),
  );

  if (!Array.isArray(updates)) return [...bySlug.values()];

  for (const raw of updates) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as Record<string, unknown>;
    const rawSlug = typeof item.slug === "string" && item.slug.trim()
      ? item.slug
      : typeof item.title === "string" ? item.title : "";
    if (!rawSlug.trim()) continue;
    const slug = toPageSlug(rawSlug);

    if (item.retire === true || (typeof item.content === "string" && !item.content.trim())) {
      bySlug.delete(slug);
      continue;
    }

    if (typeof item.content !== "string") continue;
    const content = takeChars(redactMemory(item.content), MAX_PAGE_CONTENT).trim();
    if (!content) continue;
    const title = takeChars(redactMemory(clean(typeof item.title === "string" && item.title.trim() ? item.title : slug)), MAX_PAGE_TITLE);

    const rawSources = Array.isArray(item.source_ids) ? item.source_ids
      : Array.isArray(item.sourceIds) ? item.sourceIds : [];
    const validIds = [...new Set(rawSources.filter((id): id is string => typeof id === "string" && sources.has(id)))];
    const workspaces = new Set(validIds.map((id) => sources.get(id)?.workspaceId).filter(Boolean));
    const scope = typeof item.scope === "string" ? item.scope : undefined;
    // 一旦主题页融合了多个项目来源或显式标为 global，自动升级为跨项目主题页。
    const workspaceId = scope === "global" || workspaces.size > 1
      ? undefined
      : workspaces.size === 1 ? [...workspaces][0] : bySlug.get(slug)?.workspaceId;

    bySlug.set(slug, {
      slug,
      title,
      content,
      ...(workspaceId ? { workspaceId } : {}),
      sourceIds: validIds,
      updatedAt: now,
    });
  }

  return [...bySlug.values()]
    .sort((a, b) => b.updatedAt - a.updatedAt || a.slug.localeCompare(b.slug))
    .slice(0, MAX_PAGES);
}

const EMPTY_BODY = /^(?:none|无|暂无|n\/a|\(none\))\.?$/iu;

/**
 * 回退投影：当模型仅输出传统 overview Markdown（未提供 pages 数组）时，
 * 自动按 `##` / `###` 主题节拆分常驻页面，确保无须额外 LLM 调用即可直读主题页。
 */
export function projectPagesFromOverview(
  overview: string,
  sources: ReadonlyMap<string, PageSourceRef>,
  now: number,
): MemoryPageInfo[] {
  const lines = overview.split(/\r?\n/);
  const sections: { title: string; body: string[] }[] = [];
  let current: { title: string; body: string[] } | undefined;

  for (const line of lines) {
    const sub = /^###\s+(.+)$/.exec(line.trim());
    const top = /^##\s+(.+)$/.exec(line.trim());
    if (sub) {
      current = { title: clean(sub[1]!), body: [] };
      sections.push(current);
    } else if (top) {
      const heading = clean(top[1]!);
      // "What's in memory" 的子主题由 ### 承载，跳过其空父节头
      if (/^what'?s in memory$/i.test(heading)) {
        current = undefined;
      } else {
        current = { title: heading, body: [] };
        sections.push(current);
      }
    } else if (current) {
      current.body.push(line);
    }
  }

  const pages: MemoryPageInfo[] = [];
  const seen = new Set<string>();
  for (const sec of sections) {
    const content = takeChars(redactMemory(sec.body.join("\n")), MAX_PAGE_CONTENT).trim();
    if (!content || EMPTY_BODY.test(content)) continue;
    const slug = toPageSlug(sec.title);
    if (seen.has(slug)) continue;
    seen.add(slug);
    const refs = [...content.matchAll(/\[conv:([^\]\s]+)\]/g)].map((m) => m[1]!).filter((id) => sources.has(id));
    const uniqueRefs = [...new Set(refs)];
    const workspaces = new Set(uniqueRefs.map((id) => sources.get(id)?.workspaceId).filter(Boolean));
    const workspaceId = workspaces.size === 1 ? [...workspaces][0] : undefined;
    pages.push({
      slug,
      title: takeChars(redactMemory(sec.title), MAX_PAGE_TITLE),
      content,
      ...(workspaceId ? { workspaceId } : {}),
      sourceIds: uniqueRefs,
      updatedAt: now,
    });
    if (pages.length >= MAX_PAGES) break;
  }
  return pages;
}

/** 清理已删除会话引用；原本依赖会话支撑的页面若所有支撑会话均已删除，则同步移除。 */
export function prunePages(
  pages: readonly MemoryPageInfo[],
  liveSourceIds: ReadonlySet<string>,
): { pages: MemoryPageInfo[]; changed: boolean } {
  let changed = false;
  const kept: MemoryPageInfo[] = [];
  for (const page of pages) {
    if (!page.sourceIds.length) {
      kept.push(page);
      continue;
    }
    const valid = page.sourceIds.filter((id) => liveSourceIds.has(id));
    if (!valid.length) {
      changed = true;
      continue;
    }
    if (valid.length !== page.sourceIds.length) {
      changed = true;
      kept.push({ ...page, sourceIds: valid });
    } else {
      kept.push(page);
    }
  }
  return { pages: kept, changed };
}

/** 序列化现有页面清单供 Phase 2 增量维护提示词参考。 */
export function formatPagesForConsolidation(pages: readonly MemoryPageInfo[]): string {
  if (!pages.length) return "(none)";
  return JSON.stringify(pages.slice(0, 16).map((page) => ({
    slug: page.slug,
    title: page.title,
    workspaceId: page.workspaceId,
    excerpt: takeChars(page.content, 240),
  })));
}
