// Keep the persisted message in editor order. Only the runtime needs a leading
// slash command. Code samples and quoted text must never select tools.
const DIRECTIVES = /```[\s\S]*?(?:```|$)|`[^`\r\n]+`|<selected-text>(?:[^\\<\r\n]|\\.)*<\/selected-text>|(?:^|\n)> [^\r\n]*|:qone-command\[((?:skill|mcp):[^\]\s]+)\]|(:qone-tool\[[^\]\r\n]*\]\{name=qone-goal\})/gu;

export function composerRuntimePrompt(message: string): { text: string; goal: boolean } {
  if (!message.includes(":qone-")) return { text: message, goal: false };
  let command: string | undefined;
  let goal = false;
  let offset = 0;
  let text = "";
  for (const match of message.matchAll(DIRECTIVES)) {
    if (match[1] && !command) command = match[1];
    else if (match[2]) goal = true;
    else continue;
    text += message.slice(offset, match.index);
    offset = match.index + match[0].length;
    if (message[offset] === " " && (!text || /\s$/u.test(text))) offset++;
  }
  if (!offset) return { text: message, goal: false };
  text = (text + message.slice(offset)).trim();
  return { text: command ? `/${command}${text ? ` ${text}` : ""}` : text, goal };
}

export function parseMcpCommand(message: string): { serverId: string; text: string } | undefined {
  const text = message.trimStart();
  const match = /^\/mcp:([^\s]+)(?:\s+|$)/u.exec(text);
  if (!match) return undefined;
  try {
    const serverId = decodeURIComponent(match[1]!);
    return serverId ? { serverId, text: text.slice(match[0].length).trimStart() } : undefined;
  } catch {
    return undefined;
  }
}
