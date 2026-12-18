import { describe, expect, test } from "bun:test";
import { McpAccountLoginRequiredError, McpManager, resolveMcpEnvironment, resolveStdioLaunch, safeToolName } from "@qone/mcp";
import { mcpCredentialKeys } from "@qone/protocol";
import { ConfigFile, McpServerRepo } from "@qone/database";
import { resolveMcpStdioLaunch } from "../../../packages/mcp/src/stdio-launch";
import { HostedMcpOAuth } from "../../../packages/mcp/src/hosted-oauth";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";

describe("MCP OAuth", () => {
  test("resolves stored API key references only after a credential is restored", () => {
    const env = { FIRECRAWL_API_KEY: "$mcp.env:mcp-firecrawl/FIRECRAWL_API_KEY", MODE: "stdio" };
    expect(() => resolveMcpEnvironment(env, () => undefined)).toThrow("MCP API key is unavailable");
    expect(resolveMcpEnvironment(env, (key) => key === "mcp.env:mcp-firecrawl/FIRECRAWL_API_KEY" ? "fc-test" : undefined))
      .toEqual({ FIRECRAWL_API_KEY: "fc-test", MODE: "stdio" });
  });
  test("launches Windows npx through Node without a command shell", () => {
    const directory = mkdtempSync(path.join(tmpdir(), "qone-mcp-npx-"));
    try {
      const cli = path.join(directory, "node_modules", "npm", "bin", "npx-cli.js");
      mkdirSync(path.dirname(cli), { recursive: true });
      writeFileSync(path.join(directory, "npx.cmd"), "");
      writeFileSync(cli, "");
      expect(() => resolveStdioLaunch("npx", ["-y", "firecrawl-mcp"], "win32", directory))
        .toThrow("MCP_NPX_UNAVAILABLE");
      const node = path.join(directory, "node.exe");
      writeFileSync(node, "");
      expect(resolveStdioLaunch("npx", ["-y", "firecrawl-mcp"], "win32", directory))
        .toEqual({ command: node, args: [cli, "-y", "firecrawl-mcp"] });
      expect(resolveStdioLaunch("npx", ["-y", "firecrawl-mcp"], "linux", directory))
        .toEqual({ command: "npx", args: ["-y", "firecrawl-mcp"] });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  test.skipIf(process.platform !== "win32")("starts an npx package bin with Node instead of keeping npx resident", async () => {
    const directory = mkdtempSync(path.join(tmpdir(), "qone-mcp-direct-"));
    const savedPath = process.env.Path;
    try {
      const root = path.join(directory, "_npx", "abc");
      const binDirectory = path.join(root, "node_modules", ".bin");
      const packageDirectory = path.join(root, "node_modules", "@scope", "fake-mcp");
      mkdirSync(binDirectory, { recursive: true });
      mkdirSync(packageDirectory, { recursive: true });
      writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { "@scope/fake-mcp": "^1.0.0" } }));
      writeFileSync(path.join(packageDirectory, "package.json"), JSON.stringify({ bin: { "fake-mcp": "dist/cli.js", other: "x.js" } }));
      const cli = path.join(directory, "node_modules", "npm", "bin", "npx-cli.js");
      mkdirSync(path.dirname(cli), { recursive: true });
      writeFileSync(path.join(directory, "npx.cmd"), "");
      mkdirSync(path.join(packageDirectory, "dist"));
      writeFileSync(path.join(packageDirectory, "dist", "cli.js"), "");
      writeFileSync(cli, `process.stdout.write(${JSON.stringify([binDirectory, path.join(directory, "node_modules", ".bin")].join(";"))});`);
      process.env.Path = `${directory};${savedPath}`;
      const signal = new AbortController().signal;
      const launch = await resolveMcpStdioLaunch("npx", ["-y", "@scope/fake-mcp@latest", "--port", "1"], { cwd: directory, signal });
      expect(launch.args).toEqual([path.join(packageDirectory, "dist", "cli.js"), "--port", "1"]);
      expect(path.basename(launch.command).toLowerCase()).toBe("node.exe");
      // Unrecognised npx flags keep the plain npx launch.
      expect((await resolveMcpStdioLaunch("npx", ["--registry=x", "pkg"], { cwd: directory, signal })).args).toEqual([cli, "--registry=x", "pkg"]);
    } finally {
      process.env.Path = savedPath;
      rmSync(directory, { recursive: true, force: true });
    }
  });
  test("restores hosted client and token separately without persisting them in config", () => {
    const persisted: string[] = [];
    const provider = new HostedMcpOAuth("https://mcp.example.test/mcp", (kind) => { persisted.push(kind); }, () => {});
    provider.restore("client", JSON.stringify({ client_id: "qone-test" }));
    provider.restore("tokens", JSON.stringify({ access_token: "private-test-token", token_type: "Bearer" }));
    expect(provider.clientInformation()?.client_id).toBe("qone-test");
    expect(provider.hasToken()).toBe(true);
    expect(persisted).toEqual([]);
    provider.clear();
    expect(provider.hasToken()).toBe(false);
  });
  test("rejects invalidated credentials and deletes the persisted copy", async () => {
    const invalidated: string[] = [];
    const provider = new HostedMcpOAuth("https://mcp.example.test/mcp", () => {}, () => {}, (kind) => { invalidated.push(kind); });
    provider.restore("client", JSON.stringify({ client_id: "qone-test" }));
    provider.restore("tokens", JSON.stringify({ access_token: "private-test-token", token_type: "Bearer" }));
    await provider.invalidateCredentials("tokens");
    expect(provider.hasToken()).toBe(false);
    expect(provider.clientInformation()?.client_id).toBe("qone-test");
    expect(invalidated).toEqual(["tokens"]);
    await provider.invalidateCredentials("all");
    expect(provider.clientInformation()).toBeUndefined();
    expect(invalidated).toEqual(["tokens", "client", "tokens"]);
    // In-memory-only scopes must not touch the persisted credential.
    invalidated.length = 0;
    await provider.invalidateCredentials("verifier");
    expect(invalidated).toEqual([]);
  });

  test("bounds the OAuth discovery fetch with a deadline", async () => {
    const originalFetch = globalThis.fetch;
    let sawSignal = false;
    let seenInit: RequestInit | undefined;
    globalThis.fetch = (async (_input, init) => {
      seenInit = init;
      sawSignal = init?.signal instanceof AbortSignal;
      return new Response(JSON.stringify({ error: "invalid_client" }), { status: 400 });
    }) as typeof fetch;
    try {
      const provider = new HostedMcpOAuth("https://mcp.example.test/mcp", () => {}, () => {});
      await provider.begin().catch(() => undefined);
      expect(sawSignal).toBe(true);
      // A pre-existing caller signal must win over the deadline.
      expect(seenInit?.signal?.aborted).toBe(false);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("normalizes model-facing tool names and avoids collisions", () => {
    const used = new Set<string>();
    const first = safeToolName("mcp:server:search", used);
    used.add(first);
    const second = safeToolName("mcp_server_search", used);
    expect(first).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(second).toMatch(/^[a-zA-Z0-9_-]+$/);
    expect(second).not.toBe(first);
  });

  test("rejects remote cleartext OAuth endpoints", async () => {
    const manager = new McpManager();
    await expect(manager.beginOAuth({
      id: "demo",
      name: "Demo",
      url: "https://mcp.example.test/mcp",
      oauth: {
        authorizationUrl: "http://auth.example.test/authorize",
        tokenUrl: "https://auth.example.test/token",
        clientId: "qone-agent",
      },
    })).rejects.toThrow("HTTPS");
  });

  test("creates a PKCE authorization request without exposing a token", async () => {
    const manager = new McpManager();
    // A free loopback port keeps the test independent of a running Qone instance.
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
    const port = (probe.address() as AddressInfo).port;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const result = await manager.beginOAuth({
      id: "demo",
      name: "Demo",
      url: "https://mcp.example.test/mcp",
      oauth: {
        authorizationUrl: "https://auth.example.test/authorize",
        tokenUrl: "https://auth.example.test/token",
        clientId: "qone-agent",
        scopes: ["mcp:tools"],
        redirectUri: `http://127.0.0.1:${port}/mcp/oauth/callback`,
      },
    });
    const url = new URL(result!.url);
    expect(url.searchParams.get("response_type")).toBe("code");
    expect(url.searchParams.get("client_id")).toBe("qone-agent");
    expect(url.searchParams.get("state")).toBe(result!.state);
    expect(url.searchParams.get("code_challenge_method")).toBe("S256");
    expect(url.searchParams.get("code_challenge")).toBeString();
    // The loopback callback server is live and rejects unknown state.
    expect((await fetch(`http://127.0.0.1:${port}/mcp/oauth/callback?state=unknown&code=x`)).status).toBe(400);
    await manager.disconnectAll();
  });

  test("starts GitHub re-login before probing the MCP endpoint", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input) => {
      urls.push(String(input));
      return new Response(JSON.stringify({
        device_code: "device-code",
        user_code: "ABCD-EFGH",
        verification_uri: "https://github.com/login/device",
        expires_in: 0,
      }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      const manager = new McpManager();
      const config = {
        id: "mcp-github",
        name: "GitHub",
        url: "https://api.githubcopilot.com/mcp/",
        authMode: "github-device" as const,
        oauthClientId: "github-client",
      };
      manager.setAccessToken(config.id, "expired-token");
      const result = await manager.connectGitHub(config);
      expect(result.device?.verificationUri).toBe("https://github.com/login/device");
      expect(urls).toEqual(["https://github.com/login/device/code"]);
      await expect(result.device!.completion).rejects.toThrow("GitHub login timed out");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("rotates an expiring GitHub token once and persists the new pair", async () => {
    const originalFetch = globalThis.fetch;
    const bodies: string[] = [];
    globalThis.fetch = (async (_input, init) => {
      bodies.push(String(init?.body));
      const spent = bodies.length > 1;
      return new Response(JSON.stringify(spent ? { error: "bad_refresh_token" } : { access_token: "gho_new", refresh_token: "ghr_new" }), { status: 200 });
    }) as typeof fetch;
    try {
      const saved: string[] = [];
      const manager = new McpManager(undefined, undefined, undefined, undefined, undefined, undefined, (_config, credential) => { saved.push(credential); });
      const config = { id: "mcp-github", name: "GitHub", url: "https://api.githubcopilot.com/mcp/", authMode: "github-device" as const, oauthClientId: "github-client" };
      manager.setAccessToken(config.id, JSON.stringify({ accessToken: "gho_old", refreshToken: "ghr_old" }));
      const refresh = () => (manager as unknown as { refreshGitHubToken(value: typeof config): Promise<void> }).refreshGitHubToken(config);
      await Promise.all([refresh(), refresh()]);
      expect(bodies).toHaveLength(1);
      expect(new URLSearchParams(bodies[0]).get("refresh_token")).toBe("ghr_old");
      expect(saved).toEqual([JSON.stringify({ accessToken: "gho_new", refreshToken: "ghr_new" })]);
      await expect(refresh()).rejects.toThrow("bad_refresh_token");
      manager.setAccessToken(config.id, "gho_plain");
      bodies.length = 0;
      await expect(refresh()).rejects.toThrow("GitHub access token expired");
      expect(bodies).toHaveLength(0);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("supports Google-style OAuth offline consent, clientSecret exchange, and shared token refresh", async () => {
    const originalFetch = globalThis.fetch;
    const requests: { url: string; body: URLSearchParams }[] = [];
    let refreshMode: "ok" | "500" | "invalid_grant" = "ok";
    globalThis.fetch = (async (input, init) => {
      const body = new URLSearchParams(String(init?.body));
      requests.push({ url: String(input), body });
      if (body.get("grant_type") === "authorization_code") {
        return new Response(JSON.stringify({ access_token: "ya29.initial", refresh_token: "1//refresh-keep" }), { status: 200 });
      }
      if (refreshMode === "500") return new Response("unavailable", { status: 500 });
      if (refreshMode === "invalid_grant") return new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 });
      // Google 刷新响应通常不返回新的 refresh_token，需保留原值。
      return new Response(JSON.stringify({ access_token: "ya29.refreshed" }), { status: 200 });
    }) as typeof fetch;
    const secrets = new Map<string, string>([["mcp.env:mcp-google-workspace/oauth-client-secret", "GOCSPX-secret"]]);
    const saved: string[] = [];
    try {
      const manager = new McpManager(
        (_id, token) => { if (token) saved.push(token); },
        undefined,
        undefined,
        undefined,
        (key) => secrets.get(key),
        undefined,
        (_cfg, cred) => { saved.push(cred); },
      );
      const oauth = {
        authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
        tokenUrl: "https://oauth2.googleapis.com/token",
        clientId: "cid.apps.googleusercontent.com",
        clientSecret: "$mcp.env:mcp-google-workspace/oauth-client-secret",
        offline: true,
        scopes: ["https://www.googleapis.com/auth/gmail.readonly"],
        tokenSecretKey: "mcp.oauth:mcp-google-workspace",
        redirectUri: "http://127.0.0.1:0/mcp/oauth/callback",
      };
      const gmail = { id: "mcp-google-gmail", name: "Google Gmail", url: "https://gmailmcp.googleapis.com/mcp/v1", oauth };
      const drive = { id: "mcp-google-drive", name: "Google Drive", url: "https://drivemcp.googleapis.com/mcp/v1", oauth };
      expect(mcpCredentialKeys(gmail)).toEqual(["mcp.oauth:mcp-google-workspace", "mcp.env:mcp-google-workspace/oauth-client-secret"]);

      const auth = await manager.beginOAuth(gmail);
      const authUrl = new URL(auth!.url);
      expect(authUrl.searchParams.get("access_type")).toBe("offline");
      expect(authUrl.searchParams.get("prompt")).toBe("consent");

      await manager.completeOAuth(gmail, "code-123", auth!.state);
      expect(requests[0]!.body.get("client_secret")).toBe("GOCSPX-secret");
      const pair = JSON.stringify({ accessToken: "ya29.initial", refreshToken: "1//refresh-keep" });
      expect(saved).toEqual([pair]);

      manager.setAccessToken(drive.id, pair);
      requests.length = 0;
      const refresh = (cfg: typeof gmail) => (manager as unknown as { refreshOAuthToken(value: typeof gmail): Promise<void> }).refreshOAuthToken(cfg);
      await Promise.all([refresh(gmail), refresh(drive)]);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.body.get("client_secret")).toBe("GOCSPX-secret");
      expect(saved.at(-1)).toBe(JSON.stringify({ accessToken: "ya29.refreshed", refreshToken: "1//refresh-keep" }));

      refreshMode = "500";
      await expect(refresh(gmail)).rejects.toThrow("HTTP 500");
      refreshMode = "invalid_grant";
      await expect(refresh(gmail)).rejects.toThrow("invalid_grant");
      await manager.disconnectAll();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  test("negotiates 2026-07-28 input_required form elicitation and handles HTTP 401 as login required", async () => {
    let stage = 0;
    const seenHeaders: Record<string, string | null>[] = [];
    const server = createServer(async (req, res) => {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
        id: number;
        method: string;
        params?: { name?: string; arguments?: Record<string, unknown>; requestState?: string; inputResponses?: Record<string, unknown>; _meta?: Record<string, unknown> };
      };
      seenHeaders.push({
        version: req.headers["mcp-protocol-version"] as string | null,
        method: req.headers["mcp-method"] as string | null,
        name: req.headers["mcp-name"] as string | null,
        auth: req.headers["authorization"] as string | null,
      });
      if (body.method === "server/discover") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "public",
            supportedVersions: ["2025-11-25", "2026-07-28"],
            capabilities: { tools: { listChanged: false } },
            instructions: "Mock Workspace MCP",
            _meta: { "io.modelcontextprotocol/serverInfo": { name: "mock-workspace", version: "1.0.0" } },
          },
        }));
        return;
      }
      if (body.method === "tools/list") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            resultType: "complete",
            ttlMs: 0,
            cacheScope: "public",
            tools: [{ name: "create_event", inputSchema: { type: "object", properties: { summary: { type: "string" } } } }],
          },
        }));
        return;
      }
      if (body.method === "tools/call") {
        if (stage === 0) {
          stage = 1;
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: {
              resultType: "input_required",
              requestState: "opaque-state-1",
              inputRequests: {
                approval_choice: {
                  method: "elicitation/create",
                  params: {
                    mode: "form",
                    message: "Create calendar event?",
                    requestedSchema: {
                      type: "object",
                      required: ["approval_choice"],
                      properties: {
                        approval_choice: {
                          type: "string",
                          title: "Allow create_event?",
                          enum: ["ALLOW_ONCE", "DENY_ONCE"],
                          enumNames: ["Allow once", "Don't allow"],
                        },
                      },
                    },
                  },
                },
              },
            },
          }));
          return;
        }
        if (stage === 1) {
          stage = 2;
          expect(body.params?.requestState).toBe("opaque-state-1");
          expect(body.params?.inputResponses).toEqual({ approval_choice: { action: "accept", content: { approval_choice: "ALLOW_ONCE" } } });
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({
            jsonrpc: "2.0",
            id: body.id,
            result: { resultType: "complete", content: [{ type: "text", text: "created" }] },
          }));
          return;
        }
        res.writeHead(401, { "content-type": "application/json" });
        res.end(JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: { content: [{ type: "text", text: "missing token" }], isError: true },
        }));
      }
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    const elicited: { enumNames?: string[] }[] = [];
    const invalidated: string[] = [];
    const manager = new McpManager(
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      (cfg) => { invalidated.push(cfg.id); },
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      {
        onElicitation: async (_cfg, params) => {
          const schema = (params as { requestedSchema?: { properties?: { approval_choice?: { enumNames?: string[] } } } }).requestedSchema;
          elicited.push({ enumNames: schema?.properties?.approval_choice?.enumNames });
          return { action: "accept", content: { approval_choice: "ALLOW_ONCE" } };
        },
      },
    );
    const config = {
      id: "mock-gw",
      name: "Mock Workspace",
      url: `http://127.0.0.1:${port}/mcp/v1`,
      protocolVersion: "2026-07-28" as const,
      oauth: { authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth", tokenUrl: "https://oauth2.googleapis.com/token", clientId: "cid" },
    };
    manager.setAccessToken(config.id, "tok-1");
    try {
      const tools = await manager.connect(config);
      const out = await tools[0]!.execute("call-1", { summary: "Sync" }, undefined, undefined, {} as never) as { content: { text?: string }[] };
      expect(out.content[0]!.text).toBe("created");
      expect(elicited).toEqual([{ enumNames: ["Allow once", "Don't allow"] }]);
      expect(seenHeaders.some((h) => h.version === "2026-07-28" && h.method === "tools/call" && h.name === "create_event" && h.auth === "Bearer tok-1")).toBe(true);
      await expect(tools[0]!.execute("call-2", { summary: "Sync" }, undefined, undefined, {} as never)).rejects.toBeInstanceOf(McpAccountLoginRequiredError);
      expect(invalidated).toEqual(["mock-gw"]);
    } finally {
      await manager.disconnectAll();
      server.close();
    }
  });

  test("strips plaintext oauth.clientSecret from settings.json while keeping secret references", () => {
    const dir = mkdtempSync(path.join(tmpdir(), "qone-mcp-secret-"));
    try {
      const file = new ConfigFile(path.join(dir, "settings.json"));
      const repo = new McpServerRepo(file);
      repo.upsert({
        id: "gw",
        name: "Google Gmail",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        oauth: {
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenUrl: "https://oauth2.googleapis.com/token",
          clientId: "cid",
          clientSecret: "GOCSPX-plaintext",
        },
      });
      expect(repo.list()[0]?.oauth?.clientSecret).toBeUndefined();
      repo.upsert({
        id: "gw",
        name: "Google Gmail",
        url: "https://gmailmcp.googleapis.com/mcp/v1",
        oauth: {
          authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
          tokenUrl: "https://oauth2.googleapis.com/token",
          clientId: "cid",
          clientSecret: "$mcp.env:mcp-google-workspace/oauth-client-secret",
        },
      });
      expect(repo.list()[0]?.oauth?.clientSecret).toBe("$mcp.env:mcp-google-workspace/oauth-client-secret");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
