import type { DatabaseSync, SQLInputValue, StatementSync } from "node:sqlite";
import { BetterSQLiteSession } from "drizzle-orm/better-sqlite3/session";
import { BaseSQLiteDatabase, SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { createTableRelationsHelpers, extractTablesRelationalConfig } from "drizzle-orm/relations";

const MAX_CACHED_STATEMENTS = 128;
const MAX_SETTINGS_ENTRY_CHARS = 32_768;
const MAX_SETTINGS_CACHE_CHARS = 256_000;
const READ_ONLY_SQL = /^\s*(?:SELECT|EXPLAIN|WITH\b[\s\S]*?\bSELECT\b|PRAGMA\s+\w+\s*(?:\([^)]*\))?\s*;?\s*$)/i;
const DDL_SQL = /\b(?:CREATE|ALTER|DROP|VACUUM|ATTACH|DETACH)\b/i;
const SETTINGS_SQL = /\bsettings\b/i;
const MESSAGES_SQL = /\bmessages\b/i;
const SESSIONS_SQL = /\b(?:sessions|workspaces)\b/i;
const USAGE_SQL = /\bexecution_usage\b/i;

interface CachedStatementEntry {
  statement: StatementSync;
  isDdl: boolean;
  writesSettings: boolean;
  writesMessages: boolean;
  writesSessions: boolean;
  writesUsage: boolean;
  iterating: number;
}

/** better-sqlite3's statement surface, which drizzle's sync driver calls. */
export class SqliteStatement {
  constructor(
    private readonly statement: StatementSync,
    private readonly arrays = false,
    private readonly onWrite?: () => void,
    private readonly entry?: CachedStatementEntry,
  ) {}
  run(...params: SQLInputValue[]) {
    const result = this.statement.run(...params);
    this.onWrite?.();
    return result;
  }
  // Drizzle reuses one prepared statement for object rows and raw array rows.
  all(...params: SQLInputValue[]) { this.statement.setReturnArrays(this.arrays); return this.statement.all(...params); }
  get(...params: SQLInputValue[]) { this.statement.setReturnArrays(this.arrays); return this.statement.get(...params); }
  iterate(...params: SQLInputValue[]) {
    this.statement.setReturnArrays(this.arrays);
    const entry = this.entry;
    if (!entry) return this.statement.iterate(...params);
    entry.iterating++;
    const iterator = this.statement.iterate(...params);
    return (function* () {
      try {
        for (const row of iterator) yield row;
      } finally {
        entry.iterating--;
      }
    })();
  }
  raw() { return new SqliteStatement(this.statement, true, this.onWrite, this.entry); }
}

type Transaction<T extends unknown[], R> = ((...args: T) => R) & Record<"deferred" | "immediate" | "exclusive", (...args: T) => R>;

/**
 * Node's built-in SQLite (also implemented by Bun) behind the better-sqlite3
 * API, so Qone needs neither a native module nor a Bun-only driver.
 */
export class SqliteClient {
  private savepoints = 0;
  private readonly statementCache = new Map<string, CachedStatementEntry>();
  private readonly settingsCache = new Map<string, string | null>();
  private settingsCacheChars = 0;
  settingsGeneration = 0;
  messagesGeneration = 0;
  sessionsGeneration = 0;
  usageGeneration = 0;
  constructor(readonly database: DatabaseSync) {}

  getSettingRaw(key: string): string | null | undefined {
    const value = this.settingsCache.get(key);
    if (value !== undefined) {
      this.settingsCache.delete(key);
      this.settingsCache.set(key, value);
    }
    return value;
  }

  /** 仅缓存小体积高频配置并限制总字节预算，避免大体积 JSON 双重常驻内存。 */
  setSettingRaw(key: string, raw: string | null): void {
    const existing = this.settingsCache.get(key);
    if (existing !== undefined) {
      if (existing !== null) this.settingsCacheChars -= existing.length;
      this.settingsCache.delete(key);
    }
    if (raw !== null && raw.length > MAX_SETTINGS_ENTRY_CHARS) return;
    this.settingsCache.set(key, raw);
    if (raw !== null) this.settingsCacheChars += raw.length;
    while (this.settingsCacheChars > MAX_SETTINGS_CACHE_CHARS || this.settingsCache.size > 256) {
      const oldest = this.settingsCache.keys().next().value;
      if (oldest === undefined) break;
      const removed = this.settingsCache.get(oldest);
      this.settingsCache.delete(oldest);
      if (removed) this.settingsCacheChars -= removed.length;
    }
  }

  private invalidateSettings() {
    this.settingsGeneration++;
    this.settingsCache.clear();
    this.settingsCacheChars = 0;
  }

  private bumpForSql(sql: string) {
    if (READ_ONLY_SQL.test(sql) && !DDL_SQL.test(sql)) return;
    if (DDL_SQL.test(sql)) {
      this.statementCache.clear();
      this.invalidateSettings();
      this.messagesGeneration++;
      this.sessionsGeneration++;
      this.usageGeneration++;
      return;
    }
    if (SETTINGS_SQL.test(sql)) this.invalidateSettings();
    if (USAGE_SQL.test(sql)) this.usageGeneration++;
    if (SESSIONS_SQL.test(sql)) {
      this.sessionsGeneration++;
      this.messagesGeneration++;
    } else if (MESSAGES_SQL.test(sql)) {
      this.messagesGeneration++;
    }
  }

  exec(sql: string) {
    this.database.exec(sql);
    this.bumpForSql(sql);
  }

  prepare(sql: string) {
    let entry = this.statementCache.get(sql);
    if (entry) {
      if (entry.iterating > 0) {
        return new SqliteStatement(this.database.prepare(sql), false, () => this.bumpForSql(sql));
      }
      const onWrite = entry.isDdl || entry.writesSettings || entry.writesMessages || entry.writesSessions || entry.writesUsage
        ? () => {
          if (entry!.isDdl) {
            this.statementCache.clear();
            this.invalidateSettings();
            this.messagesGeneration++;
            this.sessionsGeneration++;
            this.usageGeneration++;
            return;
          }
          if (entry!.writesSettings) this.invalidateSettings();
          if (entry!.writesUsage) this.usageGeneration++;
          if (entry!.writesSessions) {
            this.sessionsGeneration++;
            this.messagesGeneration++;
          } else if (entry!.writesMessages) {
            this.messagesGeneration++;
          }
        }
        : undefined;
      return new SqliteStatement(entry.statement, false, onWrite, entry);
    }

    const statement = this.database.prepare(sql);
    const isDdl = DDL_SQL.test(sql);
    const isReadOnly = !isDdl && READ_ONLY_SQL.test(sql);
    entry = {
      statement,
      isDdl,
      writesSettings: !isReadOnly && SETTINGS_SQL.test(sql),
      writesMessages: !isReadOnly && MESSAGES_SQL.test(sql),
      writesSessions: !isReadOnly && SESSIONS_SQL.test(sql),
      writesUsage: !isReadOnly && USAGE_SQL.test(sql),
      iterating: 0,
    };
    if (this.statementCache.size >= MAX_CACHED_STATEMENTS) {
      const oldest = this.statementCache.keys().next().value;
      if (oldest !== undefined) this.statementCache.delete(oldest);
    }
    this.statementCache.set(sql, entry);
    const cachedEntry = entry;
    const onWrite = cachedEntry.isDdl || cachedEntry.writesSettings || cachedEntry.writesMessages || cachedEntry.writesSessions || cachedEntry.writesUsage
      ? () => {
        if (cachedEntry.isDdl) {
          this.statementCache.clear();
          this.invalidateSettings();
          this.messagesGeneration++;
          this.sessionsGeneration++;
          this.usageGeneration++;
          return;
        }
        if (cachedEntry.writesSettings) this.invalidateSettings();
        if (cachedEntry.writesUsage) this.usageGeneration++;
        if (cachedEntry.writesSessions) {
          this.sessionsGeneration++;
          this.messagesGeneration++;
        } else if (cachedEntry.writesMessages) {
          this.messagesGeneration++;
        }
      }
      : undefined;
    return new SqliteStatement(cachedEntry.statement, false, onWrite, cachedEntry);
  }

  close() {
    this.statementCache.clear();
    this.settingsCache.clear();
    this.settingsCacheChars = 0;
    if (this.database.isOpen) this.database.close();
  }

  transaction<T extends unknown[], R>(fn: (...args: T) => R): Transaction<T, R> {
    const run = (begin: string) => (...args: T): R => {
      // Nested calls become savepoints, matching better-sqlite3.
      const savepoint = this.database.isTransaction ? `qone_${++this.savepoints}` : undefined;
      this.database.exec(savepoint ? `SAVEPOINT ${savepoint}` : begin);
      try {
        const result = fn(...args);
        this.database.exec(savepoint ? `RELEASE ${savepoint}` : "COMMIT");
        return result;
      } catch (error) {
        this.database.exec(savepoint ? `ROLLBACK TO ${savepoint}; RELEASE ${savepoint}` : "ROLLBACK");
        this.invalidateSettings();
        this.messagesGeneration++;
        this.sessionsGeneration++;
        this.usageGeneration++;
        throw error;
      }
    };
    return Object.assign(run("BEGIN"), { deferred: run("BEGIN DEFERRED"), immediate: run("BEGIN IMMEDIATE"), exclusive: run("BEGIN EXCLUSIVE") });
  }
}

export type SqliteRunResult = { changes: number | bigint; lastInsertRowid: number | bigint };

/** Same construction as drizzle-orm/better-sqlite3's driver, minus its hard import of the native package. */
export function drizzleSqlite<TSchema extends Record<string, unknown>>(client: SqliteClient, fullSchema: TSchema) {
  const dialect = new SQLiteSyncDialect();
  const tables = extractTablesRelationalConfig(fullSchema, createTableRelationsHelpers);
  const schema = { fullSchema, schema: tables.tables, tableNamesMap: tables.tableNamesMap };
  const session = new BetterSQLiteSession(client as never, dialect, schema as never, {});
  const db = new BaseSQLiteDatabase("sync", dialect, session as never, schema as never) as unknown as
    BaseSQLiteDatabase<"sync", SqliteRunResult, TSchema> & { $client: SqliteClient };
  db.$client = client;
  return db;
}
