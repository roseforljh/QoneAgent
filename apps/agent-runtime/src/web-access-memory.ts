type WebAccessRoute = "direct_web" | "opencli" | "opencli_browser_bridge" | "embedded_media_bridge";
type Outcome = { route: WebAccessRoute; tool?: string; ok: boolean; reason?: string; at: number };
type HostRecord = { outcomes: Outcome[]; preferred?: WebAccessRoute; preferredTool?: string };
type Snapshot = { hosts: Record<string, HostRecord>; browserHost?: string };
export type WebAccessObservation = { toolName: string; args?: unknown; result?: unknown; at?: number };

interface Store {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}

const KEY_PREFIX = "web-access-memory:";
const GLOBAL_SESSION_KEY = "__global__";
// Linked-page research can touch more than twenty hosts. Keep enough history
// to return to an earlier site without evicting its known working route.
const MAX_HOSTS = 128;
const MAX_OUTCOMES = 6;

function hostFromUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol) ? url.hostname.toLowerCase() : undefined;
  } catch { return undefined; }
}

function hostsFromTask(value: unknown): Set<string> {
  if (typeof value !== "string") return new Set();
  const hosts = new Set<string>();
  for (const candidate of value.match(/https?:\/\/[^\s"'<>]+/gi) ?? []) {
    const host = hostFromUrl(candidate.replace(/[),.;!?]+$/g, ""));
    if (host) hosts.add(host);
  }
  return hosts;
}

function textOf(value: unknown): string {
  try { return JSON.stringify(value).slice(0, 4_000).toLowerCase(); }
  catch { return String(value).slice(0, 4_000).toLowerCase(); }
}

function resultTexts(result: unknown): string {
  const content = result && typeof result === "object" ? (result as { content?: unknown }).content : undefined;
  if (!Array.isArray(content)) return "";
  return content
    .filter((item): item is { type: string; text: string } => Boolean(item && typeof item === "object" && (item as Record<string, unknown>).type === "text" && typeof (item as Record<string, unknown>).text === "string"))
    .map((item) => item.text)
    .join("\n");
}

/** 批量抓取部分成功时（如 web_fetch_exa 一次传多个 URL），从正文提取单个失败 URL 及其原因。 */
function perUrlErrorMap(result: unknown): Map<string, string> {
  const errors = new Map<string, string>();
  const text = resultTexts(result);
  if (!text) return errors;
  for (const match of text.matchAll(/(?:^|\n)Error fetching (https?:\/\/[^\s]+?):\s*([^\n]+)/gi)) {
    errors.set(match[1]!.trim(), match[2]!.trim());
  }
  const summaryMatch = text.match(/Error fetching URL\(s\):\s*([^\n]+)/i);
  if (summaryMatch) {
    for (const part of summaryMatch[1]!.split(/\s*;\s*/)) {
      const m = part.match(/^(https?:\/\/[^\s]+?):\s*(.+)$/);
      if (m) errors.set(m[1]!.trim(), m[2]!.trim());
    }
  }
  return errors;
}

function errorSnippet(result: unknown, details?: Record<string, unknown>): string {
  for (const field of [details?.error, details?.reason, details?.message]) {
    if (typeof field === "string" && field.trim()) return field.slice(0, 600).toLowerCase();
  }
  const content = result && typeof result === "object" ? (result as { content?: unknown }).content : undefined;
  if (Array.isArray(content)) {
    const firstText = content.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).type === "text") as { text?: unknown } | undefined;
    if (typeof firstText?.text === "string" && firstText.text.trim()) return firstText.text.slice(0, 600).toLowerCase();
  }
  return textOf(result).slice(0, 600);
}

function failureReason(result: unknown, details?: Record<string, unknown>): string {
  const status = Number(details?.status ?? details?.statusCode);
  if (Number.isInteger(status) && status >= 400) return `HTTP ${status}`;
  const code = typeof details?.code === "string" ? details.code.toUpperCase() : "";
  if (code === "ETIMEDOUT" || code === "ABORT_ERR") return "timeout";
  if (["ECONNRESET", "ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN"].includes(code)) return "network error";
  const text = errorSnippet(result, details);
  if (/\b(?:timeout|timed out|etimedout)\b|请求超时|连接超时|操作超时/.test(text)) return "timeout";
  if (/\b(?:source_not_available|crawl_http_403|currently not supported)\b/.test(text)) return "blocked or unavailable";
  if (/\b(?:http\s*403|403\s+forbidden|forbidden|anti[- ]?bot|captcha|blocked)\b|反爬|人机验证/.test(text)) return "blocked or HTTP 403";
  if (/\b(?:js render|javascript required|no readable content)\b|无可读内容|需要\s*js\s*渲染/.test(text)) return "JavaScript rendering";
  if (/\b(?:http\s*401|crawl_http_401|unauthorized|login_required|login required|sign[- ]?in required)\b|需要登录/.test(text)) return "login required";
  if (/\b(?:crawl_not_found|http\s*404|404\s+not\s+found)\b/.test(text)) return "not found";
  if (/\b(?:robots\.txt|access denied|permission denied)\b|无访问权限/.test(text)) return "access restricted";
  if (/\b(?:econnrefused|econnreset|enotfound|fetch failed|dns error|network error)\b|网络错误|连接失败/.test(text)) return "network error";
  return "direct retrieval failed";
}

function parsedDetails(result: unknown): Record<string, unknown> | undefined {
  if (!result || typeof result !== "object") return undefined;
  const direct = (result as Record<string, unknown>).details;
  if (direct && typeof direct === "object") return direct as Record<string, unknown>;
  const content = (result as Record<string, unknown>).content;
  if (!Array.isArray(content)) return undefined;
  const text = content.find((item) => item && typeof item === "object" && (item as Record<string, unknown>).type === "text");
  if (!text || typeof (text as Record<string, unknown>).text !== "string") return undefined;
  try {
    const parsed = JSON.parse((text as Record<string, string>).text);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** 链接本身不存在：常见于模型猜错 URL，和该域名的抓取途径是否可用无关。 */
const isMissingPage = (reason: string | undefined) => reason === "not found" || reason === "HTTP 404";

/** 逐个 URL 的抓取结果；批量抓取可能部分失败。 */
function urlOutcomes(args: unknown, result: unknown): Array<{ url: string; failed: boolean; reason?: string }> {
  const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
  const urls = [input.url, ...(Array.isArray(input.urls) ? input.urls : [])].filter((item): item is string => typeof item === "string");
  const isError = Boolean(result && typeof result === "object" && (result as Record<string, unknown>).isError === true);
  const urlErrors = perUrlErrorMap(result);
  const details = parsedDetails(result);
  return urls.map((url) => {
    const perError = urlErrors.get(url.trim());
    if (!isError && !perError) return { url, failed: false };
    return { url, failed: true, reason: failureReason(perError ? { content: [{ type: "text", text: perError }] } : result, perError ? undefined : details) };
  });
}

/** 本次抓取中页面不存在的 URL。 */
export function notFoundUrls(args: unknown, result: unknown): string[] {
  return urlOutcomes(args, result).filter((item) => isMissingPage(item.reason)).map((item) => item.url);
}

function routeLabel(route: WebAccessRoute): string {
  if (route === "direct_web") return "Direct web fetch";
  if (route === "embedded_media_bridge") return "Qone embedded media bridge";
  if (route === "opencli") return "OpenCLI adapter";
  return "Qone built-in browser";
}

function directWebToolLeaf(toolName: string): string | undefined {
  const leaf = toolName.startsWith("mcp:") ? toolName.split(":").slice(2).join(":") : toolName;
  const matched = /^(?:web_fetch|fetch_url|read_url|get_url|firecrawl_scrape|tavily_extract|fetch)$/i.test(leaf)
    || /(?:^|_)(?:web_fetch|fetch_url|read_url|scrape|crawl|extract)(?:$|_)/i.test(leaf);
  return matched ? leaf : undefined;
}

function isInformativeRecord(record: HostRecord): boolean {
  return record.outcomes.some((item) => !item.ok)
    || (record.preferred !== undefined && record.preferred !== "direct_web");
}

export class WebAccessMemory {
  private readonly states = new Map<string, Snapshot>();
  private globalSeeded = false;

  constructor(private readonly store: Store) {}

  private load(sessionId: string): Snapshot {
    const cached = this.states.get(sessionId);
    if (cached) return cached;
    const stored = this.store.get<Snapshot>(`${KEY_PREFIX}${sessionId}`);
    const snapshot: Snapshot = { hosts: {} };
    if (!stored || typeof stored !== "object") {
      this.states.set(sessionId, snapshot);
      return snapshot;
    }
    for (const [key, record] of Object.entries(stored.hosts ?? {})) {
      if (!record || !Array.isArray(record.outcomes)) continue;
      snapshot.hosts[key] = {
        preferred: record.preferred,
        ...(typeof record.preferredTool === "string" ? { preferredTool: record.preferredTool } : {}),
        outcomes: record.outcomes.filter((item) => item && typeof item.route === "string").slice(-MAX_OUTCOMES),
      };
    }
    if (typeof stored.browserHost === "string") snapshot.browserHost = stored.browserHost;
    this.states.set(sessionId, snapshot);
    return snapshot;
  }

  private save(sessionId: string, snapshot: Snapshot): void {
    const hosts = Object.fromEntries(Object.entries(snapshot.hosts).slice(-MAX_HOSTS));
    this.store.set(`${KEY_PREFIX}${sessionId}`, { hosts, ...(snapshot.browserHost ? { browserHost: snapshot.browserHost } : {}) } satisfies Snapshot);
  }

  private addToSnapshot(snapshot: Snapshot, key: string, route: WebAccessRoute, ok: boolean, reason?: string, at = Date.now(), tool?: string): void {
    const record = snapshot.hosts[key] ?? { outcomes: [] };
    const outcome: Outcome = { route, ...(tool ? { tool } : {}), ok, ...(reason ? { reason } : {}), at };
    const previous = record.outcomes.at(-1);
    record.outcomes = previous && previous.route === route && previous.tool === tool && previous.ok === ok && previous.reason === reason
      ? [...record.outcomes.slice(0, -1), outcome]
      : [...record.outcomes, outcome].slice(-MAX_OUTCOMES);
    if (ok) {
      record.preferred = route;
      if (route === "direct_web" && tool) record.preferredTool = tool;
      else delete record.preferredTool;
    } else if (record.preferred === route && (route !== "direct_web" || record.preferredTool === tool)) {
      const fallback = [...record.outcomes].reverse().find((item) => item.ok && !(item.route === route && item.tool === tool));
      if (fallback) {
        record.preferred = fallback.route;
        if (fallback.route === "direct_web" && fallback.tool) record.preferredTool = fallback.tool;
        else delete record.preferredTool;
      } else {
        delete record.preferred;
        delete record.preferredTool;
      }
    }
    delete snapshot.hosts[key];
    snapshot.hosts[key] = record;
  }

  private applyObservation(
    snapshot: Snapshot,
    toolName: string,
    args: unknown,
    result: unknown,
    at: number,
    allowSessionBrowserHost: boolean,
  ): boolean {
    const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
    const isError = Boolean(result && typeof result === "object" && (result as Record<string, unknown>).isError === true);
    const details = parsedDetails(result);
    if (toolName.startsWith("qone_douyin_")) {
      const urls = [input.url, ...(Array.isArray(input.urls) ? input.urls : [])];
      const ok = !isError && (!details?.completion || ["limit", "exhausted"].includes(String(details.completion)));
      const hosts = [...new Set(urls.map(hostFromUrl).filter((host): host is string => Boolean(host)))];
      for (const host of hosts) {
        this.addToSnapshot(snapshot, host, "embedded_media_bridge", ok, ok ? undefined : "embedded operation incomplete", at);
      }
      return hosts.length > 0;
    }
    if (toolName === "qone_browser_open") {
      const host = hostFromUrl(input.url);
      if (host && allowSessionBrowserHost) snapshot.browserHost = host;
      if (host) this.addToSnapshot(snapshot, host, "opencli_browser_bridge", !isError, isError ? failureReason(result) : undefined, at);
      return Boolean(host);
    }

    if (toolName === "qone_browser_extract" || toolName === "qone_browser_screenshot") {
      // Only reading the page tells whether the site works here; a missed click does not.
      if (!allowSessionBrowserHost) return false;
      const host = snapshot.browserHost;
      if (host) this.addToSnapshot(snapshot, host, "opencli_browser_bridge", !isError, isError ? failureReason(result) : undefined, at);
      return Boolean(host);
    }

    if (toolName === "qone_opencli_run") {
      const site = typeof input.site === "string" ? input.site.trim().toLowerCase() : "";
      const argsList = Array.isArray(input.args) ? input.args : [];
      const host = argsList.map(hostFromUrl).find(Boolean);
      const key = host ?? (site ? `site:${site}` : undefined);
      if (key) this.addToSnapshot(snapshot, key, "opencli", !isError, isError ? failureReason(result) : undefined, at);
      return Boolean(key);
    }

    const directTool = directWebToolLeaf(toolName);
    if (directTool) {
      const hostStatus = new Map<string, { ok: boolean; reason?: string }>();
      for (const { url, failed, reason } of urlOutcomes(args, result)) {
        const host = hostFromUrl(url);
        // 链接不存在不计入域名路由记忆，否则一个猜错的 URL 会让该域名丢掉可用的首选抓取工具。
        if (!host || isMissingPage(reason)) continue;
        const existing = hostStatus.get(host);
        if (!existing || (existing.ok && failed)) hostStatus.set(host, { ok: !failed, reason });
      }
      for (const [host, state] of hostStatus) {
        this.addToSnapshot(snapshot, host, "direct_web", state.ok, state.reason, at, directTool);
      }
      return hostStatus.size > 0;
    }
    return false;
  }

  /** 判断是否已加载或存在跨会话全局域名记忆，避免重复扫历史库。 */
  hasGlobalMemory(): boolean {
    if (this.globalSeeded) return true;
    const stored = this.store.get<Snapshot>(`${KEY_PREFIX}${GLOBAL_SESSION_KEY}`);
    if (stored && typeof stored === "object" && Object.keys(stored.hosts ?? {}).length > 0) {
      this.globalSeeded = true;
      return true;
    }
    return false;
  }

  /** 首次使用时从近期带 URL 的历史工具调用预热跨会话域名路由记忆。 */
  seedGlobal(history: readonly WebAccessObservation[]): void {
    if (this.hasGlobalMemory()) return;
    this.globalSeeded = true;
    if (!history.length) return;
    const snapshot = this.load(GLOBAL_SESSION_KEY);
    let changed = false;
    for (const observation of history) {
      if (this.applyObservation(snapshot, observation.toolName, observation.args, observation.result, observation.at ?? Date.now(), false)) {
        changed = true;
      }
    }
    if (changed) this.save(GLOBAL_SESSION_KEY, snapshot);
  }

  recordToolResult(sessionId: string, toolName: string, args: unknown, result: unknown, at = Date.now(), persist = true): void {
    const snapshot = this.load(sessionId);
    const updated = this.applyObservation(snapshot, toolName, args, result, at, true);
    if (updated && persist) this.save(sessionId, snapshot);
    if (persist && sessionId !== GLOBAL_SESSION_KEY) {
      const globalSnapshot = this.load(GLOBAL_SESSION_KEY);
      if (this.applyObservation(globalSnapshot, toolName, args, result, at, false)) {
        this.save(GLOBAL_SESSION_KEY, globalSnapshot);
      }
    }
  }

  context(sessionId: string, task?: string, history: WebAccessObservation[] = []): string {
    // Tool-call history is the durable source of truth. Rebuild before each
    // turn so a missed runtime hook cannot make the model forget a known route.
    if (history.length) {
      const snapshot: Snapshot = { hosts: {} };
      this.states.set(sessionId, snapshot);
      // 批量重建时仅在末尾落盘一次，避免循环内逐条触发 SQLite 写入。
      for (const observation of history) {
        this.applyObservation(snapshot, observation.toolName, observation.args, observation.result, observation.at ?? Date.now(), true);
      }
      if (Object.keys(snapshot.hosts).length || snapshot.browserHost) this.save(sessionId, snapshot);
    }
    const snapshot = this.load(sessionId);
    const taskHosts = hostsFromTask(task);
    const entries = Object.entries(snapshot.hosts);
    const matched = entries.filter(([key]) => taskHosts.has(key));
    // 跨会话记忆仅按当前任务明确提到的 URL 域名精确召回，且仅回填包含失败或非默认路由的记录，避免泄漏无关会话历史。
    if (taskHosts.size > 0) {
      const globalSnapshot = this.load(GLOBAL_SESSION_KEY);
      for (const host of taskHosts) {
        if (snapshot.hosts[host]) continue;
        const globalRecord = globalSnapshot.hosts[host];
        if (globalRecord && isInformativeRecord(globalRecord)) {
          matched.push([host, globalRecord]);
        }
      }
    }
    // A host where direct fetch has only ever worked carries no routing knowledge beyond
    // the default route, so it is repeated only when the current task names it.
    const others = entries.filter((entry) => !taskHosts.has(entry[0]) && isInformativeRecord(entry[1]));
    // Insertion order is recency order: keep the task hosts and the most recent others.
    const records = [...matched, ...others.slice(Math.max(0, others.length - Math.max(0, MAX_HOSTS - matched.length)))].slice(0, MAX_HOSTS);
    if (!records.length) return "";
    const escapeXml = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
    const hosts = records.map(([key, record]) => {
      const label = key.startsWith("site:") ? key.slice(5) : key;
      const preferred = record.preferred ? ` preferred-route="${escapeXml(record.preferred)}"` : "";
      const preferredTool = record.preferred === "direct_web" && record.preferredTool
        ? ` preferred-tool="${escapeXml(record.preferredTool)}"` : "";
      const outcomes = record.outcomes.slice(-4).map((item) => {
        const reason = item.reason ? ` reason="${escapeXml(item.reason)}"` : "";
        const tool = item.tool ? ` tool="${escapeXml(item.tool)}"` : "";
        return `<attempt route="${escapeXml(routeLabel(item.route))}" status="${item.ok ? "ok" : "failed"}"${reason}${tool} />`;
      }).join("");
      return `<host name="${escapeXml(label)}"${preferred}${preferredTool}>${outcomes}</host>`;
    }).join("");
    return `<qone-web-access-memory>${hosts}</qone-web-access-memory>`;
  }
}
