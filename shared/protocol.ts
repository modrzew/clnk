// Client-server protocol shared by the backend (server/) and the web UI (src/).
//
// Message shapes mirror the subset of Pi's AgentMessage types the UI renders. They are declared here
// instead of imported from the Pi SDK so the client doesn't depend on Pi's packages. Fields the UI
// doesn't use yet (usage, signatures) still arrive over the wire.

export interface TextContent {
  type: "text";
  text: string;
}

export interface ThinkingContent {
  type: "thinking";
  thinking: string;
  redacted?: boolean;
}

export interface ImageContent {
  type: "image";
  data: string;
  mimeType: string;
}

export interface ToolCall {
  type: "toolCall";
  id: string;
  name: string;
  arguments: Record<string, unknown>;
}

export type AssistantContent = TextContent | ThinkingContent | ToolCall;

export interface UserMessage {
  role: "user";
  /** Images the user attached are included here, after the text. */
  content: string | (TextContent | ImageContent)[];
  timestamp: number;
  /**
   * Files the user attached. clnk adds them to the text Pi gets, and the server takes them out again,
   * so `content` only has what the user wrote.
   */
  attachments?: Attachment[];
  /**
   * The schedule that sent the message, rather than the user. clnk adds it to the text Pi gets, and the
   * server takes it out again, like attachments.
   */
  scheduled?: ScheduledNote;
}

/** Marks a user message a schedule sent. */
export interface ScheduledNote {
  scheduleId: string;
  /** The schedule's name when it sent the message. */
  name: string;
}

/** A file attached to a user message. Pi finds it in its chat folder under `attachments/`. */
export interface Attachment {
  /** File name, unique within the chat. */
  name: string;
  mimeType: string;
  size: number;
  /** Also in the message's content as an image. */
  inline: boolean;
}

export interface AssistantMessage {
  role: "assistant";
  content: AssistantContent[];
  provider: string;
  model: string;
  stopReason:
    | "pending"
    | "stop"
    | "length"
    | "toolUse"
    | "error"
    | "aborted"
    | "deferred";
  errorMessage?: string;
  timestamp: number;
}

export interface ToolResultMessage {
  role: "toolResult";
  toolCallId: string;
  toolName: string;
  content: (TextContent | ImageContent)[];
  /** Tool-specific extras, e.g. `{ diff: string }` from the edit tool. */
  details?: unknown;
  isError: boolean;
  timestamp: number;
}

/** A message injected by a Pi extension. Only messages with `display: true` are sent. */
export interface CustomMessage {
  role: "custom";
  customType: string;
  content: string | (TextContent | ImageContent)[];
  display: boolean;
  timestamp: number;
}

/** Marks the point where Pi compacted the context. Earlier messages stay in the transcript. */
export interface CompactionMarker {
  role: "compaction";
  summary: string;
  tokensBefore: number;
  timestamp: number;
}

/**
 * Something Pi shows in the panel next to the chat. The panel has a tab for each file, with the last view of
 * it unless the user opens an earlier one, so showing a changed file again makes a new version of it.
 */
export interface ViewMessage {
  role: "view";
  /** Unique within the chat. */
  id: string;
  /**
   * What draws it: a key of VIEW_KINDS in server/views.ts, and of VIEWERS in src/lib/viewers.ts. Clients
   * can be older than the server, and not know it.
   */
  kind: string;
  title: string;
  /** What to draw: a copy of a file of Pi's, as it was then. */
  file: ViewFile;
  /** How to draw it, as Pi chose. What there is to choose depends on the kind. */
  options: Record<string, unknown>;
  timestamp: number;
}

export interface ViewFile {
  name: string;
  size: number;
}

export type ChatMessage =
  | UserMessage
  | AssistantMessage
  | ToolResultMessage
  | CustomMessage
  | CompactionMarker
  | ViewMessage;

export type ChatStatus = "idle" | "running";

export interface ModelRef {
  provider: string;
  id: string;
}

export interface ModelInfo extends ModelRef {
  name: string;
  reasoning: boolean;
  /** The model can see images. Others get attached images as files only. */
  images: boolean;
  contextWindow: number;
}

/** How full the model's context window is. */
export interface ContextUsage {
  /** Null while unknown: after compaction, until the next response. */
  tokens: number | null;
  contextWindow: number;
}

/**
 * An agent Pi started from a chat, with the pi-subagents extension. It has a Pi session of its own, which
 * clients can only watch.
 */
export interface SubagentSummary {
  /** Unique within the chat. */
  id: string;
  /** The name of its session, like "scout: Find the callers". */
  name: string;
  status: ChatStatus;
  /** Why it failed. Null when it didn't. */
  error: string | null;
  startedAt: number;
}

/** Pi is waiting to send a model request again that failed, e.g. because the model's host is unreachable. */
export interface PendingRetry {
  /** Why the last attempt failed. */
  error: string;
  /** When the next attempt starts, in ms since the epoch. */
  at: number;
}

export interface ChatSummary {
  id: string;
  title: string;
  /**
   * The chat's icon: an emoji from the picker, or null for none.
   */
  icon: string | null;
  /** The project the chat was started in, for good. Null for chats outside of projects. */
  projectId: string | null;
  model: ModelRef;
  status: ChatStatus;
  archived: boolean;
  /** As of the last response. Null until a session reported it. */
  context: ContextUsage | null;
  /** The schedule that started the chat, which may have been deleted since. Null for chats the user started. */
  scheduleId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** A file of a project, shared by all of its chats. Pi sees them in its chat folder under `artefacts/`. */
export interface ArtefactInfo {
  /** File name, unique within the project. */
  name: string;
  size: number;
  /** When the file was uploaded or saved, or last replaced. */
  updatedAt: number;
}

export interface UserInfo {
  id: string;
  name: string;
}

/** When a kind of output in the transcript is expanded, until it's toggled by hand. */
export type ExpandMode = "expanded" | "running" | "collapsed";

export type OutputKind =
  "thinking" | "commands" | "changes" | "reads" | "tools";

export type Theme = "system" | "light" | "dark";

/**
 * The user's preferences, the same on all of their devices: how the UI looks (how each kind of output is
 * expanded, and the colours), and their time zone. The backend only has the fields the user changed, so
 * they come as `Partial<UserSettings>`, and the defaults are up to the client.
 */
export interface UserSettings extends Record<OutputKind, ExpandMode> {
  theme: Theme;
  /** As `#rrggbb`. */
  accent: string;
  /**
   * IANA time zone, e.g. `Europe/Warsaw`. Schedules Pi makes are in it, and Pi is told times in it.
   * Clients set it to their device's when the backend doesn't have it yet.
   */
  timeZone: string;
}

export interface ProjectSummary {
  id: string;
  name: string;
  /** As `ChatSummary.icon`. */
  icon: string | null;
  /** Added to the system prompt of every chat in the project. Empty when there are none. */
  instructions: string;
  /** Archived projects are read-only: no new chats or artefact changes, and their chats can't be continued. */
  archived: boolean;
  /** Sorted by name. */
  artefacts: ArtefactInfo[];
  createdAt: number;
  updatedAt: number;
}

/** A user's own MCP server, in the shape of an entry of Pi's mcp.json. Values are taken literally. */
export type McpServerConfig = McpHttpServerConfig | McpStdioServerConfig;

interface McpServerConfigBase {
  /** What the server offers, in a sentence. Pi lists the server to the model with it. */
  description?: string;
  /** Default: true. */
  enabled?: boolean;
  /** How Pi's model reaches the tools. Default: `codemode`. See Pi's MCP docs. */
  exposure?: "codemode" | "deferred" | "direct" | "hidden";
}

/** A remote server, over streamable HTTP. Without an Authorization header, it can ask to sign in. */
export interface McpHttpServerConfig extends McpServerConfigBase {
  url: string;
  headers?: Record<string, string>;
  /**
   * For a server that doesn't support dynamic client registration: a registered OAuth client.
   * Values are taken literally.
   */
  oauth?: McpOAuthConfig;
}

/**
 * The credentials of a registered OAuth client. Without them, signing in registers a client with the
 * server's authorization server, which not all servers support.
 */
export type McpOAuthConfig = {
  clientId?: string;
  clientSecret?: string;
};

/** A command the backend runs, once for every chat with a loaded Pi session. */
export interface McpStdioServerConfig extends McpServerConfigBase {
  command: string;
  args?: string[];
  env?: Record<string, string>;
}

export interface McpServerInfo {
  /** Unique among the global servers and the user's own. Pi names the tools `mcp__<name>__<tool>`. */
  name: string;
  /** From Pi's mcp.json on the backend, shared by every user. Its config stays on the backend. */
  global: boolean;
  /** Empty when there is none. */
  description: string;
  enabled: boolean;
  /** Of the user's own servers. Null for global ones. */
  config: McpServerConfig | null;
  /**
   * Whether someone signed in to the server: the user to their own, anyone to a global one, which then
   * is for everyone. Null when the server doesn't ask for it.
   */
  signedIn: boolean | null;
  /** A user's server that a global server added later with the same name replaces. */
  hidden: boolean;
}

/** When a schedule sends its message. */
export type ScheduleTiming =
  /** Once, at a time (ms since the epoch). */
  | { kind: "once"; at: number }
  /** Whenever a 5-field cron expression (minute hour day-of-month month day-of-week) matches, in a time zone. */
  | { kind: "cron"; cron: string; timeZone: string };

/** Where a schedule sends its message. */
export type ScheduleTarget =
  /** Into a chat of the user's, as if they sent it, after the run in progress if there is one. */
  | { kind: "chat"; chatId: string }
  /** Into a new chat each time, which it starts with the message. */
  | { kind: "new_chat"; projectId: string | null; model: ModelRef };

export interface ScheduleRun {
  /** When the schedule was due. Runs missed while the server was down happen once, late. */
  scheduledFor: number;
  ranAt: number;
  /** Skipped: the target couldn't take it then, e.g. it's archived, or its last message is still waiting. */
  outcome: "sent" | "skipped" | "failed";
  /** The chat the message went to. Null when it wasn't sent. */
  chatId: string | null;
  /** Why it was skipped or failed, or what was different about sending it, e.g. another model. */
  detail: string | null;
}

/**
 * A message the backend sends on its own, once or on a cron schedule. A one-off schedule is deleted once
 * it has sent its message, and kept with its last run if that failed.
 */
export interface ScheduleSummary {
  id: string;
  name: string;
  /** What the schedule sends. */
  message: string;
  timing: ScheduleTiming;
  target: ScheduleTarget;
  paused: boolean;
  /** The next times it runs, soonest first, at most 3. Empty while paused, or when it won't run again. */
  nextRuns: number[];
  lastRun: ScheduleRun | null;
  /** The chat in which Pi made the schedule. Null when the user made it. */
  createdInChatId: string | null;
  createdAt: number;
  updatedAt: number;
}

// REST: JSON bodies under /api. Failed requests return ErrorResponse with a 4xx/5xx status.
//
// Every request but GET /api/health and POST /api/auth/login needs the token from logging in, as
// `Authorization: Bearer <token>`. GET requests can pass it as `?token=<token>` instead, for links,
// images and the WebSocket, which can't send headers. Without a valid token they get 401.

/** GET /api/health */
export interface HealthResponse {
  ok: true;
  name: "clnk";
  version: string;
}

/**
 * POST /api/auth/login. Accounts are created on the server, with `bun users add <name>`. 429 when a name
 * failed too many times and has to wait, or when too many logins are running.
 */
export interface LoginRequest {
  name: string;
  password: string;
}

/** Logged in until POST /api/auth/logout with the token, or until the password changes. */
export interface LoginResponse {
  token: string;
  user: UserInfo;
}

/* POST /api/auth/logout ends the session of the token it's sent with, and closes its WebSockets. */

/**
 * POST /api/auth/password: changes the user's password. Logs out their other sessions, and keeps this
 * one. 403 if `current` is wrong.
 */
export interface ChangePasswordRequest {
  current: string;
  password: string;
}

/** PATCH /api/settings: any subset of the fields. The others stay as they are. */
export type UpdateSettingsRequest = Partial<UserSettings>;

export interface UpdateSettingsResponse {
  settings: Partial<UserSettings>;
}

/** GET /api/models */
export interface ModelsResponse {
  models: ModelInfo[];
  defaultModel: ModelRef | null;
}

/** GET /api/chats, sorted by most recently updated */
export interface ChatsResponse {
  chats: ChatSummary[];
}

/*
 * Messages can come with files: POST /api/chats and POST /api/chats/:id/messages also take
 * multipart/form-data, with the JSON request in a `request` field and each file in a `files` field.
 * The message can be empty then. Images Pi can read (PNG, JPEG, GIF, WebP) are also sent to the model
 * as images.
 */

/** Largest request body the server takes, files included. */
export const MAX_REQUEST_BYTES = 128 * 1024 ** 2;

/**
 * POST /api/chats: creates the chat and starts a run with the first message. 409 if the project is
 * archived.
 */
export interface CreateChatRequest {
  model: ModelRef;
  message: string;
  /** Starts the chat in this project. */
  projectId?: string;
}

export interface CreateChatResponse {
  chat: ChatSummary;
}

/**
 * POST /api/chats/:id/messages: starts a run. While the chat is running, the message steers the run
 * instead: Pi reads it after its current step. 409 for archived chats and chats of archived projects.
 */
export interface SendMessageRequest {
  message: string;
}

/**
 * POST /api/chats/:id/abort: stops the run. Steering messages Pi hasn't read yet are dropped and their
 * text returned. Files attached to them stay in the chat folder, but aren't part of the chat.
 */
export interface AbortResponse {
  queued: string[];
}

/** PATCH /api/chats/:id: any subset of the fields. */
export interface UpdateChatRequest {
  model?: ModelRef;
  archived?: boolean;
  icon?: string | null;
}

export interface UpdateChatResponse {
  chat: ChatSummary;
}

/**
 * POST /api/chats/:id/rewind: edits or retries a user message, identified by its timestamp. The
 * transcript is cut back to just before it, and it's sent again: as `message` if given, otherwise
 * unchanged. Its attachments are sent again either way. 409 while the chat is running or archived (or
 * its project is), or if the message is no longer in the chat.
 */
export interface RewindRequest {
  timestamp: number;
  message?: string;
}

/** GET /api/projects, sorted by name */
export interface ProjectsResponse {
  projects: ProjectSummary[];
}

/** POST /api/projects */
export interface CreateProjectRequest {
  name: string;
  instructions?: string;
  icon?: string | null;
}

export interface CreateProjectResponse {
  project: ProjectSummary;
}

/** PATCH /api/projects/:id: any subset of the fields. Allowed for archived projects too. */
export interface UpdateProjectRequest {
  name?: string;
  instructions?: string;
  archived?: boolean;
  icon?: string | null;
}

export interface UpdateProjectResponse {
  project: ProjectSummary;
}

/*
 * Artefacts, with the file name URL-encoded as the last path segment:
 * - GET /api/projects/:id/artefacts/:name downloads the file.
 * - PUT /api/projects/:id/artefacts/:name uploads the request body as the file, replacing one with the
 *   same name. Responds with UploadArtefactResponse.
 * - DELETE /api/projects/:id/artefacts/:name deletes it.
 * Uploads and deletes are refused with 409 while the project is archived.
 *
 * GET /api/chats/:id/attachments/:name downloads a file attached to one of the chat's messages, with the
 * file name URL-encoded. 404 once the chat folder was pruned.
 *
 * GET /api/chats/:id/views/:viewId/:name downloads the file of a view, with the file name URL-encoded. It
 * never changes, and doesn't go with the chat folder.
 */
export interface UploadArtefactResponse {
  artefact: ArtefactInfo;
}

/**
 * GET /api/mcp: the MCP servers in the user's chats. Global ones first, then the user's own, each
 * sorted by name.
 */
export interface McpServersResponse {
  servers: McpServerInfo[];
}

/** POST /api/mcp/servers: adds a server of the user's. 409 if the name is taken. */
export interface CreateMcpServerRequest {
  name: string;
  config: McpServerConfig;
}

/** PUT /api/mcp/servers/:name: replaces the config of a server of the user's. It keeps its name. */
export interface UpdateMcpServerRequest {
  config: McpServerConfig;
}

export interface McpServerResponse {
  server: McpServerInfo;
}

/*
 * DELETE /api/mcp/servers/:name deletes a server of the user's, and the user's sign-in to it.
 *
 * Signing in, to the user's own servers and global ones alike, with the server name URL-encoded. A
 * sign-in to a global server is everyone's, and so is signing out of one:
 * 1. POST /api/mcp/servers/:name/login starts it, with StartMcpLoginResponse.
 * 2. The user opens the authorization URL and allows access. The browser is then sent to a page on
 *    127.0.0.1 that doesn't load.
 * 3. POST /api/mcp/servers/:name/redirect with FinishMcpLoginRequest: the address of that page.
 * POST /api/mcp/servers/:name/logout deletes the user's sign-in. Open chats use the change on their next
 * turn.
 */
export interface StartMcpLoginResponse {
  /** Null when no browser was needed: the stored sign-in could be renewed. */
  authorizationUrl: string | null;
}

export interface FinishMcpLoginRequest {
  url: string;
}

/** GET /api/schedules: all of the user's schedules, soonest first. */
export interface SchedulesResponse {
  schedules: ScheduleSummary[];
}

/**
 * POST /api/schedules. A one-off time has to be in the future. The target has to be a chat of the user's
 * that isn't archived, or for new chats, a model that's available and a project of the user's that isn't
 * archived. The name defaults to the start of the message.
 */
export interface CreateScheduleRequest {
  name?: string;
  message: string;
  timing: ScheduleTiming;
  target: ScheduleTarget;
  paused?: boolean;
}

/**
 * PATCH /api/schedules/:id: any subset of the fields. Resuming a recurring schedule skips the runs it
 * missed while paused. Resuming a one-off one whose time has passed needs a new time.
 */
export type UpdateScheduleRequest = Partial<CreateScheduleRequest>;

export interface ScheduleResponse {
  schedule: ScheduleSummary;
}

/*
 * DELETE /api/schedules/:id deletes a schedule. Chats it started stay.
 *
 * POST /api/schedules/:id/run sends the schedule's message right away, paused or not, and responds with
 * RunScheduleResponse once it's sent (or wasn't). Its next run stays as it was, except that a one-off
 * schedule is done once it sent its message.
 */
export interface RunScheduleResponse {
  run: ScheduleRun;
}

export interface ErrorResponse {
  error: string;
}

// WebSocket: /api/ws?token=<token>, one JSON message per frame.

/**
 * The server closes WebSockets with this code when the token isn't valid, or the session ends. Clients
 * should log in again rather than reconnect.
 */
export const UNAUTHORIZED_CLOSE_CODE = 4401;

export type ClientMessage =
  | { type: "subscribe"; chatId: string }
  | { type: "unsubscribe"; chatId: string }
  /** Answered with a `subagent_transcript`, and with another whenever the subagent's transcript changes. */
  | { type: "subscribe_subagent"; chatId: string; subagentId: string }
  | { type: "unsubscribe_subagent"; chatId: string; subagentId: string };

export type ServerMessage =
  /** First message on every connection: who is logged in. */
  | { type: "user"; user: UserInfo }
  /**
   * Sent right after `user` on every connection, and to every connected client of the user when their
   * settings change.
   */
  | { type: "settings"; settings: Partial<UserSettings> }
  /** Sent right after `settings` on every connection: all of the user's projects. */
  | { type: "projects"; projects: ProjectSummary[] }
  /** Sent right after `projects` on every connection: all of the user's chats. */
  | { type: "chats"; chats: ChatSummary[] }
  /** Sent right after `chats` on every connection: all of the user's schedules. */
  | { type: "schedules"; schedules: ScheduleSummary[] }
  /**
   * Sent to every connected client of the schedule's owner when a schedule is created or changes,
   * including when it runs.
   */
  | { type: "schedule_updated"; schedule: ScheduleSummary }
  /** Sent to every connected client of the schedule's owner, e.g. when a one-off schedule is done. */
  | { type: "schedule_deleted"; scheduleId: string }
  /**
   * Sent to every connected client of the project's owner when a project is created or changes,
   * including its artefacts.
   */
  | { type: "project_updated"; project: ProjectSummary }
  /** Sent to every connected client of the chat's owner when a chat is created or changes. */
  | { type: "chat_updated"; chat: ChatSummary }
  /** Sent to every connected client of the chat's owner, e.g. when creating the chat failed. */
  | { type: "chat_deleted"; chatId: string }
  /**
   * Sent to every connected client of the user when their MCP servers or sign-ins change, including
   * sign-ins to global servers by anyone.
   */
  | { type: "mcp_servers"; servers: McpServerInfo[] }
  /**
   * Sent to every connected client of the chat's owner when Pi is done with the chat: it ran, and
   * nothing is running or about to anymore. Not sent when the run was stopped. For notifications.
   */
  | {
      type: "chat_finished";
      chatId: string;
      title: string;
      /** The last run ended with an error. */
      failed: boolean;
      /** The start of Pi's last reply, or the error. Can be empty. */
      text: string;
    }
  /**
   * Full state of a chat. Replaces whatever the client had. Sent in reply to subscribe, and to all
   * subscribers when the transcript is rewound.
   */
  | {
      type: "snapshot";
      chat: ChatSummary;
      messages: ChatMessage[];
      streaming: AssistantMessage | null;
      toolOutput: Record<string, string>;
      queued: string[];
      activity: string | null;
      retry: PendingRetry | null;
      subagents: SubagentSummary[];
    }
  /** A finished message was appended. An assistant message replaces the streaming one. */
  | { type: "message"; chatId: string; message: ChatMessage }
  /** An assistant message started streaming. */
  | { type: "stream_start"; chatId: string; message: AssistantMessage }
  /** A content block of the streaming message was added or finalized. */
  | {
      type: "stream_block";
      chatId: string;
      index: number;
      block: AssistantContent;
    }
  /** Text appended to a text or thinking block of the streaming message. */
  | { type: "stream_delta"; chatId: string; index: number; delta: string }
  /** Output so far of a tool call that is still running. `append` adds to the output sent before. */
  | {
      type: "tool_output";
      chatId: string;
      toolCallId: string;
      text: string;
      append: boolean;
    }
  /** Steering messages Pi hasn't read yet. */
  | { type: "queue"; chatId: string; queued: string[] }
  /** What Pi is doing besides responding, e.g. compacting the context. Null when nothing. */
  | { type: "activity"; chatId: string; activity: string | null }
  /** Pi is waiting to retry a failed model request, or (null) no longer is. */
  | { type: "retry"; chatId: string; retry: PendingRetry | null }
  /** All of the chat's subagents, oldest first. Sent when one starts or changes. */
  | { type: "subagents"; chatId: string; subagents: SubagentSummary[] }
  /**
   * The transcript of a subagent, for clients subscribed to it. `append` adds to the messages sent before.
   * It only has finished messages. Empty when the subagent's session wasn't saved, or is gone.
   */
  | {
      type: "subagent_transcript";
      chatId: string;
      subagentId: string;
      messages: ChatMessage[];
      append: boolean;
    }
  /** A failed reply that Pi left out of the context to try again. It's dropped from the transcript too. */
  | { type: "message_removed"; chatId: string; timestamp: number }
  /** A run failed without producing an assistant error message. */
  | { type: "run_error"; chatId: string; error: string }
  | { type: "error"; error: string };
