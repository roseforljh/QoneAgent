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
import { MAX_RETAINED_IDLE_DOCKS, pruneRetainedDocks, type DockOwner } from "../src/components/assistant-ui/scoped-workspace-docks";
import type { AgentState } from "../src/store";
import { ProjectResources } from "../../agent-runtime/src/project-resources";
import { closeDb, openDb, SessionRepo, WorkspaceRepo } from "../../../packages/database/src/index";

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
    sent.length = 0;
    scheduleDeferredHandshakeCommands({ send: cmd => sent.push(cmd.type), rid: () => "cold",
      browserAutoReconnect: false, getReplayArgs: () => ({ afterSequence: -1 }) });
    await Bun.sleep(15);
    expect(sent).toContain("mcp.list");
    expect(sent).not.toContain("events.replay");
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

  test("sessionStore retains active parent's idle side chats during LRU pruning", () => {
    let state = {
      ...emptySessionState(),
      currentSessionId: "active",
      backgroundSessions: {
        "active-side": { ...emptySessionState(), queueLoadedSessionId: "active-side", messages: [{ id: "m-side", role: "user", content: "keep" }] },
        "other-side": { ...emptySessionState(), queueLoadedSessionId: "other-side", messages: [{ id: "m-other", role: "user", content: "evict" }] },
      },
      sessions: [],
      sideChats: {
        "active-side": { id: "active-side", title: "Side", workspaceId: "w", createdAt: 1, updatedAt: 1, sideChat: { parentSessionId: "active", boundaryMessageId: "b1" } },
        "other-side": { id: "other-side", title: "Other", workspaceId: "w", createdAt: 1, updatedAt: 1, sideChat: { parentSessionId: "inactive", boundaryMessageId: "b2" } },
      },
      runOptionsBySession: {},
    } as unknown as AgentState;
    const store = {
      getState: () => state,
      setState: (update: AgentState | Partial<AgentState> | ((prev: AgentState) => AgentState | Partial<AgentState>)) => {
        const patch = typeof update === "function" ? update(state) : update;
        state = { ...state, ...patch };
      },
    };
    for (let i = 0; i < 6; i++) {
      sessionStore(store as never, `prefetch-${i}`).setState({
        messages: [{ id: `m-${i}`, role: "assistant", content: "hello" }],
      });
    }
    expect(state.backgroundSessions["active-side"]?.queueLoadedSessionId).toBe("active-side");
    expect(state.backgroundSessions["other-side"]).toBeUndefined();
  });

  test("sessionStore skips cloning backgroundSessions on global-only patches", () => {
    const originalBackground = {
      cached: { ...emptySessionState(), messages: [{ id: "m1", role: "assistant" as const, content: "ok" }] },
    };
    let state = {
      ...emptySessionState(),
      currentSessionId: "active",
      backgroundSessions: originalBackground,
      runningSessionIds: [],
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
    sessionStore(store as never, "other-bg").setState({ runningSessionIds: ["other-bg"] });
    expect(state.runningSessionIds).toEqual(["other-bg"]);
    expect(state.backgroundSessions).toBe(originalBackground);
    expect(state.backgroundSessions["other-bg"]).toBeUndefined();
  });

  test("pruneRetainedDocks caps idle static docks via LRU while preserving live docks", () => {
    const owners: DockOwner[] = [
      { key: "k1", sessionId: "s1", hasTabs: true, keepAlive: false },
      { key: "k2", sessionId: "s2", hasTabs: true, keepAlive: true },
      { key: "k3", sessionId: "s3", hasTabs: true, keepAlive: false },
      { key: "k4", sessionId: "s4", hasTabs: true, keepAlive: false },
      { key: "k5", sessionId: "s5", hasTabs: true, keepAlive: false },
      { key: "active", sessionId: "s6", hasTabs: true, keepAlive: false },
    ];
    const kept = pruneRetainedDocks(owners, "active", () => true);
    expect(MAX_RETAINED_IDLE_DOCKS).toBe(2);
    expect(kept.map((item) => item.key)).toEqual(["k2", "k4", "k5", "active"]);
  });

  test("bootstrap defers both reads and writes, and reads the next page after yielding", async () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), "qone-boot-proj-"));
    const db = openDb(":memory:");
    try {
      const pr = new ProjectResources(dir);
      const workspaces = new WorkspaceRepo(db);
      const sessions = new SessionRepo(db);
      const workspace = workspaces.upsert("Demo", dir);
      const ids = Array.from({ length: 12 }, (_, i) => sessions.create(`Chat ${i}`, workspace.id).id).sort();
      const file = (id: string) => path.join(pr.sessionDirectory(workspace.id, id), "session.json");
      const read: string[] = [];
      pr.scheduleBootstrap(workspaces, sessions, (row) => {
        read.push(row.id);
        return { ...row, workspaceId: row.workspaceId ?? undefined };
      });
      expect(read).toHaveLength(0);
      expect(existsSync(file(ids[0]!))).toBe(false);
      await new Promise<void>((resolve) => setImmediate(resolve));
      const firstPage = [...read];
      const removed = ids.pop()!;
      sessions.delete(removed);
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(firstPage).toEqual(ids.slice(0, 8));
      expect(read).toEqual(ids);
      expect(ids.every((id) => existsSync(file(id)))).toBe(true);
      expect(existsSync(file(removed))).toBe(false);
    } finally {
      closeDb(db);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
