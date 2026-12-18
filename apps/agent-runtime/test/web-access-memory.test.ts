import { describe, expect, test } from "bun:test";
import { WebAccessMemory } from "../src/web-access-memory";

function store() {
  const values = new Map<string, unknown>();
  return {
    values,
    get: <T>(key: string) => values.get(key) as T | undefined,
    set: (key: string, value: unknown) => values.set(key, value),
  };
}

describe("WebAccessMemory", () => {
  test("embedded media observations remain generic runtime metadata", () => {
    const memory = new WebAccessMemory(store());
    const context = memory.context("session-media", "下载视频", [
      { toolName: "qone_douyin_download", args: { url: "https://www.douyin.com/video/123" }, result: { content: [] }, at: 1 },
      { toolName: "qone_browser_open", args: { url: "https://v.douyin.com/share/" }, result: { content: [] }, at: 2 },
    ]);
    expect(context).toContain("qone-web-access-memory");
    expect(context).toContain("Qone embedded media bridge");
    expect(context).not.toContain("qone_douyin_resolve_author");
  });

  test("remembers a failed adapter and a successful browser route per session", () => {
    const memory = new WebAccessMemory(store());
    memory.recordToolResult("session-a", "qone_opencli_run", { site: "nodeseek", args: ["post", "https://www.nodeseek.com/post-1"] }, {
      isError: true, content: [{ type: "text", text: "blocked" }],
    });
    memory.recordToolResult("session-a", "qone_browser_open", { url: "https://www.nodeseek.com/post-1" }, { content: [] });
    memory.recordToolResult("session-a", "qone_browser_extract", {}, { content: [{ type: "text", text: "article" }] });

    const context = memory.context("session-a");
    expect(context).toContain("www.nodeseek.com");
    expect(context).toContain("route=\"OpenCLI adapter\" status=\"failed\"");
    expect(context).toContain("route=\"Qone built-in browser\" status=\"ok\"");
    expect(context).toContain("preferred-route=\"opencli_browser_bridge\"");
  });

  test("does not leak access memory between sessions and survives reload", () => {
    const saved = store();
    const first = new WebAccessMemory(saved);
    first.recordToolResult("session-a", "qone_opencli_run", { site: "example", args: ["get", "https://a.example.com"] }, { isError: true, content: [{ type: "text", text: "timeout" }] });
    expect(first.context("session-b")).toBe("");

    const second = new WebAccessMemory(saved);
    expect(second.context("session-a")).toContain("a.example.com");
    expect(second.context("session-a")).toContain("route=\"OpenCLI adapter\" status=\"failed\" reason=\"timeout\"");
  });

  test("keeps an earlier host route after linked research visits many other hosts", () => {
    const memory = new WebAccessMemory(store());
    memory.recordToolResult("session-a", "qone_opencli_run", { site: "example", args: ["get", "https://a.example.com/post"] }, { isError: true, content: [{ type: "text", text: "blocked" }] });
    memory.recordToolResult("session-a", "qone_browser_open", { url: "https://a.example.com/post" }, { content: [] });
    memory.recordToolResult("session-a", "qone_browser_extract", {}, { content: [{ type: "text", text: "article" }] });
    for (let index = 0; index < 24; index++) {
      memory.recordToolResult("session-a", "qone_opencli_run", { site: "linked", args: ["get", `https://linked-${index}.example.com/page`] }, { content: [{ type: "text", text: "linked page" }] });
    }
    const context = memory.context("session-a");
    expect(context).toContain("a.example.com");
    expect(context).toContain("preferred-route=\"opencli_browser_bridge\"");
  });

  test("puts the current task host first and makes the remembered route mandatory", () => {
    const memory = new WebAccessMemory(store());
    memory.recordToolResult("session-a", "qone_opencli_run", { site: "example", args: ["get", "https://a.example.com/post"] }, { isError: true, content: [{ type: "text", text: "HTTP 403" }] });
    memory.recordToolResult("session-a", "qone_browser_open", { url: "https://a.example.com/post" }, { content: [] });
    memory.recordToolResult("session-a", "qone_browser_extract", {}, { content: [{ type: "text", text: "article" }] });
    memory.recordToolResult("session-a", "qone_opencli_run", { site: "example", args: ["get", "https://b.example.com/post"] }, { isError: true, content: [{ type: "text", text: "blocked" }] });
    const context = memory.context("session-a", "继续读取 https://a.example.com/post 中的信息");
    expect(context.indexOf("a.example.com")).toBeLessThan(context.indexOf("b.example.com"));
    expect(context).toContain("preferred-route=\"opencli_browser_bridge\"");
    expect(context).toContain("route=\"OpenCLI adapter\" status=\"failed\"");
  });

  test("rebuilds routes from persisted tool history when the runtime hook missed a write", () => {
    const memory = new WebAccessMemory(store());
    const context = memory.context("session-a", "继续读取 https://a.example.com/post", [
      {
        toolName: "qone_opencli_run",
        args: { site: "example", args: ["get", "https://a.example.com/post"] },
        result: { isError: true, content: [{ type: "text", text: "timeout" }] },
        at: 1,
      },
      { toolName: "qone_browser_open", args: { url: "https://a.example.com/post" }, result: { content: [] }, at: 2 },
      { toolName: "qone_browser_extract", args: {}, result: { content: [{ type: "text", text: "article" }] }, at: 3 },
    ]);
    expect(context).toContain("a.example.com");
    expect(context).toContain("preferred-route=\"opencli_browser_bridge\"");
    expect(context).toContain("route=\"OpenCLI adapter\" status=\"failed\" reason=\"timeout\"");
  });

  test("records direct web fetch MCP successes so hosts are not biased toward the built-in browser", () => {
    const memory = new WebAccessMemory(store());
    memory.recordToolResult("session-web", "mcp:claude-exa:web_fetch_exa", {
      urls: ["https://docs.zenlayer.com/pricing"],
    }, { content: [{ type: "text", text: "Pricing table" }] });
    const context = memory.context("session-web", "查 https://docs.zenlayer.com/pricing");
    expect(context).toContain("docs.zenlayer.com");
    expect(context).toContain("preferred-route=\"direct_web\"");
    expect(context).toContain("route=\"Direct web fetch\" status=\"ok\"");
  });

  test("supports generic fetch_url/read_url tools and prefers structured error details over body keywords", () => {
    const memory = new WebAccessMemory(store());
    memory.recordToolResult("session-web", "mcp:jina:read_url", {
      url: "https://guide.example.com/cookies",
    }, { isError: true, details: { status: 502 }, content: [{ type: "text", text: "How login cookies work on websites" }] });
    const context = memory.context("session-web", "查 https://guide.example.com/cookies");
    expect(context).toContain("guide.example.com");
    expect(context).toContain('reason="HTTP 502"');
    expect(context).not.toContain('reason="login required"');
  });

  test("distinguishes direct web fetch tools and classifies crawler error tags", () => {
    const memory = new WebAccessMemory(store());
    memory.recordToolResult("session-x", "mcp:claude-exa:web_fetch_exa", {
      urls: ["https://x.com/alice/status/1"],
    }, { isError: true, content: [{ type: "text", text: "Error fetching URL(s): https://x.com/alice/status/1: SOURCE_NOT_AVAILABLE" }] });
    memory.recordToolResult("session-x", "mcp:claude-fc:firecrawl_scrape", {
      url: "https://x.com/alice/status/1",
    }, { content: [{ type: "text", text: "tweet body" }] });
    memory.recordToolResult("session-x", "mcp:claude-exa:web_fetch_exa", {
      urls: ["https://raw.githubusercontent.com/org/repo/v1/file.go"],
    }, { isError: true, content: [{ type: "text", text: "Error fetching URL(s): https://raw.githubusercontent.com/org/repo/v1/file.go: CRAWL_NOT_FOUND" }] });

    const context = memory.context("session-x", "读 https://x.com/alice/status/2");
    expect(context).toContain('name="x.com" preferred-route="direct_web" preferred-tool="firecrawl_scrape"');
    expect(context).toContain('route="Direct web fetch" status="failed" reason="blocked or unavailable" tool="web_fetch_exa"');
    expect(context).toContain('route="Direct web fetch" status="ok" tool="firecrawl_scrape"');
    // 链接不存在多为 URL 猜错，不计入域名路由记忆。
    expect(context).not.toContain("raw.githubusercontent.com");
    expect(context).not.toContain('reason="not found"');
  });

  test("recalls cross-session host routes only when the current task names that host", () => {
    const saved = store();
    const memory = new WebAccessMemory(saved);
    memory.recordToolResult("session-1", "mcp:claude-exa:web_fetch_exa", {
      urls: ["https://x.com/alice/status/1"],
    }, { isError: true, content: [{ type: "text", text: "Error fetching URL(s): https://x.com/alice/status/1: SOURCE_NOT_AVAILABLE" }] });
    memory.recordToolResult("session-1", "mcp:claude-fc:firecrawl_scrape", {
      url: "https://x.com/alice/status/1",
    }, { content: [{ type: "text", text: "ok" }] });
    memory.recordToolResult("session-1", "mcp:claude-exa:web_fetch_exa", {
      urls: ["https://docs.example.com/guide"],
    }, { content: [{ type: "text", text: "ok" }] });

    // 无关新会话不能泄漏旧会话域名
    expect(memory.context("session-2", "写一个排序函数")).toBe("");
    // 普通始终成功的域名不跨会话重复注入
    expect(memory.context("session-2", "看 https://docs.example.com/api")).toBe("");
    // 当前任务提到已知受阻域名时，精确召回跨会话工具级经验
    const recalled = memory.context("session-2", "读 https://x.com/bob/status/99");
    expect(recalled).toContain('name="x.com" preferred-route="direct_web" preferred-tool="firecrawl_scrape"');
    expect(recalled).toContain('tool="web_fetch_exa"');
    expect(recalled).toContain('tool="firecrawl_scrape"');
  });

  test("seeds cross-session memory once from historical observations", () => {
    const saved = store();
    const memory = new WebAccessMemory(saved);
    expect(memory.hasGlobalMemory()).toBe(false);
    memory.seedGlobal([
      {
        toolName: "mcp:claude-exa:web_fetch_exa",
        args: { urls: ["https://www.reddit.com/r/test/comments/1/a/"] },
        result: { isError: true, content: [{ type: "text", text: "SOURCE_NOT_AVAILABLE" }] },
        at: 10,
      },
      {
        toolName: "qone_browser_open",
        args: { url: "https://www.reddit.com/r/test/comments/1/a/" },
        result: { content: [] },
        at: 20,
      },
    ]);
    expect(memory.hasGlobalMemory()).toBe(true);
    const context = memory.context("fresh-session", "查看 https://www.reddit.com/r/test/comments/2/b/");
    expect(context).toContain('name="www.reddit.com" preferred-route="opencli_browser_bridge"');
    expect(context).toContain('reason="blocked or unavailable" tool="web_fetch_exa"');
  });

  test("marks partial-failure URLs inside a batch fetch as failed and demotes a newly failing preferred tool", () => {
    const memory = new WebAccessMemory(store());
    memory.recordToolResult("session-batch", "mcp:claude-fc:firecrawl_scrape", {
      url: "https://x.com/alice/status/1",
    }, { content: [{ type: "text", text: "tweet body" }] });
    memory.recordToolResult("session-batch", "mcp:claude-exa:web_fetch_exa", {
      urls: ["https://x.com/alice/status/1", "https://help.openai.com/"],
    }, {
      isError: false,
      content: [{
        type: "text",
        text: "# OpenAI Help\nURL: https://help.openai.com/\n\nBody\n\nError fetching https://x.com/alice/status/1: SOURCE_NOT_AVAILABLE",
      }],
    });

    const xContext = memory.context("session-batch", "读 https://x.com/alice/status/2");
    expect(xContext).toContain('name="x.com" preferred-route="direct_web" preferred-tool="firecrawl_scrape"');
    expect(xContext).toContain('route="Direct web fetch" status="failed" reason="blocked or unavailable" tool="web_fetch_exa"');
    expect(xContext).not.toContain('status="ok" tool="web_fetch_exa"');
    // 同批次中成功的域名仍然记录为 ok
    const helpContext = memory.context("session-batch", "看 https://help.openai.com/docs");
    expect(helpContext).toContain('name="help.openai.com" preferred-route="direct_web" preferred-tool="web_fetch_exa"');

    // 当原本的 preferred-tool 后来失败时，不再推荐该失效工具
    memory.recordToolResult("session-batch", "mcp:claude-fc:firecrawl_scrape", {
      url: "https://x.com/alice/status/3",
    }, { isError: true, content: [{ type: "text", text: "currently not supported" }] });
    const demoted = memory.context("session-batch", "读 https://x.com/alice/status/4");
    expect(demoted).not.toContain('preferred-tool="firecrawl_scrape"');
  });
});
