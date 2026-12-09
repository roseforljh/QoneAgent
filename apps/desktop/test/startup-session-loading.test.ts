import { describe, expect, test } from "bun:test";
import { mkdtempSync, existsSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { expandWindowsEnvVars, parseRegQueryValue } from "../electron/system-path";
import { parseWindowsProxyRegistry } from "../electron/tool-proxy";
import {
  cancelDeferredHandshakeCommands,
  cancelSessionPrefetch,
  clearSessionPrefetchState,
  prefetchSessionSnapshot,
  registerSessionPrefetcher,
  scheduleDeferredHandshakeCommands,
} from "../src/lib/session-prefetch";
import { emptySessionState, sessionStore } from "../src/lib/session-execution-state";
import type { AgentState } from "../src/store";
import { ProjectResources } from "../../agent-runtime/src/project-resources";

describe("startup & session switching optimizations", () => {
  test("parseRegQueryValue & expandWindowsEnvVars correctly parse reg.exe output", () => {
    const stdout = [
      "",
      "HKEY_LOCAL_MACHINE\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment",
      "    Path    REG_EXPAND_SZ    %SystemRoot%\\system32;C:\\Program Files\\Bun\\bin",
      "",
    ].join("\r\n");
    const raw = parseRegQueryValue(stdout, "Path");
    expect(raw).toBe("%SystemRoot%\\system32;C:\\Program Files\\Bun\\bin");
    const expanded = expandWindowsEnvVars(raw!, { SystemRoot: "C:\\Windows" });
    expect(expanded).toBe("C:\\Windows\\system32;C:\\Program Files\\Bun\\bin");
  });

  test("parseWindowsProxyRegistry decodes proxy settings and REG_BINARY AutoDetect bit", () => {
    const internetStdout = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings",
      "    ProxyEnable    REG_DWORD    0x1",
      "    ProxyServer    REG_SZ    127.0.0.1:7897",
      "    ProxyOverride    REG_SZ    localhost;127.*;<local>",
      "    AutoConfigURL    REG_SZ    http://127.0.0.1:7897/pac",
    ].join("\r\n");
    // offset 8..11 = 0x09000000 (LE uint32 = 9, bit 8 set -> AutoDetect = true)
    const connStdout = [
      "HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings\\Connections",
      "    DefaultConnectionSettings    REG_BINARY    46000000010000000900000000000000",
    ].join("\r\n");
    const parsed = parseWindowsProxyRegistry(internetStdout, connStdout);
    expect(parsed).toEqual({
      ProxyEnable: 1,
      ProxyServer: "127.0.0.1:7897",
      ProxyOverride: "localhost;127.*;<local>",
      AutoConfigURL: "http://127.0.0.1:7897/pac",
      AutoDetect: true,
    });
  });

  test("scheduleDeferredHandshakeCommands defers non-critical commands and supports cancel", async () => {
    const sent: string[] = [];
    scheduleDeferredHandshakeCommands({
      send: (cmd) => sent.push(cmd.type),
      rid: () => "r1",
      capabilities: ["reach.channels", "browser.connect"],
      browserAutoReconnect: true,
      getReplayArgs: () => ({ sessionId: "s1", afterSequence: 10 }),
    });
    // 同步阶段不阻塞首屏关键请求
    expect(sent).toEqual([]);
    cancelDeferredHandshakeCommands();
    await Bun.sleep(15);
    expect(sent).toEqual([]);

    scheduleDeferredHandshakeCommands({
      send: (cmd) => sent.push(cmd.type),
      rid: () => "r2",
      capabilities: ["reach.channels", "browser.connect"],
      browserAutoReconnect: false,
      getReplayArgs: () => ({ sessionId: "s1", afterSequence: 10 }),
    });
    await Bun.sleep(15);
    expect(sent).toContain("mcp.list");
    expect(sent).toContain("subagent.list");
    expect(sent).toContain("reach.channels");
    expect(sent).toContain("browser.status");
    expect(sent).not.toContain("browser.connect");
    expect(sent).toContain("events.replay");
  });

  test("prefetchSessionSnapshot debounces hover, skips active/cached sessions, and honors cooldown", async () => {
    clearSessionPrefetchState();
    const prefetched: string[] = [];
    registerSessionPrefetcher((id) => prefetched.push(id));
    const state = {
      connected: true,
      currentSessionId: "s-active",
      backgroundSessions: { "s-cached": emptySessionState() },
      runtimeCapabilities: ["session.snapshot"],
    };
    prefetchSessionSnapshot("s-active", () => state);
    prefetchSessionSnapshot("s-cached", () => state);
    prefetchSessionSnapshot("s-quick-leave", () => state);
    cancelSessionPrefetch("s-quick-leave");
    prefetchSessionSnapshot("s-target", () => state);
    expect(prefetched).toEqual([]);
    await Bun.sleep(60);
    expect(prefetched).toEqual(["s-target"]);
    // 冷却期内不重复触发
    prefetchSessionSnapshot("s-target", () => state);
    await Bun.sleep(60);
    expect(prefetched).toEqual(["s-target"]);
    clearSessionPrefetchState();
  });

  test("sessionStore caps prefetched idle backgroundSessions at 4 via LRU", () => {
    let state = {
      ...emptySessionState(),
      currentSessionId: "active",
      backgroundSessions: {},
      sessions: [],
      sideChats: {},
      runOptionsBySession: {},
    } as unknown as AgentState;
    const store = {
      getState: () => state,
      setState: (update: AgentState | Partial<AgentState> | ((prev: AgentState) => AgentState | Partial<AgentState>)) => {
        const patch = typeof update === "function" ? update(state) : update;
        state = { ...state, ...patch };
      },
    };
    for (let i = 0; i < 10; i++) {
      sessionStore(store as never, `prefetch-${i}`).setState({
        messages: [{ id: `m-${i}`, role: "assistant", content: "hello" }],
      });
    }
    expect(Object.keys(state.backgroundSessions)).toEqual([
      "prefetch-6",
      "prefetch-7",
      "prefetch-8",
      "prefetch-9",
    ]);
  });

  test("ProjectResources.scheduleBootstrap defers disk writes off startup tick and completes all files", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "qone-boot-proj-"));
    try {
      const pr = new ProjectResources(dir);
      const workspaces = [{ id: "w1", name: "Demo", path: dir, createdAt: 1 }];
      const sessions = Array.from({ length: 12 }, (_, i) => ({
        id: `s-${i}`,
        title: `Chat ${i}`,
        workspaceId: "w1",
        createdAt: i + 1,
        updatedAt: i + 1,
      }));
      pr.scheduleBootstrap(workspaces, sessions);
      const firstFile = path.join(pr.sessionDirectory("w1", "s-0"), "session.json");
      const lastFile = path.join(pr.sessionDirectory("w1", "s-11"), "session.json");
      // 同步返回后尚未阻塞写入完所有历史会话
      expect(existsSync(lastFile)).toBe(false);
      await Bun.sleep(80);
      expect(existsSync(firstFile)).toBe(true);
      expect(existsSync(lastFile)).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
