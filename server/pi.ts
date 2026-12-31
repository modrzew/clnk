import { existsSync } from "node:fs";
import { StringEnum, Type } from "@earendil-works/pi-ai";
import {
  type AgentSession,
  type AgentSessionEvent,
  createAgentSession,
  createCodemodeExtension,
  createMcpExtension,
  createToolSearchExtension,
  DefaultResourceLoader,
  defineTool,
  getAgentDir,
  type InlineExtension,
  type McpExtensionOptions,
  type McpServerConfig,
  ModelRuntime,
  type SessionEntry,
  SessionManager,
  type SessionMessageEntry,
  SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type {
  McpOAuthState,
  McpOAuthStateStore,
} from "@earendil-works/pi-mcp/oauth";
import type {
  ArtefactInfo,
  ChatMessage,
  ModelRef,
  ModelsResponse,
  ViewMessage,
} from "../shared/protocol";
import { ATTACHMENTS_DIR, toUserMessage } from "./attachments";
import { type Sandbox, TMP_DIR, UNSANDBOXED_TOOLS } from "./sandbox";
import type { PiScheduleInput } from "./schedules";
import { subagentExtension, type Subagent } from "./subagents";
import {
  VIEW_KINDS,
  type ViewData,
  type ViewKind,
  type ViewKinds,
  type ViewRequest,
} from "./views";

export type AgentMessage = Extract<
  AgentSessionEvent,
  { type: "message_end" }
>["message"];

/** Where a project chat's folder links to the project's artefacts. */
export const ARTEFACTS_LINK = "artefacts";

/** Type of the session entries that have a chat's views. */
const VIEW_ENTRY = "clnk-view";

/** Pi configuration shared by every chat. Only the chat folder and transcript differ per chat. */
export interface PiHost {
  modelRuntime: ModelRuntime;
  /** Pi's global config dir (~/.pi/agent): settings, models.json, MCP, extensions. */
  agentDir: string;
  /** Load extensions, codemode and tool search like the CLI does. Tests turn this off. */
  extensions: boolean;
  /** Connect MCP servers, the global ones from Pi's mcp.json and each user's own. Off when null. */
  mcp: McpHost | null;
  /** How long Pi waits to retry failed model requests. */
  retry: RetryPolicy;
  /** Keeps each chat's tools to its own folder. Without it, they reach whatever the server can. */
  sandbox: Sandbox | null;
  /** What Pi can show in the panel next to a chat. */
  viewKinds: ViewKinds;
}

/**
 * Waits between retries of a model request that failed in a way Pi deems worth retrying, e.g. the
 * model's host is unreachable or overloaded. Each wait is twice as long as the one before.
 */
export interface RetryPolicy {
  firstDelayMs: number;
  /** The longest wait, which Pi keeps retrying at. */
  maxDelayMs: number;
}

/**
 * Pi gives up after 3 retries by default. clnk keeps retrying until the request gets through or the
 * run is stopped, so a chat carries on by itself once, e.g., a laptop serving the model wakes up.
 */
export const RETRY_POLICY: RetryPolicy = {
  firstDelayMs: 1000,
  maxDelayMs: 5 * 60_000,
};

/** Where the global MCP servers come from and how Pi connects to servers. Pi's own by default; tests replace them. */
export type McpHost = Pick<
  McpExtensionOptions,
  "loadConfig" | "createTransport"
>;

export async function createPiHost(sandbox: Sandbox | null): Promise<PiHost> {
  return {
    modelRuntime: await ModelRuntime.create(),
    agentDir: getAgentDir(),
    extensions: true,
    mcp: {},
    retry: RETRY_POLICY,
    sandbox,
    viewKinds: VIEW_KINDS,
  };
}

export async function listModels(host: PiHost): Promise<ModelsResponse> {
  const models = (await host.modelRuntime.getAvailable()).map((model) => ({
    provider: model.provider,
    id: model.id,
    name: model.name,
    reasoning: model.reasoning,
    images: model.input.includes("image"),
    contextWindow: model.contextWindow,
  }));
  const settings = SettingsManager.create(host.agentDir, host.agentDir, {
    projectTrusted: false,
  });
  const provider = settings.getDefaultProvider();
  const id = settings.getDefaultModel();
  const configured = models.find(
    (model) => model.provider === provider && model.id === id,
  );
  const fallback = configured ?? models[0];
  return {
    models,
    defaultModel: fallback
      ? { provider: fallback.provider, id: fallback.id }
      : null,
  };
}

export function hasModel(host: PiHost, model: ModelRef): boolean {
  return host.modelRuntime.getModel(model.provider, model.id) !== undefined;
}

export interface ChatSessionOptions {
  chatId: string;
  /** The chat's folder, which Pi is told to stay inside. */
  cwd: string;
  /** Folders outside it that Pi may read, like the project's artefacts. */
  readOnlyDirs: string[];
  sessionDir: string;
  /** Existing transcript to continue. A new one is started when null or missing. */
  sessionFile: string | null;
  model: ModelRef;
  /** The chat owner's MCP servers and sign-ins. */
  mcp: UserMcp;
  /** For chats in a project. */
  project?: ProjectHooks;
  /** Lets Pi see and change the user's schedules. */
  schedules: ScheduleTools;
  /** Prepares what Pi shows in the panel next to the chat. Throws errors worded for Pi. */
  saveView: SaveView;
  /** Called when a subagent of the chat starts or changes, so clients can follow it. */
  onSubagent: (subagent: Subagent) => void;
}

type SaveView = (
  kind: string,
  spec: ViewKind,
  request: ViewRequest,
) => Promise<ViewData>;

/**
 * What the schedule tools do, as Pi in a chat. Each returns what to tell Pi, and throws errors worded
 * for Pi.
 */
export interface ScheduleTools {
  list(): string;
  create(input: PiScheduleInput): string;
  update(id: string, input: PiScheduleInput): string;
  delete(id: string): string;
}

/** What a chat's session needs of its owner's MCP servers. */
export interface UserMcp {
  /** The user's own servers, by name. Read when the session opens and on every change. */
  servers(): Map<string, McpServerConfig>;
  /** Calls `listener` when the user's servers change. Returns a function that stops it. */
  onChange(listener: () => void): () => void;
  /** The user's OAuth sign-ins, to their own servers and global ones. */
  credentials: McpCredentials;
  /** Where Pi logs what the user's servers report. */
  logPath: string;
}

/**
 * What Pi uses of its OAuth credential store, which keeps every MCP sign-in in ~/.pi/agent otherwise.
 * Pi doesn't export the class, so this stands in for it.
 */
export interface McpCredentials {
  forServer(name: string, serverUrl: string): McpServerCredentials;
  /** For noticing sign-ins: Pi reconnects servers whose tokens changed on the next turn. */
  tokens(name: string, serverUrl: string): McpOAuthState["tokens"];
  /** Returns whether there were any. */
  remove(name: string, serverUrl: string): boolean;
}

export interface McpServerCredentials extends McpOAuthStateStore {
  /** Runs `fn` while no other refresh of the server's tokens runs. */
  withRefreshLock<T>(fn: () => Promise<T>): Promise<T>;
}

/** What a chat's session needs from its project. */
export interface ProjectHooks {
  /** The project's part of the system prompt. Read before every run, so changes apply to the next one. */
  prompt(): string | null;
  /** Saves a file as a project artefact. `path` is as Pi gave it. Throws errors worded for Pi. */
  saveArtefact(path: string, name: string | undefined): Promise<ArtefactInfo>;
}

export async function openChatSession(
  host: PiHost,
  options: ChatSessionOptions,
): Promise<AgentSession> {
  const model = host.modelRuntime.getModel(
    options.model.provider,
    options.model.id,
  );
  if (!model)
    throw new Error(
      `Model ${options.model.provider}/${options.model.id} is not available`,
    );

  // Untrusted: the chat folder is Pi's scratch space, so config Pi writes there must not be loaded.
  const settingsManager = SettingsManager.create(options.cwd, host.agentDir, {
    projectTrusted: false,
  });
  // Pi reads this on every retry. Settings overrides wouldn't do: Pi drops them whenever it saves
  // settings, e.g. on switching models.
  const piRetry = settingsManager.getRetrySettings.bind(settingsManager);
  settingsManager.getRetrySettings = () => ({
    ...piRetry(),
    maxRetries: Number.POSITIVE_INFINITY,
    baseDelayMs: host.retry.firstDelayMs,
    maxAgentDelayMs: host.retry.maxDelayMs,
  });
  const resourceLoader = new DefaultResourceLoader({
    cwd: options.cwd,
    agentDir: host.agentDir,
    settingsManager,
    noExtensions: !host.extensions,
    extensionFactories: [
      ...(host.extensions ? builtinExtensions() : []),
      ...(host.mcp ? mcpExtensions(host, host.mcp, options.mcp) : []),
      ...(options.project ? [projectExtension(options.project)] : []),
      scheduleExtension(options.schedules),
      viewExtension(host.viewKinds, options.saveView),
      subagentExtension(options.onSubagent),
    ],
    appendSystemPrompt: [chatInstructions(options.cwd, host.sandbox !== null)],
  });
  await resourceLoader.reload();
  for (const { path, error } of resourceLoader.getExtensions().errors) {
    console.warn(`Failed to load Pi extension ${path}: ${error}`);
  }

  const sessionManager =
    options.sessionFile && existsSync(options.sessionFile)
      ? SessionManager.open(
          options.sessionFile,
          options.sessionDir,
          options.cwd,
        )
      : SessionManager.create(options.cwd, options.sessionDir, {
          id: options.chatId,
        });

  const { session } = await createAgentSession({
    cwd: options.cwd,
    agentDir: host.agentDir,
    model,
    modelRuntime: host.modelRuntime,
    settingsManager,
    resourceLoader,
    sessionManager,
    // Take the place of Pi's own, and of extensions' tools with the same names. `defaultTools`
    // only filters Pi's built-ins, so the replacements follow it themselves.
    customTools: host.sandbox
      ?.tools(
        { cwd: options.cwd, readOnly: options.readOnlyDirs },
        {
          autoResizeImages: settingsManager.getImageAutoResize(),
          commandPrefix: settingsManager.getShellCommandPrefix(),
        },
      )
      .filter((tool) => {
        const defaults = settingsManager.getDefaultTools();
        return !defaults || defaults.includes(tool.name);
      }),
    excludeTools: host.sandbox ? UNSANDBOXED_TOOLS : undefined,
  });
  // Starts extensions (MCP connects here). Without a UI context, extension dialogs are skipped.
  await session.bindExtensions({});
  return session;
}

/** Ends the session like the CLI does on quit: extensions shut down first, which closes MCP servers. */
export async function closeChatSession(session: AgentSession) {
  try {
    await session.extensionRunner.emit({
      type: "session_shutdown",
      reason: "quit",
    });
  } catch (error) {
    console.warn(`Pi extensions failed to shut down: ${String(error)}`);
  }
  session.dispose();
}

/** The SDK doesn't load the CLI's built-in extensions, so register them the same way the CLI does. */
function builtinExtensions(): InlineExtension[] {
  return [
    {
      name: "codemode",
      factory: createCodemodeExtension(),
      replaceable: true,
      builtin: true,
    },
    {
      name: "tool-search",
      factory: createToolSearchExtension(),
      replaceable: true,
      builtin: true,
    },
  ];
}

/** Pi's MCP support, signing in as the chat's owner, and the owner's own servers. */
function mcpExtensions(
  host: PiHost,
  mcp: McpHost,
  user: UserMcp,
): InlineExtension[] {
  return [
    {
      name: "mcp",
      factory: createMcpExtension({
        ...mcp,
        // Has what Pi uses of the class it expects.
        credentials:
          user.credentials as unknown as McpExtensionOptions["credentials"],
        logPath: user.logPath,
      }),
      replaceable: true,
      // Pi only loads built-in extensions along with the others, which tests leave out.
      builtin: host.extensions,
    },
    userServersExtension(user),
  ];
}

/**
 * Adds the user's own MCP servers to the session, and changes them in it when the user does. A server
 * in mcp.json with the same name takes precedence.
 */
function userServersExtension(user: UserMcp): InlineExtension {
  return {
    name: "clnk-mcp",
    factory: (pi) => {
      /** Config of each server added, as JSON. */
      const added = new Map<string, string>();
      const sync = () => {
        const servers = user.servers();
        for (const name of added.keys()) {
          if (servers.has(name)) continue;
          added.delete(name);
          try {
            pi.unregisterMcpServer(name);
          } catch (error) {
            console.warn(
              `Failed to remove MCP server ${name}: ${String(error)}`,
            );
          }
        }
        for (const [name, config] of servers) {
          const json = JSON.stringify(config);
          if (added.get(name) === json) continue;
          try {
            pi.registerMcpServer(name, config);
            added.set(name, json);
          } catch (error) {
            console.warn(`Failed to add MCP server ${name}: ${String(error)}`);
          }
        }
      };
      sync();
      const stop = user.onChange(sync);
      pi.on("session_shutdown", () => stop());
    },
  };
}

/** Adds the project to the system prompt and lets Pi save artefacts. Loaded even when other extensions aren't. */
function projectExtension(project: ProjectHooks): InlineExtension {
  const saveArtefact = defineTool({
    name: "save_artefact",
    label: "Save artefact",
    description:
      "Saves a file from your working directory as an artefact of the project, so that every chat in the project can use it. Artefacts can't be changed or replaced once saved.",
    promptSnippet: "Save a file as an artefact of the project",
    parameters: Type.Object({
      path: Type.String({
        description: "The file to save, relative to your working directory",
      }),
      name: Type.Optional(
        Type.String({
          description:
            "File name of the artefact, if it should differ from the file's own name",
        }),
      ),
    }),
    async execute(_toolCallId, { path, name }) {
      const artefact = await project.saveArtefact(path, name);
      return {
        content: [
          {
            type: "text",
            text: `Saved as the artefact ${artefact.name}. Every chat in the project has it at ${ARTEFACTS_LINK}/${artefact.name}.`,
          },
        ],
        details: { artefact },
      };
    },
  });
  return {
    name: "clnk-project",
    factory: (pi) => {
      pi.on("before_agent_start", (event) => {
        const prompt = project.prompt();
        if (prompt) event.systemPromptOptions.sections.clnk_project = prompt;
      });
      pi.registerTool(saveArtefact);
    },
  };
}

const scheduleTime = {
  at: Type.Optional(
    Type.String({
      description:
        "Once, at this time, like 2026-12-07T09:00. In the user's time zone unless it has an offset.",
    }),
  ),
  in_minutes: Type.Optional(
    Type.Number({ description: "Once, this many minutes from now." }),
  ),
  cron: Type.Optional(
    Type.String({
      description:
        "Repeatedly, whenever this 5-field cron expression (minute hour day-of-month month day-of-week) matches, e.g. 0 9 * * 1-5 for weekdays at 9:00. At most once an hour.",
    }),
  ),
  time_zone: Type.Optional(
    Type.String({
      description:
        "IANA time zone to read at and cron in, if not the user's own.",
    }),
  ),
};

/** Runs a schedule tool. Its result is what to tell Pi, and what it throws is an error for Pi. */
const answer = (tool: () => string) =>
  new Promise<{
    content: { type: "text"; text: string }[];
    details: undefined;
  }>((resolve) =>
    resolve({ content: [{ type: "text", text: tool() }], details: undefined }),
  );

const scheduleInput = (params: {
  name?: string;
  message?: string;
  at?: string;
  in_minutes?: number;
  cron?: string;
  time_zone?: string;
}): PiScheduleInput => ({
  name: params.name,
  message: params.message,
  at: params.at,
  inMinutes: params.in_minutes,
  cron: params.cron,
  timeZone: params.time_zone,
});

/** Lets Pi schedule messages, and see and change all of the user's schedules. Loaded even when other extensions aren't. */
function scheduleExtension(schedules: ScheduleTools): InlineExtension {
  const scheduleMessage = defineTool({
    name: "schedule_message",
    label: "Schedule message",
    description:
      "Schedules a message to be sent later, once or repeatedly, into this chat or into a new chat each time. When it's sent, you get it as a user message that ends in a <scheduled> tag. Use it for reminders, follow-ups and recurring tasks. Give one of at, in_minutes and cron. Repeating schedules run at most once an hour: to do something more often, schedule a one-off message, and schedule the next one when it arrives. list_schedules tells the current time.",
    promptSnippet: "Schedule a message for later, once or repeatedly",
    parameters: Type.Object({
      message: Type.String({
        description:
          "What you'll get when it's sent. Make it stand on its own: in a new chat, you won't have this conversation.",
      }),
      name: Type.Optional(
        Type.String({
          description:
            "A short name the user knows it by. Defaults to the start of the message.",
        }),
      ),
      ...scheduleTime,
      target: Type.Optional(
        StringEnum(["this_chat", "new_chat"] as const, {
          description:
            "this_chat (the default) continues this conversation. new_chat starts a new chat each time, in this chat's project if it's in one, with this chat's model.",
        }),
      ),
    }),
    execute: (_toolCallId, params) =>
      answer(() =>
        schedules.create({ ...scheduleInput(params), target: params.target }),
      ),
  });
  const listSchedules = defineTool({
    name: "list_schedules",
    label: "List schedules",
    description:
      "Lists all of the user's schedules, from any chat, with their ids, and tells the current time in the user's time zone.",
    promptSnippet: "List the user's schedules",
    parameters: Type.Object({}),
    execute: () => answer(() => schedules.list()),
  });
  const updateSchedule = defineTool({
    name: "update_schedule",
    label: "Update schedule",
    description:
      "Changes a schedule of the user's, from any chat: give its id and what to change. A new time (at, in_minutes or cron) replaces the old one. Pause or resume it with paused.",
    promptSnippet: "Change or pause one of the user's schedules",
    parameters: Type.Object({
      id: Type.String({ description: "The schedule's id." }),
      name: Type.Optional(Type.String()),
      message: Type.Optional(Type.String()),
      ...scheduleTime,
      paused: Type.Optional(Type.Boolean()),
    }),
    execute: (_toolCallId, params) =>
      answer(() =>
        schedules.update(params.id, {
          ...scheduleInput(params),
          paused: params.paused,
        }),
      ),
  });
  const deleteSchedule = defineTool({
    name: "delete_schedule",
    label: "Delete schedule",
    description:
      "Deletes a schedule of the user's, from any chat. Chats it started stay.",
    promptSnippet: "Delete one of the user's schedules",
    parameters: Type.Object({
      id: Type.String({ description: "The schedule's id." }),
    }),
    execute: (_toolCallId, { id }) => answer(() => schedules.delete(id)),
  });
  return {
    name: "clnk-schedules",
    factory: (pi) => {
      pi.registerTool(scheduleMessage);
      pi.registerTool(listSchedules);
      pi.registerTool(updateSchedule);
      pi.registerTool(deleteSchedule);
    },
  };
}

/** Lets Pi show things in the panel next to the chat, with a tool for each kind. Loaded even when other extensions aren't. */
function viewExtension(kinds: ViewKinds, saveView: SaveView): InlineExtension {
  return {
    name: "clnk-views",
    factory: (pi) => {
      for (const [kind, spec] of Object.entries(kinds))
        pi.registerTool(
          defineTool({
            name: `show_${kind}`,
            label: `Show ${kind}`,
            description: `${spec.description.replace(/\.$/, "")}, in a panel next to the chat. The panel has what you showed last, as the file was then: when you've changed the file, show it again. The user can go back to what you showed before.`,
            promptSnippet: spec.description,
            parameters: Type.Object({
              ...spec.options,
              path: Type.String({
                description: `The file to show (${spec.extensions.join(", ")}), relative to your working directory`,
              }),
              title: Type.String({
                description:
                  "A short name the user knows it by. Keep it the same when you show a new version.",
              }),
            }),
            async execute(_toolCallId, { path, title, ...options }) {
              const view = await saveView(kind, spec, { path, title, options });
              // Rather than in the tool's result, which clnk doesn't get if a codemode script called it.
              pi.appendEntry(VIEW_ENTRY, view);
              return {
                content: [
                  {
                    type: "text",
                    text: `The panel next to the chat now has ${view.file.name}, as "${title}".`,
                  },
                ],
                details: undefined,
              };
            },
          }),
        );
    },
  };
}

function chatInstructions(cwd: string, sandboxed: boolean): string {
  return [
    "You are running behind clnk, a chat app for Pi. Each chat has its own working directory:",
    cwd,
    "Do not read, create, modify or delete anything outside of this directory.",
    ...(sandboxed
      ? [
          `Your tools run in a sandbox that enforces this: they can only change files in your working directory, and can't read the server's other files. /tmp is not writable, so put temporary files in $TMPDIR (${TMP_DIR}/ in your working directory).`,
        ]
      : []),
    "The directory is scratch space and can be cleared between sessions. If files from earlier in this conversation are missing, tell the user they were lost instead of assuming they still exist.",
    `Files the user attaches to a message are saved in ${ATTACHMENTS_DIR}/ in your working directory, and listed in an <attachments> block at the end of the message. Images marked inline="true" are also included in the message itself. Treat the files as the user's, and leave them unchanged unless asked to change them.`,
    "To show the user an image file (PNG, JPEG, GIF or WebP) from your working directory, embed it in your reply with Markdown, e.g. ![A chart of the results](chart.png), with the path relative to your working directory. The user sees the image where you put it. You don't need to read an image to show it.",
    'To show the user a diagram, chart or schematic, write it as SVG in a fenced code block tagged svg (```svg, then the <svg …>…</svg> markup, then the closing fence). It renders inline in your reply, where you put it, with its text selectable. The app puts a surface behind it and switches between light and dark themes, so don\'t draw a background rect or a shadow/halo to make it readable. Use the theme classes instead: class="fg" for text, class="muted" for secondary text, class="accent" for highlights, class="bg" for a theme-coloured panel; the app\'s CSS variables also work in a style attribute, e.g. style="stroke: var(--border)". Lines and boxes that need their own colour should use opaque colours that read on both themes, with text on them contrasting against the box rather than the theme. Give it a viewBox; scripts and external files are stripped.',
    'A user message that ends in a <scheduled id="…" name="…" due="…" /> tag was sent by one of the user\'s schedules, not typed by the user just now. They may not be watching: do what it asks without waiting for answers, and reply with what they need to know. The tag has the schedule\'s id, to change it with update_schedule.',
  ].join("\n");
}

/** The entries of a transcript's active branch, oldest first, without starting a Pi session. Empty when the file is missing. */
export function readBranch(
  sessionFile: string,
  sessionDir: string,
  cwd: string,
): SessionEntry[] {
  if (!existsSync(sessionFile)) return [];
  return SessionManager.open(sessionFile, sessionDir, cwd).getBranch();
}

export function transcriptFromEntries(entries: SessionEntry[]): ChatMessage[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const retried = new Set(
    entries.flatMap(
      (entry) => retriedReply(entry, (id) => byId.get(id))?.id ?? [],
    ),
  );
  const messages: ChatMessage[] = [];
  for (const entry of entries) {
    if (retried.has(entry.id)) continue;
    const message = entryToMessage(entry);
    if (message) messages.push(message);
  }
  return messages;
}

/**
 * The failed reply that a session entry leaves out of the model's context, if it does. Pi does so to
 * send the request again, e.g. after a network error, and the transcript leaves the reply out too.
 */
export function retriedReply(
  entry: SessionEntry,
  getEntry: (id: string) => SessionEntry | undefined,
): SessionMessageEntry | null {
  if (entry.type !== "context_edit" || entry.replacement !== null) return null;
  const target = getEntry(entry.targetId);
  return target?.type === "message" &&
    target.message.role === "assistant" &&
    target.message.stopReason === "error"
    ? target
    : null;
}

function entryToMessage(entry: SessionEntry): ChatMessage | null {
  switch (entry.type) {
    case "message":
      return toChatMessage(entry.message);
    case "custom_message":
      if (!entry.display) return null;
      return {
        role: "custom",
        customType: entry.customType,
        content: entry.content,
        display: true,
        timestamp: Date.parse(entry.timestamp),
      };
    case "compaction":
      return compactionMarker(
        entry.summary,
        entry.tokensBefore,
        Date.parse(entry.timestamp),
      );
    case "custom":
      return viewFromEntry(entry);
    default:
      return null;
  }
}

/** The view a session entry has, if it's one of a view. */
export function viewFromEntry(entry: SessionEntry): ViewMessage | null {
  if (entry.type !== "custom" || entry.customType !== VIEW_ENTRY) return null;
  return {
    role: "view",
    ...(entry.data as ViewData),
    timestamp: Date.parse(entry.timestamp),
  };
}

/** Messages the UI shows. System prompts and Pi-internal roles are left out. */
export function toChatMessage(message: AgentMessage): ChatMessage | null {
  switch (message.role) {
    case "user":
      return toUserMessage(message);
    case "assistant":
    case "toolResult":
      return message;
    case "custom":
      return message.display ? message : null;
    default:
      return null;
  }
}

export function compactionMarker(
  summary: string,
  tokensBefore: number,
  timestamp: number,
): ChatMessage {
  return { role: "compaction", summary, tokensBefore, timestamp };
}
