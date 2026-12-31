import { mkdirSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { drizzleSqlite, SqliteClient } from "./sqlite-client.js";
import * as schema from "./schema.js";

export * from "./repos.js";
import { migrateTeamTables } from "./team-repo.js";
export * from "./config-file.js";
export { PeerHistoryRepo } from "./peer-history-repo.js";
export {
  sessions,
  messages,
  runs,
  subagentRuns,
  subagentNotifications,
  subagentMessages,
  turns,
  toolCalls,
  workspaces,
  artifacts,
  plugins,
  pluginPermissions,
  skills,
  settings,
  events,
  goals,
  goalEvents,
  teamBots,
  teamGroups,
  teamMessages,
  teamRuns,
} from "./schema.js";

export type Db = ReturnType<typeof openDb>;

export { SqliteClient } from "./sqlite-client.js";
export { backupDatabase, databaseFile, isHistoryPacked, packHistory, purgeDeletedSessions, releaseFreePages, sessionStorageBytes } from "./maintenance.js";
export { unpackText } from "./packed-text.js";

export interface SqliteDriver {
  open(path: string): DatabaseSync;
}

/** Node's built-in SQLite; Bun implements the same module for tests. */
export const nodeSqliteDriver: SqliteDriver = {
  open: (path) => new DatabaseSync(path),
};

export function openDb(path: string, driver: SqliteDriver = nodeSqliteDriver) {
  return openDatabase(path, driver, migrate);
}


function openDatabase(path: string, driver: SqliteDriver, initialize: (sqlite: SqliteClient) => void) {
  const dir = path.replace(/[/\\][^/\\]+$/, "");
  if (dir && dir !== path) mkdirSync(dir, { recursive: true });
  const sqlite = new SqliteClient(driver.open(path));
  sqlite.exec("PRAGMA journal_mode = WAL;");
  sqlite.exec("PRAGMA synchronous = NORMAL;");
  sqlite.exec("PRAGMA foreign_keys = ON;");
  sqlite.exec("PRAGMA busy_timeout = 5000;");
  // 适度页缓存（12MB）并将临时排序放入内存，兼顾大库读性能与原生堆内存上限。
  sqlite.exec("PRAGMA cache_size = -12000;");
  sqlite.exec("PRAGMA temp_store = MEMORY;");
  // Windows 下强杀子进程后 mmap 文件映射释放存在延迟，易引发目录清理 EBUSY，仅在非 Windows 启用。
  if (process.platform !== "win32") sqlite.exec("PRAGMA mmap_size = 268435456;");
  initialize(sqlite);
  return drizzleSqlite(sqlite, schema);
}

export function closeDb(db: Db) {
  db.$client.close();
}

// Bootstrap migration mirrors drizzle/0000_initial.sql plus later schema changes.
// Keeping this small fallback makes first launch self-contained.
function migrate(sqlite: SqliteClient) {
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL DEFAULT 'New session',
      workspace_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_user_message_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_workspace ON sessions(workspace_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_updated ON sessions(updated_at);

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      quote TEXT,
      communication TEXT,
      parts TEXT,
      raw_message TEXT,
      attachments TEXT,
      model TEXT,
      goal_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
    CREATE INDEX IF NOT EXISTS idx_messages_session_created ON messages(session_id, created_at);

    CREATE TABLE IF NOT EXISTS runs (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      status TEXT NOT NULL DEFAULT 'created',
      started_at INTEGER,
      completed_at INTEGER,
      error TEXT,
      origin TEXT NOT NULL DEFAULT 'manual',
      goal_id TEXT,
      goal_epoch INTEGER,
      finalization_authorized INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_runs_session ON runs(session_id);

    CREATE TABLE IF NOT EXISTS tool_calls (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      tool_name TEXT NOT NULL,
      arguments TEXT,
      result_summary TEXT,
      status TEXT NOT NULL DEFAULT 'queued',
      started_at INTEGER,
      completed_at INTEGER,
      duration_ms INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_tool_calls_run ON tool_calls(run_id);

    CREATE TABLE IF NOT EXISTS memory_incidents (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT REFERENCES runs(id) ON DELETE CASCADE,
      source TEXT NOT NULL CHECK (source IN ('tool', 'run', 'background')),
      tool TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('pending', 'failed', 'interrupted')),
      reason TEXT,
      exit_code INTEGER,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_memory_incidents_at ON memory_incidents(at);
    CREATE INDEX IF NOT EXISTS idx_memory_incidents_session ON memory_incidents(session_id);
    CREATE INDEX IF NOT EXISTS idx_memory_incidents_run ON memory_incidents(run_id);

    -- Execution errors per provider+model. A separate table because memory_incidents
    -- predates provider attribution and its CHECK constraint cannot be widened in place.
    CREATE TABLE IF NOT EXISTS execution_incidents (
      id TEXT PRIMARY KEY,
      session_id TEXT REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT,
      tool TEXT,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('failed', 'interrupted')),
      reason TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_incidents_at ON execution_incidents(at);
    CREATE INDEX IF NOT EXISTS idx_execution_incidents_model ON execution_incidents(provider, model);
    CREATE INDEX IF NOT EXISTS idx_execution_incidents_session ON execution_incidents(session_id);

    -- Advice derived from authorized execution errors. One row per provider/model/tool, so
    -- re-analysis replaces the previous line instead of stacking duplicates.
    CREATE TABLE IF NOT EXISTS execution_lessons (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      tool TEXT NOT NULL,
      reason TEXT NOT NULL,
      advice TEXT NOT NULL,
      at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_execution_lessons_lookup ON execution_lessons(provider, model, tool, reason);

    -- Raw provider usage. request_key is unique per recorded request; session_id is not a
    -- foreign key, so a memory call outside a chat cannot invent a visible conversation.
    CREATE TABLE IF NOT EXISTS execution_usage (
      request_key TEXT PRIMARY KEY,
      session_id TEXT,
      at INTEGER NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('chat', 'memory', 'other')),
      provider TEXT NOT NULL,
      model TEXT NOT NULL,
      cache TEXT NOT NULL CHECK (cache IN ('reported', 'unknown')),
      input INTEGER NOT NULL,
      output INTEGER NOT NULL,
      cache_read INTEGER NOT NULL,
      cache_write INTEGER NOT NULL,
      duration_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE INDEX IF NOT EXISTS idx_execution_usage_at ON execution_usage(at);

    CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS artifacts (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT,
      type TEXT NOT NULL,
      name TEXT NOT NULL,
      path TEXT NOT NULL,
      mime_type TEXT,
      size INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_artifacts_session ON artifacts(session_id);

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS turns (
      id TEXT PRIMARY KEY,
      run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'running',
      started_at INTEGER NOT NULL,
      completed_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_turns_run ON turns(run_id);

    CREATE TABLE IF NOT EXISTS plugins (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      version TEXT NOT NULL,
      manifest TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS plugin_permissions (
      plugin_id TEXT NOT NULL REFERENCES plugins(id) ON DELETE CASCADE,
      permission TEXT NOT NULL,
      decision TEXT NOT NULL DEFAULT 'ask',
      PRIMARY KEY (plugin_id, permission)
    );
    CREATE INDEX IF NOT EXISTS idx_plugin_permissions_plugin ON plugin_permissions(plugin_id);

    CREATE TABLE IF NOT EXISTS skills (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      description TEXT,
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );

    CREATE TABLE IF NOT EXISTS events (
      event_id TEXT PRIMARY KEY,
      session_id TEXT,
      run_id TEXT,
      sequence INTEGER NOT NULL UNIQUE,
      type TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      payload TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_events_session_sequence ON events(session_id, sequence);

    CREATE TABLE IF NOT EXISTS goals (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      objective TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      waiting_reason TEXT,
      waiting_until INTEGER,
      stop_reason TEXT,
      run_options TEXT,
      epoch INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_goals_session ON goals(session_id);

    CREATE TABLE IF NOT EXISTS goal_events (
      id TEXT PRIMARY KEY,
      goal_id TEXT NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      run_id TEXT,
      type TEXT NOT NULL,
      payload TEXT NOT NULL DEFAULT '{}',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_goal_events_goal ON goal_events(goal_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_goal_events_session ON goal_events(session_id);
  `);
  const messageColumns = new Set(sqlite.prepare("PRAGMA table_info(messages)").all().map((column) => (column as { name: string }).name));
  const sessionColumns = new Set(sqlite.prepare("PRAGMA table_info(sessions)").all().map((column) => (column as { name: string }).name));
  if (!sessionColumns.has("last_user_message_at")) {
    sqlite.exec("ALTER TABLE sessions ADD COLUMN last_user_message_at INTEGER NOT NULL DEFAULT 0");
    sqlite.exec("UPDATE sessions SET last_user_message_at = COALESCE((SELECT MAX(created_at) FROM messages WHERE messages.session_id = sessions.id AND messages.role = 'user'), created_at)");
  }
  if (!sqlite.prepare("PRAGMA table_info(artifacts)").all().some((column) => (column as { name: string }).name === "run_id")) {
    sqlite.exec("ALTER TABLE artifacts ADD COLUMN run_id TEXT");
  }
  if (!messageColumns.has("goal_id")) sqlite.exec("ALTER TABLE messages ADD COLUMN goal_id TEXT");
  if (!messageColumns.has("quote")) sqlite.exec("ALTER TABLE messages ADD COLUMN quote TEXT");
  if (!messageColumns.has("communication")) sqlite.exec("ALTER TABLE messages ADD COLUMN communication TEXT");
  const runColumns = new Set(sqlite.prepare("PRAGMA table_info(runs)").all().map((column) => (column as { name: string }).name));
  if (!runColumns.has("origin")) sqlite.exec("ALTER TABLE runs ADD COLUMN origin TEXT NOT NULL DEFAULT 'manual'");
  if (!sqlite.prepare("PRAGMA table_info(execution_usage)").all().some((column) => (column as { name: string }).name === "duration_ms")) {
    sqlite.exec("ALTER TABLE execution_usage ADD COLUMN duration_ms INTEGER NOT NULL DEFAULT 0");
  }
  if (!runColumns.has("model")) sqlite.exec("ALTER TABLE runs ADD COLUMN model TEXT");
  if (!runColumns.has("goal_id")) sqlite.exec("ALTER TABLE runs ADD COLUMN goal_id TEXT");
  if (!runColumns.has("goal_epoch")) sqlite.exec("ALTER TABLE runs ADD COLUMN goal_epoch INTEGER");
  if (!runColumns.has("finalization_authorized")) sqlite.exec("ALTER TABLE runs ADD COLUMN finalization_authorized INTEGER NOT NULL DEFAULT 0");
  if (!sqlite.prepare("PRAGMA table_info(tool_calls)").all().some((column) => (column as { name: string }).name === "duration_ms")) {
    sqlite.exec("ALTER TABLE tool_calls ADD COLUMN duration_ms INTEGER");
  }
  for (const column of ["parent_tool_call_id", "server_operation"]) {
    if (!sqlite.prepare("PRAGMA table_info(tool_calls)").all().some(item => (item as { name: string }).name === column)) {
      sqlite.exec(`ALTER TABLE tool_calls ADD COLUMN ${column} TEXT`);
    }
  }
  const goalColumns = new Set(sqlite.prepare("PRAGMA table_info(goals)").all().map((column) => (column as { name: string }).name));
  if (!goalColumns.has("run_options")) sqlite.exec("ALTER TABLE goals ADD COLUMN run_options TEXT");
  if (!sqlite.prepare("PRAGMA table_info(messages)").all().some((column) => (column as { name: string }).name === "attachments")) {
    sqlite.exec("ALTER TABLE messages ADD COLUMN attachments TEXT");
  }
  if (!sqlite.prepare("PRAGMA table_info(messages)").all().some((column) => (column as { name: string }).name === "parts")) {
    sqlite.exec("ALTER TABLE messages ADD COLUMN parts TEXT");
  }
  if (!sqlite.prepare("PRAGMA table_info(messages)").all().some((column) => (column as { name: string }).name === "raw_message")) {
    sqlite.exec("ALTER TABLE messages ADD COLUMN raw_message TEXT");
  }
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS subagent_runs (
      run_id TEXT PRIMARY KEY REFERENCES runs(id) ON DELETE CASCADE,
      parent_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      parent_run_id TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
      parent_subagent_id TEXT,
      depth INTEGER NOT NULL DEFAULT 0,
      tool_call_id TEXT NOT NULL,
      execution_session_id TEXT,
      background INTEGER NOT NULL DEFAULT 1,
      profile_id TEXT,
      title TEXT NOT NULL,
      task TEXT NOT NULL,
      model TEXT,
      permission_mode TEXT,
      tools TEXT,
      content TEXT NOT NULL DEFAULT '',
      parts TEXT NOT NULL DEFAULT '[]',
      turn_count INTEGER NOT NULL DEFAULT 1,
      retry_count INTEGER NOT NULL DEFAULT 0,
      required_before_final INTEGER NOT NULL DEFAULT 1,
      failure_kind TEXT,
      dependency_state TEXT NOT NULL DEFAULT 'pending',
      completion_acknowledged INTEGER NOT NULL DEFAULT 0,
      workflow_id TEXT,
      workflow_step_id TEXT,
      depends_on TEXT,
      context_mode TEXT NOT NULL DEFAULT 'snapshot',
      context_message_count INTEGER NOT NULL DEFAULT 0,
      token_usage TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent ON subagent_runs(parent_session_id, parent_run_id);
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_parent_run ON subagent_runs(parent_run_id);
    CREATE TABLE IF NOT EXISTS subagent_notifications (
      id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
      subagent_run_id TEXT NOT NULL REFERENCES subagent_runs(run_id) ON DELETE CASCADE,
      version INTEGER NOT NULL DEFAULT 1,
      kind TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      title TEXT NOT NULL,
      summary_preview TEXT,
      created_at INTEGER NOT NULL,
      delivered_at INTEGER,
      acknowledged_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_subagent_notifications_session_status ON subagent_notifications(session_id, status);
    CREATE INDEX IF NOT EXISTS idx_subagent_notifications_run ON subagent_notifications(subagent_run_id);
    CREATE TABLE IF NOT EXISTS subagent_messages (
      id TEXT PRIMARY KEY,
      subagent_run_id TEXT NOT NULL REFERENCES subagent_runs(run_id) ON DELETE CASCADE,
      sequence INTEGER NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL,
      parts TEXT,
      communication TEXT,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_subagent_messages_run ON subagent_messages(subagent_run_id, sequence);
  `);
  const subagentColumns = new Set(sqlite.prepare("PRAGMA table_info(subagent_runs)").all().map((column) => (column as { name: string }).name));
  const additions: [string, string][] = [
    ["media_attachment", "TEXT"],
    ["parent_subagent_id", "TEXT"], ["depth", "INTEGER NOT NULL DEFAULT 0"],
    ["execution_session_id", "TEXT"], ["background", "INTEGER NOT NULL DEFAULT 1"], ["profile_id", "TEXT"], ["turn_count", "INTEGER NOT NULL DEFAULT 1"],
    ["retry_count", "INTEGER NOT NULL DEFAULT 0"], ["required_before_final", "INTEGER NOT NULL DEFAULT 1"],
    ["failure_kind", "TEXT"], ["dependency_state", "TEXT NOT NULL DEFAULT 'pending'"],
    ["completion_acknowledged", "INTEGER NOT NULL DEFAULT 0"], ["workflow_id", "TEXT"],
    ["workflow_step_id", "TEXT"], ["depends_on", "TEXT"],
    ["permission_mode", "TEXT"], ["tools", "TEXT"], ["server_ids", "TEXT"],
    ["context_mode", "TEXT NOT NULL DEFAULT 'snapshot'"],
    ["context_message_count", "INTEGER NOT NULL DEFAULT 0"], ["token_usage", "TEXT"],
  ];
  for (const [name, definition] of additions) if (!subagentColumns.has(name)) sqlite.exec(`ALTER TABLE subagent_runs ADD COLUMN ${name} ${definition}`);
  const subagentMessageColumns = new Set(sqlite.prepare("PRAGMA table_info(subagent_messages)").all().map(column => (column as { name: string }).name));
  if (!subagentMessageColumns.has("raw_message")) sqlite.exec("ALTER TABLE subagent_messages ADD COLUMN raw_message TEXT");
  if (!subagentMessageColumns.has("communication")) sqlite.exec("ALTER TABLE subagent_messages ADD COLUMN communication TEXT");

  // 一次性清理历史版本遗留的非回放事件，并在清理后再建新索引，避免对十万级死行建索引或同步 VACUUM 阻塞启动。
  const pruned = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get("db.migration.events_pruned_v1");
  if (!pruned) {
    sqlite.prepare(`DELETE FROM events WHERE type IN (
      'message.delta', 'message.reasoning.delta',
      'message.started', 'message.completed', 'message.block.started', 'message.block.completed',
      'turn.started', 'turn_end', 'turn.completed', 'agent.started',
      'agent.cancelled', 'agent.failed', 'agent_settled', 'agent.prompt_done',
      'tool.started', 'tool.updated', 'tool.completed', 'tool.failed',
      'context.usage', 'model.request.started', 'model.response.timing'
    )`).run();
    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run("db.migration.events_pruned_v1", "1", Date.now());
  }
  sqlite.exec(`
    CREATE INDEX IF NOT EXISTS idx_events_run ON events(run_id);
    CREATE INDEX IF NOT EXISTS idx_events_session_type_seq ON events(session_id, type, sequence);
    CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);
    CREATE INDEX IF NOT EXISTS idx_runs_session_started ON runs(session_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_turns_status ON turns(status);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_status ON tool_calls(status);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_run_started ON tool_calls(run_id, started_at);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_status_started ON tool_calls(status, started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_tool_calls_started ON tool_calls(started_at DESC);
    CREATE INDEX IF NOT EXISTS idx_subagent_runs_execution_session ON subagent_runs(execution_session_id);
    CREATE INDEX IF NOT EXISTS idx_artifacts_run ON artifacts(run_id);
    CREATE INDEX IF NOT EXISTS idx_execution_usage_session ON execution_usage(session_id);
    CREATE INDEX IF NOT EXISTS idx_messages_session_run_role ON messages(session_id, run_id, role);
  `);

  // 一次性清理废弃表 browser_items 与已压缩检查点之前的助手 raw_message（不阻塞启动、不触碰未压缩上下文）。
  const storagePruned = sqlite.prepare("SELECT value FROM settings WHERE key = ?").get("db.migration.storage_prune_v2");
  if (!storagePruned) {
    sqlite.exec("DROP TABLE IF EXISTS browser_items;");
    const checkpoints = sqlite.prepare("SELECT key, value FROM settings WHERE key LIKE 'compaction:%'").all() as { key: string; value: string }[];
    const findBoundary = sqlite.prepare("SELECT created_at, rowid FROM messages WHERE session_id = ? AND id = ?");
    const clearBefore = sqlite.prepare(`
      UPDATE messages
      SET raw_message = NULL
      WHERE session_id = ? AND role = 'assistant' AND raw_message IS NOT NULL
        AND (created_at < ? OR (created_at = ? AND rowid <= ?))
    `);
    for (const row of checkpoints) {
      const sessionId = row.key.slice("compaction:".length);
      if (!sessionId) continue;
      try {
        const parsed = JSON.parse(row.value) as { throughMessageId?: unknown };
        if (typeof parsed?.throughMessageId !== "string") continue;
        const boundary = findBoundary.get(sessionId, parsed.throughMessageId) as { created_at: number; rowid: number } | undefined;
        if (boundary) clearBefore.run(sessionId, boundary.created_at, boundary.created_at, boundary.rowid);
      } catch { /* 跳过格式异常的检查点记录 */ }
    }
    sqlite.prepare("INSERT OR REPLACE INTO settings (key, value, updated_at) VALUES (?, ?, ?)").run("db.migration.storage_prune_v2", "1", Date.now());
  }
  migrateTeamTables(sqlite);
}

export { historySubagents } from "./history-related.js";
