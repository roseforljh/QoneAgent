import type { FC } from "react";
import type { GoalInfo } from "@qone/protocol";
import pauseIcon from "../../assets/codex-icons/circle-pause-light-16.svg";
import playIcon from "../../assets/codex-icons/circle-play-light-16.svg";
import trashIcon from "../../assets/codex-icons/trash-light-16.svg";
import { useConversationStore } from "../../lib/conversation-context";
import { useLocale } from "../../localization";
import { Button } from "../ui/Button";
import { CodexIcon, CodexTargetIcon } from "../ui/CodexIcon";
import { TooltipIconButton } from "./tooltip-icon-button";
import "./composer-queue.css";

type GoalVisualStatus = "active" | "waiting" | "paused" | "blocked" | "complete";

function goalVisualStatus(goal: GoalInfo): GoalVisualStatus {
  if (goal.waitingReason) return "waiting";
  if (goal.status === "active") return "active";
  if (goal.status === "paused") return "paused";
  if (goal.status === "blocked") return "blocked";
  return "complete";
}

/** 贴合在输入框顶部（队列上方）的目标状态托盘，沿用队列的 Codex 抽屉结构并按目标状态呈现专属强调色。 */
export const ComposerGoalBar: FC = () => {
  const { t } = useLocale();
  const goal = useConversationStore((state) => state.goal);
  const pause = useConversationStore((state) => state.pauseGoal);
  const resume = useConversationStore((state) => state.resumeGoal);
  const clear = useConversationStore((state) => state.clearGoal);
  // 对齐 Codex 26.1215：目标完成后不再占用输入框上方空间，仅展示未完成态目标栏。
  if (!goal || goal.status === "complete") return null;

  const visualStatus = goalVisualStatus(goal);
  const statusLabel = visualStatus === "waiting"
    ? t("goal.waiting")
    : visualStatus === "active"
      ? t("goal.active")
      : visualStatus === "paused"
        ? t("goal.paused")
        : visualStatus === "blocked"
          ? t("goal.blocked")
          : t("goal.complete");
  const canPause = goal.status === "active" && !goal.waitingReason;
  const canResume = goal.status === "paused" || goal.status === "blocked" || Boolean(goal.waitingReason);
  const detail = goal.waitingReason ?? goal.stopReason;
  const tooltip = detail ? `${goal.objective}\n${detail}` : goal.objective;

  return (
    <div
      className="q-composer-rail q-composer-goal-rail"
      data-composer-rail
      data-composer-goal-rail
      data-goal-status={visualStatus}
      data-composer-rail-placement="above"
      role="status"
    >
      <div className="q-composer-rail-item q-composer-goal-rail-item" data-composer-rail-item>
        <div className="q-composer-goal-row flex min-w-0 items-center justify-between gap-2 px-2.5 py-0.5 text-sm">
          <div className="flex min-h-7 min-w-0 flex-1 items-center gap-2" title={tooltip}>
            <CodexTargetIcon className="q-composer-goal-icon size-4 shrink-0" />
            <span className="q-composer-goal-badge inline-flex shrink-0 items-center gap-1.5 rounded-full px-2 py-0.5 text-[11px] font-medium leading-4 select-none">
              <span className="q-composer-goal-dot" aria-hidden="true" />
              <span>Goal · {statusLabel}</span>
            </span>
            <span className="min-w-0 flex-1 truncate text-[13px] leading-6 text-foreground/85 select-none">
              {goal.objective}
            </span>
          </div>
          <div className="q-composer-goal-actions flex shrink-0 items-center gap-1 text-muted-foreground">
            {canPause && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={t("goal.pause")}
                aria-label={t("goal.pause")}
                onClick={() => pause()}
                className="q-composer-goal-action h-7 w-auto gap-1 rounded-lg px-1.5 text-xs font-normal text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              >
                <CodexIcon src={pauseIcon} className="size-4 shrink-0" />
                <span>{t("goal.pause")}</span>
              </Button>
            )}
            {canResume && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                title={t("goal.resume")}
                aria-label={t("goal.resume")}
                onClick={() => resume()}
                className="q-composer-goal-action h-7 w-auto gap-1 rounded-lg px-1.5 text-xs font-normal text-muted-foreground transition-colors hover:bg-foreground/10 hover:text-foreground"
              >
                <CodexIcon src={playIcon} className="size-4 shrink-0" />
                <span>{t("goal.resume")}</span>
              </Button>
            )}
            <TooltipIconButton
              type="button"
              tooltip={t("goal.clear")}
              onClick={() => clear()}
              className="size-7 rounded-lg text-muted-foreground transition-colors hover:text-foreground"
            >
              <CodexIcon src={trashIcon} className="size-4" />
            </TooltipIconButton>
          </div>
        </div>
      </div>
    </div>
  );
};
