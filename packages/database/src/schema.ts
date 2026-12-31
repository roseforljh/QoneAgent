import { sqliteTable, text, integer, index, primaryKey } from "drizzle-orm/sqlite-core";
import { packedText } from "./packed-text.js";

export const sessions = sqliteTable(
  "sessions",
  {
    id: text("id").primaryKey(),
    title: text("title").notNull().default("New session"),
    workspaceId: text("workspace_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    lastUserMessageAt: integer("last_user_message_at").notNull(),
  },
  (t) => [index("idx_sessions_workspace").on(t.workspaceId), index("idx_sessions_updated").on(t.updatedAt)]
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    runId: text("run_id"),
    role: text("role").notNull(), // user | assistant | system | tool
    content: text("content").notNull(),
    quote: text("quote"), // JSON: selected text annotation metadata
    communication: text("communication"), // JSON: structured agent sender and recipient
    parts: packedText("parts"), // ordered visible Pi assistant parts; null for legacy messages
    rawMessage: packedText("raw_message"), // JSON: native Pi transcript messages for restart fidelity
    attachments: text("attachments"),
    model: text("model"),
    goalId: text("goal_id"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("idx_messages_session").on(t.sessionId), index("idx_messages_session_created").on(t.sessionId, t.createdAt)]
);

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    // created | running | waiting_approval | paused | completed | failed | cancelled | interrupted
    status: text("status").notNull().default("created"),
    startedAt: integer("started_at"),
    completedAt: integer("completed_at"),
    error: text("error"),
    model: text("model"),
    origin: text("origin").notNull().default("manual"),
    goalId: text("goal_id"),
    goalEpoch: integer("goal_epoch"),
    finalizationAuthorized: integer("finalization_authorized", { mode: "boolean" }).notNull().default(false),
  },
  (t) => [index("idx_runs_session").on(t.sessionId)]
);

export const subagentRuns = sqliteTable("subagent_runs", {
  runId: text("run_id").primaryKey().references(() => runs.id, { onDelete: "cascade" }),
  parentSessionId: text("parent_session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  parentRunId: text("parent_run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  parentSubagentId: text("parent_subagent_id"),
  depth: integer("depth").notNull().default(0),
  toolCallId: text("tool_call_id").notNull(),
  executionSessionId: text("execution_session_id"),
  // Legacy rows were created before foreground/background was persisted;
  // treat them as background so a completed child is still observable.
  background: integer("background", { mode: "boolean" }).notNull().default(true),
  profileId: text("profile_id"),
  mediaAttachment: text("media_attachment"),
  title: text("title").notNull(),
  task: text("task").notNull(),
  model: text("model"),
  permissionMode: text("permission_mode"),
  tools: text("tools"),
  serverIds: text("server_ids"),
  content: text("content").notNull().default(""),
  parts: packedText("parts").notNull().default("[]"),
  turnCount: integer("turn_count").notNull().default(1),
  retryCount: integer("retry_count").notNull().default(0),
  requiredBeforeFinal: integer("required_before_final", { mode: "boolean" }).notNull().default(true),
  failureKind: text("failure_kind"),
  dependencyState: text("dependency_state").notNull().default("pending"),
  completionAcknowledged: integer("completion_acknowledged", { mode: "boolean" }).notNull().default(false),
  workflowId: text("workflow_id"),
  workflowStepId: text("workflow_step_id"),
  dependsOn: text("depends_on"),
  contextMode: text("context_mode").notNull().default("snapshot"),
  contextMessageCount: integer("context_message_count").notNull().default(0),
  tokenUsage: text("token_usage"),
}, (t) => [index("idx_subagent_runs_parent").on(t.parentSessionId, t.parentRunId), index("idx_subagent_runs_parent_run").on(t.parentRunId)]);

export const subagentNotifications = sqliteTable("subagent_notifications", {
  id: text("id").primaryKey(),
  sessionId: text("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
  subagentRunId: text("subagent_run_id").notNull().references(() => subagentRuns.runId, { onDelete: "cascade" }),
  version: integer("version").notNull().default(1),
  kind: text("kind").notNull(), // completed | failed | cancelled | interrupted
  status: text("status").notNull().default("pending"), // pending | delivered | acknowledged
  title: text("title").notNull(),
  summaryPreview: text("summary_preview"),
  createdAt: integer("created_at").notNull(),
  deliveredAt: integer("delivered_at"),
  acknowledgedAt: integer("acknowledged_at"),
}, (t) => [
  index("idx_subagent_notifications_session_status").on(t.sessionId, t.status),
  index("idx_subagent_notifications_run").on(t.subagentRunId),
]);

export const subagentMessages = sqliteTable("subagent_messages", {
  id: text("id").primaryKey(),
  subagentRunId: text("subagent_run_id").notNull().references(() => subagentRuns.runId, { onDelete: "cascade" }),
  sequence: integer("sequence").notNull(),
  role: text("role").notNull(),
  content: text("content").notNull(),
  parts: packedText("parts"),
  rawMessage: packedText("raw_message"),
  communication: text("communication"),
  createdAt: integer("created_at").notNull(),
}, (t) => [index("idx_subagent_messages_run").on(t.subagentRunId, t.sequence)]);

export const toolCalls = sqliteTable(
  "tool_calls",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    toolName: text("tool_name").notNull(),
    arguments: text("arguments"), // JSON
    resultSummary: packedText("result_summary"),
    // queued | running | success | failed | cancelled | waiting_approval
    status: text("status").notNull().default("queued"),
    startedAt: integer("started_at"),
    completedAt: integer("completed_at"),
    durationMs: integer("duration_ms"),
    parentToolCallId: text("parent_tool_call_id"),
    serverOperation: text("server_operation"), // resolved target snapshot, JSON
  },
  (t) => [index("idx_tool_calls_run").on(t.runId)]
);

export const workspaces = sqliteTable("workspaces", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  path: text("path").notNull().unique(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const artifacts = sqliteTable(
  "artifacts",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id")
      .notNull()
      .references(() => sessions.id, { onDelete: "cascade" }),
    runId: text("run_id"),
    type: text("type").notNull(),
    name: text("name").notNull(),
    path: text("path").notNull(),
    mimeType: text("mime_type"),
    size: integer("size"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_artifacts_session").on(t.sessionId)]
);

export const settings = sqliteTable("settings", {
  key: text("key").primaryKey(),
  value: text("value").notNull(), // JSON
  updatedAt: integer("updated_at").notNull(),
});

export const turns = sqliteTable(
  "turns",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    sequence: integer("sequence").notNull(),
    status: text("status").notNull().default("running"),
    startedAt: integer("started_at").notNull(),
    completedAt: integer("completed_at"),
  },
  (t) => [index("idx_turns_run").on(t.runId)]
);

export const plugins = sqliteTable("plugins", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  version: text("version").notNull(),
  manifest: text("manifest").notNull(),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at").notNull(),
});

export const pluginPermissions = sqliteTable(
  "plugin_permissions",
  {
    pluginId: text("plugin_id")
      .notNull()
      .references(() => plugins.id, { onDelete: "cascade" }),
    permission: text("permission").notNull(),
    decision: text("decision").notNull().default("ask"),
  },
  (t) => [
    primaryKey({ columns: [t.pluginId, t.permission] }),
    index("idx_plugin_permissions_plugin").on(t.pluginId),
  ]
);

export const skills = sqliteTable("skills", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  path: text("path").notNull().unique(),
  description: text("description"),
  enabled: integer("enabled", { mode: "boolean" }).notNull().default(true),
  updatedAt: integer("updated_at").notNull(),
});

export const events = sqliteTable(
  "events",
  {
    eventId: text("event_id").primaryKey(),
    sessionId: text("session_id"),
    runId: text("run_id"),
    sequence: integer("sequence").notNull().unique(),
    type: text("type").notNull(),
    timestamp: integer("timestamp").notNull(),
    payload: text("payload").notNull(),
  },
  (t) => [index("idx_events_session_sequence").on(t.sessionId, t.sequence)]
);

export const goals = sqliteTable(
  "goals",
  {
    id: text("id").primaryKey(),
    sessionId: text("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
    objective: text("objective").notNull(),
    status: text("status").notNull().default("active"),
    waitingReason: text("waiting_reason"),
    waitingUntil: integer("waiting_until"),
    stopReason: text("stop_reason"),
    runOptions: text("run_options"),
    epoch: integer("epoch").notNull().default(1),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("idx_goals_session").on(t.sessionId)],
);

// 团队模式：实体以协议 JSON 存于 data 列，建表与查询见 team-repo.ts。
export const teamBots = sqliteTable("team_bots", {
  id: text("id").primaryKey(),
  data: text("data").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const teamGroups = sqliteTable("team_groups", {
  id: text("id").primaryKey(),
  data: text("data").notNull(),
  createdAt: integer("created_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
});

export const teamMessages = sqliteTable("team_messages", {
  id: text("id").primaryKey(),
  groupId: text("group_id").notNull().references(() => teamGroups.id, { onDelete: "cascade" }),
  data: text("data").notNull(),
  createdAt: integer("created_at").notNull(),
}, (t) => [index("idx_team_messages_group").on(t.groupId, t.createdAt)]);

export const teamRuns = sqliteTable("team_runs", {
  id: text("id").primaryKey(),
  groupId: text("group_id").notNull().references(() => teamGroups.id, { onDelete: "cascade" }),
  status: text("status").notNull(),
  data: text("data").notNull(),
  startedAt: integer("started_at").notNull(),
  updatedAt: integer("updated_at").notNull(),
}, (t) => [index("idx_team_runs_group").on(t.groupId, t.startedAt)]);

export const goalEvents = sqliteTable(
  "goal_events",
  {
    id: text("id").primaryKey(),
    goalId: text("goal_id").notNull().references(() => goals.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull().references(() => sessions.id, { onDelete: "cascade" }),
    runId: text("run_id"),
    type: text("type").notNull(),
    payload: text("payload").notNull().default("{}"),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("idx_goal_events_goal").on(t.goalId, t.createdAt), index("idx_goal_events_session").on(t.sessionId)],
);
