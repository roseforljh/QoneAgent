type WebAccessRoute = "direct_web" | "opencli" | "opencli_browser_bridge" | "embedded_media_bridge";
type Outcome = { route: WebAccessRoute; ok: boolean; reason?: string; at: number };
type HostRecord = { outcomes: Outcome[]; preferred?: WebAccessRoute };
type Snapshot = { hosts: Record<string, HostRecord>; browserHost?: string };
export type WebAccessObservation = { toolName: string; args?: unknown; result?: unknown; at?: number };

interface Store {
  get<T = unknown>(key: string): T | undefined;
  set(key: string, value: unknown): void;
}

const KEY_PREFIX = "web-access-memory:";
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
  if (/\b(?:http\s*403|403\s+forbidden|forbidden|anti[- ]?bot|captcha|blocked)\b|反爬|人机验证/.test(text)) return "blocked or HTTP 403";
  if (/\b(?:js render|javascript required|no readable content)\b|无可读内容|需要\s*js\s*渲染/.test(text)) return "JavaScript rendering";
  if (/\b(?:http\s*401|unauthorized|login_required|login required|sign[- ]?in required)\b|需要登录/.test(text)) return "login required";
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

function routeLabel(route: WebAccessRoute): string {
  if (route === "direct_web") return "Direct web fetch";
  if (route === "embedded_media_bridge") return "Qone embedded media bridge";
  if (route === "opencli") return "OpenCLI adapter";
  return "Qone built-in browser";
}

function isDirectWebFetchTool(toolName: string): boolean {
  const leaf = toolName.startsWith("mcp:") ? toolName.split(":").slice(2).join(":") : toolName;
  return /^(?:web_fetch|fetch_url|read_url|get_url|firecrawl_scrape|tavily_extract|fetch)$/i.test(leaf)
    || /(?:^|_)(?:web_fetch|fetch_url|read_url|scrape|crawl|extract)(?:$|_)/i.test(leaf);
}

export class WebAccessMemory {
  private readonly states = new Map<string, Snapshot>();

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

  private add(sessionId: string, key: string, route: WebAccessRoute, ok: boolean, reason?: string, at = Date.now(), persist = true): void {
    const snapshot = this.load(sessionId);
    const record = snapshot.hosts[key] ?? { outcomes: [] };
    const outcome: Outcome = { route, ok, ...(reason ? { reason } : {}), at };
    const previous = record.outcomes.at(-1);
    record.outcomes = previous && previous.route === route && previous.ok === ok && previous.reason === reason
      ? [...record.outcomes.slice(0, -1), outcome]
      : [...record.outcomes, outcome].slice(-MAX_OUTCOMES);
    if (ok) record.preferred = route;
    delete snapshot.hosts[key];
    snapshot.hosts[key] = record;
    if (persist) this.save(sessionId, snapshot);
  }

  recordToolResult(sessionId: string, toolName: string, args: unknown, result: unknown, at = Date.now(), persist = true): void {
    const input = args && typeof args === "object" ? args as Record<string, unknown> : {};
    const isError = Boolean(result && typeof result === "object" && (result as Record<string, unknown>).isError === true);
    const details = parsedDetails(result);
    if (toolName.startsWith("qone_douyin_")) {
      const urls = [input.url, ...(Array.isArray(input.urls) ? input.urls : [])];
      const ok = !isError && (!details?.completion || ["limit", "exhausted"].includes(String(details.completion)));
      for (const host of new Set(urls.map(hostFromUrl).filter((host): host is string => Boolean(host)))) {
        this.add(sessionId, host, "embedded_media_bridge", ok, ok ? undefined : "embedded operation incomplete", at, persist);
      }
      return;
    }
    if (toolName === "qone_browser_open") {
      const host = hostFromUrl(input.url);
      if (host) this.load(sessionId).browserHost = host;
      if (host) this.add(sessionId, host, "opencli_browser_bridge", !isError, isError ? failureReason(result) : undefined, at, persist);
      return;
    }

    if (toolName === "qone_browser_extract" || toolName === "qone_browser_screenshot" || toolName === "qone_browser_click" || toolName === "qone_browser_get") {
      const host = this.load(sessionId).browserHost;
      if (host) this.add(sessionId, host, "opencli_browser_bridge", !isError, isError ? failureReason(result) : undefined, at, persist);
      return;
    }

    if (toolName === "qone_opencli_run") {
      const site = typeof input.site === "string" ? input.site.trim().toLowerCase() : "";
      const argsList = Array.isArray(input.args) ? input.args : [];
      const host = argsList.map(hostFromUrl).find(Boolean);
      const key = host ?? (site ? `site:${site}` : undefined);
      if (key) this.add(sessionId, key, "opencli", !isError, isError ? failureReason(result) : undefined, at, persist);
      return;
    }

    if (isDirectWebFetchTool(toolName)) {
      const urls = [input.url, ...(Array.isArray(input.urls) ? input.urls : [])];
      for (const host of new Set(urls.map(hostFromUrl).filter((host): host is string => Boolean(host)))) {
        this.add(sessionId, host, "direct_web", !isError, isError ? failureReason(result, details) : undefined, at, persist);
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
        this.recordToolResult(sessionId, observation.toolName, observation.args, observation.result, observation.at, false);
      }
      if (Object.keys(snapshot.hosts).length || snapshot.browserHost) this.save(sessionId, snapshot);
    }
    const snapshot = this.load(sessionId);
    const taskHosts = hostsFromTask(task);
    // A host where direct fetch has only ever worked carries no routing knowledge beyond
    // the default route, so it is repeated only when the current task names it.
    const informative = ([, record]: [string, HostRecord]) => record.outcomes.some((item) => !item.ok)
      || (record.preferred !== undefined && record.preferred !== "direct_web");
    const entries = Object.entries(snapshot.hosts);
    const matched = entries.filter(([key]) => taskHosts.has(key));
    const others = entries.filter((entry) => !taskHosts.has(entry[0]) && informative(entry));
    // Insertion order is recency order: keep the task hosts and the most recent others.
    const records = [...matched, ...others.slice(Math.max(0, others.length - Math.max(0, MAX_HOSTS - matched.length)))].slice(0, MAX_HOSTS);
    if (!records.length) return "";
    const escape = (value: string) => value.replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[char]!);
    const hosts = records.map(([key, record]) => {
      const label = key.startsWith("site:") ? key.slice(5) : key;
      const preferred = record.preferred ? ` preferred-route="${escape(record.preferred)}"` : "";
      const outcomes = record.outcomes.slice(-4).map((item) => {
        const reason = item.reason ? ` reason="${escape(item.reason)}"` : "";
        return `<attempt route="${escape(routeLabel(item.route))}" status="${item.ok ? "ok" : "failed"}"${reason} />`;
      }).join("");
      return `<host name="${escape(label)}"${preferred}>${outcomes}</host>`;
    }).join("");
    return `<qone-web-access-memory>${hosts}</qone-web-access-memory>`;
  }
}
