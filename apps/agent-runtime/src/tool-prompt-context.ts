import { formatSkillsForPrompt, type ExtensionFactory } from "@earendil-works/pi-coding-agent";
import { CODEMODE_HELPERS, repairStoredHelper } from "./codemode-helpers.js";
import { skillAvailabilityNote } from "./skill-dependencies.js";

/** Pi's header only says to load a skill "when the task matches", so models rarely open one.
 * Same list and placement, stronger trigger; static per skill set, so the prompt cache holds. */
export const SKILLS_GUIDANCE = [
  "Skills are task playbooks. Check this list before acting and again whenever the work moves to a new kind of step (browser work, commit, deploy, review).",
  "If the user names a skill or the task or current step clearly matches a description, read that SKILL.md with the read tool before the first related action and follow it; open only the referenced files you need. Use the smallest set of skills that covers the work.",
  "If a skill cannot run here (missing CLI, other OS or shell), say so in one line and take the next-best route.",
  "Resolve relative paths against the skill's directory (parent of SKILL.md). Use absolute paths in tool calls.",
].join("\n");

function skillsSection(skills: Parameters<typeof formatSkillsForPrompt>[0]): string {
  // A skill whose CLI is missing says so in its entry, so the model installs it instead of failing or skipping it.
  const listed = formatSkillsForPrompt(skills.map((skill) => {
    const note = skillAvailabilityNote(skill.filePath);
    return note ? { ...skill, description: `${skill.description} [${note}]` } : skill;
  }), "read");
  const start = listed.indexOf("<available_skills>");
  return start < 0 ? "" : `${SKILLS_GUIDANCE}\n\n${listed.slice(start)}`;
}

const CODEMODE_LITERAL_GUIDANCE = "Use `/` in Windows drive paths (e.g. `C:/work/file`), or `String.raw` tagged templates for literal backslashes in paths and shell commands.";

/** Pi omits its default tool guidance when a custom preamble is supplied.
 * Keep tool-owned instructions in a variable section after Qone's fixed prefix;
 * Codemode's own rules live in the fixed prefix (system-prompts/09-codemode.md). */
export const toolPromptContextExtension: ExtensionFactory = (pi) => {
  pi.on("before_agent_start", ({ systemPromptOptions: options }) => {
    const snippets = options.selectedTools.flatMap((name) => {
      const snippet = options.toolSnippets[name]?.trim();
      return snippet ? [`- ${name}: ${snippet}`] : [];
    });
    const guidelines = [...new Set(options.selectedTools.flatMap((name) => options.toolGuidelines[name] ?? []))];
    if (options.selectedTools.includes("codemode")) guidelines.push(CODEMODE_HELPERS);
    options.sections.tool_guidance = [
      ...snippets,
      ...guidelines.map((rule) => `- ${rule}`),
    ].join("\n");
    // A custom section replaces Pi's own "skills" section in place; only when Pi would render it with the read tool.
    const declared = options.selectedTools.filter((name) => !options.hiddenTools.includes(name));
    const skills = declared.includes("read") ? skillsSection(options.skills) : "";
    if (skills) options.sections.skills = skills;
  });

  pi.on("tool_call", (event) => {
    if (event.toolName === "codemode" && typeof event.input.code === "string") {
      event.input.code = repairStoredHelper(event.input.code);
    }
  });

  pi.on("tool_result", (event) => {
    if (event.toolName !== "codemode" || !event.isError) return;
    const calls = (event.details as { calls?: unknown[] } | undefined)?.calls;
    if (!Array.isArray(calls) || calls.length !== 0) return;
    // QuickJS escape SyntaxErrors are surfaced in Pi's Script error block, not as shell errors.
    if (!event.content.some((part) => part.type === "text" && /^Script error:\r?\nSyntaxError:[^\r\n]*\bescape\b/im.test(part.text))) return;
    return {
      content: [...event.content, {
        type: "text",
        text: `Fix the JavaScript string before retrying; no shell or file tool ran. ${CODEMODE_LITERAL_GUIDANCE} For a single command, call the shell tool directly when available.`,
      }],
      structuredContent: event.structuredContent,
    };
  });
};
