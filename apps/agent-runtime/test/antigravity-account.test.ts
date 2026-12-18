import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { decodeCommand } from "@qone/protocol";
import { AntigravityAccounts, readAntigravityAccountKey, runCredentialOps } from "../src/antigravity/account";
import { AntigravityAcpRuntime } from "../src/antigravity/acp-runtime.js";
import { memoryStore, mockAgy } from "./antigravity-mock.js";

const homes: string[] = [];
afterEach(async () => {
  await Promise.all(homes.splice(0).map((home) => rm(home, { recursive: true, force: true })));
});

async function home(cliEmail?: string, desktopEmail?: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), "qone-agy-account-"));
  homes.push(dir);
  await mkdir(path.join(dir, ".gemini", "antigravity-cli"), { recursive: true });
  if (cliEmail) {
    await writeFile(path.join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token"), JSON.stringify({ token: { access_token: "a" }, id_token_email: cliEmail }));
  }
  if (desktopEmail) {
    const claims = Buffer.from(JSON.stringify({ email: desktopEmail })).toString("base64url");
    await writeFile(path.join(dir, ".gemini", "jetski-standalone-oauth-token"), JSON.stringify({ token: { access_token: "a" }, id_token: `h.${claims}.s` }));
  }
  return dir;
}

describe("Antigravity account key", () => {
  test("reflects the email of either credential mirror an account switcher rewrites", async () => {
    expect(await readAntigravityAccountKey(await home("one@example.com", "one@example.com"))).toBe("one@example.com|one@example.com");
    expect(await readAntigravityAccountKey(await home("one@example.com", "two@example.com"))).toBe("one@example.com|two@example.com");
    expect(await readAntigravityAccountKey(await home("two@example.com"))).toBe("two@example.com|");
  });

  test("missing or unreadable mirrors give a stable empty key", async () => {
    const dir = await home();
    await writeFile(path.join(dir, ".gemini", "jetski-standalone-oauth-token"), "not json");
    expect(await readAntigravityAccountKey(dir)).toBe("|");
  });

  test("a conversation restarts agy on its next turn after an outside account switch and resumes its context", async () => {
    const { launcher, calls, cleanup } = await mockAgy();
    const dir = await home("one@example.com", "one@example.com");
    const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
    process.env.HOME = dir;
    process.env.USERPROFILE = dir;
    const runtime = new AntigravityAcpRuntime({ resolveBinary: async () => launcher, getSandbox: () => false, store: memoryStore(), hooks: { push: () => {} } });
    const turn = (runId: string) => runtime.run("s1", runId, { model: "antigravity/m", cwd: os.tmpdir(), runId, eventSessionId: "s1", permissionMode: "full" });
    try {
      await turn("r1");
      await turn("r2");
      let log = await calls();
      expect(log.filter((call) => call.method === "initialize")).toHaveLength(1);

      const claims = Buffer.from(JSON.stringify({ email: "two@example.com" })).toString("base64url");
      await writeFile(path.join(dir, ".gemini", "jetski-standalone-oauth-token"), JSON.stringify({ id_token: `h.${claims}.s` }));
      await turn("r3");
      log = await calls();
      expect(log.filter((call) => call.method === "initialize")).toHaveLength(2);
      expect(log.filter((call) => call.method === "session/new")).toHaveLength(1);
      expect(log.filter((call) => call.method === "session/resume")).toHaveLength(1);
    } finally {
      await runtime.disposeAll();
      for (const [key, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await cleanup();
    }
  });
});

describe("Antigravity saved accounts", () => {
  test("switch and remove commands decode", () => {
    expect(decodeCommand(JSON.stringify({ type: "antigravity.account.switch", requestId: "r1", email: "a@example.com" }))).toMatchObject({ type: "antigravity.account.switch", email: "a@example.com" });
    expect(decodeCommand(JSON.stringify({ type: "antigravity.account.remove", requestId: "r2", email: "a@example.com" }))).toMatchObject({ type: "antigravity.account.remove", email: "a@example.com" });
  });

  // Real Windows Credential Manager under throwaway targets; agy's own entry is never touched.
  test.skipIf(process.platform !== "win32")("add, switch back and remove accounts through agy's sign-in slot", async () => {
    const dir = await home();
    const tag = crypto.randomUUID();
    const targets = { agy: `qone-test-agy:${tag}`, savedPrefix: `qone-test-saved:${tag}:` };
    const prefs = new Map<string, unknown>();
    const accounts = new AntigravityAccounts({ get: <T>(key: string) => prefs.get(key) as T | undefined, set: (key, value) => { prefs.set(key, value); } }, dir, targets);
    const credential = (email: string, access: string) => JSON.stringify({ token: { access_token: access, refresh_token: `r-${email}` }, auth_method: "consumer", id_token_email: email });
    const mirror = () => readFile(path.join(dir, ".gemini", "antigravity-cli", "antigravity-oauth-token"), "utf8").catch(() => undefined);
    try {
      await runCredentialOps([{ op: "write", target: targets.agy, user: "antigravity", blob: credential("one@example.com", "a1") }]);
      // Adding an account: remember the current one, clear the slot, the official sign-in fills it again.
      expect(await accounts.remember(await accounts.readActive(), "Pro")).toBe("one@example.com");
      await accounts.clearActive();
      expect(await accounts.readActive()).toBeUndefined();
      expect(await mirror()).toBeUndefined();
      await runCredentialOps([{ op: "write", target: targets.agy, user: "antigravity", blob: credential("two@example.com", "b1") }]);
      await accounts.remember(await accounts.readActive());
      expect(accounts.list().map((item) => [item.email, item.planTier])).toEqual([["one@example.com", "Pro"], ["two@example.com", undefined]]);

      // agy refreshed account two's access token before switching away; the saved copy keeps the newest one.
      await runCredentialOps([{ op: "write", target: targets.agy, user: "antigravity", blob: credential("two@example.com", "b2") }]);
      await accounts.activate("one@example.com");
      expect(await accounts.readActive()).toBe(credential("one@example.com", "a1"));
      expect(await mirror()).toBe(credential("one@example.com", "a1"));
      expect((await readAntigravityAccountKey(dir)).startsWith("one@example.com|")).toBe(true);
      await accounts.activate("two@example.com");
      expect(await accounts.readActive()).toBe(credential("two@example.com", "b2"));

      accounts.recordQuota("two@example.com", { available: true, buckets: [{ id: "w", label: "Weekly", remainingFraction: 0.3 }], fetchedAt: 5 });
      expect(accounts.list()[1]?.quota).toEqual({ buckets: [{ id: "w", label: "Weekly", remainingFraction: 0.3 }], fetchedAt: 5 });

      await accounts.remove("one@example.com");
      expect(accounts.list().map((item) => item.email)).toEqual(["two@example.com"]);
      await expect(accounts.activate("one@example.com")).rejects.toThrow("add the account again");
    } finally {
      await runCredentialOps([
        { op: "delete", target: targets.agy },
        { op: "delete", target: `${targets.savedPrefix}one@example.com` },
        { op: "delete", target: `${targets.savedPrefix}two@example.com` },
      ]);
    }
  }, 30_000);
});
