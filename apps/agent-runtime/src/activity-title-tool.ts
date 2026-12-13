import { Type } from "typebox";
import type { ToolDefinition } from "@earendil-works/pi-coding-agent";
import { ACTIVITY_TITLE_MAX_LENGTH, ACTIVITY_TITLE_TOOL, activityTitleFromArgs } from "@qone/protocol";

/** Progress metadata only: no file, network, permission, or task-state mutation. */
export function createActivityTitleTool(): ToolDefinition {
  return {
    name: ACTIVITY_TITLE_TOOL,
    label: "Describe execution stage",
    description: "When the stage purpose changes, give a short heading in the user's language describing the work, not unverified results or tool names. Include this with the first work tool in the same response; never spend a separate turn on a heading.",
    parameters: Type.Object({ title: Type.String({ minLength: 1, maxLength: ACTIVITY_TITLE_MAX_LENGTH }) }),
    execute: async (_id, args) => {
      const title = activityTitleFromArgs(args);
      if (!title) throw new Error("Execution stage title must be a short, non-empty phrase.");
      return { content: [{ type: "text", text: JSON.stringify({ title }) }], details: {} };
    },
  };
}
