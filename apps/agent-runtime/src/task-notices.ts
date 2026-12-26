import type { GoalRepo } from "@qone/database";
import type { TaskNotice } from "@qone/protocol";
import type { BackgroundShellJobs } from "./background-shell.js";
import type { PeerSessions } from "./peer-sessions.js";

/**
 * Decides when the user hears that a conversation is done. A turn is only a step:
 * background commands, a goal or another conversation can bring further ones, and a
 * turn started for another conversation is that conversation's task, not the user's.
 */
export class TaskNotices {
  /** Conversations with work the user has not been told the end of. */
  private readonly owed = new Set<string>();

  constructor(private readonly host: {
    goals: Pick<GoalRepo, "getBySession">;
    commands: Pick<BackgroundShellJobs, "hasPending" | "hasRunning" | "takeQuiet">;
    peers: Pick<PeerSessions, "expectsTurn">;
  }) {}

  /** Call as the event is emitted, before the run's cleanup delivers what is still queued. */
  observe({ type, sessionId, payload }: { type: string; sessionId?: string; payload?: unknown }): TaskNotice | undefined {
    if (!sessionId) return;
    if (type === "agent.started") {
      if (!(payload as { followUp?: boolean } | undefined)?.followUp) this.owed.add(sessionId);
      return;
    }
    if (type !== "agent.completed" && type !== "agent.failed" && type !== "agent.cancelled") return;
    if (!this.owed.has(sessionId)) return;
    const goal = this.host.goals.getBySession(sessionId);
    // Without a wake-up time the goal waits for the user.
    const goalContinues = goal?.status === "active" && (!goal.waitingReason || Boolean(goal.waitingUntil));
    const continues = goalContinues || this.host.commands.hasPending(sessionId) || this.host.peers.expectsTurn(sessionId);
    // A command left running can still end and wake the conversation for the same task.
    if (!continues && !this.host.commands.hasRunning(sessionId)) this.owed.delete(sessionId);
    if (type === "agent.cancelled") return;
    // A goal retries a failed turn, or reports itself blocked.
    if (type === "agent.failed") return goalContinues ? undefined : "failed";
    if (continues) return;
    return this.host.commands.takeQuiet(sessionId) ? "running" : "completed";
  }
}
