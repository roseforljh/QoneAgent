import { useConversationStore } from "../../lib/conversation-context";
import { motion } from "motion/react";
import { useMemo } from "react";
import { useLocale } from "../../localization";
import { openRunChanges } from "../../lib/run-changes-navigation";
import { createRunMessagesSelector, createRunToolsSelector } from "../../lib/store-indexes";
import { ChangeCounts } from "./elements/change-counts";
import { collectRunFileChanges } from "./run-file-changes";
import type { ChatMessage, ToolCall } from "../../store";

const EMPTY_CALLS: readonly ToolCall[] = [];
const EMPTY_MESSAGES: readonly ChatMessage[] = [];

/** Codex-style current-run summary shown directly above the composer. */
export function RunFileChangesSummary() {
  const { t } = useLocale();
  const sessionId = useConversationStore((state) => state.currentSessionId);
  const activeRunId = useConversationStore((state) => state.activeRunId);
  const running = useConversationStore((state) => state.running);
  const selectRunTools = useMemo(createRunToolsSelector, []);
  const selectRunMessages = useMemo(createRunMessagesSelector, []);
  // 仅在运行期间订阅当前 activeRunId 的工具与消息，空闲或历史轮次变化零重算。
  const calls = useConversationStore((state) => running && activeRunId ? selectRunTools(state.toolCalls, activeRunId) : EMPTY_CALLS);
  const messages = useConversationStore((state) => running && activeRunId ? selectRunMessages(state.messages, activeRunId) : EMPTY_MESSAGES);
  const changes = useMemo(() => running && activeRunId ? collectRunFileChanges(activeRunId, calls, messages) : undefined, [running, activeRunId, calls, messages]);

  if (!sessionId || !running || !activeRunId || !changes?.nodes.length) return null;

  const openChanges = () => openRunChanges({ sessionId, runId: activeRunId, changes });
  const label = t("chat.filesChanged", { count: changes.nodes.length });

  return (
    <div data-slot="run-file-changes-summary" className="mx-auto mb-2 flex w-full q-thread-content min-w-0 justify-center">
      <motion.div
        layout
        initial={{ opacity: 0, y: 4, scale: 0.97 }}
        animate={{ opacity: 1, y: 0, scale: 1 }}
        transition={{ type: "spring", stiffness: 500, damping: 35 }}
        className="relative w-fit max-w-full min-w-0 overflow-hidden rounded-3xl"
      >
        <button
          type="button"
          aria-label={t("chat.viewChangedFiles")}
          title={label}
          onClick={openChanges}
          className="flex w-max max-w-full min-w-0 items-center gap-2 rounded-3xl border border-border/80 bg-secondary px-3 py-1.5 text-sm text-foreground transition-colors hover:bg-accent focus-visible:outline-2 focus-visible:outline-ring"
        >
          <span className="truncate">{label}</span>
          <ChangeCounts additions={changes.totalAdditions} deletions={changes.totalDeletions} />
        </button>
      </motion.div>
    </div>
  );
}
