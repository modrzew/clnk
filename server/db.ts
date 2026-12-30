import { Database } from "bun:sqlite";
import type {
  ContextUsage,
  McpServerConfig,
  ModelRef,
  ScheduleRun,
  ScheduleTarget,
  ScheduleTiming,
  UserSettings,
} from "../shared/protocol";

export interface UserRow {
  id: string;
  /** What the user logs in with. Unique, ignoring case. */
  name: string;
  /** Null for users from before there were passwords, who can't log in. */
  passwordHash: string | null;
  createdAt: number;
}

interface RawUserRow {
  id: string;
  name: string;
  password_hash: string | null;
  created_at: number;
}

export interface ChatRow {
  id: string;
  userId: string;
  projectId: string | null;
  title: string;
  /** An emoji, or `lucide:<IconName>`. Null for none. */
  icon: string | null;
  model: ModelRef;
  /** Pi JSONL transcript, relative to the data dir. Null until the chat's Pi session is first opened. */
  sessionFile: string | null;
  archivedAt: number | null;
  context: ContextUsage | null;
  /** The schedule that started the chat. It may have been deleted since. */
  scheduleId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RawChatRow {
  id: string;
  user_id: string;
  project_id: string | null;
  title: string;
  icon: string | null;
  model_provider: string;
  model_id: string;
  session_file: string | null;
  archived_at: number | null;
  context_tokens: number | null;
  /** Null when the context usage is unknown altogether. */
  context_window: number | null;
  schedule_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface ProjectRow {
  id: string;
  userId: string;
  name: string;
  /** An emoji, or `lucide:<IconName>`. Null for none. */
  icon: string | null;
  instructions: string;
  archivedAt: number | null;
  createdAt: number;
  updatedAt: number;
}

interface RawProjectRow {
  id: string;
  user_id: string;
  name: string;
  icon: string | null;
  instructions: string;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
}

export interface McpServerRow {
  userId: string;
  /** Unique per user, and can't change: the user's sign-in to the server is kept under it. */
  name: string;
  config: McpServerConfig;
  createdAt: number;
  updatedAt: number;
}

interface RawMcpServerRow {
  user_id: string;
  name: string;
  config: string;
  created_at: number;
  updated_at: number;
}

export interface ScheduleRow {
  id: string;
  userId: string;
  name: string;
  message: string;
  timing: ScheduleTiming;
  target: ScheduleTarget;
  paused: boolean;
  /** When it's due next, paused or not. Null when it won't run again. */
  nextRunAt: number | null;
  lastRun: ScheduleRun | null;
  /** The chat in which Pi made it. Null when the user made it. */
  createdInChatId: string | null;
  createdAt: number;
  updatedAt: number;
}

interface RawScheduleRow {
  id: string;
  user_id: string;
  name: string;
  message: string;
  run_at: number | null;
  cron: string | null;
  time_zone: string | null;
  chat_id: string | null;
  project_id: string | null;
  model_provider: string | null;
  model_id: string | null;
  paused: number;
  next_run_at: number | null;
  last_scheduled_for: number | null;
  last_ran_at: number | null;
  last_outcome: ScheduleRun["outcome"] | null;
  last_chat_id: string | null;
  last_detail: string | null;
  created_in_chat_id: string | null;
  created_at: number;
  updated_at: number;
}

const MIGRATIONS = [
  `CREATE TABLE users (
    id TEXT PRIMARY KEY,
    name TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
  CREATE TABLE chats (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    title TEXT NOT NULL,
    model_provider TEXT NOT NULL,
    model_id TEXT NOT NULL,
    session_file TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX chats_user_updated ON chats (user_id, updated_at DESC);`,
  `ALTER TABLE chats ADD COLUMN archived_at INTEGER;
  ALTER TABLE chats ADD COLUMN context_tokens INTEGER;
  ALTER TABLE chats ADD COLUMN context_window INTEGER;`,
  `CREATE TABLE projects (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    instructions TEXT NOT NULL,
    archived_at INTEGER,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX projects_user ON projects (user_id);
  ALTER TABLE chats ADD COLUMN project_id TEXT REFERENCES projects(id);`,
  `ALTER TABLE users ADD COLUMN password_hash TEXT;
  CREATE UNIQUE INDEX users_name ON users (name COLLATE NOCASE);
  CREATE TABLE sessions (
    token_hash TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    created_at INTEGER NOT NULL
  );
  CREATE INDEX sessions_user ON sessions (user_id);`,
  `CREATE TABLE mcp_servers (
    user_id TEXT NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    config TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    PRIMARY KEY (user_id, name)
  );
  -- owner is a user's id, or empty for sign-ins to global servers, which every user shares.
  CREATE TABLE mcp_auth (
    owner TEXT NOT NULL,
    key TEXT NOT NULL,
    state TEXT NOT NULL,
    PRIMARY KEY (owner, key)
  );`,
  `ALTER TABLE users ADD COLUMN settings TEXT NOT NULL DEFAULT '{}';`,
  // A schedule has run_at, or cron and time_zone. It sends to chat_id, or to a new chat with the model,
  // in project_id if set.
  `CREATE TABLE schedules (
    id TEXT PRIMARY KEY,
    user_id TEXT NOT NULL REFERENCES users(id),
    name TEXT NOT NULL,
    message TEXT NOT NULL,
    run_at INTEGER,
    cron TEXT,
    time_zone TEXT,
    chat_id TEXT REFERENCES chats(id) ON DELETE CASCADE,
    project_id TEXT REFERENCES projects(id),
    model_provider TEXT,
    model_id TEXT,
    paused INTEGER NOT NULL DEFAULT 0,
    next_run_at INTEGER,
    last_scheduled_for INTEGER,
    last_ran_at INTEGER,
    last_outcome TEXT,
    last_chat_id TEXT,
    last_detail TEXT,
    created_in_chat_id TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX schedules_user ON schedules (user_id);
  CREATE INDEX schedules_due ON schedules (next_run_at) WHERE paused = 0;
  -- Kept when the schedule is deleted, as a record of where the chat came from.
  ALTER TABLE chats ADD COLUMN schedule_id TEXT;`,
  `ALTER TABLE chats ADD COLUMN icon TEXT;
  ALTER TABLE projects ADD COLUMN icon TEXT;`,
];

export class Db {
  private db: Database;

  constructor(path: string) {
    this.db = new Database(path, { create: true, strict: true });
    this.db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate() {
    const { user_version } = this.db.query("PRAGMA user_version").get() as {
      user_version: number;
    };
    for (let version = user_version; version < MIGRATIONS.length; version++) {
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[version]);
        this.db.exec(`PRAGMA user_version = ${version + 1}`);
      })();
    }
  }

  listUsers(): UserRow[] {
    const rows = this.db
      .query("SELECT * FROM users ORDER BY created_at")
      .all() as RawUserRow[];
    return rows.map(toUserRow);
  }

  getUserByName(name: string): UserRow | null {
    const row = this.db
      .query("SELECT * FROM users WHERE name = ? COLLATE NOCASE")
      .get(name) as RawUserRow | null;
    return row ? toUserRow(row) : null;
  }

  insertUser(user: UserRow) {
    this.db
      .query(
        "INSERT INTO users (id, name, password_hash, created_at) VALUES (?, ?, ?, ?)",
      )
      .run(user.id, user.name, user.passwordHash, user.createdAt);
  }

  setPasswordHash(userId: string, passwordHash: string) {
    this.db
      .query("UPDATE users SET password_hash = ? WHERE id = ?")
      .run(passwordHash, userId);
  }

  getSettings(userId: string): Partial<UserSettings> {
    const { settings } = this.db
      .query("SELECT settings FROM users WHERE id = ?")
      .get(userId) as { settings: string };
    return JSON.parse(settings) as Partial<UserSettings>;
  }

  setSettings(userId: string, settings: Partial<UserSettings>) {
    this.db
      .query("UPDATE users SET settings = ? WHERE id = ?")
      .run(JSON.stringify(settings), userId);
  }

  insertSession(tokenHash: string, userId: string, createdAt = Date.now()) {
    this.db
      .query(
        "INSERT INTO sessions (token_hash, user_id, created_at) VALUES (?, ?, ?)",
      )
      .run(tokenHash, userId, createdAt);
  }

  /** The user a session belongs to, or null if there is no such session. */
  getSessionUser(tokenHash: string): UserRow | null {
    const row = this.db
      .query(
        "SELECT users.* FROM sessions JOIN users ON users.id = sessions.user_id WHERE token_hash = ?",
      )
      .get(tokenHash) as RawUserRow | null;
    return row ? toUserRow(row) : null;
  }

  deleteSession(tokenHash: string) {
    this.db.query("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash);
  }

  /** Deletes the user's sessions, except the one given. */
  deleteSessions(userId: string, except: string | null = null) {
    this.db
      .query("DELETE FROM sessions WHERE user_id = ? AND token_hash IS NOT ?")
      .run(userId, except);
  }

  listChats(userId: string): ChatRow[] {
    const rows = this.db
      .query("SELECT * FROM chats WHERE user_id = ? ORDER BY updated_at DESC")
      .all(userId) as RawChatRow[];
    return rows.map(toChatRow);
  }

  getChat(userId: string, chatId: string): ChatRow | null {
    const row = this.db
      .query("SELECT * FROM chats WHERE id = ? AND user_id = ?")
      .get(chatId, userId) as RawChatRow | null;
    return row ? toChatRow(row) : null;
  }

  getChatById(chatId: string): ChatRow | null {
    const row = this.db
      .query("SELECT * FROM chats WHERE id = ?")
      .get(chatId) as RawChatRow | null;
    return row ? toChatRow(row) : null;
  }

  insertChat(chat: ChatRow) {
    this.db
      .query(
        `INSERT INTO chats (id, user_id, project_id, title, model_provider, model_id, session_file,
           archived_at, context_tokens, context_window, schedule_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        chat.id,
        chat.userId,
        chat.projectId,
        chat.title,
        chat.model.provider,
        chat.model.id,
        chat.sessionFile,
        chat.archivedAt,
        chat.context?.tokens ?? null,
        chat.context?.contextWindow ?? null,
        chat.scheduleId,
        chat.createdAt,
        chat.updatedAt,
      );
  }

  setTitle(chatId: string, title: string) {
    this.db.query("UPDATE chats SET title = ? WHERE id = ?").run(title, chatId);
  }

  setIcon(chatId: string, icon: string | null) {
    this.db.query("UPDATE chats SET icon = ? WHERE id = ?").run(icon, chatId);
  }

  setModel(chatId: string, model: ModelRef) {
    this.db
      .query("UPDATE chats SET model_provider = ?, model_id = ? WHERE id = ?")
      .run(model.provider, model.id, chatId);
  }

  setArchived(chatId: string, archivedAt: number | null) {
    this.db
      .query("UPDATE chats SET archived_at = ? WHERE id = ?")
      .run(archivedAt, chatId);
  }

  setContext(chatId: string, context: ContextUsage | null) {
    this.db
      .query(
        "UPDATE chats SET context_tokens = ?, context_window = ? WHERE id = ?",
      )
      .run(context?.tokens ?? null, context?.contextWindow ?? null, chatId);
  }

  setSessionFile(chatId: string, sessionFile: string) {
    this.db
      .query("UPDATE chats SET session_file = ? WHERE id = ?")
      .run(sessionFile, chatId);
  }

  touchChat(chatId: string, updatedAt = Date.now()) {
    this.db
      .query("UPDATE chats SET updated_at = ? WHERE id = ?")
      .run(updatedAt, chatId);
  }

  deleteChat(chatId: string) {
    this.db.query("DELETE FROM chats WHERE id = ?").run(chatId);
  }

  listProjects(userId: string): ProjectRow[] {
    const rows = this.db
      .query("SELECT * FROM projects WHERE user_id = ?")
      .all(userId) as RawProjectRow[];
    return rows.map(toProjectRow);
  }

  getProject(userId: string, projectId: string): ProjectRow | null {
    const row = this.db
      .query("SELECT * FROM projects WHERE id = ? AND user_id = ?")
      .get(projectId, userId) as RawProjectRow | null;
    return row ? toProjectRow(row) : null;
  }

  getProjectById(projectId: string): ProjectRow | null {
    const row = this.db
      .query("SELECT * FROM projects WHERE id = ?")
      .get(projectId) as RawProjectRow | null;
    return row ? toProjectRow(row) : null;
  }

  insertProject(project: ProjectRow) {
    this.db
      .query(
        `INSERT INTO projects (id, user_id, name, icon, instructions, archived_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        project.id,
        project.userId,
        project.name,
        project.icon,
        project.instructions,
        project.archivedAt,
        project.createdAt,
        project.updatedAt,
      );
  }

  /** Writes the project's mutable fields. */
  updateProject(project: ProjectRow) {
    this.db
      .query(
        "UPDATE projects SET name = ?, icon = ?, instructions = ?, archived_at = ?, updated_at = ? WHERE id = ?",
      )
      .run(
        project.name,
        project.icon,
        project.instructions,
        project.archivedAt,
        project.updatedAt,
        project.id,
      );
  }

  listMcpServers(userId: string): McpServerRow[] {
    const rows = this.db
      .query("SELECT * FROM mcp_servers WHERE user_id = ? ORDER BY name")
      .all(userId) as RawMcpServerRow[];
    return rows.map(toMcpServerRow);
  }

  getMcpServer(userId: string, name: string): McpServerRow | null {
    const row = this.db
      .query("SELECT * FROM mcp_servers WHERE user_id = ? AND name = ?")
      .get(userId, name) as RawMcpServerRow | null;
    return row ? toMcpServerRow(row) : null;
  }

  insertMcpServer(server: McpServerRow) {
    this.db
      .query(
        "INSERT INTO mcp_servers (user_id, name, config, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
      )
      .run(
        server.userId,
        server.name,
        JSON.stringify(server.config),
        server.createdAt,
        server.updatedAt,
      );
  }

  updateMcpServer(server: McpServerRow) {
    this.db
      .query(
        "UPDATE mcp_servers SET config = ?, updated_at = ? WHERE user_id = ? AND name = ?",
      )
      .run(
        JSON.stringify(server.config),
        server.updatedAt,
        server.userId,
        server.name,
      );
  }

  deleteMcpServer(userId: string, name: string) {
    this.db
      .query("DELETE FROM mcp_servers WHERE user_id = ? AND name = ?")
      .run(userId, name);
  }

  /** OAuth state for an MCP server, as JSON. `owner` is a user's id, or empty for the shared one. */
  getMcpAuth(owner: string, key: string): string | null {
    const row = this.db
      .query("SELECT state FROM mcp_auth WHERE owner = ? AND key = ?")
      .get(owner, key) as { state: string } | null;
    return row?.state ?? null;
  }

  setMcpAuth(owner: string, key: string, state: string) {
    this.db
      .query(
        `INSERT INTO mcp_auth (owner, key, state) VALUES (?, ?, ?)
         ON CONFLICT (owner, key) DO UPDATE SET state = excluded.state`,
      )
      .run(owner, key, state);
  }

  /** Returns whether there was any. */
  deleteMcpAuth(owner: string, key: string): boolean {
    return (
      this.db
        .query("DELETE FROM mcp_auth WHERE owner = ? AND key = ?")
        .run(owner, key).changes > 0
    );
  }

  /** The user's schedules, soonest first. Those that won't run again come last. */
  listSchedules(userId: string): ScheduleRow[] {
    const rows = this.db
      .query(
        `SELECT * FROM schedules WHERE user_id = ?
         ORDER BY next_run_at IS NULL, next_run_at, created_at`,
      )
      .all(userId) as RawScheduleRow[];
    return rows.map(toScheduleRow);
  }

  getSchedule(userId: string, scheduleId: string): ScheduleRow | null {
    const row = this.db
      .query("SELECT * FROM schedules WHERE id = ? AND user_id = ?")
      .get(scheduleId, userId) as RawScheduleRow | null;
    return row ? toScheduleRow(row) : null;
  }

  getScheduleById(scheduleId: string): ScheduleRow | null {
    const row = this.db
      .query("SELECT * FROM schedules WHERE id = ?")
      .get(scheduleId) as RawScheduleRow | null;
    return row ? toScheduleRow(row) : null;
  }

  /** Schedules that aren't paused and are due by `now`, most overdue first. */
  dueSchedules(now: number): ScheduleRow[] {
    const rows = this.db
      .query(
        "SELECT * FROM schedules WHERE paused = 0 AND next_run_at <= ? ORDER BY next_run_at",
      )
      .all(now) as RawScheduleRow[];
    return rows.map(toScheduleRow);
  }

  /** When the next schedule that isn't paused is due, or null if none is. */
  nextScheduleRun(): number | null {
    const { next } = this.db
      .query(
        "SELECT MIN(next_run_at) AS next FROM schedules WHERE paused = 0 AND next_run_at IS NOT NULL",
      )
      .get() as { next: number | null };
    return next;
  }

  insertSchedule(schedule: ScheduleRow) {
    this.db
      .query(
        `INSERT INTO schedules (id, user_id, name, message, run_at, cron, time_zone, chat_id, project_id,
           model_provider, model_id, paused, next_run_at, last_scheduled_for, last_ran_at, last_outcome,
           last_chat_id, last_detail, created_in_chat_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        schedule.id,
        schedule.userId,
        ...scheduleValues(schedule),
        schedule.createdInChatId,
        schedule.createdAt,
        schedule.updatedAt,
      );
  }

  /** Writes the schedule's mutable fields. */
  updateSchedule(schedule: ScheduleRow) {
    this.db
      .query(
        `UPDATE schedules SET name = ?, message = ?, run_at = ?, cron = ?, time_zone = ?, chat_id = ?,
           project_id = ?, model_provider = ?, model_id = ?, paused = ?, next_run_at = ?,
           last_scheduled_for = ?, last_ran_at = ?, last_outcome = ?, last_chat_id = ?, last_detail = ?,
           updated_at = ?
         WHERE id = ?`,
      )
      .run(...scheduleValues(schedule), schedule.updatedAt, schedule.id);
  }

  setScheduleNextRun(scheduleId: string, nextRunAt: number | null) {
    this.db
      .query("UPDATE schedules SET next_run_at = ? WHERE id = ?")
      .run(nextRunAt, scheduleId);
  }

  setScheduleLastRun(scheduleId: string, run: ScheduleRun) {
    this.db
      .query(
        `UPDATE schedules SET last_scheduled_for = ?, last_ran_at = ?, last_outcome = ?, last_chat_id = ?,
           last_detail = ?
         WHERE id = ?`,
      )
      .run(
        run.scheduledFor,
        run.ranAt,
        run.outcome,
        run.chatId,
        run.detail,
        scheduleId,
      );
  }

  /** Chats it started keep going without it. */
  deleteSchedule(scheduleId: string) {
    this.db.query("DELETE FROM schedules WHERE id = ?").run(scheduleId);
  }

  close() {
    this.db.close();
  }
}

/** The columns of a schedule from `name` to `last_detail`, in table order. */
function scheduleValues(schedule: ScheduleRow) {
  const { timing, target, lastRun } = schedule;
  return [
    schedule.name,
    schedule.message,
    timing.kind === "once" ? timing.at : null,
    timing.kind === "cron" ? timing.cron : null,
    timing.kind === "cron" ? timing.timeZone : null,
    target.kind === "chat" ? target.chatId : null,
    target.kind === "new_chat" ? target.projectId : null,
    target.kind === "new_chat" ? target.model.provider : null,
    target.kind === "new_chat" ? target.model.id : null,
    schedule.paused ? 1 : 0,
    schedule.nextRunAt,
    lastRun?.scheduledFor ?? null,
    lastRun?.ranAt ?? null,
    lastRun?.outcome ?? null,
    lastRun?.chatId ?? null,
    lastRun?.detail ?? null,
  ] as const;
}

function toScheduleRow(row: RawScheduleRow): ScheduleRow {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    message: row.message,
    timing:
      row.cron !== null
        ? { kind: "cron", cron: row.cron, timeZone: row.time_zone ?? "UTC" }
        : { kind: "once", at: row.run_at ?? 0 },
    target:
      row.chat_id !== null
        ? { kind: "chat", chatId: row.chat_id }
        : {
            kind: "new_chat",
            projectId: row.project_id,
            model: {
              provider: row.model_provider ?? "",
              id: row.model_id ?? "",
            },
          },
    paused: row.paused !== 0,
    nextRunAt: row.next_run_at,
    lastRun:
      row.last_ran_at === null
        ? null
        : {
            scheduledFor: row.last_scheduled_for ?? row.last_ran_at,
            ranAt: row.last_ran_at,
            outcome: row.last_outcome ?? "failed",
            chatId: row.last_chat_id,
            detail: row.last_detail,
          },
    createdInChatId: row.created_in_chat_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toUserRow(row: RawUserRow): UserRow {
  return {
    id: row.id,
    name: row.name,
    passwordHash: row.password_hash,
    createdAt: row.created_at,
  };
}

function toChatRow(row: RawChatRow): ChatRow {
  return {
    id: row.id,
    userId: row.user_id,
    projectId: row.project_id,
    title: row.title,
    icon: row.icon,
    model: { provider: row.model_provider, id: row.model_id },
    sessionFile: row.session_file,
    archivedAt: row.archived_at,
    context:
      row.context_window === null
        ? null
        : { tokens: row.context_tokens, contextWindow: row.context_window },
    scheduleId: row.schedule_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toMcpServerRow(row: RawMcpServerRow): McpServerRow {
  return {
    userId: row.user_id,
    name: row.name,
    config: JSON.parse(row.config) as McpServerConfig,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function toProjectRow(row: RawProjectRow): ProjectRow {
  return {
    id: row.id,
    userId: row.user_id,
    name: row.name,
    icon: row.icon,
    instructions: row.instructions,
    archivedAt: row.archived_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
