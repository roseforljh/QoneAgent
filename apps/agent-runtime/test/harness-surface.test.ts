import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { auditInstalledSkills, measureHarness, skillResourceRefs, validateSkillTree } from "../src/harness-surface";
import { SYSTEM_PROMPT_MODULES } from "../src/system-prompt";
import { MEMORY_GUIDANCE } from "../src/memory/memory-service";

const temp = mkdtempSync(path.join(os.tmpdir(), "qone-harness-"));
afterAll(() => rmSync(temp, { recursive: true, force: true }));

const skill = (description: string, body: string, name = "deploy-check") => `---\nname: ${name}\ndescription: ${description}\n---\n\n${body}\n`;

describe("harness surface", () => {
  test("a skill tree reports every silent failure at once", () => {
    expect(validateSkillTree("deploy-check", { "SKILL.md": skill("When deploying", "Run `python scripts/check.py` first.") })).toEqual([
      "SKILL.md names scripts/check.py but the skill does not ship that file",
    ]);
    expect(validateSkillTree("deploy-check", { "SKILL.md": skill("When deploying", "Run `python scripts/check.py`."), "scripts/check.py": "print(1)" })).toEqual([]);
    const problems = validateSkillTree("Deploy", { "SKILL.md": "---\nname: other\n---\n\n" });
    expect(problems.join("\n")).toContain("lowercase");
    expect(problems.join("\n")).toContain("must equal the directory name");
    expect(problems.join("\n")).toContain("non-empty description");
    expect(problems.join("\n")).toContain("no instructions");
    expect(validateSkillTree("x-y", {})).toEqual(["SKILL.md is missing"]);
  });

  test("only relative skill resources count as references; URLs and absolute paths do not", () => {
    expect(skillResourceRefs("See references/api.md, https://x.dev/scripts/a.py, C:/tools/scripts/b.py and /opt/scripts/c.py; run scripts/a.py twice: scripts/a.py")).toEqual([
      "references/api.md", "scripts/a.py",
    ]);
  });

  test("installed skills naming a missing helper are found, and fixing it clears the report", () => {
    const directory = path.join(temp, "skills", "deploy-check");
    mkdirSync(directory, { recursive: true });
    const file = path.join(directory, "SKILL.md");
    writeFileSync(file, skill("When deploying", "Run scripts/check.py."));
    expect(auditInstalledSkills([{ name: "deploy-check", filePath: file }])).toEqual([{ name: "deploy-check", problems: [expect.stringContaining("scripts/check.py")] }]);
    mkdirSync(path.join(directory, "scripts"));
    writeFileSync(path.join(directory, "scripts", "check.py"), "print(1)");
    // Adding the helper alone fixes it; SKILL.md is unchanged.
    expect(auditInstalledSkills([{ name: "deploy-check", filePath: file }])).toEqual([]);
  });

  test("the always-on surface is measured as one sum, largest component first", () => {
    const options = {
      customPrompt: "p".repeat(300), appendSystemPrompt: "a".repeat(100), contextFiles: [{ path: "AGENTS.md", content: "c".repeat(50) }],
      skills: [], cwd: "C:/w", sections: { tool_guidance: "t".repeat(200), execution_environment: "" },
      selectedTools: [], hiddenTools: [], toolSnippets: {}, toolGuidelines: {}, promptGuidelines: [],
    };
    const report = measureHarness(options, "x".repeat(700), 600);
    expect(report).toMatchObject({ totalBytes: 700, budget: 600, overBudget: true });
    expect(report.components.map(({ name, owner }) => [name, owner])).toEqual([
      ["preamble", "qone"], ["tool_guidance", "runtime"], ["addendum", "user"], ["project_context", "user"], ["cwd", "runtime"],
    ]);
  });

  test("Qone's own always-on rules stay within their share of the budget", () => {
    // The fixed preamble plus the per-turn memory guidance Qone adds by itself; user files are excluded.
    const own = SYSTEM_PROMPT_MODULES.map((module) => module.content).join("\n\n") + MEMORY_GUIDANCE;
    expect(Buffer.byteLength(own, "utf8")).toBeLessThanOrEqual(12 * 1024);
  });
});
