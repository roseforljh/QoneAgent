import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { ACTIVITY_TITLE_TOOL, decodeCommand } from "@qone/protocol";
import {
  AntigravityAcpClient,
  isAcpAuthRequiredError,
  normalizeAcpThinkingValue,
  parseAcpConfigOptions,
} from "../src/antigravity/acp-client.js";
import { AntigravityAcpRuntime, buildAntigravityHistoryContext } from "../src/antigravity/acp-runtime.js";
import { cleanAcpCommandOutput, cleanAcpPath, extractAcpFileChanges, normalizeAcpToolArgs, normalizeAcpToolName } from "../src/antigravity/acp-tool-normalizer.js";
import {
  compareSemver,
  installLatestAntigravity,
  parseAntigravityVersion,
} from "../src/antigravity/installer.js";
import {
  parseAntigravityCreditsOutput,
  parseAntigravityUsageOutput,
} from "../src/antigravity/quota.js";
import { parseEmailFromAcpLog } from "../src/antigravity/service.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qone-agy-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

/** 生成一个可执行的跨平台模拟 agy ACP 进程脚本（用于端到端 JSON-RPC 测试）。 */
async function createMockAcpLauncher(dir: string): Promise<string> {
  const scriptPath = path.join(dir, "mock-acp.mjs");
  const script = `
import readline from "node:readline";

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let pendingPermission = null;
let currentModel = "gemini-3-pro";
let currentThought = "high";

rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);

  if (msg.id && !msg.method && pendingPermission && msg.id === pendingPermission.id) {
    const { resolve } = pendingPermission;
    pendingPermission = null;
    resolve(msg.result);
    return;
  }

  if (msg.method === "initialize") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentCapabilities: { loadSession: true, promptCapabilities: { image: true } },
        agentInfo: { name: "Antigravity ACP Server", version: "1.5.2" },
        authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
      },
    });
    return;
  }

  if (msg.method === "session/new") {
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        sessionId: "sess_mock_1",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: currentModel,
            options: [
              { value: "gemini-3-pro", name: "Gemini 3 Pro" },
              { value: "gemini-3-flash", name: "Gemini 3 Flash" },
            ],
          },
          {
            id: "thought_level",
            name: "Thinking level",
            category: "thought_level",
            type: "select",
            currentValue: currentThought,
            options: [
              { value: "low", name: "Low" },
              { value: "medium", name: "Medium" },
              { value: "high", name: "High" },
              { value: "extra", name: "Extra" },
              { value: "max", name: "Max" },
            ],
          },
        ],
      },
    });
    return;
  }

  if (msg.method === "session/set_config_option") {
    if (msg.params.configId === "model") currentModel = msg.params.value;
    if (msg.params.configId === "thought_level") currentThought = msg.params.value;
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
    return;
  }

  if (msg.method === "session/prompt") {
    const text = msg.params.prompt.map((b) => b.text || "").join("");
    const sessionId = msg.params.sessionId;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_thought_chunk", content: { type: "text", text: "thinking..." } } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "tool_call", toolCallId: "call_1", name: "run_command", kind: "execute", title: "Run echo", rawInput: { cmd: "echo ok" }, status: "pending" } },
    });

    const permId = 9001;
    pendingPermission = {
      id: permId,
      resolve: (res) => {
        const approved = res?.outcome?.outcome === "selected" && res.outcome.optionId === "allow-once";
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call_1",
              status: approved ? "completed" : "failed",
              rawOutput: approved ? { stdout: "ok" } : { error: "rejected" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: approved ? \`Model=\${currentModel} Thought=\${currentThought} Echo=\${text}\` : "Denied" },
            },
          },
        });
        send({
          jsonrpc: "2.0",
          id: msg.id,
          result: { stopReason: "end_turn", usage: { inputTokens: 120, outputTokens: 30, totalTokens: 150 } },
        });
      },
    };

    send({
      jsonrpc: "2.0",
      id: permId,
      method: "session/request_permission",
      params: {
        sessionId,
        toolCall: { toolCallId: "call_1", name: "run_command", kind: "execute", rawInput: { cmd: "echo ok" } },
        options: [
          { optionId: "allow-once", name: "Allow once", kind: "allow_once" },
          { optionId: "reject-once", name: "Reject", kind: "reject_once" },
        ],
      },
    });
    return;
  }
});
`;
  await writeFile(scriptPath, script, "utf8");

  if (process.platform === "win32") {
    const cmdPath = path.join(dir, "mock-agy.cmd");
    await writeFile(cmdPath, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    return cmdPath;
  }
  const shPath = path.join(dir, "mock-agy.sh");
  await writeFile(shPath, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return shPath;
}

describe("Antigravity protocol & installer", () => {
  test("protocol decodes antigravity commands and low thinking level", () => {
    expect(decodeCommand(JSON.stringify({ type: "antigravity.status", requestId: "r1", checkUpdate: true }))).toMatchObject({
      type: "antigravity.status",
      requestId: "r1",
      checkUpdate: true,
    });
    expect(decodeCommand(JSON.stringify({ type: "antigravity.install", requestId: "r2" }))).toMatchObject({
      type: "antigravity.install",
      requestId: "r2",
    });
    expect(decodeCommand(JSON.stringify({ type: "antigravity.configure", requestId: "r3", enabled: true, sandbox: true }))).toMatchObject({
      type: "antigravity.configure",
      enabled: true,
      sandbox: true,
    });
    expect(decodeCommand(JSON.stringify({ type: "antigravity.quota", requestId: "r5", force: true }))).toMatchObject({
      type: "antigravity.quota",
      requestId: "r5",
      force: true,
    });
    expect(decodeCommand(JSON.stringify({ type: "antigravity.logout", requestId: "r6" }))).toMatchObject({
      type: "antigravity.logout",
      requestId: "r6",
    });
    expect(decodeCommand(JSON.stringify({ type: "agent.run", requestId: "r4", sessionId: "s1", message: "hi", thinking: "low" }))).toMatchObject({
      type: "agent.run",
      thinking: "low",
    });
  });

  test("parses and compares semantic versions accurately", () => {
    expect(parseAntigravityVersion("agy version 1.5.12 (abc123)")).toBe("1.5.12");
    expect(compareSemver("1.6.0", "1.5.12")).toBe(1);
    expect(compareSemver("1.5.12", "1.5.12")).toBe(0);
    expect(compareSemver("1.5.2", "1.5.12")).toBe(-1);
    expect(compareSemver("1.5.0", "1.5.0-beta.1")).toBe(1);
  });

  test("parses ACP configOptions including grouped options and thinking levels", () => {
    const parsed = parseAcpConfigOptions([
      {
        id: "model",
        name: "Model",
        category: "model",
        type: "select",
        currentValue: "gemini-3-flash",
        options: [
          {
            group: "google",
            name: "Google",
            options: [
              { value: "gemini-3-flash", name: "Gemini 3 Flash" },
              { value: "gemini-3-pro", name: "Gemini 3 Pro" },
            ],
          },
        ],
      },
      {
        id: "thinking",
        name: "Thinking level",
        category: "thought_level",
        type: "select",
        currentValue: "extra",
        options: [
          { value: "low", name: "Low" },
          { value: "extra", name: "Extra" },
          { value: "max", name: "Max" },
        ],
      },
    ]);
    expect(parsed.currentModelId).toBe("gemini-3-flash");
    expect(parsed.models.map((m) => m.id)).toEqual(["gemini-3-flash", "gemini-3-pro"]);
    expect(parsed.supportedThinkingLevels).toEqual(["low", "xhigh", "max"]);
    expect(parsed.thoughtValues.get("xhigh")).toBe("extra");
    expect(normalizeAcpThinkingValue("Extra")).toBe("xhigh");
    expect(isAcpAuthRequiredError(new Error("Authentication required"))).toBe(true);
  });

  test("installLatestAntigravity verifies SHA-512 and installs binary, rejecting corrupted payload", async () => {
    const dir = await makeTempDir();
    const targetPath = path.join(dir, "bin", "agy.exe");
    const payload = Buffer.from("official-agy-binary-content");
    const sha512 = createHash("sha512").update(payload).digest("hex");

    const mockFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith(".json")) {
        return new Response(JSON.stringify({ version: "1.9.0", url: "https://example.test/agy.exe", sha512 }), { status: 200 });
      }
      return new Response(payload, { status: 200, headers: { "content-length": String(payload.byteLength) } });
    }) as typeof fetch;

    const stages: string[] = [];
    const result = await installLatestAntigravity({
      requestId: "req-install",
      targetPath,
      fetchImpl: mockFetch,
      onProgress: (p) => stages.push(p.stage),
    });
    expect(result.binaryPath).toBe(targetPath);
    expect(result.version).toBe("1.9.0");
    expect(await readFile(targetPath)).toEqual(payload);
    expect(stages).toContain("verifying");
    expect(stages).toContain("done");

    const badFetch: typeof fetch = (async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith(".json")) {
        return new Response(JSON.stringify({ version: "1.9.0", url: "https://example.test/agy.exe", sha512: "0".repeat(128) }), { status: 200 });
      }
      return new Response(payload, { status: 200 });
    }) as typeof fetch;

    await expect(installLatestAntigravity({
      requestId: "req-bad",
      targetPath: path.join(dir, "bin", "agy-bad.exe"),
      fetchImpl: badFetch,
    })).rejects.toThrow("SHA-512 checksum mismatch");
  });

  test("parses official agy /usage and /credits JSON, array, and TSV outputs", () => {
    const mapUsage = parseAntigravityUsageOutput(JSON.stringify({
      status: "SUCCESS",
      structured_output: {
        plan_tier: "Pro",
        email: "dev@example.com",
        quota: {
          "gemini-weekly": {
            remaining_fraction: 0.9378,
            reset_time: "2026-07-06T07:50:32Z",
            reset_in_seconds: 560580,
          },
          "gemini-flash": {
            remaining_fraction: 0.15,
            reset_in_seconds: 7200,
          },
        },
      },
    }), 1000);
    expect(mapUsage.available).toBe(true);
    expect(mapUsage.planTier).toBe("Pro");
    expect(mapUsage.email).toBe("dev@example.com");
    expect(mapUsage.buckets).toHaveLength(2);
    expect(mapUsage.buckets[0]).toMatchObject({ id: "gemini-weekly", remainingFraction: 0.9378, resetInSeconds: 560580 });
    expect(mapUsage.buckets[1]).toMatchObject({ id: "gemini-flash", remainingFraction: 0.15 });

    const tsvUsage = parseAntigravityUsageOutput(JSON.stringify({
      status: "SUCCESS",
      response: "Gemini Pro\t82.5%\t2026-12-02T00:00:00Z\nGemini Flash\t40%\t2026-12-01T18:00:00Z",
    }), 2000);
    expect(tsvUsage.available).toBe(true);
    expect(tsvUsage.buckets).toMatchObject([
      { label: "Gemini Pro", remainingFraction: 0.825, resetTime: "2026-12-02T00:00:00Z" },
      { label: "Gemini Flash", remainingFraction: 0.4, resetTime: "2026-12-01T18:00:00Z" },
    ]);

    const errorUsage = parseAntigravityUsageOutput(JSON.stringify({ status: "ERROR", error: "Authentication required" }), 3000);
    expect(errorUsage.available).toBe(false);
    expect(errorUsage.error).toBe("Authentication required");

    const credits = parseAntigravityCreditsOutput(JSON.stringify({
      status: "SUCCESS",
      structured_output: { available_credits: 42, used_credits: 8, useG1Credits: true },
    }));
    expect(credits).toEqual({ available: 42, used: 8, enabled: true });

    // 官方 agy v1.5.21 真实 command.data.groups 结构与 1970 占位时间过滤。
    const realUsage = parseAntigravityUsageOutput(JSON.stringify({
      status: "SUCCESS",
      command: {
        name: "usage",
        data: {
          groups: [
            {
              name: "Gemini Models",
              buckets: [
                { id: "gemini-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 0.92, reset_time: "2026-12-08T15:10:11Z" },
                { id: "gemini-5h", name: "Five Hour Limit Remaining", window: "5h", remaining_fraction: 0.69, reset_time: "2026-12-01T20:10:11Z" },
              ],
            },
            {
              name: "Claude and GPT models",
              buckets: [
                { id: "3p-weekly", name: "Weekly Limit Remaining", window: "weekly", remaining_fraction: 1, reset_time: "1970-01-01T00:00:00Z" },
              ],
            },
          ],
        },
      },
    }), 4000);
    expect(realUsage.buckets).toEqual([
      { id: "gemini-weekly", label: "Gemini Models", windowLabel: "weekly", remainingFraction: 0.92, resetTime: "2026-12-08T15:10:11Z" },
      { id: "gemini-5h", label: "Gemini Models", windowLabel: "5h", remainingFraction: 0.69, resetTime: "2026-12-01T20:10:11Z" },
      { id: "3p-weekly", label: "Claude and GPT models", windowLabel: "weekly", remainingFraction: 1 },
    ]);

    const realCredits = parseAntigravityCreditsOutput(JSON.stringify({
      status: "SUCCESS",
      command: { name: "credits", data: { remaining_credits: 0 } },
    }));
    expect(realCredits).toEqual({ available: 0 });

    const email = parseEmailFromAcpLog([
      "I1201 08:35:00 server_oauth.go:221] applyAuthResult: email=first@gmail.com, authMethod=consumer",
      "I1201 08:35:01 server_oauth.go:226] OAuth: authenticated successfully as second@gmail.com",
    ].join("\n"));
    expect(email).toBe("second@gmail.com");
  });
});

describe("Antigravity ACP runtime end-to-end", () => {
  test("streams thinking, tool calls, permission approval, model/thinking selection, and final answer", async () => {
    const dir = await makeTempDir();
    const launcher = await createMockAcpLauncher(dir);
    const events: Array<{ type: string; payload: unknown }> = [];
    const observedUsage: unknown[] = [];

    const runtime = new AntigravityAcpRuntime({
      resolveBinary: async () => launcher,
      getSandbox: () => false,
      hooks: {
        push: (type, payload) => {
          events.push({ type, payload });
          if (type === "approval.requested") {
            const approvalId = (payload as { approvalId: string }).approvalId;
            setTimeout(() => runtime.approve(approvalId), 10);
          }
        },
        usageObserved: (_sessionId, usage) => observedUsage.push(usage),
      },
    });

    try {
      await runtime.run("session-1", "hello world", {
        model: "antigravity/gemini-3-flash",
        cwd: dir,
        runId: "run-1",
        eventSessionId: "session-1",
        permissionMode: "ask",
        thinking: "xhigh",
      });

      const types = events.map((e) => e.type);
      expect(types).toContain("turn.started");
      expect(types).toContain("message.reasoning.delta");
      expect(types).toContain("tool.started");
      expect(types).toContain("approval.requested");
      expect(types).toContain("approval.resolved");
      expect(types).toContain("tool.completed");
      expect(types).toContain("message.delta");
      expect(types).toContain("turn.completed");

      const finalText = events
        .filter((e) => e.type === "message.delta")
        .map((e) => (e.payload as { delta: string }).delta)
        .join("");
      expect(finalText).toBe("Model=gemini-3-flash Thought=extra Echo=hello world");
      expect(observedUsage).toHaveLength(1);
    } finally {
      await runtime.disposeAll();
    }
  });

  test("rejects permission request cleanly when user declines", async () => {
    const dir = await makeTempDir();
    const launcher = await createMockAcpLauncher(dir);
    const events: Array<{ type: string; payload: unknown }> = [];

    const runtime = new AntigravityAcpRuntime({
      resolveBinary: async () => launcher,
      getSandbox: () => false,
      hooks: {
        push: (type, payload) => {
          events.push({ type, payload });
          if (type === "approval.requested") {
            const approvalId = (payload as { approvalId: string }).approvalId;
            setTimeout(() => runtime.reject(approvalId), 10);
          }
        },
      },
    });

    try {
      await runtime.run("session-2", "run it", {
        model: "antigravity/gemini-3-pro",
        cwd: dir,
        runId: "run-2",
        eventSessionId: "session-2",
        permissionMode: "ask",
      });
      expect(events.some((e) => e.type === "tool.failed")).toBe(true);
      const finalText = events
        .filter((e) => e.type === "message.delta")
        .map((e) => (e.payload as { delta: string }).delta)
        .join("");
      expect(finalText).toBe("Denied");
    } finally {
      await runtime.disposeAll();
    }
  });

  test("AntigravityAcpClient initializes and exposes auth methods", async () => {
    const dir = await makeTempDir();
    const launcher = await createMockAcpLauncher(dir);
    const client = new AntigravityAcpClient({ binaryPath: launcher, cwd: dir });
    try {
      const init = await client.start();
      expect(init.protocolVersion).toBe(1);
      expect(client.authMethods[0]?.id).toBe("oauth-personal");
    } finally {
      await client.close();
    }
  });

  test("bridges prior thread history on new ACP session and only syncs external updates on subsequent turns", async () => {
    const ownRunIds = new Set<string>();
    const synced = new Set<string>();
    const initialHistory = [
      { role: "user", content: "检查 VK Cloud CDN 状态", createdAt: 100, runId: "old-run-1" },
      { role: "assistant", content: "RU-2 还没跑通，卡在边缘转发。", createdAt: 101, runId: "old-run-1" },
    ];
    const firstBlock = buildAntigravityHistoryContext(initialHistory, ownRunIds, synced, true);
    expect(firstBlock).toContain("<conversation_history>");
    expect(firstBlock).toContain("检查 VK Cloud CDN 状态");
    expect(firstBlock).toContain("RU-2 还没跑通");

    // 本 ACP 自己跑完一轮后，不再重复注入已有历史和自身轮次。
    ownRunIds.add("agy-run-1");
    const afterOwnTurn = [
      ...initialHistory,
      { role: "user", content: "再看看", createdAt: 200, runId: "agy-run-1" },
      { role: "assistant", content: "已复查完成", createdAt: 201, runId: "agy-run-1" },
    ];
    expect(buildAntigravityHistoryContext(afterOwnTurn, ownRunIds, synced, false)).toBe("");

    // 中途切去别的模型聊了一轮后再切回，仅增量同步该外部轮次。
    const afterOtherModel = [
      ...afterOwnTurn,
      { role: "user", content: "帮我查证书", createdAt: 300, runId: "other-run-2" },
      { role: "assistant", content: "证书已签发", createdAt: 301, runId: "other-run-2" },
    ];
    const deltaBlock = buildAntigravityHistoryContext(afterOtherModel, ownRunIds, synced, false);
    expect(deltaBlock).toContain("帮我查证书");
    expect(deltaBlock).toContain("证书已签发");
    expect(deltaBlock).not.toContain("检查 VK Cloud CDN 状态");
  });

  test("normalizes Antigravity ACP tool names, CommandLine, and Windows /C:/ paths for timeline rendering", () => {
    expect(normalizeAcpToolName("read_file", "read")).toBe("read");
    expect(normalizeAcpToolName("write_file", "edit")).toBe("write");
    expect(normalizeAcpToolName("edit_file", "edit")).toBe("edit");
    expect(normalizeAcpToolName("grep_search", "search")).toBe("grep");
    expect(normalizeAcpToolName("run_command", "execute")).toBe("run_command");

    expect(cleanAcpPath("/C:/Users/33039/package.json")).toBe("C:/Users/33039/package.json");
    expect(normalizeAcpToolArgs("run_command", { CommandLine: "git status", Cwd: "/C:/repo" }, "git status")).toMatchObject({
      command: "git status",
      cwd: "C:/repo",
    });
    expect(normalizeAcpToolArgs("read", { Path: "/C:/Users/33039/package.json" }, "File package.json")).toMatchObject({
      path: "C:/Users/33039/package.json",
    });
    expect(normalizeAcpToolArgs("grep", { Query: "VK Cloud", SearchPath: "/C:/repo/src" })).toMatchObject({
      pattern: "VK Cloud",
      path: "C:/repo/src",
    });

    const diffChanges = extractAcpFileChanges(
      "edit",
      "edit",
      { path: "C:/repo/a.ts" },
      [{ type: "diff", path: "/C:/repo/a.ts", oldText: "const a = 1;", newText: "const a = 2;" }],
      undefined,
    );
    expect(diffChanges).toEqual([
      { path: "C:/repo/a.ts", oldContent: "const a = 1;", newContent: "const a = 2;" },
    ]);

    const writeFallback = extractAcpFileChanges(
      "write",
      "edit",
      { path: "/C:/repo/new.ts", Content: "export const x = 1;" },
      undefined,
      undefined,
    );
    expect(writeFallback).toEqual([
      { path: "C:/repo/new.ts", oldContent: null, newContent: "export const x = 1;" },
    ]);

    // 只读工具不发布 fileChanges 变更证据。
    expect(extractAcpFileChanges("read", "read", { path: "C:/repo/a.ts" }, undefined, undefined)).toEqual([]);

    // 阶段标题、文件行号、读写预览参数与命令头清理。
    expect(normalizeAcpToolName("update_focus")).toBe(ACTIVITY_TITLE_TOOL);
    expect(normalizeAcpToolArgs(ACTIVITY_TITLE_TOOL, { focus: "检查构建状态" })).toMatchObject({ title: "检查构建状态" });
    expect(normalizeAcpToolName("read_url_content")).toBe("qone_web_read");
    expect(normalizeAcpToolArgs("qone_web_read", { Url: "https://example.com" })).toMatchObject({ url: "https://example.com" });
    expect(normalizeAcpToolArgs("read", { Path: "/C:/repo/a.ts", StartLine: 10, EndLine: 25 })).toMatchObject({
      path: "C:/repo/a.ts",
      offset: 10,
      limit: 16,
    });
    expect(normalizeAcpToolArgs("write", { Path: "/C:/repo/a.ts", Content: "hello" })).toMatchObject({
      path: "C:/repo/a.ts",
      content: "hello",
    });
    expect(normalizeAcpToolArgs("edit", { Path: "/C:/repo/a.ts", Target: "old", Replacement: "new" })).toMatchObject({
      path: "C:/repo/a.ts",
      oldText: "old",
      newText: "new",
    });
    expect(cleanAcpCommandOutput(
      "Created At: 2026-12-01\nCompleted At: 2026-12-01\nCommand exited with code 0.\n\nCommand output:\nhello world\n",
    )).toBe("hello world\n");
  });

  test("emits context.usage events and exposes getContextUsage for Antigravity ACP sessions", async () => {
    const dir = await makeTempDir();
    const launcher = await createMockAcpLauncher(dir);
    const events: Array<{ type: string; payload: unknown }> = [];
    const runtime = new AntigravityAcpRuntime({
      hooks: {
        push: (type, payload) => events.push({ type, payload }),
      },
      resolveBinary: async () => launcher,
      getSandbox: () => false,
    });

    try {
      expect(runtime.getContextUsage("session-ctx", 1_000_000, [
        { role: "user", content: "12345678", createdAt: 1 },
      ])).toEqual({ tokens: 2, contextWindow: 1_000_000 });

      await runtime.run("session-ctx", "ping", {
        model: "antigravity/gemini-3-pro",
        modelConfigId: "antigravity/gemini-3-pro",
        contextWindow: 1_000_000,
        cwd: dir,
        runId: "run-ctx",
        eventSessionId: "session-ctx",
        permissionMode: "full",
      });

      const ctxEvent = events.find((e) => e.type === "context.usage");
      expect(ctxEvent?.payload).toEqual({
        model: "antigravity/gemini-3-pro",
        tokens: 150,
        contextWindow: 1_000_000,
      });
      expect(runtime.getContextUsage("session-ctx", 1_000_000)).toEqual({
        tokens: 150,
        contextWindow: 1_000_000,
      });
    } finally {
      await runtime.disposeAll();
    }
  });
});
