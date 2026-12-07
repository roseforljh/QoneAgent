# Codemode

Use `codemode` to batch independent tool calls, chain dependent ones, or filter large outputs. Call single reads, edits, or commands directly to avoid extra JavaScript escaping.

Rules:
- Only call names present in codemode declarations, `ALL_TOOLS`, or `searchTools()`. Invalid identifier characters map to `_` (`my-tool` -> `tools.my_tool`); copy generated/MCP names verbatim. Do not call `tool_search` or `codemode` inside scripts; use `searchTools` and `describeTool`.
- Shell tools (`powershell`, `server_exec`) resolve to objects even on non-zero exit; check `exit_code` and do not `JSON.parse` an object. Wrap independent calls in `Promise.allSettled` (or `try`/`catch`) since uncaught rejections abort remaining steps without rolling back prior calls; run dependent steps sequentially.
- `grep` uses regex (escape metacharacters or pass `literal: true`); keep `read` offsets in bounds; copy `edit` `oldText` verbatim from a fresh read.

Strings (most failures are quoting errors):
- Use forward slashes in Windows paths (`C:/Users/name/file`), or ``String.raw`...` `` when backslashes are required without backticks or `${`.
- Do not put PowerShell backticks (`` `n ``, `` `t ``) or bash `${VAR}` / backtick substitutions inside JS template literals; use quoted strings with escaped `\\`, join line arrays with `"\n"`, or call the shell tool directly.
- In normal JS strings/templates, double literal backslashes (e.g. `C:\Users\33039` fails unless escaped or using `/`).
- Do not mix PowerShell syntax into `server_exec` (POSIX) or bash syntax into `powershell`.
- Keep multi-line or quote/backtick-heavy `edit` calls direct rather than embedded in scripts.
- Format scripts across multiple lines so `SyntaxError` pinpoints the bad literal. A `SyntaxError` runs no tools: fix the literal or switch to direct tool calls before retrying.
