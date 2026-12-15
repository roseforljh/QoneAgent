import type { Reason } from "../execution-recorder.js";

// Only share tool semantics across models. Never replay another model's generated text,
// an error message, a command or a project-specific value as an instruction.
export function localAdvice(tool: string, reason: Reason, args: unknown, saved?: string): string | undefined {
  if (!args || typeof args !== "object" || tool === "other-tool") return;
  const { command, cwd, literal, pattern } = args as Record<string, unknown>;
  switch (reason) {
    case "regex":
      if (tool === "grep" && literal !== true && typeof pattern === "string") {
        return pattern.includes("|")
          ? "Keep | as alternation. Escape literal brackets; in JS use String.raw or double the backslashes."
          : "For plain text use literal: true. In JS preserve regex escapes with String.raw.";
      }
      if (tool === "powershell" && typeof command === "string" && /\brg(?:\.exe)?\s/i.test(command)) {
        return "Use rg -F for plain text; for regex preserve escapes through JS and PowerShell quoting.";
      }
      return;
    case "missing-path":
      if (tool === "powershell" && typeof command === "string" && /^\s*rg(?:\.exe)?\s/i.test(command) && /[\\/][^\s|;]*[*?]/.test(command)) {
        return "For rg on PowerShell, pass a real directory and put filename globs in -g.";
      }
      if (tool === "server_exec" && typeof cwd === "string" && cwd) return "Verify cwd on the SSH host, not locally or inside a container.";
      break;
    case "missing-command":
      if (tool === "powershell") return "Resolve the executable with Get-Command before retrying.";
      if (tool === "server_exec" || tool === "bash") return "Check command -v in the target environment.";
      return;
    case "db-column":
      return "Inspect the actual table columns in this database before rewriting the query.";
    case "edit-ambiguous":
      return "Include enough unchanged surrounding lines to make the edit target unique.";
    case "edit-overlap":
      return "Merge overlapping replacements into one edit against the original text.";
    case "edit-noop":
      return "newText equals the matched text, so nothing changed. Write the intended change in newText; if the file already has it, skip the edit.";
    case "edit-mismatch":
      return saved === "fresh-edit"
        ? "Re-read this file, then replace oldText with the exact current lines and keep the intended newText."
        : "Read the current file content and copy the exact target before retrying.";
    case "shell-syntax":
      if (tool === "powershell") return "Use PowerShell quoting and syntax, not Bash; avoid nested shell strings.";
      break;
    case "script-import":
      return "Check the target runtime, module path and actual exports before retrying. Use names from the source, not guesses.";
    case "script-syntax":
      if (tool === "server_exec") return "Check the remote interpreter and shell quoting. For multiline scripts use a quoted heredoc instead of nested quotes.";
      if (tool === "codemode") return "Check JS quoting; use direct tools for a single command or multiline edit.";
      break;
    case "invalid-tool-call":
      if (tool === "codemode") return "Check the tool name and argument schema with api() before retrying.";
      break;
    default:
      // Nonzero exits (including failed tests), transport, permissions and unknowns
      // are not evidence of a mistake. Do not manufacture a lesson from them.
      return;
  }
  // Older rows may contain a rule ID rather than prose. Its trigger did not match.
  if (saved && !["rg-path", "literal-local", "ssh-cwd", "codemode-path", "edit-reread"].includes(saved)) return saved.trim();
}
