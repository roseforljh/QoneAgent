import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const temp = mkdtempSync(path.join(os.tmpdir(), "qone-skill-deps-"));
const originalData = process.env.QONE_DATA_DIR;
const originalPath = process.env.PATH;
process.env.QONE_DATA_DIR = path.join(temp, "data");
afterAll(() => {
  process.env.QONE_DATA_DIR = originalData;
  process.env.PATH = originalPath;
  rmSync(temp, { recursive: true, force: true });
});

const { installSkillDependencies, parseSkillRequirements, skillAvailabilityNote, skillDependencyStatus } = await import("../src/skill-dependencies");
const { withCurrentPath } = await import("../src/tool-path");

const exe = (dir: string, name: string) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, process.platform === "win32" ? `${name}.cmd` : name), "@echo off\n", { mode: 0o755 });
};
const skillFile = (name: string, metadata: unknown) => {
  const dir = path.join(temp, "skills", name);
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, "SKILL.md");
  writeFileSync(file, `---\nname: ${name}\ndescription: test\nmetadata: ${JSON.stringify(metadata)}\n---\n\nBody\n`);
  return file;
};
const browserUse = (bin: string) => ({ openclaw: { requires: { bins: [bin] }, install: [{ id: "uv", kind: "uv", package: bin, bins: [bin], label: "Install (uv)" }] } });

test("reads OpenClaw requirements and drops installer specs that are unsafe or for another OS", () => {
  const other = process.platform === "win32" ? "linux" : "win32";
  expect(parseSkillRequirements({ metadata: { clawdbot: { requires: { bins: ["gh", "bad name"], anyBins: ["rg"] }, install: [
    { kind: "uv", package: "-rf" }, { kind: "node", package: "a&calc" }, { kind: "go", module: "x" },
    { kind: "brew", formula: "jq", os: [other] }, { kind: "download", url: "https://x" },
    { kind: "node", package: "@scope/cli@1.2", bins: ["cli"] },
  ] } } })).toEqual({ bins: ["gh"], anyBins: ["rg"], os: [], install: [{ kind: "node", target: "@scope/cli@1.2", bins: ["cli"] }] });
  expect(parseSkillRequirements({ name: "plain" })).toBeUndefined();
});

test("a skill whose CLI is missing tells the model how to install it; an available one adds nothing", () => {
  const file = skillFile("needs-cli", browserUse("qone-missing-cli-xyz"));
  expect(skillAvailabilityNote(file)).toBe("Needs `qone-missing-cli-xyz` (not found). Install first: `uv tool install qone-missing-cli-xyz`.");
  const bin = path.join(temp, "present-bin");
  exe(bin, "qone-present-cli");
  process.env.PATH = `${bin}${path.delimiter}${originalPath}`;
  expect(skillAvailabilityNote(skillFile("has-cli", browserUse("qone-present-cli")))).toBeUndefined();
  expect(skillAvailabilityNote(skillFile("other-os", { openclaw: { os: [process.platform === "win32" ? "linux" : "win32"] } }))).toStartWith("Not supported on");
});

test("installing a skill installs its declared CLI and makes the manager's bin directory reachable", async () => {
  const managers = path.join(temp, "managers");
  const toolBin = path.join(temp, "uv-tool-bin");
  exe(managers, "uv");
  process.env.PATH = `${managers}${path.delimiter}${originalPath}`;
  const file = skillFile("auto-install", browserUse("qone-fresh-cli"));
  const calls: string[] = [];
  const pending = installSkillDependencies(file, async (manager, args) => {
    calls.push(`${path.basename(manager)} ${args.join(" ")}`);
    if (args[0] === "tool" && args[1] === "install") exe(toolBin, "qone-fresh-cli");
    return args[1] === "dir" ? toolBin : "";
  });
  expect(installSkillDependencies(file)).toBe(pending);
  expect(skillAvailabilityNote(file)).toBe("Qone is installing `qone-fresh-cli`; retry shortly.");
  await pending;
  expect(calls.map((call) => call.toLowerCase())).toEqual([`${process.platform === "win32" ? "uv.cmd" : "uv"} tool install qone-fresh-cli`, expect.stringContaining("tool dir --bin")]);
  expect(skillAvailabilityNote(file)).toBeUndefined();
  expect(JSON.parse(readFileSync(path.join(temp, "data", "runtime", "tool-paths.json"), "utf8"))).toEqual([toolBin]);
  // Shells get the same directory, under the environment's existing PATH key.
  const env = withCurrentPath({ Path: "C:/inherited" });
  expect(Object.keys(env)).toEqual(["Path"]);
  expect(env.Path!.split(path.delimiter)[0]).toBe("C:/inherited");
  expect(env.Path).toContain(toolBin);
});

test("settings see why an install failed until the next attempt, which clears it", async () => {
  const file = skillFile("fails", browserUse("qone-broken-cli"));
  // Windows has no Homebrew: the failure names the missing manager, and nothing runs.
  const brewOnly = skillFile("brew-only", { openclaw: { requires: { bins: ["qone-brew-cli"] }, install: [{ kind: "brew", formula: "qone-brew-cli" }] } });
  const noManager = path.join(temp, "empty-bin");
  mkdirSync(noManager, { recursive: true });
  process.env.PATH = noManager;
  await installSkillDependencies(brewOnly, async () => { throw new Error("must not run without a manager"); });
  expect(skillDependencyStatus(brewOnly)).toEqual({ missing: ["qone-brew-cli"], command: "brew install qone-brew-cli", error: expect.stringMatching(/brew/) });
  expect(skillDependencyStatus(brewOnly)?.error).not.toContain("must not run");
  const managers = path.join(temp, "managers");
  process.env.PATH = `${managers}${path.delimiter}${noManager}`;
  const retry = installSkillDependencies(file, async (_manager, args) => { if (args[1] === "install") throw new Error("uv tool install qone-broken-cli failed: network"); return ""; });
  expect(skillDependencyStatus(file)).toMatchObject({ installing: true });
  expect(skillDependencyStatus(file)?.error).toBeUndefined();
  await retry;
  expect(skillDependencyStatus(file)).toMatchObject({ error: "uv tool install qone-broken-cli failed: network" });
  expect(skillDependencyStatus(file)?.installing).toBeUndefined();
});

test("the skill editor and dependency button commands pass the runtime's command validation", async () => {
  const { decodeCommand } = await import("@qone/protocol");
  const base = { requestId: "r1", skillId: "browser-use" };
  expect(decodeCommand(JSON.stringify({ type: "skills.read", ...base }))).toMatchObject({ type: "skills.read" });
  expect(decodeCommand(JSON.stringify({ type: "skills.update", ...base, name: "browser-use", description: "d", instructions: "i" }))).toMatchObject({ type: "skills.update" });
  expect(decodeCommand(JSON.stringify({ type: "skills.dependencies.install", ...base }))).toMatchObject({ type: "skills.dependencies.install" });
  expect(decodeCommand(JSON.stringify({ type: "skills.read", requestId: "r1" }))).toBeNull();
});
