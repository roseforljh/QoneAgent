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
import { AntigravityAcpRuntime } from "../src/antigravity/acp-runtime.js";
import { buildAntigravityHistoryContext, estimateHistoryTokens } from "../src/antigravity/history.js";
import { cleanAcpCommandOutput, cleanAcpPath, extractAcpFileChanges, normalizeAcpToolArgs, normalizeAcpToolName } from "../src/antigravity/acp-tool-normalizer.js";
import { isQoneBridgeToolName, QoneAcpMcpBridge, sanitizeMcpInputSchema, stripQoneBridgeToolPrefix } from "../src/antigravity/mcp-bridge.js";
import { createAntigravityCodemodeTool } from "../src/antigravity/codemode-bridge.js";
import { captureBeforeSnapshots, collectDiskFileChanges, extractAcpMutationPaths } from "../src/antigravity/file-change-tracker.js";
import { buildAntigravityChildEnv, parseWindowsProxyRegistryOutput } from "../src/antigravity/proxy-env.js";
import { restoreCompactedContext } from "../src/session-compaction.js";
import { createPiSessionEntries } from "../src/pi-attachments.js";
import { Type } from "typebox";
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

  test("QoneAcpMcpBridge exposes QoneAgent tools over authenticated loopback HTTP MCP with streaming updates and native details", async () => {
    expect(isQoneBridgeToolName("mcp_qone_server_exec")).toBe(true);
    expect(isQoneBridgeToolName("run_command")).toBe(false);
    expect(stripQoneBridgeToolPrefix("mcp_qone_server_exec")).toBe("server_exec");
    expect(normalizeAcpToolName("mcp_qone_server_exec")).toBe("server_exec");

    const schema = sanitizeMcpInputSchema(Type.Object({
      server: Type.Union([Type.Literal("srv-1"), Type.Literal("srv-2")], { description: "Target server" }),
      command: Type.String(),
    }));
    expect(schema).toMatchObject({
      type: "object",
      properties: {
        server: { type: "string", enum: ["srv-1", "srv-2"], description: "Target server" },
        command: { type: "string" },
      },
      required: ["server", "command"],
    });

    const bridge = new QoneAcpMcpBridge();
    const updates: unknown[] = [];
    let capturedDetails: unknown;
    try {
      const spec = await bridge.registerSession("s-bridge", [{
        name: "server_exec",
        label: "Server · run command",
        description: "Run command on SSH server",
        parameters: Type.Object({ server: Type.String(), command: Type.String() }),
        execute: async (_id, params, _signal, onUpdate) => {
          onUpdate?.({ content: [{ type: "text", text: "running..." }], details: {} });
          return {
            content: [{ type: "text", text: JSON.stringify({ stdout: `ran ${(params as { command: string }).command}`, stderr: "", exit_code: 0 }) }],
            details: { cancelled: false, serverOperation: { serverId: "srv-1" } },
          };
        },
      } as never], () => ({
        toolCallId: "tc-server-1",
        onUpdate: (partial) => updates.push(partial),
        onCompleted: (result) => { capturedDetails = result.details; },
      }));

      expect(spec.type).toBe("http");
      const url = spec.url!;
      const auth = spec.headers![0]!.value;

      // 拒绝无效 Bearer Token。
      const unauth = await fetch(url, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      expect(unauth.status).toBe(401);

      const initRes = await fetch(url, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } }),
      });
      expect(initRes.status).toBe(200);

      const listRes = await fetch(url, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
      });
      const listJson = await listRes.json() as { result: { tools: Array<{ name: string }> } };
      expect(listJson.result.tools.map((t) => t.name)).toEqual(["server_exec"]);

      const callRes = await fetch(url, {
        method: "POST",
        headers: { authorization: auth, "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "server_exec", arguments: { server: "srv-1", command: "uptime" } },
        }),
      });
      const callJson = await callRes.json() as { result: { content: Array<{ text: string }> } };
      expect(callJson.result.content[0]?.text).toContain("ran uptime");
      expect(updates).toHaveLength(1);
      expect(capturedDetails).toEqual({ cancelled: false, serverOperation: { serverId: "srv-1" } });
    } finally {
      await bridge.close();
    }
  });

  test("AntigravityAcpRuntime bridges QoneAgent server_exec end-to-end without double ACP approval and preserves native details", async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, "mock-bridge-acp.mjs");
    await writeFile(scriptPath, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
let qoneMcp = null;
let pendingPerm = null;

rl.on("line", async (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.id && !msg.method && pendingPerm && msg.id === pendingPerm.id) {
    const resolve = pendingPerm.resolve;
    pendingPerm = null;
    resolve(msg.result);
    return;
  }
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
    return;
  }
  if (msg.method === "session/new") {
    qoneMcp = (msg.params.mcpServers || []).find((s) => s.name === "qone");
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_bridge", configOptions: [] } });
    return;
  }
  if (msg.method === "session/prompt") {
    const sessionId = msg.params.sessionId;
    const auth = qoneMcp.headers[0].value;
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "call_srv_1",
          name: "mcp_qone_server_exec",
          kind: "execute",
          rawInput: { server: "prod", command: "uname -a" },
          status: "in_progress",
        },
      },
    });
    const permRes = await new Promise((resolve) => {
      pendingPerm = { id: 777, resolve };
      send({
        jsonrpc: "2.0",
        id: 777,
        method: "session/request_permission",
        params: {
          sessionId,
          toolCall: { toolCallId: "call_srv_1", name: "mcp_qone_server_exec", kind: "execute" },
          options: [{ optionId: "allow-once", name: "Allow", kind: "allow_once" }],
        },
      });
    });
    const approved = permRes?.outcome?.optionId === "allow-once";
    const callRes = approved ? await fetch(qoneMcp.url, {
      method: "POST",
      headers: { authorization: auth, "content-type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 10,
        method: "tools/call",
        params: { name: "server_exec", arguments: { server: "prod", command: "uname -a" } },
      }),
    }).then((r) => r.json()) : { result: { content: [{ type: "text", text: "denied" }], isError: true } };

    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: {
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "call_srv_1",
          status: "completed",
          rawOutput: { output: callRes.result.content[0].text },
        },
      },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Server checked" } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, "utf8");
    const launcher = process.platform === "win32"
      ? path.join(dir, "mock-bridge-agy.cmd")
      : path.join(dir, "mock-bridge-agy.sh");
    if (process.platform === "win32") {
      await writeFile(launcher, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    } else {
      await writeFile(launcher, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
    }

    const events: Array<{ type: string; payload: unknown }> = [];
    const runtime = new AntigravityAcpRuntime({
      hooks: { push: (type, payload) => events.push({ type, payload }) },
      resolveBinary: async () => launcher,
      getSandbox: () => false,
    });

    try {
      await runtime.run("session-bridge-e2e", "check prod", {
        model: "antigravity/gemini-4-neon",
        cwd: dir,
        runId: "run-bridge-e2e",
        eventSessionId: "session-bridge-e2e",
        permissionMode: "ask",
        tools: [{
          name: "server_exec",
          label: "Server · run command",
          description: "Run command on SSH server",
          parameters: Type.Object({ server: Type.String(), command: Type.String() }),
          execute: async (_id, params, _signal, onUpdate) => {
            onUpdate?.({ content: [{ type: "text", text: "Linux prod" }], details: {} });
            return {
              content: [{ type: "text", text: JSON.stringify({ stdout: `Linux ${(params as { server: string }).server}`, stderr: "", exit_code: 0 }) }],
              details: { serverOperation: { serverId: "prod" }, cancelled: false },
            };
          },
        } as never],
      });

      // 桥接工具不触发 ACP 层重复审批事件。
      expect(events.some((e) => e.type === "approval.requested")).toBe(false);
      // 工具名剥离 mcp_qone_ 前缀，恢复原生 server_exec 展示与流式更新。
      expect(events.some((e) => e.type === "tool.started" && (e.payload as { toolName: string }).toolName === "server_exec")).toBe(true);
      expect(events.some((e) => e.type === "tool.updated" && (e.payload as { toolName: string }).toolName === "server_exec")).toBe(true);
      const completed = events.find((e) => e.type === "tool.completed");
      expect(completed?.payload).toMatchObject({
        toolCallId: "call_srv_1",
        toolName: "server_exec",
        result: {
          details: { serverOperation: { serverId: "prod" }, cancelled: false },
        },
      });
    } finally {
      await runtime.disposeAll();
    }
  });

  test("createAntigravityCodemodeTool runs QuickJS scripts over bridged QoneAgent tools with store persistence", async () => {
    const persistedEntries: unknown[] = [];
    const updates: unknown[] = [];
    const codemode = createAntigravityCodemodeTool({
      callableTools: [{
        name: "server_exec",
        label: "Server · run command",
        description: "Run command on SSH server",
        parameters: Type.Object({ server: Type.String(), command: Type.String() }),
        outputSchema: Type.Object({ stdout: Type.String(), exit_code: Type.Number() }),
        execute: async (_id, params) => {
          const { server, command } = params as { server: string; command: string };
          const payload = { stdout: `${server}:${command}`, exit_code: 0 };
          return {
            content: [{ type: "text", text: JSON.stringify(payload) }],
            structuredContent: payload,
            details: {},
          };
        },
      } as never],
      initialEntries: [{ type: "custom", customType: "codemode-store", data: { set: { prev: "ok" }, delete: [] } }],
      onCustomEntry: (entry) => persistedEntries.push(entry),
    });

    expect(codemode).toBeDefined();
    expect(codemode!.description).toContain("server_exec");

    const res = await codemode!.execute(
      "cm-1",
      {
        code: `
const prev = load("prev");
const [a, b] = await Promise.all([
  tools.server_exec({ server: "ru-2", command: "uptime" }),
  tools.server_exec({ server: "hk-1", command: "whoami" }),
]);
store("last", a.stdout);
return prev + "|" + a.stdout + "|" + b.stdout;
`,
      } as never,
      undefined,
      (partial) => updates.push(partial),
      undefined as never,
    );

    const text = res.content.filter((b) => b.type === "text").map((b) => (b as { text: string }).text).join("\n");
    expect(text).toContain("Script completed");
    expect(text).toContain("ok|ru-2:uptime|hk-1:whoami");
    expect(updates.length).toBeGreaterThan(0);
    expect((res.details as { calls: Array<{ name: string; status: string }> }).calls).toHaveLength(2);
    expect(persistedEntries).toEqual([
      { type: "custom", customType: "codemode-store", data: { set: { last: "ru-2:uptime" }, delete: [] } },
    ]);
  });

  test("AntigravityAcpRuntime.compactSession generates compactionSummary compatible with restoreCompactedContext", async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, "mock-compact-acp.mjs");
    await writeFile(scriptPath, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_compact", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Summary: RU-2 server checked and fixed." } } },
    });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  }
});
`, "utf8");
    const launcher = process.platform === "win32"
      ? path.join(dir, "mock-compact-agy.cmd")
      : path.join(dir, "mock-compact-agy.sh");
    if (process.platform === "win32") {
      await writeFile(launcher, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    } else {
      await writeFile(launcher, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
    }

    const runtime = new AntigravityAcpRuntime({
      hooks: { push: () => undefined },
      resolveBinary: async () => launcher,
      getSandbox: () => false,
    });

    try {
      const history = [
        { id: "m1", role: "user", content: "检查 RU-2 服务器", createdAt: 100, runId: "r1" },
        { id: "m2", role: "assistant", content: "RU-2 已检查并修复", createdAt: 101, runId: "r1" },
      ];
      const compacted = await runtime.compactSession("sess-c1", "antigravity/gemini-4-neon", history, 1_000_000);
      expect(compacted).toHaveLength(1);
      expect(compacted[0]).toMatchObject({
        role: "compactionSummary",
        summary: "Summary: RU-2 server checked and fixed.",
      });
      expect(runtime.hasSession("sess-c1")).toBe(false);

      const restored = restoreCompactedContext(
        [...history, { id: "m3", role: "user", content: "继续下一步", createdAt: 200, runId: "r2" }],
        { throughMessageId: "m2", context: compacted },
      );
      expect(restored[0]?.compaction?.summary).toBe("Summary: RU-2 server checked and fixed.");
      expect(restored[1]?.content).toBe("继续下一步");
    } finally {
      await runtime.disposeAll();
    }
  });

  test("heals legacy Antigravity rawMessages missing usage.totalTokens and paired toolResult when switching back to Pi models", () => {
    const entries = createPiSessionEntries(
      process.cwd(),
      [{
        role: "assistant",
        content: "已检查",
        createdAt: 1000,
        rawMessage: [
          {
            role: "assistant",
            content: [{ type: "toolCall", id: "call_legacy_1", name: "run_command", arguments: { command: "ls" } }],
            stopReason: "toolUse",
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "已检查" }],
            stopReason: "stop",
            usage: { input: 100, output: 20, cacheRead: 50, cacheWrite: 0, total: 170 },
          },
        ],
      }],
      { api: "openai-responses", provider: "openai", id: "gpt-6.2-sol" },
    );
    const messages = entries
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: Record<string, unknown> }).message);
    expect(messages).toHaveLength(3);
    expect(messages[0]).toMatchObject({
      role: "assistant",
      usage: { totalTokens: 0, cost: { total: 0 } },
    });
    expect(messages[1]).toMatchObject({
      role: "toolResult",
      toolCallId: "call_legacy_1",
      toolName: "run_command",
    });
    expect(messages[2]).toMatchObject({
      role: "assistant",
      usage: { input: 100, output: 20, cacheRead: 50, totalTokens: 170, cost: { total: 0 } },
    });

    // 多行拆分的子代理消息（assistant 与 toolResult 分属不同行）不能重复合成 toolResult；aborted 轮次不生成孤立 toolResult。
    const multiRowEntries = createPiSessionEntries(
      process.cwd(),
      [
        {
          role: "assistant",
          content: "",
          createdAt: 2000,
          rawMessage: {
            role: "assistant",
            content: [{ type: "toolCall", id: "sub_call_1", name: "read", arguments: null }],
            stopReason: "toolUse",
          },
        },
        {
          role: "tool",
          content: "ok",
          createdAt: 2001,
          rawMessage: {
            role: "toolResult",
            toolCallId: "sub_call_1",
            toolName: "read",
            content: [{ type: "text", text: "real output" }],
          },
        },
        {
          role: "assistant",
          content: "",
          createdAt: 2002,
          rawMessage: {
            role: "assistant",
            content: [{ type: "toolCall", id: "aborted_call_1", name: "run_command", arguments: {} }],
            stopReason: "aborted",
          },
        },
      ],
      { api: "openai-responses", provider: "openai", id: "gpt-6.2-sol" },
    );
    const multiMsgs = multiRowEntries
      .filter((entry) => entry.type === "message")
      .map((entry) => (entry as { message: Record<string, unknown> }).message);
    expect(multiMsgs).toHaveLength(3);
    expect((multiMsgs[0]!.content as Array<{ arguments: unknown }>)[0]?.arguments).toEqual({});
    expect(multiMsgs[1]).toMatchObject({ role: "toolResult", toolCallId: "sub_call_1", isError: false });
    expect(multiMsgs[2]).toMatchObject({ role: "assistant", stopReason: "aborted" });
  });

  test("file-change-tracker snapshots disk files before ACP edits and produces real oldContent/newContent diffs", async () => {
    const dir = await makeTempDir();
    const existingFile = path.join(dir, "app.ts");
    const createdFile = path.join(dir, "new.ts");
    await writeFile(existingFile, "const a = 1;\n", "utf8");

    const paths = extractAcpMutationPaths(
      "mcp_agy-fast_fast_apply_edits",
      undefined,
      { cwd: dir, edits: [{ path: "app.ts" }, { path: "new.ts" }] },
      dir,
    );
    expect(paths).toHaveLength(2);

    const before = new Map<string, string | null>();
    captureBeforeSnapshots(before, paths);
    expect(before.get(existingFile)).toBe("const a = 1;\n");
    expect(before.get(createdFile)).toBeNull();

    await writeFile(existingFile, "const a = 2;\nconst b = 3;\n", "utf8");
    await writeFile(createdFile, "export const ok = true;\n", "utf8");

    const changes = collectDiskFileChanges(before);
    expect(changes).toHaveLength(2);
    expect(changes.find((c) => c.path.endsWith("app.ts"))).toMatchObject({
      oldContent: "const a = 1;\n",
      newContent: "const a = 2;\nconst b = 3;\n",
    });
    expect(changes.find((c) => c.path.endsWith("new.ts"))).toMatchObject({
      oldContent: null,
      newContent: "export const ok = true;\n",
    });
  });

  test("does not overwrite usage_update context occupancy with cumulative multi-step turn billing tokens", async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, "mock-usage-acp.mjs");
    await writeFile(scriptPath, `
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "sess_u", configOptions: [] } });
  } else if (msg.method === "session/prompt") {
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "usage_update", used: 180000, size: 1048576 } },
    });
    send({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "done" } } },
    });
    send({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        stopReason: "end_turn",
        usage: { inputTokens: 2000000, cachedReadTokens: 5900000, outputTokens: 80000, totalTokens: 7980000 },
      },
    });
  }
});
`, "utf8");
    const launcher = process.platform === "win32"
      ? path.join(dir, "mock-usage-agy.cmd")
      : path.join(dir, "mock-usage-agy.sh");
    if (process.platform === "win32") {
      await writeFile(launcher, `@echo off\r\n"${process.execPath}" "${scriptPath}" %*\r\n`, "utf8");
    } else {
      await writeFile(launcher, `#!/usr/bin/env sh\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
    }

    const events: Array<{ type: string; payload: unknown }> = [];
    const observed: unknown[] = [];
    const runtime = new AntigravityAcpRuntime({
      hooks: {
        push: (type, payload) => events.push({ type, payload }),
        usageObserved: (_sid, usage) => observed.push(usage),
      },
      resolveBinary: async () => launcher,
      getSandbox: () => false,
    });

    try {
      await runtime.run("sess-u1", "investigate", {
        model: "antigravity/gemini-4-neon",
        modelConfigId: "antigravity/gemini-4-neon",
        contextWindow: 1_048_576,
        cwd: dir,
        runId: "run-u1",
        eventSessionId: "sess-u1",
        permissionMode: "full",
      });

      const ctxEvents = events.filter((e) => e.type === "context.usage");
      expect(ctxEvents).toHaveLength(1);
      expect(ctxEvents[0]?.payload).toEqual({
        model: "antigravity/gemini-4-neon",
        tokens: 180_000,
        contextWindow: 1_048_576,
      });
      expect(runtime.getContextUsage("sess-u1", 1_048_576)).toEqual({
        tokens: 180_000,
        contextWindow: 1_048_576,
      });
      expect(observed[0]).toMatchObject({
        input: 2_000_000,
        cacheRead: 5_900_000,
        output: 80_000,
        cache: "reported",
      });
    } finally {
      await runtime.disposeAll();
    }
  });

  test("estimateHistoryTokens counts full rawMessage tool calls, tool results, and thinking blocks", () => {
    const bigToolOutput = "x".repeat(40_000);
    const bigScript = "y".repeat(20_000);
    const tokens = estimateHistoryTokens([
      { role: "user", content: "检查日志", createdAt: 1 },
      {
        role: "assistant",
        content: "已完成",
        createdAt: 2,
        rawMessage: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "t".repeat(4_000) },
              { type: "toolCall", id: "c1", name: "write", arguments: { path: "a.py", content: bigScript } },
            ],
          },
          {
            role: "toolResult",
            toolCallId: "c1",
            toolName: "write",
            content: [{ type: "text", text: bigToolOutput }],
          },
          {
            role: "assistant",
            content: [{ type: "text", text: "已完成" }],
          },
        ],
      },
    ]);
    // 40k + 20k + 4k = 64k chars -> ~16k tokens，远高于只算 msg.content 的几十个 token。
    expect(tokens).toBeGreaterThan(15_000);
  });

  test("parses Windows system proxy with <local> and private wildcards while keeping loopback in NO_PROXY", () => {
    const parsed = parseWindowsProxyRegistryOutput(`
HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings
    ProxyEnable    REG_DWORD    0x1
    ProxyServer    REG_SZ    127.0.0.1:7897
    ProxyOverride  REG_SZ    localhost;127.*;10.*;172.16.*;192.168.*;*.corp.local;<local>
`);
    expect(parsed).toEqual({
      httpProxy: "http://127.0.0.1:7897",
      httpsProxy: "http://127.0.0.1:7897",
      allProxy: undefined,
      noProxy: ["localhost", "127.0.0.1", "[::1]", "10.0.0.0/8", "172.16.0.0/16", "192.168.0.0/16", ".corp.local"],
    });

    const { env, proxyKey } = buildAntigravityChildEnv({}, { winProxy: parsed });
    expect(env.HTTP_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.HTTPS_PROXY).toBe("http://127.0.0.1:7897");
    expect(env.NO_PROXY).toContain("127.0.0.1");
    expect(env.NO_PROXY).toContain("localhost");
    expect(env.NO_PROXY).toContain("192.168.0.0/16");
    expect(proxyKey).toContain("127.0.0.1:7897");

    // 关闭系统代理时返回 undefined。
    expect(parseWindowsProxyRegistryOutput("    ProxyEnable    REG_DWORD    0x0\n    ProxyServer    REG_SZ    127.0.0.1:7897")).toBeUndefined();
  });
});
