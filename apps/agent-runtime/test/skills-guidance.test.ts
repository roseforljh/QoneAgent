import { expect, test } from "bun:test";
import type { Skill } from "@earendil-works/pi-coding-agent";
// Not exported from the package root; the real assembly proves a custom "skills" section replaces Pi's in place.
import { buildSystemPrompt, normalizeBuildSystemPromptOptions } from "../node_modules/@earendil-works/pi-coding-agent/dist/core/system-prompt.js";
import { SKILLS_GUIDANCE, toolPromptContextExtension } from "../src/tool-prompt-context";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

test("a listed skill whose declared CLI is missing carries the install command", () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "qone-skill-note-"));
  try {
    const filePath = path.join(dir, "SKILL.md");
    writeFileSync(filePath, `---\nname: cli-skill\ndescription: x\nmetadata: {"openclaw":{"requires":{"bins":["qone-absent-cli"]},"install":[{"kind":"node","package":"qone-absent-cli"}]}}\n---\n\nBody\n`);
    const prompt = render(["read"], [{ ...skill("cli-skill"), filePath } as Skill]);
    expect(prompt).toContain("<description>cli-skill playbook [Needs `qone-absent-cli` (not found). Install first: `npm install -g qone-absent-cli`.]</description>");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const skill = (name: string, hidden = false) => ({
  name, description: `${name} playbook`, filePath: `C:/skills/${name}/SKILL.md`, baseDir: `C:/skills/${name}`, disableModelInvocation: hidden,
}) as unknown as Skill;

function render(selectedTools: string[], skills: Skill[], hiddenTools: string[] = []) {
  let handler: ((event: unknown) => void) | undefined;
  toolPromptContextExtension({ on: (name: string, fn: (event: unknown) => void) => { if (name === "before_agent_start") handler = fn; } } as never);
  const options = normalizeBuildSystemPromptOptions({ customPrompt: "P", cwd: "C:/w", selectedTools, hiddenTools, skills });
  handler!({ systemPromptOptions: options });
  return buildSystemPrompt(options);
}

test("skills section keeps Pi's list and placement but states when to load a skill", () => {
  const prompt = render(["read", "powershell"], [skill("browser-use"), skill("internal", true)]);
  expect(prompt.match(/<skills>/g)).toHaveLength(1);
  expect(prompt).toContain(`<skills>\n${SKILLS_GUIDANCE}\n\n<available_skills>`);
  expect(prompt).toContain("<name>browser-use</name>");
  expect(prompt).not.toContain("<name>internal</name>");
  expect(prompt).not.toContain("when the task matches its description");
  expect(prompt.indexOf("<skills>")).toBeLessThan(prompt.indexOf("<cwd>"));
  // Deterministic for the same skill set, so the cached prefix is reused across turns.
  expect(render(["read", "powershell"], [skill("browser-use")])).toBe(render(["read", "powershell"], [skill("browser-use")]));
});

test("Pi keeps its own skills section when read is not a declared tool", () => {
  expect(render(["read", "codemode"], [skill("browser-use")], ["read"])).not.toContain(SKILLS_GUIDANCE);
  expect(render(["read"], [])).not.toContain("<skills>");
});
