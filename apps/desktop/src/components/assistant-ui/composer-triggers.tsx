import { mcpAvailable } from "@qone/protocol";
import { useConversationStore } from "../../lib/conversation-context";
import { workspaceById } from "../../lib/store-indexes";
import { useEffect, useMemo, type FC } from "react";
import {
  ComposerPrimitive,
  unstable_useMentionAdapter,
  unstable_useSlashCommandAdapter,
  unstable_useTriggerPopoverScopeContext,
  type Unstable_SlashCommand,
  type TriggerMatcher,
} from "@assistant-ui/react";
import { useLocale } from "../../localization";
import { ComposerMenuItem } from "./elements/composer";
import { ComposerSlashRow, ComposerToolRow, composerSuggestionsClass, composerSuggestionsListClass, type ComposerSlashEntry, type ComposerTool } from "./composer-tools";
import type { InsertComposerCommand } from "./composer-editor-bridge";
import { bindTopPopupHeight } from "../../lib/popup-height";
import { ChevronRight } from "lucide-react";
import { groupSkills, skillGroupRepresentative } from "../../lib/skill-groups";
import { SkillIcon } from "../skills/SkillIcon";
import { CodexMcpIcon } from "../ui/CodexIcon";
import { ComposerSlashNavigation } from "./composer-slash-navigation";

// Codex's composer suggestions span their composer anchor and sit 8px above it.
const popoverClass = `${composerSuggestionsClass} absolute inset-x-0 bottom-full z-50 mb-2`;
const WHITESPACE_RE = /\s/u;
// assistant-ui's default detection plus one rule: a typed query with no suggestions
// closes the trigger, so text like "放宽为 /^[a-z]+$/i，…" neither shows an empty
// popover nor lets the popover swallow Enter/Tab/arrow keys.
const suggestionMatcher = (search: ((query: string) => readonly unknown[]) | undefined): TriggerMatcher => (text, char, cursor) => {
  const before = text.slice(0, cursor);
  for (let i = before.length - 1; i >= 0; i--) {
    if (WHITESPACE_RE.test(before[i]!)) return null;
    if (!before.startsWith(char, i) || (i > 0 && !WHITESPACE_RE.test(before[i - 1]!))) continue;
    const query = before.slice(i + char.length);
    return query && search && search(query).length === 0 ? null : { query, offset: i, endOffset: cursor };
  }
  return null;
};
const TriggerPopoverState: FC<{ onStateChange: (open: boolean) => void }> = ({ onStateChange }) => {
  const { open } = unstable_useTriggerPopoverScopeContext();
  useEffect(() => onStateChange(open), [onStateChange, open]);
  return null;
};

export const ComposerTriggers: FC<{
  tools: readonly ComposerTool[];
  suspended?: boolean;
  onToolSelect: (tool: ComposerTool, options?: { atOffset?: number }) => void;
  readTriggerOffset?: (char: string) => number | undefined;
  restoreCursorOffset?: (offset: number) => void;
  onCommandSelect: InsertComposerCommand;
  onMentionStateChange: (open: boolean) => void;
  onSlashStateChange: (open: boolean) => void;
}> = ({ tools, suspended, onToolSelect, readTriggerOffset, restoreCursorOffset, onCommandSelect, onMentionStateChange, onSlashStateChange }) => {
  const { t } = useLocale();
  const send = useConversationStore((state) => state.send);
  const connected = useConversationStore((state) => state.connected);
  const skills = useConversationStore((state) => state.skills);
  const mcpServers = useConversationStore((state) => state.mcpServers);
  const currentWorkspaceId = useConversationStore((state) => state.currentWorkspaceId);
  const draftWorkspaceId = useConversationStore((state) => state.draftWorkspaceId);
  const currentSessionId = useConversationStore((state) => state.currentSessionId);
  const workspaceId = currentSessionId ? currentWorkspaceId : draftWorkspaceId ?? currentWorkspaceId;
  const workspacePath = useConversationStore((state) => workspaceById(state.workspaces, workspaceId)?.path);
  const compactTool = tools.find((tool) => tool.id === "compact");
  const slashEntries = useMemo<ComposerSlashEntry[]>(() => [
    ...(connected && workspacePath ? skills.filter((skill) => skill.enabled !== false).map((skill) => ({ id: `skill:${skill.id}`, label: `/skill:${skill.name}`, description: skill.description, kind: "skill" as const, skill })) : []),
    ...(connected && workspacePath ? mcpServers.filter((server) => mcpAvailable(server) && (server.toolCount ?? 0) > 0).map((server) => ({
      id: `mcp:${server.id}`, label: server.name, description: `${server.toolCount} ${t("mcp.tools")}`,
      kind: "mcp" as const, serverId: server.id, icon: CodexMcpIcon,
    })) : []),
    ...(compactTool ? [{ id: "compact", label: `/compact`, description: compactTool.description, kind: "action" as const, tool: compactTool, icon: compactTool.icon }] : []),
  ], [compactTool, connected, mcpServers, skills, t, workspacePath]);
  const slashCommands = useMemo<Unstable_SlashCommand[]>(() => slashEntries.map((entry) => ({
    id: entry.id,
    label: entry.label,
    description: entry.description,
    execute: () => {
      const atOffset = readTriggerOffset?.("/");
      setTimeout(() => {
        if (entry.kind === "skill") onCommandSelect({ kind: "skill", name: entry.skill.name }, { atOffset });
        else if (entry.kind === "mcp") onCommandSelect({ kind: "mcp", serverId: entry.serverId }, { atOffset });
        else onToolSelect(entry.tool);
      }, 0);
    },
  })), [onCommandSelect, onToolSelect, readTriggerOffset, slashEntries]);
  const mentions = useMemo(() => tools.map((tool) => ({
    id: tool.id,
    type: "qone-tool",
    label: tool.label,
    description: tool.description,
  })), [tools]);
  const mention = unstable_useMentionAdapter({ items: mentions, includeModelContextTools: false });
  const slash = unstable_useSlashCommandAdapter({ commands: slashCommands, removeOnExecute: true });
  const skillGroups = useMemo(() => groupSkills(connected && workspacePath ? skills.filter((skill) => skill.enabled !== false) : []), [connected, workspacePath, skills]);
  const slashAdapter = useMemo(() => ({
    ...slash.adapter,
    categories: () => [
      ...skillGroups.map((group) => ({ id: group.id, label: group.packaged ? `/${group.name}` : `/skill:${group.name}` })),
      ...slashEntries.filter((entry) => entry.kind !== "skill").map((entry) => ({ id: entry.id, label: entry.label })),
    ],
    categoryItems: (id: string) => {
      const group = skillGroups.find((item) => item.id === id);
      const items = slash.adapter.search!("");
      return group ? items.filter((item) => group.skills.some((skill) => item.id === `skill:${skill.id}`)) : items.filter((item) => item.id === id);
    },
  }), [slash.adapter, skillGroups, slashEntries]);
  const mentionMatcher = useMemo(() => suggestionMatcher(mention.adapter.search), [mention.adapter]);
  const slashMatcher = useMemo(() => suggestionMatcher(slashAdapter.search), [slashAdapter]);

  useEffect(() => {
    if (!connected) return;
    if (workspacePath) void send({ type: "skills.list", requestId: crypto.randomUUID(), cwd: workspacePath });
  }, [connected, send, workspacePath]);

  useEffect(() => {
    if (slashEntries.length === 0) onSlashStateChange(false);
  }, [onSlashStateChange, slashEntries.length]);

  return <>
    <ComposerPrimitive.Unstable_TriggerPopover ref={bindTopPopupHeight} char="@" matcher={mentionMatcher} adapter={suspended ? undefined : mention.adapter} className={`${popoverClass} max-h-[min(15rem,50dvh,var(--q-popup-available-height,100dvh))]`} aria-label={t("composer.openTools")}>
      <TriggerPopoverState onStateChange={onMentionStateChange} />
      <ComposerPrimitive.Unstable_TriggerPopover.Action
        removeOnExecute
        onExecute={(item) => {
          const tool = tools.find((entry) => entry.id === item.id);
          if (!tool) return;
          // removeOnExecute 会通过 SyncPlugin 重建文本并把光标移到末尾，先同步记录 `@` 原位偏移再原地插入。
          const atOffset = readTriggerOffset?.("@");
          if (tool.id === "attachment" || tool.id === "folder") {
            onToolSelect(tool);
            if (atOffset !== undefined) setTimeout(() => restoreCursorOffset?.(atOffset), 0);
          } else if (tool.id === "goal") {
            onToolSelect(tool, atOffset !== undefined ? { atOffset } : undefined);
            if (atOffset !== undefined) setTimeout(() => restoreCursorOffset?.(atOffset), 0);
          } else {
            setTimeout(() => onToolSelect(tool, atOffset !== undefined ? { atOffset } : undefined), 0);
          }
        }}
      />
      <div className={composerSuggestionsListClass}>
        <ComposerPrimitive.Unstable_TriggerPopoverItems className="flex flex-col">
          {(items) => items.map((item) => {
            const tool = tools.find((entry) => entry.id === item.id);
            return tool && <ComposerPrimitive.Unstable_TriggerPopoverItem key={item.id} item={item} asChild>
              <ComposerMenuItem className="q-composer-tool-option" onMouseDown={(event) => event.preventDefault()}>
                <ComposerToolRow tool={tool} />
              </ComposerMenuItem>
            </ComposerPrimitive.Unstable_TriggerPopoverItem>;
          })}
        </ComposerPrimitive.Unstable_TriggerPopoverItems>
      </div>
    </ComposerPrimitive.Unstable_TriggerPopover>

    {slashEntries.length > 0 && <ComposerPrimitive.Unstable_TriggerPopover ref={bindTopPopupHeight} char="/" matcher={slashMatcher} adapter={suspended ? undefined : slashAdapter} className={`${popoverClass} max-h-[min(24rem,50dvh,var(--q-popup-available-height,100dvh))]`} aria-label={t("composer.slashCommands")}>
      <TriggerPopoverState onStateChange={onSlashStateChange} />
      <ComposerPrimitive.Unstable_TriggerPopover.Action {...slash.action} />
      <div className={composerSuggestionsListClass}>
        <ComposerSlashNavigation groups={skillGroups} entries={slashEntries} />
        <ComposerPrimitive.Unstable_TriggerPopoverCategories>
          {(categories) => categories.map((category) => {
            const group = skillGroups.find((item) => item.id === category.id);
            const entry = slashEntries.find((item) => item.id === category.id);
            return <ComposerPrimitive.Unstable_TriggerPopoverCategoryItem key={category.id} categoryId={category.id} asChild>
              <ComposerMenuItem className="q-composer-tool-option" onMouseDown={(event) => event.preventDefault()}>
                {group?.packaged ? <>
                  <SkillIcon skill={skillGroupRepresentative(group)} className="q-composer-tool-icon size-4 shrink-0" />
                  <span className="q-composer-tool-copy"><strong>{category.label}</strong><small>{t("skills.package.count", { count: group.skills.length })}</small></span><ChevronRight size={14} />
                </> : entry && <ComposerSlashRow entry={entry} />}
              </ComposerMenuItem>
            </ComposerPrimitive.Unstable_TriggerPopoverCategoryItem>;
          })}
        </ComposerPrimitive.Unstable_TriggerPopoverCategories>
        <ComposerPrimitive.Unstable_TriggerPopoverItems>
          {(items) => items.map((item) => {
            const entry = slashEntries.find((candidate) => candidate.id === item.id);
            return entry && <ComposerPrimitive.Unstable_TriggerPopoverItem key={item.id} item={item} asChild>
              <ComposerMenuItem className="q-composer-tool-option" onMouseDown={(event) => event.preventDefault()}>
                <ComposerSlashRow entry={entry} />
              </ComposerMenuItem>
            </ComposerPrimitive.Unstable_TriggerPopoverItem>;
          })}
        </ComposerPrimitive.Unstable_TriggerPopoverItems>
      </div>
    </ComposerPrimitive.Unstable_TriggerPopover>}
  </>;
};
