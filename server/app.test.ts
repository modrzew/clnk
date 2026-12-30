import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { randomUUID } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  appendFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import {
  type FauxProviderHandle,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxThinking,
  fauxToolCall,
  Type,
} from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
  ChatMessage,
  ChatSummary,
  ClientMessage,
  LoginResponse,
  McpServerInfo,
  ModelRef,
  ProjectSummary,
  ScheduleSummary,
  ServerMessage,
  ViewMessage,
} from "../shared/protocol";
import {
  applyServerMessage,
  emptyTranscript,
  type TranscriptState,
} from "../shared/transcript";
import { type App, startApp } from "./app";
import { Db } from "./db";
import type { McpHost, PiHost, RetryPolicy } from "./pi";
import { checkSandbox, type Sandbox } from "./sandbox";
import type { ViewKinds } from "./views";

const MODEL: ModelRef = { provider: "faux", id: "faux-1" };

const cleanup: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

/** A database in memory that stays open when the app stops, so that a test can restart the server on it. */
class KeptDb extends Db {
  constructor() {
    super(":memory:");
  }
  override close() {}
  end() {
    super.close();
  }
}

/** Short waits, so that tests needn't wait long for Pi to retry. */
const TEST_RETRY: RetryPolicy = { firstDelayMs: 10, maxDelayMs: 20 };

async function createHost(
  dir: string,
  tokensPerSecond = 5000,
  retry = TEST_RETRY,
): Promise<{ host: PiHost; faux: FauxProviderHandle }> {
  const modelRuntime = await ModelRuntime.create({
    authPath: join(dir, "auth.json"),
    modelsPath: null,
    refreshOnCreate: false,
  });
  const faux = fauxProvider({
    provider: "faux",
    models: [
      { id: "faux-1", reasoning: true, contextWindow: 100_000 },
      { id: "faux-2", contextWindow: 200_000 },
    ],
    tokensPerSecond,
  });
  modelRuntime.registerNativeProvider(faux.provider);
  await modelRuntime.setRuntimeApiKey("faux", "test");
  return {
    host: {
      modelRuntime,
      agentDir: join(dir, "agent"),
      extensions: false,
      mcp: null,
      retry,
      sandbox: null,
      viewKinds: {},
    },
    faux,
  };
}

async function setup(
  options: {
    /** Starts the server again on the data dir and database of one that has stopped. */
    restartOf?: { dataDir: string; db?: Db };
    /** Keeps the database on disk, to test that it survives a restart. */
    onDisk?: boolean;
    tokensPerSecond?: number;
    /** Connects MCP servers. */
    mcp?: McpHost;
    /** Locks chats' tools into their folders. */
    sandbox?: Sandbox;
    /** What Pi can show in the panel next to a chat. */
    viewKinds?: ViewKinds;
    /** Loads codemode, with its tool on from the start. */
    codemode?: boolean;
    /** Loads a fake extension that emits the events nicobailon's pi-subagents does. */
    subagents?: boolean;
    idleTimeoutMs?: number;
    retry?: RetryPolicy;
    /** Pi's replies from the start, for runs schedules start as soon as the server does. */
    responses?: Parameters<FauxProviderHandle["setResponses"]>[0];
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "clnk-test-"));
  const dataDir = options.restartOf?.dataDir ?? join(dir, "data");
  const { host, faux } = await createHost(
    dir,
    options.tokensPerSecond,
    options.retry,
  );
  if (options.responses) faux.setResponses(options.responses);
  host.mcp = options.mcp ?? null;
  host.sandbox = options.sandbox ?? null;
  host.viewKinds = options.viewKinds ?? {};
  if (options.codemode) {
    host.extensions = true;
    mkdirSync(host.agentDir, { recursive: true });
    writeFileSync(
      join(host.agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["+codemode"] }),
    );
  }
  if (options.subagents) {
    host.extensions = true;
    mkdirSync(join(host.agentDir, "extensions"), { recursive: true });
    writeFileSync(
      join(host.agentDir, "extensions", "fake-subagents.ts"),
      FAKE_SUBAGENTS_EXTENSION,
    );
  }
  // Committing to a database on disk syncs it, which takes ~10ms a time on some filesystems.
  const db = options.restartOf
    ? options.restartOf.db
    : options.onDisk
      ? undefined
      : new KeptDb();
  if (db instanceof KeptDb && !options.restartOf) cleanup.push(() => db.end());
  const createUser = (name: string) => {
    if (db) return addUser(db, name);
    mkdirSync(dataDir, { recursive: true });
    const onDiskDb = new Db(join(dataDir, "clnk.db"));
    try {
      addUser(onDiskDb, name);
    } finally {
      onDiskDb.close();
    }
  };
  // A restarted server has the account already.
  if (!options.restartOf) createUser("alice");
  const app = startApp({
    config: {
      host: "127.0.0.1",
      port: 0,
      dataDir,
      webDir: null,
      sandbox: { mode: "off", readOnly: [], env: [] },
    },
    pi: host,
    idleTimeoutMs: options.idleTimeoutMs ?? 50,
    db,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await app.stop();
  };
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), stop);
  const { token, user } = await login(app, "alice");
  return {
    app,
    faux,
    dataDir,
    db,
    agentDir: host.agentDir,
    stop,
    token,
    userId: user.id,
    api: (path: string, init?: RequestInit) => request(app, path, init, token),
    connect: () => TestClient.connect(app, token),
    /** Fetches a file the way links do, with the token in the URL. */
    download: (path: string) => fetch(withToken(new URL(path, app.url), token)),
    /** Adds another account, logged in. */
    createUser,
    otherUser: async (name: string) => {
      createUser(name);
      const other = await login(app, name);
      return {
        api: (path: string, init?: RequestInit) =>
          request(app, path, init, other.token),
        connect: () => TestClient.connect(app, other.token),
      };
    },
  };
}

/**
 * The hash of "secret" at the lowest argon2 cost. Hashing at Bun's default cost takes ~100ms, and
 * verifying it again on every login, which adds up when every test creates an account.
 */
const PASSWORD_HASH = await Bun.password.hash("secret", {
  algorithm: "argon2id",
  memoryCost: 8,
  timeCost: 1,
});

/** Creates an account with the password "secret". */
function addUser(db: Db, name: string) {
  db.insertUser({
    id: randomUUID(),
    name,
    passwordHash: PASSWORD_HASH,
    createdAt: Date.now(),
  });
}

async function login(app: App, name: string, password = "secret") {
  const { status, body } = await request(
    app,
    "/api/auth/login",
    post({ name, password }),
  );
  if (status !== 200) throw new Error(body.error);
  return body as LoginResponse;
}

async function request(
  app: App,
  path: string,
  init?: RequestInit,
  token?: string,
) {
  const response = await fetch(new URL(path, app.url), {
    ...init,
    headers: {
      // Multipart requests get their Content-Type, with the boundary, from fetch.
      ...(!(init?.body instanceof FormData) && {
        "Content-Type": "application/json",
      }),
      ...(token && { Authorization: `Bearer ${token}` }),
      ...init?.headers,
    },
  });
  return { status: response.status, body: (await response.json()) as any };
}

function withToken(url: URL, token: string): URL {
  url.searchParams.set("token", token);
  return url;
}

function post(body: unknown): RequestInit {
  return { method: "POST", body: JSON.stringify(body) };
}

/** A request with files, as the web UI sends it. */
function postFiles(body: unknown, files: File[]): RequestInit {
  const form = new FormData();
  form.append("request", JSON.stringify(body));
  for (const file of files) form.append("files", file);
  return { method: "POST", body: form };
}

/** A 1x1 PNG. */
const PNG = Uint8Array.fromBase64(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
);

function put(body: string): RequestInit {
  return {
    method: "PUT",
    body,
    headers: { "Content-Type": "application/octet-stream" },
  };
}

/** A WebSocket client that keeps a transcript for every chat it subscribes to, like the web UI does. */
class TestClient {
  received: ServerMessage[] = [];
  closeCode: number | null = null;
  transcripts = new Map<string, TranscriptState>();
  chats = new Map<string, ChatSummary>();
  projects = new Map<string, ProjectSummary>();
  private listeners = new Set<() => void>();

  private constructor(private ws: WebSocket) {
    ws.onmessage = (event) => {
      const msg = JSON.parse(String(event.data)) as ServerMessage;
      this.received.push(msg);
      if (msg.type === "chats")
        for (const chat of msg.chats) this.chats.set(chat.id, chat);
      if (msg.type === "chat_updated" || msg.type === "snapshot")
        this.chats.set(msg.chat.id, msg.chat);
      if (msg.type === "chat_deleted") this.chats.delete(msg.chatId);
      if (msg.type === "projects")
        for (const project of msg.projects)
          this.projects.set(project.id, project);
      if (msg.type === "project_updated")
        this.projects.set(msg.project.id, msg.project);
      const chatId =
        msg.type === "snapshot"
          ? msg.chat.id
          : "chatId" in msg
            ? msg.chatId
            : null;
      if (chatId)
        this.transcripts.set(
          chatId,
          applyServerMessage(this.transcript(chatId), msg),
        );
      for (const listener of this.listeners) listener();
    };
    ws.onclose = (event) => {
      this.closeCode = event.code;
      for (const listener of this.listeners) listener();
    };
  }

  static async connect(app: App, token?: string): Promise<TestClient> {
    const url = new URL("/api/ws", app.url);
    url.protocol = "ws:";
    if (token) withToken(url, token);
    const ws = new WebSocket(url);
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = reject;
    });
    const client = new TestClient(ws);
    cleanup.push(() => ws.close());
    return client;
  }

  send(msg: ClientMessage) {
    this.ws.send(JSON.stringify(msg));
  }

  transcript(chatId: string): TranscriptState {
    return this.transcripts.get(chatId) ?? emptyTranscript;
  }

  waitFor(predicate: () => boolean, timeoutMs = 5000): Promise<void> {
    return new Promise((resolve, reject) => {
      const check = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        this.listeners.delete(check);
        resolve();
      };
      const timer = setTimeout(() => {
        this.listeners.delete(check);
        reject(new Error("Timed out waiting for server messages"));
      }, timeoutMs);
      this.listeners.add(check);
      check();
    });
  }

  waitForStatus(chatId: string, status: ChatSummary["status"]) {
    return this.waitFor(() => this.chats.get(chatId)?.status === status);
  }
}

function roles(state: TranscriptState) {
  return state.messages.map((message) => message.role);
}

/** Text of each user message and each assistant message's text blocks. */
function texts(state: TranscriptState) {
  return state.messages.flatMap((message) => {
    if (message.role === "user")
      return typeof message.content === "string"
        ? [message.content]
        : message.content.flatMap((part) =>
            part.type === "text" ? [part.text] : [],
          );
    if (message.role === "assistant")
      return message.content.flatMap((block) =>
        block.type === "text" ? [block.text] : [],
      );
    return [];
  });
}

function userTimestamp(state: TranscriptState, text: string): number {
  const message = state.messages.find(
    (message) =>
      message.role === "user" &&
      texts({ ...state, messages: [message] })[0] === text,
  );
  if (!message) throw new Error(`No user message "${text}"`);
  return message.timestamp;
}

/** Creates a chat and waits until its first run is done. */
async function startChat(
  { connect, api }: Pick<Awaited<ReturnType<typeof setup>>, "connect" | "api">,
  message = "Hi",
) {
  const client = await connect();
  const { body } = await api("/api/chats", post({ model: MODEL, message }));
  const chatId = body.chat.id as string;
  client.send({ type: "subscribe", chatId });
  await client.waitForStatus(chatId, "idle");
  await client.waitFor(() => client.transcript(chatId).loaded);
  return { client, chatId };
}

/** Waits for a run to end with the given reply. */
async function waitForReply(client: TestClient, chatId: string, text: string) {
  await client.waitFor(() => texts(client.transcript(chatId)).at(-1) === text);
  await client.waitForStatus(chatId, "idle");
}

function patch(body: unknown): RequestInit {
  return { method: "PATCH", body: JSON.stringify(body) };
}

/** Each tool result in the chat: the tool, whether it failed, and its text. */
function toolResults(client: TestClient, chatId: string) {
  return client
    .transcript(chatId)
    .messages.flatMap((message) =>
      message.role === "toolResult"
        ? [
            [
              message.toolName,
              message.isError,
              message.content
                .map((part) => (part.type === "text" ? part.text : ""))
                .join(""),
            ],
          ]
        : [],
    );
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out");
    await Bun.sleep(10);
  }
}

/**
 * An MCP server over streamable HTTP at /mcp, with an `echo` tool. With `oauth`, it takes requests
 * with the token its authorization server hands out for the code `code-1` only. With `"tools"`, only
 * tool calls need it, like Google's servers.
 */
function startMcpServer({ oauth = false }: { oauth?: boolean | "tools" } = {}) {
  /** Methods of the JSON-RPC requests and notifications it got. */
  const methods: string[] = [];
  /** The forms of its token requests. */
  const tokenForms: URLSearchParams[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const { origin } = url;
      switch (url.pathname) {
        case "/mcp": {
          const signInFirst = () =>
            new Response("Sign in first", {
              status: 401,
              headers: {
                "WWW-Authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
              },
            });
          const signedIn =
            req.headers.get("Authorization") === "Bearer token-1";
          if (oauth === true && !signedIn) return signInFirst();
          if (req.method !== "POST") return new Response(null, { status: 405 });
          const message = (await req.json()) as {
            id?: number;
            method: string;
            params: any;
          };
          if (oauth === "tools" && message.method === "tools/call" && !signedIn)
            return signInFirst();
          methods.push(message.method);
          if (message.id === undefined)
            return new Response(null, { status: 202 });
          return Response.json({
            jsonrpc: "2.0",
            id: message.id,
            result: mcpResult(message.method, message.params),
          });
        }
        case "/.well-known/oauth-protected-resource/mcp":
          return Response.json({
            resource: `${origin}/mcp`,
            authorization_servers: [origin],
          });
        case "/.well-known/oauth-authorization-server":
          return Response.json({
            issuer: origin,
            authorization_endpoint: `${origin}/authorize`,
            token_endpoint: `${origin}/token`,
            registration_endpoint: `${origin}/register`,
            response_types_supported: ["code"],
            grant_types_supported: ["authorization_code", "refresh_token"],
            code_challenge_methods_supported: ["S256"],
            token_endpoint_auth_methods_supported: [
              "none",
              "client_secret_post",
            ],
          });
        case "/register":
          return Response.json(
            { ...((await req.json()) as object), client_id: "client-1" },
            { status: 201 },
          );
        case "/token": {
          const form = new URLSearchParams(await req.text());
          tokenForms.push(form);
          if (form.get("code") !== "code-1" || !form.get("code_verifier"))
            return Response.json({ error: "invalid_grant" }, { status: 400 });
          return Response.json({
            access_token: "token-1",
            token_type: "Bearer",
            expires_in: 3600,
            refresh_token: "refresh-1",
          });
        }
      }
      return new Response("Not found", { status: 404 });
    },
  });
  cleanup.push(() => server.stop(true));
  return {
    origin: server.url.origin,
    url: `${server.url.origin}/mcp`,
    methods,
    tokenForms,
  };
}

function mcpResult(method: string, params: any) {
  switch (method) {
    case "initialize":
      return {
        protocolVersion: params.protocolVersion,
        capabilities: { tools: {} },
        serverInfo: { name: "test", version: "1.0.0" },
      };
    case "tools/list":
      return {
        tools: [
          {
            name: "echo",
            description: "Echoes the text",
            inputSchema: {
              type: "object",
              properties: { text: { type: "string" } },
            },
          },
        ],
      };
    case "tools/call":
      return {
        content: [{ type: "text", text: `echo: ${params.arguments.text}` }],
      };
  }
  return {};
}

/** Signs in to an MCP server of startMcpServer's, as if the user pasted the address. */
async function signIn(
  api: Awaited<ReturnType<typeof setup>>["api"],
  name: string,
) {
  const path = `/api/mcp/servers/${name}`;
  const { body } = await api(`${path}/login`, post({}));
  const authorization = new URL(body.authorizationUrl);
  const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
  redirect.searchParams.set("code", "code-1");
  redirect.searchParams.set("state", authorization.searchParams.get("state")!);
  return api(`${path}/redirect`, post({ url: redirect.href }));
}

/** Everything the model is told up front, and told later when it changes. */
function systemText(context: {
  messages: { role: string }[];
  systemPrompt?: string;
}) {
  return (
    (context.systemPrompt ?? "") +
    JSON.stringify(
      context.messages.filter((message) => message.role === "system"),
    )
  );
}

async function createProject(
  api: Awaited<ReturnType<typeof setup>>["api"],
  name: string,
  instructions?: string,
) {
  const { body } = await api("/api/projects", post({ name, instructions }));
  return body.project.id as string;
}

/** Takes ~100ms to stream at 400 tokens a second, long enough for a test to act while it runs. */
const SLOW_REPLY = "A reply that takes a little while to stream out. ".repeat(
  3,
);

describe("backend", () => {
  test("reports health and the available models", async () => {
    const { api } = await setup();
    expect((await api("/api/health")).body).toMatchObject({
      ok: true,
      name: "clnk",
    });
    const models = await api("/api/models");
    expect(models.body.models).toContainEqual(
      expect.objectContaining({
        provider: "faux",
        id: "faux-1",
        reasoning: true,
      }),
    );
    expect(models.body.defaultModel).toEqual(MODEL);
  });

  test("creates a chat and streams the run to subscribers", async () => {
    const { connect, faux, api } = await setup();
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxThinking("Let me check."),
          fauxText("Running it."),
          fauxToolCall("bash", { command: "echo hi" }),
        ],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("All done."),
    ]);
    const client = await connect();

    const created = await api(
      "/api/chats",
      post({ model: MODEL, message: "Say hi\nwith bash" }),
    );
    expect(created.status).toBe(201);
    const chat = created.body.chat as ChatSummary;
    expect(chat).toMatchObject({
      title: "Say hi",
      model: MODEL,
      status: "running",
      archived: false,
    });

    client.send({ type: "subscribe", chatId: chat.id });
    await client.waitForStatus(chat.id, "idle");
    await client.waitFor(
      () => client.transcript(chat.id).messages.length === 4,
    );

    const transcript = client.transcript(chat.id);
    expect(roles(transcript)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
    ]);
    expect(transcript.streaming).toBeNull();
    const [, first, result, last] = transcript.messages;
    expect(
      first.role === "assistant" && first.content.map((block) => block.type),
    ).toEqual(["thinking", "text", "toolCall"]);
    expect(result).toMatchObject({
      role: "toolResult",
      toolName: "bash",
      isError: false,
    });
    expect(last).toMatchObject({
      role: "assistant",
      content: [{ type: "text", text: "All done." }],
    });

    const list = await api("/api/chats");
    expect(list.body.chats).toEqual([
      expect.objectContaining({ id: chat.id, status: "idle" }),
    ]);
  });

  test("a client that joins mid-stream catches up with the same transcript", async () => {
    const { connect, faux, api } = await setup({ tokensPerSecond: 400 });
    const text =
      "This answer streams slowly so a second client can join half way through. ".repeat(
        2,
      );
    faux.setResponses([
      fauxAssistantMessage([
        fauxThinking("Thinking it over first."),
        fauxText(text),
      ]),
    ]);
    const early = await connect();

    const { body } = await api(
      "/api/chats",
      post({ model: MODEL, message: "Tell me something long" }),
    );
    const chatId = body.chat.id as string;
    early.send({ type: "subscribe", chatId });
    await early.waitFor(
      () =>
        early.received.filter((msg) => msg.type === "stream_delta").length > 3,
    );

    const late = await connect();
    late.send({ type: "subscribe", chatId });
    await late.waitFor(() => late.transcript(chatId).loaded);
    expect(late.transcript(chatId).streaming).not.toBeNull();

    await Promise.all([
      early.waitForStatus(chatId, "idle"),
      late.waitForStatus(chatId, "idle"),
    ]);
    await late.waitFor(() => late.transcript(chatId).messages.length === 2);
    expect(late.transcript(chatId)).toEqual(early.transcript(chatId));
    expect(late.transcript(chatId).messages[1]).toMatchObject({
      content: [{ type: "thinking" }, { type: "text", text }],
    });
  });

  test("a message sent while the chat is running steers the run", async () => {
    const { connect, faux, api } = await setup({ tokensPerSecond: 400 });
    faux.setResponses([
      fauxAssistantMessage(SLOW_REPLY),
      fauxAssistantMessage("Changed course."),
    ]);
    const client = await connect();
    const { body } = await api(
      "/api/chats",
      post({ model: MODEL, message: "First" }),
    );
    const chatId = body.chat.id as string;
    client.send({ type: "subscribe", chatId });
    await client.waitFor(() => client.transcript(chatId).streaming !== null);

    const steer = await api(
      `/api/chats/${chatId}/messages`,
      post({ message: "Change of plans" }),
    );
    expect(steer.status).toBe(202);
    await client.waitFor(
      () => client.transcript(chatId).queued[0] === "Change of plans",
    );

    await client.waitForStatus(chatId, "idle");
    await client.waitFor(() => client.transcript(chatId).messages.length === 4);
    expect(texts(client.transcript(chatId))).toEqual([
      "First",
      SLOW_REPLY,
      "Change of plans",
      "Changed course.",
    ]);
    expect(client.transcript(chatId).queued).toEqual([]);
  });

  test("stops a run and hands back the steering messages Pi hadn't read", async () => {
    const { connect, faux, api } = await setup({ tokensPerSecond: 400 });
    faux.setResponses([fauxAssistantMessage(SLOW_REPLY)]);
    const client = await connect();
    const { body } = await api(
      "/api/chats",
      post({ model: MODEL, message: "First" }),
    );
    const chatId = body.chat.id as string;
    client.send({ type: "subscribe", chatId });
    await client.waitFor(() => client.transcript(chatId).streaming !== null);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Also this" }));

    const stopped = await api(`/api/chats/${chatId}/abort`, post({}));
    expect(stopped.body).toEqual({ queued: ["Also this"] });
    await client.waitForStatus(chatId, "idle");
    const transcript = client.transcript(chatId);
    expect(transcript.queued).toEqual([]);
    expect(transcript.messages.at(-1)).toMatchObject({
      role: "assistant",
      stopReason: "aborted",
    });
    expect(roles(transcript)).toEqual(["user", "assistant"]);
  });

  test("tells clients when Pi is done with a chat, unless the run was stopped", async () => {
    const setupResult = await setup({ tokensPerSecond: 400 });
    const { faux, api } = setupResult;
    faux.setResponses([
      fauxAssistantMessage(
        [fauxText("Running it."), fauxToolCall("bash", { command: "echo hi" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("All   done.\nBye."),
    ]);
    const { client, chatId } = await startChat(setupResult, "First\nline");
    const finished = () =>
      client.received.filter((msg) => msg.type === "chat_finished");
    await client.waitFor(() => finished().length === 1);
    expect(finished()).toEqual([
      {
        type: "chat_finished",
        chatId,
        title: "First",
        failed: false,
        text: "All done. Bye.",
      },
    ]);

    faux.setResponses([
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "Boom" }),
    ]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Again" }));
    await client.waitFor(() => finished().length === 2);
    expect(finished()[1]).toMatchObject({ failed: true, text: "Boom" });

    faux.setResponses([fauxAssistantMessage(SLOW_REPLY)]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Slow" }));
    await client.waitFor(() => client.transcript(chatId).streaming !== null);
    await api(`/api/chats/${chatId}/abort`, post({}));
    await client.waitForStatus(chatId, "idle");
    await Bun.sleep(20);
    expect(finished()).toHaveLength(2);
  });

  test("retries a failed request until it gets through, leaving the failed attempts out", async () => {
    const setupResult = await setup({ idleTimeoutMs: 60_000 });
    const { faux, api, stop } = setupResult;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(setupResult);
    // Pi saves its settings on switching models, which must keep clnk's retries.
    await api(
      `/api/chats/${chatId}`,
      patch({ model: { provider: "faux", id: "faux-2" } }),
    );

    // More failures than Pi retries by default.
    const attempts: number[] = [];
    const attempt = (reply: ReturnType<typeof fauxAssistantMessage>) => () => {
      attempts.push(Date.now());
      return reply;
    };
    const unreachable = fauxAssistantMessage("", {
      stopReason: "error",
      errorMessage: "Connection error.",
    });
    faux.setResponses([
      ...Array.from({ length: 6 }, () => attempt(unreachable)),
      attempt(fauxAssistantMessage("Back again.")),
    ]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Again" }));
    await waitForReply(client, chatId, "Back again.");

    expect(texts(client.transcript(chatId))).toEqual([
      "Hi",
      "Hello!",
      "Again",
      "Back again.",
    ]);
    expect(roles(client.transcript(chatId))).toEqual([
      "user",
      "assistant",
      "user",
      "assistant",
    ]);
    expect(client.transcript(chatId).retry).toBeNull();
    const retries = client.received.flatMap((msg) =>
      msg.type === "retry" && msg.retry ? [msg.retry.error] : [],
    );
    expect(retries).toEqual(Array(6).fill("Connection error."));

    // Twice as long each time, up to the longest wait: 10, 20, 20, 20, 20 and 20 ms.
    expect(attempts).toHaveLength(7);
    const waits = attempts
      .slice(1)
      .map((time, index) => time - attempts[index]);
    waits.forEach((wait, index) =>
      expect(wait).toBeGreaterThanOrEqual(index === 0 ? 9 : 19),
    );
    // Without the longest wait, they'd add up to 630 ms.
    expect(attempts[6] - attempts[0]).toBeLessThan(400);

    // The session file has the failed attempts, but the transcript leaves them out after a restart too.
    await stop();
    const restarted = await setup({ restartOf: setupResult });
    const reconnected = await restarted.connect();
    reconnected.send({ type: "subscribe", chatId });
    await reconnected.waitFor(() => reconnected.transcript(chatId).loaded);
    expect(reconnected.transcript(chatId).messages).toEqual(
      client.transcript(chatId).messages,
    );
  });

  test("stopping a chat that waits to retry ends the run", async () => {
    const { connect, faux, api } = await setup({
      retry: { firstDelayMs: 60_000, maxDelayMs: 60_000 },
    });
    faux.setResponses([
      fauxAssistantMessage("", {
        stopReason: "error",
        errorMessage: "Connection error.",
      }),
    ]);
    const client = await connect();
    const { body } = await api(
      "/api/chats",
      post({ model: MODEL, message: "Hi" }),
    );
    const chatId = body.chat.id as string;
    client.send({ type: "subscribe", chatId });
    // Pi announces the retry just before it leaves the failed reply out.
    await client.waitFor(
      () =>
        client.transcript(chatId).retry !== null &&
        client.transcript(chatId).messages.length === 1,
    );
    expect(client.transcript(chatId).retry?.error).toBe("Connection error.");
    expect(client.transcript(chatId).retry?.at).toBeGreaterThan(
      Date.now() + 50_000,
    );
    expect(roles(client.transcript(chatId))).toEqual(["user"]);
    expect(client.chats.get(chatId)?.status).toBe("running");

    await api(`/api/chats/${chatId}/abort`, post({}));
    await client.waitForStatus(chatId, "idle");
    expect(client.transcript(chatId).retry).toBeNull();
    expect(roles(client.transcript(chatId))).toEqual(["user"]);
    expect(client.received.some((msg) => msg.type === "chat_finished")).toBe(
      false,
    );
  });

  test("switches the chat's model and reports how full the context is", async () => {
    const setupResult = await setup();
    const { faux, api } = setupResult;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(setupResult);
    await client.waitFor(() => client.chats.get(chatId)?.context !== null);
    const context = client.chats.get(chatId)?.context;
    expect(context?.contextWindow).toBe(100_000);
    expect(context?.tokens).toBeGreaterThan(0);

    const switched = await api(
      `/api/chats/${chatId}`,
      patch({ model: { provider: "faux", id: "faux-2" } }),
    );
    expect(switched.status).toBe(200);
    expect(switched.body.chat).toMatchObject({
      model: { provider: "faux", id: "faux-2" },
      context: { contextWindow: 200_000, tokens: context?.tokens },
    });

    faux.setResponses([fauxAssistantMessage("Hello from faux-2!")]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Again" }));
    await client.waitForStatus(chatId, "idle");
    await client.waitFor(() => client.transcript(chatId).messages.length === 4);
    expect(client.transcript(chatId).messages[3]).toMatchObject({
      role: "assistant",
      model: "faux-2",
    });

    // Once the idle session is unloaded, switching only updates the chat.
    await Bun.sleep(100);
    const back = await api(`/api/chats/${chatId}`, patch({ model: MODEL }));
    expect(back.body.chat.model).toEqual(MODEL);
    expect(back.body.chat.context.contextWindow).toBe(100_000);
    expect(
      (
        await api(
          `/api/chats/${chatId}`,
          patch({ model: { provider: "faux", id: "nope" } }),
        )
      ).status,
    ).toBe(400);
  });

  test("archived chats can't be continued until they're unarchived", async () => {
    const setupResult = await setup();
    const { faux, api } = setupResult;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(setupResult);

    const archived = await api(
      `/api/chats/${chatId}`,
      patch({ archived: true }),
    );
    expect(archived.body.chat.archived).toBe(true);
    await client.waitFor(() => client.chats.get(chatId)?.archived === true);
    expect((await api("/api/chats")).body.chats[0].archived).toBe(true);
    expect(
      (await api(`/api/chats/${chatId}/messages`, post({ message: "Hi" })))
        .status,
    ).toBe(409);
    const timestamp = userTimestamp(client.transcript(chatId), "Hi");
    expect(
      (await api(`/api/chats/${chatId}/rewind`, post({ timestamp }))).status,
    ).toBe(409);

    await api(`/api/chats/${chatId}`, patch({ archived: false }));
    faux.setResponses([fauxAssistantMessage("Welcome back.")]);
    expect(
      (await api(`/api/chats/${chatId}/messages`, post({ message: "Hi" })))
        .status,
    ).toBe(202);
    await client.waitForStatus(chatId, "idle");
  });

  test("sets icons on chats and projects", async () => {
    const setupResult = await setup();
    const { faux, api } = setupResult;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(setupResult);

    const iconed = await api(`/api/chats/${chatId}`, patch({ icon: "🚀" }));
    expect(iconed.body.chat.icon).toBe("🚀");
    await client.waitFor(() => client.chats.get(chatId)?.icon === "🚀");
    expect(
      (await api(`/api/chats/${chatId}`, patch({ icon: "✨" }))).body.chat.icon,
    ).toBe("✨");
    expect(
      (await api(`/api/chats/${chatId}`, patch({ icon: null }))).body.chat.icon,
    ).toBe(null);
    expect(
      (await api(`/api/chats/${chatId}`, patch({ icon: 42 }))).status,
    ).toBe(400);

    const created = await api(
      "/api/projects",
      post({ name: "Thesis", icon: "📚" }),
    );
    expect(created.body.project.icon).toBe("📚");
    const projectId = created.body.project.id as string;
    const edited = await api(
      `/api/projects/${projectId}`,
      patch({ icon: "📝" }),
    );
    expect(edited.body.project.icon).toBe("📝");
  });

  test("editing or retrying a message replaces it and everything after it", async () => {
    const setupResult = await setup();
    const { faux, api, stop } = setupResult;
    faux.setResponses([fauxAssistantMessage("One.")]);
    const { client, chatId } = await startChat(setupResult, "First");
    faux.setResponses([fauxAssistantMessage("Two.")]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Second" }));
    await waitForReply(client, chatId, "Two.");

    // What the model is sent: the cut-off messages are gone from its context.
    let seen: string[] = [];
    faux.setResponses([
      (context) => {
        seen = context.messages.flatMap((message) =>
          message.role === "system"
            ? []
            : typeof message.content === "string"
              ? [message.content]
              : message.content.flatMap((part) =>
                  part.type === "text" ? [part.text] : [],
                ),
        );
        return fauxAssistantMessage("Two, edited.");
      },
    ]);
    const second = userTimestamp(client.transcript(chatId), "Second");
    const edited = await api(
      `/api/chats/${chatId}/rewind`,
      post({ timestamp: second, message: "Second, edited" }),
    );
    expect(edited.status).toBe(202);
    await waitForReply(client, chatId, "Two, edited.");
    expect(texts(client.transcript(chatId))).toEqual([
      "First",
      "One.",
      "Second, edited",
      "Two, edited.",
    ]);
    expect(seen).toEqual(["First", "One.", "Second, edited"]);

    // The cut-off message can't be rewound to anymore.
    expect(
      (await api(`/api/chats/${chatId}/rewind`, post({ timestamp: second })))
        .status,
    ).toBe(409);

    // Retrying sends the same message again.
    faux.setResponses([fauxAssistantMessage("One, retried.")]);
    const first = userTimestamp(client.transcript(chatId), "First");
    await api(`/api/chats/${chatId}/rewind`, post({ timestamp: first }));
    await waitForReply(client, chatId, "One, retried.");
    expect(texts(client.transcript(chatId))).toEqual([
      "First",
      "One, retried.",
    ]);
    expect(client.chats.get(chatId)?.title).toBe("First");

    // Editing the first message renames the chat.
    faux.setResponses([fauxAssistantMessage("A fresh start.")]);
    await api(
      `/api/chats/${chatId}/rewind`,
      post({
        timestamp: userTimestamp(client.transcript(chatId), "First"),
        message: "Brand new start",
      }),
    );
    await waitForReply(client, chatId, "A fresh start.");
    expect(client.chats.get(chatId)?.title).toBe("Brand new start");

    // The session file continues from the edited branch.
    await stop();
    const restarted = await setup({ restartOf: setupResult });
    const reconnected = await restarted.connect();
    reconnected.send({ type: "subscribe", chatId });
    await reconnected.waitFor(() => reconnected.transcript(chatId).loaded);
    expect(texts(reconnected.transcript(chatId))).toEqual([
      "Brand new start",
      "A fresh start.",
    ]);
  });

  test("streams a tool's output while it runs", async () => {
    const { faux, connect, api, dataDir, userId } = await setup();
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("bash", {
          // Waits for the test to see the first line.
          command:
            "echo line1; until [ -e go ]; do sleep 0.01; done; echo line2",
        }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done."),
    ]);
    const client = await connect();
    const { body } = await api(
      "/api/chats",
      post({ model: MODEL, message: "Count" }),
    );
    const chatId = body.chat.id as string;
    client.send({ type: "subscribe", chatId });
    await client.waitFor(() =>
      Object.values(client.transcript(chatId).toolOutput).includes("line1\n"),
    );

    writeFileSync(join(dataDir, "workspaces", userId, chatId, "go"), "");
    await client.waitFor(() => client.transcript(chatId).messages.length === 4);
    const transcript = client.transcript(chatId);
    expect(transcript.toolOutput).toEqual({});
    expect(transcript.messages[2]).toMatchObject({
      role: "toolResult",
      content: [{ type: "text", text: "line1\nline2\n" }],
    });
  });

  test("a chat whose first run can't start is deleted again", async () => {
    const { connect, api, dataDir } = await setup();
    const client = await connect();
    // A file where the transcripts go makes loading the Pi session fail.
    writeFileSync(join(dataDir, "sessions"), "");
    const logged = spyOn(console, "error").mockImplementation(() => {});
    cleanup.push(() => logged.mockRestore());
    const created = await api(
      "/api/chats",
      post({ model: MODEL, message: "Hi" }),
    );
    expect(created.status).toBe(500);
    expect((await api("/api/chats")).body.chats).toEqual([]);
    await client.waitFor(() =>
      client.received.some((msg) => msg.type === "chat_deleted"),
    );
    expect(client.chats.size).toBe(0);
  });

  test("validates requests", async () => {
    const { connect, api } = await setup();
    expect(
      (
        await api(
          "/api/chats",
          post({ model: { provider: "nope", id: "x" }, message: "hi" }),
        )
      ).status,
    ).toBe(400);
    expect(
      (await api("/api/chats", post({ model: MODEL, message: "  " }))).status,
    ).toBe(400);
    expect(
      (await api("/api/chats/missing/messages", post({ message: "hi" })))
        .status,
    ).toBe(404);
    expect((await api("/api/chats")).body.chats).toEqual([]);

    const client = await connect();
    client.send({ type: "subscribe", chatId: "missing" });
    await client.waitFor(() =>
      client.received.some((msg) => msg.type === "error"),
    );
  });

  test("chats survive a restart and pruned chat folders are recreated", async () => {
    const first = await setup({ onDisk: true });
    first.faux.setResponses([fauxAssistantMessage("Hello!")]);
    const client = await first.connect();
    const { body } = await first.api(
      "/api/chats",
      post({ model: MODEL, message: "Hi" }),
    );
    const chatId = body.chat.id as string;
    await client.waitForStatus(chatId, "idle");
    await first.stop();

    const workspaces = join(first.dataDir, "workspaces");
    rmSync(workspaces, { recursive: true, force: true });

    const second = await setup({ restartOf: first });
    const chats = (await second.api("/api/chats")).body.chats as ChatSummary[];
    expect(chats).toEqual([
      expect.objectContaining({ id: chatId, title: "Hi", status: "idle" }),
    ]);

    const reconnected = await second.connect();
    await reconnected.waitFor(() => reconnected.chats.has(chatId));
    reconnected.send({ type: "subscribe", chatId });
    await reconnected.waitFor(() => reconnected.transcript(chatId).loaded);
    expect(roles(reconnected.transcript(chatId))).toEqual([
      "user",
      "assistant",
    ]);

    second.faux.setResponses([fauxAssistantMessage("Hello again!")]);
    expect(
      (
        await second.api(
          `/api/chats/${chatId}/messages`,
          post({ message: "Again" }),
        )
      ).status,
    ).toBe(202);
    await reconnected.waitForStatus(chatId, "idle");
    await reconnected.waitFor(
      () => reconnected.transcript(chatId).messages.length === 4,
    );
    expect(existsSync(join(workspaces, first.userId, chatId))).toBe(true);
  });

  test("attaches files to messages, and images for the model to see", async () => {
    const { faux, api, connect, download, dataDir, userId } = await setup();
    const seen: unknown[] = [];
    const reply = (text: string) => (context: { messages: unknown[] }) => {
      seen.push(context.messages.at(-1));
      return fauxAssistantMessage(text);
    };
    faux.setResponses([reply("A dot."), reply("Noted."), reply("A pixel.")]);
    const client = await connect();
    const created = await api(
      "/api/chats",
      postFiles({ model: MODEL, message: "What's this?" }, [
        new File([PNG], "dot.png", { type: "image/png" }),
        new File(["Buy milk"], "notes.txt", { type: "text/plain" }),
      ]),
    );
    expect(created.status).toBe(201);
    const chatId = created.body.chat.id as string;
    expect(created.body.chat.title).toBe("What's this?");
    client.send({ type: "subscribe", chatId });
    await waitForReply(client, chatId, "A dot.");

    const dot = {
      name: "dot.png",
      mimeType: "image/png",
      size: PNG.length,
      inline: true,
    };
    const notes = {
      name: "notes.txt",
      mimeType: "text/plain;charset=utf-8",
      size: 8,
      inline: false,
    };
    const image = {
      type: "image",
      mimeType: "image/png",
      data: expect.any(String),
    };
    expect(client.transcript(chatId).messages[0]).toMatchObject({
      role: "user",
      content: [{ type: "text", text: "What's this?" }, image],
      attachments: [dot, notes],
    });
    // The model gets the image, and the files listed after the text.
    expect(seen[0]).toMatchObject({
      role: "user",
      content: [
        {
          type: "text",
          text: expect.stringMatching(
            /^What's this\?\n\n<attachments>\n.*path="attachments\/dot\.png".*inline="true".*\n.*path="attachments\/notes\.txt"/,
          ),
        },
        image,
      ],
    });
    const folder = join(dataDir, "workspaces", userId, chatId);
    expect(existsSync(join(folder, "attachments", "dot.png"))).toBe(true);

    const file = await download(`/api/chats/${chatId}/attachments/notes.txt`);
    expect(await file.text()).toBe("Buy milk");
    expect(file.headers.get("Content-Disposition")).toStartWith("attachment;");
    for (const name of ["missing.txt", "..", "%2E%2E%2Fclnk.db"])
      expect(
        (await api(`/api/chats/${chatId}/attachments/${name}`)).status,
      ).toBe(404);

    // Only a file, with a name that's taken.
    expect(
      (
        await api(
          `/api/chats/${chatId}/messages`,
          postFiles({ message: "" }, [new File(["Eggs"], "notes.txt")]),
        )
      ).status,
    ).toBe(202);
    await waitForReply(client, chatId, "Noted.");
    expect(client.transcript(chatId).messages[2]).toMatchObject({
      content: [{ type: "text", text: "" }],
      attachments: [
        expect.objectContaining({ name: "notes (1).txt", inline: false }),
      ],
    });

    // An edit keeps the attachments, and the title follows the new text.
    const timestamp = client.transcript(chatId).messages[0].timestamp;
    expect(
      (
        await api(
          `/api/chats/${chatId}/rewind`,
          post({ timestamp, message: "And now?" }),
        )
      ).status,
    ).toBe(202);
    await waitForReply(client, chatId, "A pixel.");
    expect(client.transcript(chatId).messages).toMatchObject([
      {
        role: "user",
        content: [{ type: "text", text: "And now?" }, image],
        attachments: [dot, notes],
      },
      { role: "assistant" },
    ]);
    expect(seen[2]).toMatchObject({ content: [{ type: "text" }, image] });
    expect(client.chats.get(chatId)?.title).toBe("And now?");

    // Clients that subscribe later get the same transcript from the session file.
    await Bun.sleep(100);
    const later = await connect();
    later.send({ type: "subscribe", chatId });
    await later.waitFor(() => later.transcript(chatId).loaded);
    expect(later.transcript(chatId).messages).toEqual(
      client.transcript(chatId).messages,
    );
  });

  test("files sent while Pi is running are shown by name until it reads them", async () => {
    const { faux, api, connect } = await setup({ tokensPerSecond: 400 });
    faux.setResponses([fauxAssistantMessage(SLOW_REPLY)]);
    const client = await connect();
    const { body } = await api(
      "/api/chats",
      postFiles({ model: MODEL, message: "" }, [new File(["x"], "a.txt")]),
    );
    const chatId = body.chat.id as string;
    expect(body.chat.title).toBe("a.txt");
    client.send({ type: "subscribe", chatId });
    await client.waitFor(() => client.transcript(chatId).streaming !== null);

    await api(
      `/api/chats/${chatId}/messages`,
      postFiles({ message: "" }, [new File(["y"], "b.txt")]),
    );
    await api(
      `/api/chats/${chatId}/messages`,
      postFiles({ message: "Also" }, [new File(["z"], "c.txt")]),
    );
    await client.waitFor(() => client.transcript(chatId).queued.length === 2);
    expect(client.transcript(chatId).queued).toEqual(["b.txt", "Also"]);
    const stopped = await api(`/api/chats/${chatId}/abort`, post({}));
    expect(stopped.body).toEqual({ queued: ["", "Also"] });
  });

  test("validates requests with files", async () => {
    const { api } = await setup();
    const form = new FormData();
    form.append("files", new File(["x"], "a.txt"));
    expect(
      (await api("/api/chats", { method: "POST", body: form })).status,
    ).toBe(400);
    expect(
      (await api("/api/chats", postFiles({ model: MODEL, message: " " }, [])))
        .status,
    ).toBe(400);
    const models = (await api("/api/models")).body.models;
    expect(models[0]).toMatchObject({ id: "faux-1", images: true });
  });

  test("serves images in the chat's folder, for replies to embed", async () => {
    const backend = await setup();
    const { faux, api, download, dataDir, userId } = backend;
    let system = "";
    faux.setResponses([
      (context) => {
        system = systemText(context);
        return fauxAssistantMessage("Hello!");
      },
    ]);
    const { client, chatId } = await startChat(backend);
    expect(system).toContain("![A chart of the results](chart.png)");

    const folder = join(dataDir, "workspaces", userId, chatId);
    mkdirSync(join(folder, "plots"));
    writeFileSync(join(folder, "dot.png"), PNG);
    writeFileSync(join(folder, "plots", "dot.png"), PNG);
    writeFileSync(join(folder, "notes.txt"), "Buy milk");
    writeFileSync(join(folder, "fake.png"), "<html>");
    writeFileSync(join(dataDir, "outside.png"), PNG);
    symlinkSync(join(folder, "dot.png"), join(folder, "same.png"));
    symlinkSync(join(dataDir, "outside.png"), join(folder, "escape.png"));
    symlinkSync(dataDir, join(folder, "data"));

    const image = (path: string) =>
      download(`/api/chats/${chatId}/images/${encodeURIComponent(path)}`);
    for (const path of [
      "dot.png",
      "plots/dot.png",
      "./plots/../same.png",
      join(folder, "dot.png"),
    ]) {
      const response = await image(path);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/png");
      expect(new Uint8Array(await response.arrayBuffer())).toEqual(PNG);
    }
    for (const path of [
      "missing.png",
      "plots",
      "",
      "notes.txt",
      "fake.png",
      "escape.png",
      "data/outside.png",
      "../../../outside.png",
      join(dataDir, "outside.png"),
    ])
      expect((await image(path)).status).toBe(404);

    // Project chats can show the project's artefacts too.
    const projectId = await createProject(api, "Maps");
    await api(`/api/projects/${projectId}/artefacts/map.png`, {
      method: "PUT",
      body: PNG,
    });
    faux.setResponses([fauxAssistantMessage("Ahoy!")]);
    const created = await api(
      "/api/chats",
      post({ model: MODEL, message: "Hi", projectId }),
    );
    const projectChat = created.body.chat.id as string;
    client.send({ type: "subscribe", chatId: projectChat });
    await client.waitForStatus(projectChat, "idle");
    const map = await download(
      `/api/chats/${projectChat}/images/${encodeURIComponent("artefacts/map.png")}`,
    );
    expect(map.status).toBe(200);
    expect(
      (
        await download(
          `/api/chats/${chatId}/images/${encodeURIComponent(join(dataDir, "artefacts", userId, projectId, "map.png"))}`,
        )
      ).status,
    ).toBe(404);
  });

  test("creates, edits and archives projects", async () => {
    const { connect, api } = await setup();
    const client = await connect();

    const created = await api(
      "/api/projects",
      post({ name: "  Thesis  ", instructions: "Cite sources.\n" }),
    );
    expect(created.status).toBe(201);
    expect(created.body.project).toMatchObject({
      name: "Thesis",
      instructions: "Cite sources.",
      archived: false,
      artefacts: [],
    });
    const projectId = created.body.project.id as string;
    await client.waitFor(() => client.projects.has(projectId));

    const edited = await api(
      `/api/projects/${projectId}`,
      patch({ name: "Thesis, take two", instructions: "" }),
    );
    expect(edited.body.project).toMatchObject({
      name: "Thesis, take two",
      instructions: "",
    });
    await client.waitFor(
      () => client.projects.get(projectId)?.name === "Thesis, take two",
    );
    expect((await api("/api/projects")).body.projects).toEqual([
      expect.objectContaining({ id: projectId, name: "Thesis, take two" }),
    ]);

    // Archived projects take no new chats or artefacts, but can still be edited and unarchived.
    await api(`/api/projects/${projectId}`, patch({ archived: true }));
    await client.waitFor(
      () => client.projects.get(projectId)?.archived === true,
    );
    expect(
      (
        await api(
          "/api/chats",
          post({ model: MODEL, message: "Hi", projectId }),
        )
      ).status,
    ).toBe(409);
    expect(
      (await api(`/api/projects/${projectId}/artefacts/a.txt`, put("A")))
        .status,
    ).toBe(409);
    expect(
      (await api(`/api/projects/${projectId}`, patch({ name: "Thesis" })))
        .status,
    ).toBe(200);
    await api(`/api/projects/${projectId}`, patch({ archived: false }));
    expect(
      (await api(`/api/projects/${projectId}/artefacts/a.txt`, put("A")))
        .status,
    ).toBe(200);

    // Projects come before chats on a new connection, so chats can be grouped right away.
    const late = await connect();
    await late.waitFor(() => late.received.length >= 4);
    expect(late.received.map((msg) => msg.type).slice(0, 4)).toEqual([
      "user",
      "settings",
      "projects",
      "chats",
    ]);
    expect(late.projects.get(projectId)).toMatchObject({
      name: "Thesis",
      artefacts: [expect.objectContaining({ name: "a.txt", size: 1 })],
    });
  });

  test("uploads, downloads, replaces and deletes artefacts", async () => {
    const { connect, api, download } = await setup();
    const client = await connect();
    const projectId = await createProject(api, "Docs");
    const name = "Notes (draft) ż.md";
    const path = `/api/projects/${projectId}/artefacts/${encodeURIComponent(name)}`;

    const uploaded = await api(path, put("# Notes\n"));
    expect(uploaded.status).toBe(200);
    expect(uploaded.body.artefact).toMatchObject({ name, size: 8 });
    await client.waitFor(
      () => client.projects.get(projectId)?.artefacts.length === 1,
    );

    const downloaded = await download(path);
    expect(await downloaded.text()).toBe("# Notes\n");
    expect(downloaded.headers.get("Content-Disposition")).toBe(
      `attachment; filename="Notes (draft) _.md"; filename*=UTF-8''Notes%20%28draft%29%20%C5%BC.md`,
    );

    await api(path, put("# Notes, v2\n"));
    expect(await (await download(path)).text()).toBe("# Notes, v2\n");
    expect((await api("/api/projects")).body.projects[0].artefacts).toEqual([
      expect.objectContaining({ name, size: 12 }),
    ]);

    expect((await api(path, { method: "DELETE" })).status).toBe(200);
    await client.waitFor(
      () => client.projects.get(projectId)?.artefacts.length === 0,
    );
    expect((await download(path)).status).toBe(404);
    expect((await api(path, { method: "DELETE" })).status).toBe(404);

    // Names that would leave the project's folder.
    expect(
      (await api(`/api/projects/${projectId}/artefacts/a%2Fb`, put("x")))
        .status,
    ).toBe(400);
    expect(
      (await api(`/api/projects/${projectId}/artefacts/%00`, put("x"))).status,
    ).toBe(400);
    expect(
      (await api(`/api/projects/missing/artefacts/a.txt`, put("x"))).status,
    ).toBe(404);
  });

  test("chats in a project see its instructions and artefacts, and Pi can save new ones", async () => {
    const { connect, faux, api, dataDir, userId, download } = await setup();
    const client = await connect();
    const projectId = await createProject(
      api,
      "Pirates",
      "Answer like a pirate.",
    );
    await api(
      `/api/projects/${projectId}/artefacts/map.txt`,
      put("X marks the spot"),
    );

    let system = "";
    faux.setResponses([
      (context) => {
        system = systemText(context);
        return fauxAssistantMessage(
          fauxToolCall("bash", { command: "cat artefacts/map.txt" }),
          { stopReason: "toolUse" },
        );
      },
      fauxAssistantMessage(
        fauxToolCall("write", { path: "artefacts/map.txt", content: "Nope" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall("write", { path: "treasure.md", content: "Gold" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall("save_artefact", { path: "treasure.md" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall("save_artefact", { path: "treasure.md" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        fauxToolCall("save_artefact", { path: "artefacts/map.txt" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Arr, saved."),
    ]);
    const created = await api(
      "/api/chats",
      post({ model: MODEL, message: "Find the treasure", projectId }),
    );
    expect(created.body.chat.projectId).toBe(projectId);
    const chatId = created.body.chat.id as string;
    client.send({ type: "subscribe", chatId });
    await waitForReply(client, chatId, "Arr, saved.");

    expect(system).toContain("Answer like a pirate.");
    expect(system).toContain("map.txt");
    expect(system).toContain("save_artefact");
    const link = join(dataDir, "workspaces", userId, chatId, "artefacts");
    expect(lstatSync(link).isSymbolicLink()).toBe(true);

    const results = client
      .transcript(chatId)
      .messages.filter((message) => message.role === "toolResult");
    expect(results.map((result) => [result.toolName, result.isError])).toEqual([
      ["bash", false],
      // Artefacts are read-only, though not for root.
      ["write", process.getuid?.() !== 0],
      ["write", false],
      ["save_artefact", false],
      // Artefacts can't be replaced, and are artefacts already.
      ["save_artefact", true],
      ["save_artefact", true],
    ]);
    expect(results[0].content).toEqual([
      { type: "text", text: "X marks the spot" },
    ]);
    await client.waitFor(() =>
      client.projects
        .get(projectId)!
        .artefacts.some((artefact) => artefact.name === "treasure.md"),
    );
    const saved = await download(
      `/api/projects/${projectId}/artefacts/treasure.md`,
    );
    expect(await saved.text()).toBe("Gold");

    // Changed instructions apply to the next run.
    await api(
      `/api/projects/${projectId}`,
      patch({ instructions: "Answer like a parrot." }),
    );
    faux.setResponses([
      (context) => {
        system = systemText(context);
        return fauxAssistantMessage("Squawk.");
      },
    ]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Again" }));
    await waitForReply(client, chatId, "Squawk.");
    expect(system).toContain("Answer like a parrot.");

    // Chats outside of projects know nothing of them.
    faux.setResponses([
      (context) => {
        system = systemText(context);
        return fauxAssistantMessage("Hello.");
      },
    ]);
    const other = await api(
      "/api/chats",
      post({ model: MODEL, message: "Hi" }),
    );
    expect(other.body.chat.projectId).toBeNull();
    await client.waitForStatus(other.body.chat.id, "idle");
    expect(system).not.toContain("save_artefact");

    // Archiving the project stops its chats.
    await api(`/api/projects/${projectId}`, patch({ archived: true }));
    expect(
      (await api(`/api/chats/${chatId}/messages`, post({ message: "Hi" })))
        .status,
    ).toBe(409);
    const timestamp = userTimestamp(client.transcript(chatId), "Again");
    expect(
      (await api(`/api/chats/${chatId}/rewind`, post({ timestamp }))).status,
    ).toBe(409);
  });
});

describe("views", () => {
  const viewKinds: ViewKinds = {
    note: {
      description: "Shows the user a note.",
      extensions: [".txt"],
      options: { colour: Type.Optional(Type.String()) },
    },
  };
  const tool = (name: string, args: Record<string, string>) =>
    fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
  const views = (state: TranscriptState) =>
    state.messages.filter((message) => message.role === "view");
  const viewUrl = (chatId: string, view: ViewMessage) =>
    `/api/chats/${chatId}/views/${view.id}/${encodeURIComponent(view.file.name)}`;

  test("keep each version of a file Pi shows, until the chat is cut back to before it", async () => {
    const server = await setup({ viewKinds });
    const { faux, api, dataDir, userId, download, connect } = server;
    faux.setResponses([
      tool("write", { path: "a b.txt", content: "one" }),
      tool("show_note", { path: "a b.txt", title: "Note", colour: "red" }),
      fauxAssistantMessage("First."),
    ]);
    const { client, chatId } = await startChat(server, "Write a note");
    await waitForReply(client, chatId, "First.");
    faux.setResponses([
      tool("write", { path: "a b.txt", content: "second" }),
      tool("show_note", { path: "a b.txt", title: "Note" }),
      fauxAssistantMessage("Second."),
    ]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Change it" }));
    await waitForReply(client, chatId, "Second.");

    const state = client.transcript(chatId);
    const [first, second] = views(state);
    expect(views(state)).toEqual([
      {
        role: "view",
        id: expect.any(String),
        kind: "note",
        title: "Note",
        file: { name: "a b.txt", size: 3 },
        options: { colour: "red" },
        timestamp: expect.any(Number),
      },
      {
        role: "view",
        id: expect.any(String),
        kind: "note",
        title: "Note",
        file: { name: "a b.txt", size: 6 },
        options: {},
        timestamp: expect.any(Number),
      },
    ]);
    expect(first.id).not.toBe(second.id);
    // After the call that showed it, and before its result.
    expect(roles(state).slice(0, 7)).toEqual([
      "user",
      "assistant",
      "toolResult",
      "assistant",
      "view",
      "toolResult",
      "assistant",
    ]);

    // Views outlive the chat folder and the loaded session.
    rmSync(join(dataDir, "workspaces", userId, chatId), { recursive: true });
    const content = async (view: ViewMessage) =>
      (await download(viewUrl(chatId, view))).text();
    expect(await content(first)).toBe("one");
    expect(await content(second)).toBe("second");
    await Bun.sleep(100);
    const late = await connect();
    late.send({ type: "subscribe", chatId });
    await late.waitFor(() => late.transcript(chatId).loaded);
    expect(late.transcript(chatId).messages).toEqual(state.messages);

    faux.setResponses([fauxAssistantMessage("Never mind.")]);
    await api(
      `/api/chats/${chatId}/rewind`,
      post({ timestamp: userTimestamp(state, "Change it") }),
    );
    await waitForReply(client, chatId, "Never mind.");
    expect(views(client.transcript(chatId))).toEqual([first]);
  });

  test("Pi can only show files of the chat, of the types a kind takes", async () => {
    const server = await setup({ viewKinds });
    const { faux, api, dataDir, userId, otherUser } = server;
    writeFileSync(join(dataDir, "secret.txt"), "secret");
    const projectId = await createProject(api, "Notes");
    await api(`/api/projects/${projectId}/artefacts/kept.txt`, put("kept"));
    faux.setResponses([
      tool("bash", {
        command: `ln -s ${join(dataDir, "secret.txt")} link.txt; mkdir dir.txt; echo hi > note.md`,
      }),
      tool("show_note", { path: "../../../secret.txt", title: "Up" }),
      tool("show_note", { path: "link.txt", title: "Link" }),
      tool("show_note", { path: "dir.txt", title: "Folder" }),
      tool("show_note", { path: "missing.txt", title: "Missing" }),
      tool("show_note", { path: "note.md", title: "Markdown" }),
      tool("show_note", { path: "artefacts/kept.txt", title: "Artefact" }),
      fauxAssistantMessage("Done."),
    ]);
    const { body } = await api(
      "/api/chats",
      post({ model: MODEL, message: "Show me", projectId }),
    );
    const chatId = body.chat.id as string;
    const client = await server.connect();
    client.send({ type: "subscribe", chatId });
    await waitForReply(client, chatId, "Done.");

    const results = toolResults(client, chatId).slice(1);
    expect(results.map(([, failed]) => failed)).toEqual([
      true,
      true,
      true,
      true,
      true,
      false,
    ]);
    expect(results[4][2]).toContain("takes .txt files");
    const [view, ...others] = views(client.transcript(chatId));
    expect(others).toEqual([]);
    expect(view.title).toBe("Artefact");
    // Nothing is left behind of what couldn't be shown.
    expect(readdirSync(join(dataDir, "views", userId, chatId))).toEqual([
      view.id,
    ]);

    // Their files are the user's alone, and there's no getting at others.
    const url = viewUrl(chatId, view);
    expect(await (await server.download(url)).text()).toBe("kept");
    const other = await otherUser("bob");
    expect((await other.api(url)).status).toBe(404);
    for (const path of [
      `${view.id}/other.txt`,
      `${view.id}/%2E%2E%2F%2E%2E%2Fsecret.txt`,
      `%2E%2E%2F%2E%2E%2F%2E%2E/secret.txt`,
    ])
      expect((await api(`/api/chats/${chatId}/views/${path}`)).status).toBe(
        404,
      );
  });

  test("Pi can show files from codemode scripts, and nothing without a kind for it", async () => {
    const server = await setup({ viewKinds, codemode: true });
    let system = "";
    server.faux.setResponses([
      tool("write", { path: "note.txt", content: "one" }),
      tool("codemode", {
        code: `await tools.show_note({ path: "note.txt", title: "Scripted" })`,
      }),
      fauxAssistantMessage("Done."),
    ]);
    const { client, chatId } = await startChat(server);
    await waitForReply(client, chatId, "Done.");
    expect(views(client.transcript(chatId)).map((view) => view.title)).toEqual([
      "Scripted",
    ]);

    const plain = await setup();
    plain.faux.setResponses([
      (context) => {
        system = systemText(context);
        return fauxAssistantMessage("Hi.");
      },
    ]);
    await startChat(plain);
    expect(system).toContain("schedule_message");
    expect(system).not.toContain("show_");
  });
});

describe("accounts", () => {
  test("requests need a valid token", async () => {
    const { app, api, token } = await setup();
    const url = (path: string) => new URL(path, app.url);

    expect((await request(app, "/api/health")).status).toBe(200);
    expect((await request(app, "/api/chats")).status).toBe(401);
    expect((await request(app, "/api/chats", {}, "nope")).status).toBe(401);
    expect((await api("/api/chats")).status).toBe(200);
    expect((await fetch(withToken(url("/api/chats"), token))).status).toBe(200);
    // Only GETs take the token in the URL.
    const posted = await fetch(withToken(url("/api/projects"), token), {
      ...post({ name: "Sneaky" }),
      headers: { "Content-Type": "application/json" },
    });
    expect(posted.status).toBe(401);

    const anonymous = await TestClient.connect(app);
    await anonymous.waitFor(() => anonymous.closeCode === 4401);
    const forged = await TestClient.connect(app, "nope");
    await forged.waitFor(() => forged.closeCode === 4401);
    expect([...anonymous.received, ...forged.received]).toEqual([]);
  });

  test("logs in by name, ignoring case", async () => {
    const { app, connect, userId } = await setup();
    const wrong = await request(
      app,
      "/api/auth/login",
      post({ name: "alice", password: "wrong" }),
    );
    expect(wrong).toEqual({
      status: 401,
      body: { error: "Wrong name or password" },
    });
    expect(
      (
        await request(
          app,
          "/api/auth/login",
          post({ name: "nobody", password: "secret" }),
        )
      ).status,
    ).toBe(401);
    expect((await login(app, " ALICE ")).user).toEqual({
      id: userId,
      name: "alice",
    });

    const client = await connect();
    await client.waitFor(() => client.received.length > 0);
    expect(client.received[0]).toEqual({
      type: "user",
      user: { id: userId, name: "alice" },
    });
  });

  test("logging out ends the session and closes its sockets", async () => {
    const { app, api, connect } = await setup();
    const other = await login(app, "alice");
    const client = await connect();
    const otherClient = await TestClient.connect(app, other.token);

    expect((await api("/api/auth/logout", post({}))).status).toBe(200);
    await client.waitFor(() => client.closeCode === 4401);
    expect((await api("/api/chats")).status).toBe(401);

    expect((await request(app, "/api/chats", {}, other.token)).status).toBe(
      200,
    );
    expect(otherClient.closeCode).toBeNull();
  });

  test("changing the password logs out the user's other sessions", async () => {
    const { app, api, connect } = await setup();
    const other = await login(app, "alice");
    const client = await connect();
    const otherClient = await TestClient.connect(app, other.token);

    const wrong = await api(
      "/api/auth/password",
      post({ current: "wrong", password: "better" }),
    );
    expect(wrong.status).toBe(403);
    const changed = await api(
      "/api/auth/password",
      post({ current: "secret", password: "better" }),
    );
    expect(changed.status).toBe(200);

    await otherClient.waitFor(() => otherClient.closeCode === 4401);
    expect((await request(app, "/api/chats", {}, other.token)).status).toBe(
      401,
    );
    expect((await api("/api/chats")).status).toBe(200);
    expect(client.closeCode).toBeNull();
    await expect(login(app, "alice")).rejects.toThrow();
    await login(app, "alice", "better");
  });

  test("users only see their own chats and projects", async () => {
    const alice = await setup();
    alice.faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { chatId } = await startChat(alice);
    const projectId = await createProject(alice.api, "Secret");
    const artefact = `/api/projects/${projectId}/artefacts/a.txt`;
    await alice.api(artefact, put("A"));
    writeFileSync(
      join(alice.dataDir, "workspaces", alice.userId, chatId, "a.png"),
      PNG,
    );
    const image = `/api/chats/${chatId}/images/a.png`;

    alice.createUser("bob");
    const { token } = await login(alice.app, "bob");
    const bob = (path: string, init?: RequestInit) =>
      request(alice.app, path, init, token);
    const bobClient = await TestClient.connect(alice.app, token);
    await bobClient.waitFor(() =>
      bobClient.received.some((msg) => msg.type === "chats"),
    );
    expect(bobClient.chats.size).toBe(0);
    expect(bobClient.projects.size).toBe(0);

    expect((await bob("/api/chats")).body.chats).toEqual([]);
    expect((await bob("/api/projects")).body.projects).toEqual([]);
    const refused = [
      await bob(`/api/chats/${chatId}`, patch({ archived: true })),
      await bob(`/api/chats/${chatId}/messages`, post({ message: "Hi" })),
      await bob(`/api/chats/${chatId}/abort`, post({})),
      await bob(`/api/chats/${chatId}/rewind`, post({ timestamp: 1 })),
      await bob("/api/chats", post({ model: MODEL, message: "Hi", projectId })),
      await bob(`/api/projects/${projectId}`, patch({ name: "Mine" })),
      await bob(artefact),
      await bob(artefact, put("B")),
      await bob(artefact, { method: "DELETE" }),
      await bob(image),
    ];
    expect(refused.map((response) => response.status)).toEqual(
      refused.map(() => 404),
    );
    expect(await (await alice.download(artefact)).text()).toBe("A");
    expect((await alice.download(image)).status).toBe(200);

    bobClient.send({ type: "subscribe", chatId });
    await bobClient.waitFor(() =>
      bobClient.received.some((msg) => msg.type === "error"),
    );

    // Nothing of Alice's reaches Bob's clients.
    const aliceClient = await alice.connect();
    alice.faux.setResponses([fauxAssistantMessage("Again!")]);
    await alice.api(`/api/chats/${chatId}/messages`, post({ message: "Hi" }));
    await alice.api(`/api/projects/${projectId}`, patch({ name: "Renamed" }));
    await aliceClient.waitFor(
      () => aliceClient.projects.get(projectId)?.name === "Renamed",
    );
    await aliceClient.waitForStatus(chatId, "idle");
    expect(bobClient.received.map((msg) => msg.type)).toEqual([
      "user",
      "settings",
      "projects",
      "chats",
      "schedules",
      "error",
    ]);
  });
});

describe("settings", () => {
  const settingsOf = (client: { received: ServerMessage[] }) =>
    client.received.findLast((msg) => msg.type === "settings")?.settings;

  test("are sent on connecting, and only have what the user changed", async () => {
    const { api, connect } = await setup();
    const client = await connect();
    await client.waitFor(() =>
      client.received.some((msg) => msg.type === "schedules"),
    );
    expect(client.received.map((msg) => msg.type)).toEqual([
      "user",
      "settings",
      "projects",
      "chats",
      "schedules",
    ]);
    expect(settingsOf(client)).toEqual({});

    expect(await api("/api/settings", patch({ theme: "dark" }))).toEqual({
      status: 200,
      body: { settings: { theme: "dark" } },
    });
    const later = await connect();
    await later.waitFor(() => settingsOf(later) !== undefined);
    expect(settingsOf(later)).toEqual({ theme: "dark" });
  });

  test("changes reach all of the user's devices, but no one else's", async () => {
    const { api, connect, otherUser } = await setup();
    const phone = await connect();
    const laptop = await connect();
    const bob = await otherUser("bob");
    const bobClient = await bob.connect();
    await bobClient.waitFor(() => settingsOf(bobClient) !== undefined);

    await api("/api/settings", patch({ accent: "#123abc" }));
    for (const client of [phone, laptop])
      await client.waitFor(() => settingsOf(client)?.accent === "#123abc");

    await bob.api("/api/settings", patch({ reads: "expanded" }));
    await bobClient.waitFor(() => settingsOf(bobClient)?.reads === "expanded");
    expect(settingsOf(bobClient)).toEqual({ reads: "expanded" });
    expect(settingsOf(phone)).toEqual({ accent: "#123abc" });
  });

  test("a change that's slow to arrive doesn't undo one sent after it", async () => {
    const { api } = await setup();
    const encoder = new TextEncoder();
    let finish = () => {};
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode('{"theme":'));
        finish = () => {
          controller.enqueue(encoder.encode('"light"}'));
          controller.close();
        };
      },
    });
    const slow = api("/api/settings", { method: "PATCH", body });
    // Gives the server the time to start on it.
    await Bun.sleep(20);

    await api("/api/settings", patch({ accent: "#000000" }));
    finish();
    expect((await slow).body.settings).toEqual({
      theme: "light",
      accent: "#000000",
    });
  });

  test("survive a restart", async () => {
    const first = await setup({ onDisk: true });
    await first.api("/api/settings", patch({ theme: "dark" }));
    await first.stop();

    const second = await setup({ restartOf: first });
    const client = await TestClient.connect(
      second.app,
      (await login(second.app, "alice")).token,
    );
    await client.waitFor(() => settingsOf(client) !== undefined);
    expect(settingsOf(client)).toEqual({ theme: "dark" });
  });

  test("validates requests", async () => {
    const { api, app } = await setup();
    await api("/api/settings", patch({ theme: "dark" }));
    for (const invalid of [
      { theme: "blue" },
      { accent: "red" },
      { accent: "#12345" },
      { accent: 123 },
      { thinking: "sometimes" },
      // Nothing of a request is taken when any of it is wrong.
      { theme: "light", tools: "nope" },
    ]) {
      expect((await api("/api/settings", patch(invalid))).status).toBe(400);
    }
    const { body } = await api(
      "/api/settings",
      patch({ fontSize: 12, constructor: "x", __proto__: "y" }),
    );
    expect(body.settings).toEqual({ theme: "dark" });
    expect(
      (await request(app, "/api/settings", patch({ theme: "light" }))).status,
    ).toBe(401);
  });
});

describe("MCP servers", () => {
  const echo = (text: string) => [
    fauxAssistantMessage(fauxToolCall("mcp__notes__echo", { text }), {
      stopReason: "toolUse",
    }),
    fauxAssistantMessage("Done"),
  ];

  test("users add their own servers, which only their chats get", async () => {
    const alice = await setup({
      mcp: { loadConfig: () => ({ servers: [], errors: [] }) },
      idleTimeoutMs: 60_000,
    });
    const notes = startMcpServer();
    // The chat is open before the server is added.
    alice.faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(alice);

    const config = {
      url: notes.url,
      description: "Alice's notes",
      exposure: "direct",
    };
    const created = await alice.api(
      "/api/mcp/servers",
      post({ name: "notes", config }),
    );
    expect(created.status).toBe(201);
    expect(created.body.server).toEqual({
      name: "notes",
      global: false,
      description: "Alice's notes",
      enabled: true,
      config,
      signedIn: null,
      hidden: false,
    });
    await client.waitFor(() =>
      client.received.some(
        (msg) => msg.type === "mcp_servers" && msg.servers.length === 1,
      ),
    );
    const refused = [
      await alice.api("/api/mcp/servers", post({ name: "notes", config })),
      await alice.api("/api/mcp/servers", post({ name: "no tes", config })),
      await alice.api(
        "/api/mcp/servers",
        post({ name: "other", config: { url: "ftp://example.com" } }),
      ),
      await alice.api(
        "/api/mcp/servers",
        post({ name: "other", config: { url: notes.url, command: "notes" } }),
      ),
    ];
    expect(refused.map((response) => response.status)).toEqual([
      409, 400, 400, 400,
    ]);

    await waitUntil(() => notes.methods.includes("tools/list"));
    alice.faux.setResponses(echo("hi"));
    await alice.api(`/api/chats/${chatId}/messages`, post({ message: "Echo" }));
    await waitForReply(client, chatId, "Done");
    expect(toolResults(client, chatId)).toEqual([
      ["mcp__notes__echo", false, "echo: hi"],
    ]);

    const bob = await alice.otherUser("bob");
    expect((await bob.api("/api/mcp")).body.servers).toEqual([]);
    const notesPath = "/api/mcp/servers/notes";
    const bobRefused = [
      await bob.api(notesPath, {
        method: "PUT",
        body: JSON.stringify({ config }),
      }),
      await bob.api(notesPath, { method: "DELETE" }),
      await bob.api(`${notesPath}/login`, post({})),
    ];
    expect(bobRefused.map((response) => response.status)).toEqual([
      404, 404, 404,
    ]);
    alice.faux.setResponses(echo("hi"));
    const bobChat = await startChat(bob, "Echo");
    expect(toolResults(bobChat.client, bobChat.chatId)).toEqual([
      ["mcp__notes__echo", true, expect.any(String)],
    ]);
    expect(
      bobChat.client.received.some((msg) => msg.type === "mcp_servers"),
    ).toBe(false);

    // Deleting the server takes it out of the open chat.
    expect((await alice.api(notesPath, { method: "DELETE" })).status).toBe(200);
    alice.faux.setResponses(echo("again"));
    await alice.api(`/api/chats/${chatId}/messages`, post({ message: "Echo" }));
    await client.waitFor(() => toolResults(client, chatId).length === 2);
    await waitForReply(client, chatId, "Done");
    expect(toolResults(client, chatId)[1]).toEqual([
      "mcp__notes__echo",
      true,
      expect.any(String),
    ]);
  });

  test("signing in to a global server is for everyone, to a user's own just for them", async () => {
    const mcp = startMcpServer({ oauth: true });
    const entry = { url: mcp.url, exposure: "direct" as const };
    const alice = await setup({
      mcp: {
        loadConfig: () => ({
          servers: [
            {
              name: "tracker",
              config: entry,
              source: "mcp.json",
              scope: "global",
            },
          ],
          errors: [],
        }),
      },
    });
    mkdirSync(alice.agentDir, { recursive: true });
    writeFileSync(
      join(alice.agentDir, "mcp.json"),
      JSON.stringify({
        mcpServers: { tracker: { ...entry, description: "Shared tracker" } },
      }),
    );
    const bob = await alice.otherUser("bob");
    const bobClient = await bob.connect();
    const tracker = {
      name: "tracker",
      global: true,
      description: "Shared tracker",
      enabled: true,
      config: null,
      signedIn: false,
      hidden: false,
    };
    expect((await alice.api("/api/mcp")).body.servers).toEqual([tracker]);
    const taken = await alice.api(
      "/api/mcp/servers",
      post({ name: "tracker", config: { url: mcp.url } }),
    );
    expect(taken.status).toBe(409);

    const started = await alice.api("/api/mcp/servers/tracker/login", post({}));
    const authorization = new URL(started.body.authorizationUrl);
    expect(authorization.origin + authorization.pathname).toBe(
      `${mcp.origin}/authorize`,
    );
    const redirect = new URL(authorization.searchParams.get("redirect_uri")!);
    expect(redirect.hostname).toBe("127.0.0.1");
    const state = authorization.searchParams.get("state");
    const finish = (url: string) =>
      alice.api("/api/mcp/servers/tracker/redirect", post({ url }));
    const wrong = [
      await finish(`${redirect.href}?code=code-1&state=other`),
      await finish(`http://127.0.0.1:1/callback?code=code-1&state=${state}`),
      await finish("nonsense"),
    ];
    expect(wrong.map((response) => response.status)).toEqual([400, 400, 400]);
    // Without the scheme, as browsers tend to show it.
    const finished = await finish(
      `${redirect.host}${redirect.pathname}?code=code-1&state=${state}`,
    );
    expect(finished.status).toBe(200);
    const signedIn = { ...tracker, signedIn: true };
    expect((await alice.api("/api/mcp")).body.servers).toEqual([signedIn]);
    expect((await bob.api("/api/mcp")).body.servers).toEqual([signedIn]);
    await bobClient.waitFor(() =>
      bobClient.received.some(
        (msg) => msg.type === "mcp_servers" && msg.servers[0]?.signedIn,
      ),
    );

    const call = (tool: string) => [
      fauxAssistantMessage(fauxToolCall(tool, { text: "hi" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Done"),
    ];
    alice.faux.setResponses(call("mcp__tracker__echo"));
    const bobTracker = await startChat(bob, "Check the tracker");
    expect(toolResults(bobTracker.client, bobTracker.chatId)).toEqual([
      ["mcp__tracker__echo", false, "echo: hi"],
    ]);

    // The same server as a user's own needs that user's sign-in.
    const mail = { url: mcp.url, exposure: "direct" };
    for (const user of [alice, bob]) {
      const created = await user.api(
        "/api/mcp/servers",
        post({ name: "mail", config: mail }),
      );
      expect(created.body.server.signedIn).toBe(false);
    }
    expect((await signIn(alice.api, "mail")).status).toBe(200);
    const signedInTo = async (user: typeof bob) =>
      ((await user.api("/api/mcp")).body.servers as McpServerInfo[]).map(
        (server) => [server.name, server.signedIn],
      );
    expect(await signedInTo(alice)).toEqual([
      ["tracker", true],
      ["mail", true],
    ]);
    expect(await signedInTo(bob)).toEqual([
      ["tracker", true],
      ["mail", false],
    ]);
    alice.faux.setResponses(call("mcp__mail__echo"));
    const aliceMail = await startChat(alice, "Check mail");
    expect(toolResults(aliceMail.client, aliceMail.chatId)).toEqual([
      ["mcp__mail__echo", false, "echo: hi"],
    ]);
    alice.faux.setResponses(call("mcp__mail__echo"));
    const bobMail = await startChat(bob, "Check mail");
    expect(toolResults(bobMail.client, bobMail.chatId)).toEqual([
      ["mcp__mail__echo", true, expect.any(String)],
    ]);

    // Signing out of the global one is for everyone too.
    const loggedOut = await bob.api(
      "/api/mcp/servers/tracker/logout",
      post({}),
    );
    expect(loggedOut.status).toBe(200);
    expect(await signedInTo(alice)).toEqual([
      ["tracker", false],
      ["mail", true],
    ]);
  });

  test("signs in to a server with a registered OAuth client", async () => {
    const mcp = startMcpServer({ oauth: "tools" });
    const alice = await setup({
      mcp: { loadConfig: () => ({ servers: [], errors: [] }) },
      idleTimeoutMs: 60_000,
    });
    // The secret has a `$` and a `!`, which a user's own values never resolve.
    const config = {
      url: mcp.url,
      exposure: "direct" as const,
      oauth: { clientId: "my-client", clientSecret: "p@ss$word!" },
    };
    const created = await alice.api(
      "/api/mcp/servers",
      post({ name: "tasks", config }),
    );
    expect(created.status).toBe(201);
    expect(created.body.server.config).toEqual(config);
    // It asks to sign in, though it connects without: only its tool calls need it.
    expect(created.body.server.signedIn).toBe(false);

    // The configured client is used as is: no dynamic client registration.
    const started = await alice.api("/api/mcp/servers/tasks/login", post({}));
    const authorization = new URL(started.body.authorizationUrl);
    expect(authorization.searchParams.get("client_id")).toBe("my-client");

    expect((await signIn(alice.api, "tasks")).status).toBe(200);
    expect((await alice.api("/api/mcp")).body.servers).toEqual([
      expect.objectContaining({ name: "tasks", signedIn: true }),
    ]);
    // The secret goes with the token request, taken literally.
    const token = mcp.tokenForms.at(-1);
    expect(token?.get("client_id")).toBe("my-client");
    expect(token?.get("client_secret")).toBe("p@ss$word!");

    // The chat connects with the sign-in, from the config Pi is given.
    alice.faux.setResponses([
      fauxAssistantMessage(fauxToolCall("mcp__tasks__echo", { text: "hi" }), {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("Done"),
    ]);
    const chat = await startChat(alice, "Check tasks");
    expect(toolResults(chat.client, chat.chatId)).toEqual([
      ["mcp__tasks__echo", false, "echo: hi"],
    ]);
  });
});

describe("schedules", () => {
  /** The client's schedules, as the messages it got have them. */
  const schedulesOf = (client: TestClient) => {
    const schedules = new Map<string, ScheduleSummary>();
    for (const msg of client.received) {
      if (msg.type === "schedules") {
        schedules.clear();
        for (const schedule of msg.schedules)
          schedules.set(schedule.id, schedule);
      }
      if (msg.type === "schedule_updated")
        schedules.set(msg.schedule.id, msg.schedule);
      if (msg.type === "schedule_deleted") schedules.delete(msg.scheduleId);
    }
    return schedules;
  };
  const del = (): RequestInit => ({ method: "DELETE" });

  test("a one-off schedule sends its message into a chat, marked as the schedule's, and is then done", async () => {
    const context = await setup();
    const { api, faux, connect } = context;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(context);

    let seen = "";
    faux.setResponses([
      (llm) => {
        seen = JSON.stringify(llm.messages.at(-1));
        return fauxAssistantMessage("Stretched.");
      },
    ]);
    const at = Date.now() + 200;
    const created = await api(
      "/api/schedules",
      post({
        name: "Nudge",
        message: "Remind me to stretch",
        timing: { kind: "once", at },
        target: { kind: "chat", chatId },
      }),
    );
    expect(created.status).toBe(201);
    const schedule = created.body.schedule as ScheduleSummary;
    expect(schedule).toMatchObject({
      name: "Nudge",
      message: "Remind me to stretch",
      timing: { kind: "once", at },
      target: { kind: "chat", chatId },
      paused: false,
      nextRuns: [at],
      lastRun: null,
      createdInChatId: null,
    });
    await client.waitFor(() => schedulesOf(client).has(schedule.id));

    await waitForReply(client, chatId, "Stretched.");
    const scheduled = {
      role: "user",
      content: [{ type: "text", text: "Remind me to stretch" }],
      scheduled: { scheduleId: schedule.id, name: "Nudge" },
    };
    expect(client.transcript(chatId).messages.at(-2)).toMatchObject(scheduled);
    expect(seen).toContain(
      `<scheduled id=\\"${schedule.id}\\" name=\\"Nudge\\"`,
    );
    expect(seen).not.toContain(" sent=");

    // Done once sent.
    await client.waitFor(() => !schedulesOf(client).has(schedule.id));
    expect((await api("/api/schedules")).body.schedules).toEqual([]);

    // The mark is kept in the transcript.
    const later = await connect();
    later.send({ type: "subscribe", chatId });
    await later.waitFor(() => later.transcript(chatId).loaded);
    expect(later.transcript(chatId).messages.at(-2)).toMatchObject(scheduled);
  });

  test("a recurring schedule starts a new chat each time, and a run missed while the server was down happens once", async () => {
    const first = await setup();
    const projectId = await createProject(first.api, "News");
    const { body } = await first.api(
      "/api/schedules",
      post({
        name: "Digest",
        message: "Summarise the news",
        timing: { kind: "cron", cron: "0 9 * * *", timeZone: "Europe/Warsaw" },
        target: { kind: "new_chat", projectId, model: MODEL },
      }),
    );
    const schedule = body.schedule as ScheduleSummary;
    expect(schedule.nextRuns).toHaveLength(3);
    for (const run of schedule.nextRuns) {
      expect(run).toBeGreaterThan(Date.now());
      expect(
        new Intl.DateTimeFormat("en-GB", {
          timeZone: "Europe/Warsaw",
          timeStyle: "short",
        }).format(run),
      ).toBe("09:00");
    }
    await first.stop();

    // Due two days ago, and missed since.
    const due = Date.now() - 2 * 86_400_000;
    first.db!.setScheduleNextRun(schedule.id, due);
    let seen = "";
    const second = await setup({
      restartOf: first,
      responses: [
        (llm) => {
          seen = JSON.stringify(llm.messages.at(-1));
          return fauxAssistantMessage("Here's the news.");
        },
      ],
    });
    const client = await second.connect();
    const started = () =>
      [...client.chats.values()].filter(
        (chat) => chat.scheduleId === schedule.id,
      );
    await client.waitFor(() => started().length > 0);
    const [chat] = started();
    expect(chat.projectId).toBe(projectId);
    expect(chat.title).toMatch(/^Digest · \w{3}, \w{3} \d{1,2}$/);
    client.send({ type: "subscribe", chatId: chat.id });
    await waitForReply(client, chat.id, "Here's the news.");
    // Pi is told it's late.
    expect(seen).toContain(" sent=");

    await client.waitFor(
      () => schedulesOf(client).get(schedule.id)?.lastRun?.outcome === "sent",
    );
    const after = schedulesOf(client).get(schedule.id)!;
    expect(after.lastRun).toMatchObject({
      scheduledFor: due,
      outcome: "sent",
      chatId: chat.id,
      detail: null,
    });
    expect(after.nextRuns[0]).toBeGreaterThan(Date.now());
    await Bun.sleep(50);
    expect(started()).toHaveLength(1);

    // Chats it started stay when it's deleted.
    expect(
      (await second.api(`/api/schedules/${schedule.id}`, del())).status,
    ).toBe(200);
    const chats = (await second.api("/api/chats")).body.chats as ChatSummary[];
    expect(chats.find((c) => c.id === chat.id)?.scheduleId).toBe(schedule.id);
  });

  test("a scheduled message waits for the run in progress, and doesn't pile up", async () => {
    const context = await setup({ tokensPerSecond: 400 });
    const { api, faux } = context;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(context);
    const { body } = await api(
      "/api/schedules",
      post({
        message: "Check the build",
        timing: { kind: "cron", cron: "0 * * * *", timeZone: "UTC" },
        target: { kind: "chat", chatId },
      }),
    );
    const scheduleId = body.schedule.id as string;
    // Named after the message.
    expect(body.schedule.name).toBe("Check the build");

    faux.setResponses([
      fauxAssistantMessage(SLOW_REPLY),
      fauxAssistantMessage("Checked."),
    ]);
    await api(`/api/chats/${chatId}/messages`, post({ message: "Write" }));
    await client.waitFor(() => client.transcript(chatId).streaming !== null);
    const first = await api(`/api/schedules/${scheduleId}/run`, post({}));
    expect(first.body.run).toMatchObject({ outcome: "sent", chatId });
    await client.waitFor(() => client.transcript(chatId).queued.length === 1);
    expect(client.transcript(chatId).queued).toEqual(["Check the build"]);
    const second = await api(`/api/schedules/${scheduleId}/run`, post({}));
    expect(second.body.run).toMatchObject({
      outcome: "skipped",
      chatId: null,
      detail: "Its last message is still waiting for the harness",
    });

    await waitForReply(client, chatId, "Checked.");
    expect(texts(client.transcript(chatId)).slice(-4)).toEqual([
      "Write",
      SLOW_REPLY,
      "Check the build",
      "Checked.",
    ]);
    // Running it now doesn't change when it's due.
    const [schedule] = (await api("/api/schedules")).body
      .schedules as ScheduleSummary[];
    expect(schedule.nextRuns).toEqual(body.schedule.nextRuns);
    expect(schedule.lastRun?.outcome).toBe("skipped");
  });

  test("pausing stops a schedule until it's resumed", async () => {
    const context = await setup();
    const { api, faux } = context;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(context);
    const target = { kind: "chat", chatId };

    const cron = await api(
      "/api/schedules",
      post({
        message: "Hourly",
        timing: { kind: "cron", cron: "0 * * * *", timeZone: "UTC" },
        target,
        paused: true,
      }),
    );
    expect(cron.body.schedule).toMatchObject({ paused: true, nextRuns: [] });
    const resumed = await api(
      `/api/schedules/${cron.body.schedule.id}`,
      patch({ paused: false }),
    );
    expect(resumed.body.schedule.nextRuns).toHaveLength(3);
    expect(resumed.body.schedule.nextRuns[0]).toBeGreaterThan(Date.now());

    const once = await api(
      "/api/schedules",
      post({
        message: "Once",
        timing: { kind: "once", at: Date.now() + 100 },
        target,
      }),
    );
    const id = once.body.schedule.id as string;
    await api(`/api/schedules/${id}`, patch({ paused: true }));
    await Bun.sleep(250);
    expect(client.transcript(chatId).messages).toHaveLength(2);
    // Its time has passed.
    const late = await api(`/api/schedules/${id}`, patch({ paused: false }));
    expect(late.status).toBe(400);
    faux.setResponses([fauxAssistantMessage("Done.")]);
    const moved = await api(
      `/api/schedules/${id}`,
      patch({ paused: false, timing: { kind: "once", at: Date.now() + 100 } }),
    );
    expect(moved.status).toBe(200);
    await waitForReply(client, chatId, "Done.");
    await client.waitFor(() => !schedulesOf(client).has(id));
  });

  test("validates schedules, skips archived chats, and keeps schedules to their owner", async () => {
    const context = await setup();
    const { api, faux, otherUser } = context;
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { chatId } = await startChat(context);
    const projectId = await createProject(api, "Old");
    await api(`/api/projects/${projectId}`, patch({ archived: true }));
    const valid = {
      message: "Hi",
      timing: { kind: "once", at: Date.now() + 60_000 },
      target: { kind: "chat", chatId },
    };
    const cron = (cron: string, timeZone = "UTC") => ({
      ...valid,
      timing: { kind: "cron", cron, timeZone },
    });
    const newChat = (projectId: string | null, model = MODEL) => ({
      ...valid,
      target: { kind: "new_chat", projectId, model },
    });
    for (const [body, status] of [
      [{ ...valid, message: 3 }, 400],
      [{ ...valid, message: " \n" }, 400],
      [{ timing: valid.timing, target: valid.target }, 400],
      [{ message: "Hi", target: valid.target }, 400],
      [{ ...valid, timing: { kind: "once", at: Date.now() - 1000 } }, 400],
      [{ ...valid, timing: { kind: "weekly" } }, 400],
      [cron("nope"), 400],
      [cron("0 0 30 2 *"), 400],
      [cron("0 9 * * *", "Mars/Olympus"), 400],
      [{ ...valid, target: { kind: "chat", chatId: "nope" } }, 404],
      [{ ...valid, target: { kind: "elsewhere" } }, 400],
      [newChat(null, { provider: "faux", id: "nope" }), 400],
      [newChat("nope"), 404],
      [newChat(projectId), 409],
    ] as const)
      expect((await api("/api/schedules", post(body))).status).toBe(status);
    // People can schedule more often than Pi.
    expect((await api("/api/schedules", post(cron("* * * * *")))).status).toBe(
      201,
    );

    const { body } = await api("/api/schedules", post(valid));
    const id = body.schedule.id as string;
    const bob = await otherUser("bob");
    expect((await bob.api("/api/schedules")).body.schedules).toEqual([]);
    expect(
      (await bob.api(`/api/schedules/${id}`, patch({ paused: true }))).status,
    ).toBe(404);
    expect((await bob.api(`/api/schedules/${id}`, del())).status).toBe(404);
    expect((await bob.api(`/api/schedules/${id}/run`, post({}))).status).toBe(
      404,
    );
    expect((await bob.api("/api/schedules", post(valid))).status).toBe(404);

    // Runs skip archived chats, and a one-off schedule that didn't send its message stays.
    await api(`/api/chats/${chatId}`, patch({ archived: true }));
    const run = await api(`/api/schedules/${id}/run`, post({}));
    expect(run.body.run).toMatchObject({
      outcome: "skipped",
      chatId: null,
      detail: "Unarchive the chat to continue it",
    });
    const schedules = (await api("/api/schedules")).body
      .schedules as ScheduleSummary[];
    expect(schedules.find((s) => s.id === id)?.lastRun?.outcome).toBe(
      "skipped",
    );
    expect((await api("/api/schedules", post(valid))).status).toBe(409);
    expect((await api(`/api/schedules/${id}`, del())).status).toBe(200);
    expect((await api(`/api/schedules/${id}`, del())).status).toBe(404);

    // And projects that were archived since.
    const current = await createProject(api, "Current");
    const inProject = await api("/api/schedules", post(newChat(current)));
    await api(`/api/projects/${current}`, patch({ archived: true }));
    const skipped = await api(
      `/api/schedules/${inProject.body.schedule.id}/run`,
      post({}),
    );
    expect(skipped.body.run).toMatchObject({
      outcome: "skipped",
      detail: "Unarchive the project to start chats in it",
    });
  });

  test("Pi schedules messages, and sees and changes all of the user's schedules", async () => {
    const context = await setup();
    const { api, faux, db, userId } = context;
    await api("/api/settings", patch({ timeZone: "Europe/Warsaw" }));
    faux.setResponses([fauxAssistantMessage("Hello!")]);
    const { client, chatId } = await startChat(context);
    const mine = await api(
      "/api/schedules",
      post({
        name: "Weekly review",
        message: "Review my week",
        timing: { kind: "cron", cron: "0 18 * * 5", timeZone: "UTC" },
        target: { kind: "new_chat", projectId: null, model: MODEL },
      }),
    );
    const mineId = mine.body.schedule.id as string;

    const year = new Date().getUTCFullYear() + 1;
    let system = "";
    const call = (name: string, args: Parameters<typeof fauxToolCall>[1]) =>
      fauxAssistantMessage(fauxToolCall(name, args), { stopReason: "toolUse" });
    faux.setResponses([
      (llm) => {
        system = systemText(llm);
        return call("schedule_message", {
          name: "Oven",
          message: "Check the oven",
          in_minutes: 30,
        });
      },
      call("schedule_message", {
        message: "Too often",
        cron: "*/30 * * * *",
      }),
      call("schedule_message", {
        name: "Digest",
        message: "Summarise the news",
        cron: "0 9 * * 1-5",
        target: "new_chat",
      }),
      call("schedule_message", {
        name: "Party",
        message: "Plan the party",
        at: `${year}-07-01T12:00`,
      }),
      call("list_schedules", {}),
      call("update_schedule", { id: mineId, paused: true }),
      () =>
        call("delete_schedule", {
          id: db!.listSchedules(userId).find((s) => s.name === "Oven")!.id,
        }),
      fauxAssistantMessage("All set."),
    ]);
    await api(
      `/api/chats/${chatId}/messages`,
      post({ message: "Set up my schedules" }),
    );
    await waitForReply(client, chatId, "All set.");

    expect(system).toContain("schedule_message");
    expect(system).toContain("<scheduled");
    const results = toolResults(client, chatId);
    expect(results.map(([name, failed]) => [name, failed])).toEqual([
      ["schedule_message", false],
      ["schedule_message", true],
      ["schedule_message", false],
      ["schedule_message", false],
      ["list_schedules", false],
      ["update_schedule", false],
      ["delete_schedule", false],
    ]);
    expect(results[0][2]).toContain("in this chat");
    expect(results[1][2]).toContain("more often than once an hour");
    const listed = results[4][2] as string;
    expect(listed).toContain("Now: ");
    expect(listed).toContain("Europe/Warsaw");
    expect(listed).toContain("name: Weekly review");
    expect(listed).toContain("made by: the user");
    expect(listed).toContain("name: Oven");
    expect(listed).toContain("sends to: this chat");
    expect(results[6][2]).toBe('Deleted the schedule "Oven".');

    const schedules = new Map(
      ((await api("/api/schedules")).body.schedules as ScheduleSummary[]).map(
        (s) => [s.name, s],
      ),
    );
    expect([...schedules.keys()].sort()).toEqual([
      "Digest",
      "Party",
      "Weekly review",
    ]);
    expect(schedules.get("Weekly review")?.paused).toBe(true);
    expect(schedules.get("Digest")).toMatchObject({
      timing: { kind: "cron", cron: "0 9 * * 1-5", timeZone: "Europe/Warsaw" },
      target: { kind: "new_chat", projectId: null, model: MODEL },
      createdInChatId: chatId,
    });
    // Noon in Warsaw, in summer.
    expect(schedules.get("Party")).toMatchObject({
      timing: { kind: "once", at: Date.UTC(year, 6, 1, 10) },
      target: { kind: "chat", chatId },
    });
  });
});

/**
 * A stand-in for nicobailon's pi-subagents: one tool that emits the events the real package does on
 * the session's event bus, writes child session files and status.json the way it does, and lets the
 * test drive which kind of run happens.
 */
const FAKE_SUBAGENTS_EXTENSION = `
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { Type } from "@earendil-works/pi-ai";

let children = 0;

/** Appends one finished message to a child's session, as Pi appends finished messages. */
function appendMessage(file: string, text: string, parentId: string | null): string {
  const id = \`child-\${++children}\`;
  appendFileSync(file, JSON.stringify({
    type: "message",
    id,
    parentId,
    timestamp: new Date().toISOString(),
    message: {
      role: "assistant",
      content: [{ type: "text", text }],
      timestamp: Date.now(),
    },
  }) + "\\n");
  return id;
}

export default (pi: any) => {
  pi.registerTool({
    name: "fake_subagent",
    label: "Fake subagent",
    description: "Test tool that emits subagent events.",
    parameters: Type.Object({
      action: Type.String(),
      runId: Type.Optional(Type.String()),
    }),
    async execute(_toolCallId: string, params: any, _signal: any, onUpdate: any, ctx: any) {
      const runId = params.runId ?? "run-1";
      const parent: string | null = ctx.sessionManager.getSessionFile();
      const root = parent
        ? join(dirname(parent), basename(parent, ".jsonl"), runId)
        : null;
      const sessionFile = root ? join(root, "run-0", "session.jsonl") : null;
      const asyncDir = join(ctx.cwd, "fake-async", runId);
      mkdirSync(asyncDir, { recursive: true });
      if (sessionFile) mkdirSync(dirname(sessionFile), { recursive: true });

      if (params.action === "foreground") {
        pi.events.emit("task:subagent:lifecycle", {
          id: runId,
          status: "started",
          agent: "worker",
          description: "Check the folder",
          mode: "foreground",
        });
        if (sessionFile) {
          const first = appendMessage(sessionFile, "First from the child", null);
          appendMessage(sessionFile, "Second from the child", first);
        }
        onUpdate?.({
          content: [{ type: "text", text: "running" }],
          details: {
            mode: "single",
            runId,
            progress: [
              {
                index: 0,
                agent: "worker",
                sessionName: "worker: Find every use of the old API",
                sessionFile,
                status: "running",
              },
            ],
            results: [],
          },
        });
        pi.events.emit("task:subagent:lifecycle", {
          id: runId,
          status: "completed",
          agent: "worker",
          description: "Check the folder",
          mode: "foreground",
        });
        return {
          content: [{ type: "text", text: "done" }],
          details: {
            runId,
            results: [
              {
                index: 0,
                agent: "worker",
                sessionName: "worker: Find every use of the old API",
                sessionFile,
                exitCode: 0,
              },
            ],
          },
        };
      }

      if (params.action === "background" || params.action === "workflow") {
        pi.events.emit("subagent:async-started", {
          id: runId,
          pid: process.pid,
          mode: params.action === "workflow" ? "workflow" : "single",
          agent: "worker",
          description: "Check in background",
          asyncDir,
          sessionRoot: root,
        });
        if (params.action === "background") {
          writeFileSync(
            join(asyncDir, "status.json"),
            JSON.stringify({
              runId,
              state: "running",
              pid: process.pid,
              steps: [
                {
                  index: 0,
                  agent: "worker",
                  sessionName: "worker: The night-shift scout",
                  sessionFile,
                  status: "running",
                },
              ],
            }),
          );
          if (sessionFile) appendMessage(sessionFile, "Child at work", null);
        }
        return {
          content: [{ type: "text", text: "started" }],
          details: { mode: params.action, runId, results: [] },
        };
      }
      return { content: [{ type: "text", text: "unknown action" }], details: {} };
    },
  });
};
`;

describe("subagents", () => {
  /** Where a run's child session file lives, as the extension lays it out next to the parent's. */
  function childSessionFile(
    server: Awaited<ReturnType<typeof setup>>,
    chatId: string,
    runId: string,
  ): string {
    const sessionFile = join(
      server.dataDir,
      server.db!.getChatById(chatId)!.sessionFile!,
    );
    return join(
      dirname(sessionFile),
      basename(sessionFile, ".jsonl"),
      runId,
      "run-0",
      "session.jsonl",
    );
  }

  function statusFile(
    server: Awaited<ReturnType<typeof setup>>,
    chatId: string,
    runId: string,
  ) {
    return join(
      server.dataDir,
      "workspaces",
      server.userId,
      chatId,
      "fake-async",
      runId,
      "status.json",
    );
  }

  const subagentUpdates = (client: TestClient) =>
    client.received.filter(
      (msg): msg is Extract<ServerMessage, { type: "subagents" }> =>
        msg.type === "subagents",
    );
  const watched = (client: TestClient) =>
    client.received.filter(
      (msg): msg is Extract<ServerMessage, { type: "subagent_transcript" }> =>
        msg.type === "subagent_transcript",
    );
  /** Text of the assistant messages of a watched transcript. */
  const watchedTexts = (messages: ChatMessage[]) =>
    texts({ ...emptyTranscript, messages });

  test("a foreground subagent runs and settles, and its transcript can be watched", async () => {
    const server = await setup({ subagents: true });
    const { faux } = server;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("fake_subagent", { action: "foreground" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done."),
    ]);
    const { client, chatId } = await startChat(server);
    await client.waitFor(() => subagentUpdates(client).length >= 2);
    expect(subagentUpdates(client)[0].subagents[0]).toMatchObject({
      id: "run-1:0",
      name: "worker: Check the folder",
      status: "running",
    });
    // The session name wins over the "agent: description" label it started with.
    expect(subagentUpdates(client).at(-1)!.subagents[0]).toMatchObject({
      id: "run-1:0",
      name: "worker: Find every use of the old API",
      status: "idle",
      error: null,
    });

    client.send({ type: "subscribe_subagent", chatId, subagentId: "run-1:0" });
    await client.waitFor(() => watched(client).length > 0);
    expect(watched(client)[0]).toMatchObject({
      chatId,
      subagentId: "run-1:0",
      append: false,
    });
    expect(watchedTexts(watched(client)[0].messages)).toEqual([
      "First from the child",
      "Second from the child",
    ]);

    const child = childSessionFile(server, chatId, "run-1");
    expect(existsSync(child)).toBe(true);
    appendFileSync(
      child,
      JSON.stringify({
        type: "message",
        id: "child-3",
        parentId: "child-2",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "Later from the child" }],
          timestamp: Date.now(),
        },
      }) + "\n",
    );
    await client.waitFor(() => watched(client).length === 2);
    expect(watched(client)[1]).toMatchObject({ append: true });
    expect(watchedTexts(watched(client)[1].messages)).toEqual([
      "Later from the child",
    ]);

    client.send({
      type: "unsubscribe_subagent",
      chatId,
      subagentId: "run-1:0",
    });
    const count = watched(client).length;
    appendFileSync(
      child,
      JSON.stringify({
        type: "message",
        id: "child-4",
        parentId: "child-3",
        timestamp: new Date().toISOString(),
        message: {
          role: "assistant",
          content: [{ type: "text", text: "After unsubscribing" }],
          timestamp: Date.now(),
        },
      }) + "\n",
    );
    // One poll cycle passes without anything new arriving.
    await Bun.sleep(600);
    expect(watched(client)).toHaveLength(count);
  });

  test("a background subagent keeps the chat loaded until it ends, and outlives the unload", async () => {
    const server = await setup({ subagents: true });
    const { faux } = server;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("fake_subagent", { action: "background", runId: "bg-1" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done."),
    ]);
    const { client, chatId } = await startChat(server);
    await client.waitFor(
      () => client.transcript(chatId).subagents[0]?.status === "running",
    );
    // The run is over, but unloading would stop hearing from the subagent, so the session stays
    // loaded.
    await Bun.sleep(150);
    const child = childSessionFile(server, chatId, "bg-1");
    writeFileSync(
      statusFile(server, chatId, "bg-1"),
      JSON.stringify({
        runId: "bg-1",
        state: "complete",
        pid: process.pid,
        steps: [
          {
            index: 0,
            agent: "worker",
            sessionName: "worker: The night-shift scout",
            sessionFile: child,
            status: "complete",
          },
        ],
      }),
    );
    await client.waitFor(
      () => client.transcript(chatId).subagents[0]?.status === "idle",
    );
    expect(client.transcript(chatId).subagents[0]).toMatchObject({
      name: "worker: The night-shift scout",
    });

    // Once it ends the chat unloads, and a later snapshot still knows the subagent.
    await Bun.sleep(150);
    const late = await server.connect();
    late.send({ type: "subscribe", chatId });
    await late.waitFor(() => late.transcript(chatId).loaded);
    expect(late.transcript(chatId).subagents).toEqual([
      expect.objectContaining({
        id: "bg-1:0",
        name: "worker: The night-shift scout",
        status: "idle",
      }),
    ]);
  });

  test("a failed background subagent reports its error", async () => {
    const server = await setup({ subagents: true });
    const { faux } = server;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("fake_subagent", { action: "background", runId: "bg-2" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done."),
    ]);
    const { client, chatId } = await startChat(server);
    await client.waitFor(
      () => client.transcript(chatId).subagents[0]?.status === "running",
    );
    writeFileSync(
      statusFile(server, chatId, "bg-2"),
      JSON.stringify({
        runId: "bg-2",
        state: "failed",
        pid: process.pid,
        error: "Boom",
        steps: [
          {
            index: 0,
            agent: "worker",
            sessionName: "worker: The night-shift scout",
            sessionFile: childSessionFile(server, chatId, "bg-2"),
            status: "failed",
            error: "Boom",
          },
        ],
      }),
    );
    await client.waitFor(
      () => client.transcript(chatId).subagents[0]?.error === "Boom",
    );
    expect(client.transcript(chatId).subagents[0]).toMatchObject({
      status: "idle",
      error: "Boom",
    });
  });

  test("a workflow container is not listed", async () => {
    const server = await setup({ subagents: true });
    const { faux } = server;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("fake_subagent", { action: "workflow", runId: "wf-1" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done."),
    ]);
    const { client, chatId } = await startChat(server);
    await waitForReply(client, chatId, "Done.");
    expect(client.transcript(chatId).subagents).toEqual([]);
  });

  test("rewinding before a subagent drops it", async () => {
    const server = await setup({ subagents: true });
    const { faux, api } = server;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("fake_subagent", { action: "background", runId: "bg-3" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done."),
    ]);
    const { client, chatId } = await startChat(server);
    await client.waitFor(
      () => client.transcript(chatId).subagents[0]?.status === "running",
    );
    writeFileSync(
      statusFile(server, chatId, "bg-3"),
      JSON.stringify({
        runId: "bg-3",
        state: "complete",
        pid: process.pid,
        steps: [
          {
            index: 0,
            agent: "worker",
            sessionName: "worker: The night-shift scout",
            sessionFile: childSessionFile(server, chatId, "bg-3"),
            status: "complete",
          },
        ],
      }),
    );
    await client.waitFor(
      () => client.transcript(chatId).subagents[0]?.status === "idle",
    );

    faux.setResponses([fauxAssistantMessage("Fresh.")]);
    await api(
      `/api/chats/${chatId}/rewind`,
      post({ timestamp: userTimestamp(client.transcript(chatId), "Hi") }),
    );
    await waitForReply(client, chatId, "Fresh.");
    expect(client.transcript(chatId).subagents).toEqual([]);
  });

  test("another user's subscribe_subagent gets an error", async () => {
    const server = await setup({ subagents: true });
    const { faux } = server;
    faux.setResponses([
      fauxAssistantMessage(
        fauxToolCall("fake_subagent", { action: "foreground" }),
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage("Done."),
    ]);
    const { chatId } = await startChat(server);
    const bob = await server.otherUser("bob");
    const bobClient = await bob.connect();
    bobClient.send({
      type: "subscribe_subagent",
      chatId,
      subagentId: "run-1:0",
    });
    await bobClient.waitFor(() =>
      bobClient.received.some(
        (msg) => msg.type === "error" && msg.error === "Subagent not found",
      ),
    );
  });
});

/** Landlock, where the kernel has it. Elsewhere, like on macOS, its tests are skipped. */
const { sandbox } = checkSandbox({
  mode: "auto",
  readOnly: [],
  env: ["CLNK_TEST_SHARED"],
});

describe.skipIf(!sandbox)("sandbox", () => {
  /** Sends a message whose run makes each tool call in turn, then replies "Done.". */
  async function runTools(
    { api, faux }: Awaited<ReturnType<typeof setup>>,
    client: TestClient,
    calls: ReturnType<typeof fauxToolCall>[],
    projectId?: string,
  ) {
    faux.setResponses([
      ...calls.map((call) =>
        fauxAssistantMessage(call, { stopReason: "toolUse" }),
      ),
      fauxAssistantMessage("Done."),
    ]);
    const { body } = await api(
      "/api/chats",
      post({ model: MODEL, message: "Go", projectId }),
    );
    const chatId = body.chat.id as string;
    client.send({ type: "subscribe", chatId });
    await waitForReply(client, chatId, "Done.");
    return chatId;
  }

  test("keeps a chat's tools out of other chats' folders", async () => {
    const app = await setup({ sandbox: sandbox! });
    const { dataDir, userId } = app;
    const client = await app.connect();
    const other = await runTools(app, client, []);
    const otherDir = join(dataDir, "workspaces", userId, other);
    writeFileSync(join(otherDir, "secret.txt"), "Other chat's secret");
    process.env.CLNK_TEST_SECRET = "API key";
    process.env.CLNK_TEST_SHARED = "shared";
    cleanup.push(() => {
      delete process.env.CLNK_TEST_SECRET;
      delete process.env.CLNK_TEST_SHARED;
    });

    const chatId = await runTools(app, client, [
      fauxToolCall("bash", { command: `cat ../${other}/secret.txt` }),
      fauxToolCall("read", { path: `../${other}/secret.txt` }),
      fauxToolCall("write", { path: `../${other}/planted.txt`, content: "x" }),
      fauxToolCall("bash", { command: `ls ../${other}` }),
      // A link is no way around it.
      fauxToolCall("bash", {
        command: `ln -s ../${other} other && cat other/secret.txt`,
      }),
      fauxToolCall("read", { path: "other/secret.txt" }),
      // Nor is the server's view of the filesystem.
      fauxToolCall("bash", {
        command: `cat /proc/${process.pid}/root${otherDir}/secret.txt`,
      }),
      fauxToolCall("bash", { command: "echo mine > own.txt && cat own.txt" }),
      fauxToolCall("edit", {
        path: "own.txt",
        edits: [{ oldText: "mine", newText: "ours" }],
      }),
      fauxToolCall("read", { path: "own.txt" }),
      fauxToolCall("bash", {
        command: 'echo "[$CLNK_TEST_SECRET] [$CLNK_TEST_SHARED] $HOME $TMPDIR"',
      }),
    ]);

    const cwd = join(dataDir, "workspaces", userId, chatId);
    const results = toolResults(client, chatId);
    expect(results.map(([tool, isError]) => [tool, isError])).toEqual([
      ["bash", true],
      ["read", true],
      ["write", true],
      ["bash", true],
      ["bash", true],
      ["read", true],
      ["bash", true],
      ["bash", false],
      ["edit", false],
      ["read", false],
      ["bash", false],
    ]);
    expect(results[0][2]).toContain("Permission denied");
    expect(results[1][2]).toContain("EACCES");
    expect(results[2][2]).toContain("EACCES");
    expect(results.map(([, , text]) => text).join()).not.toContain(
      "Other chat's secret",
    );
    expect(readdirSync(otherDir)).toEqual(["secret.txt"]);
    expect(readFileSync(join(cwd, "own.txt"), "utf8")).toBe("ours\n");
    // Only what it's told to pass on of the server's environment.
    expect(results[10][2]).toBe(`[] [shared] ${cwd} ${join(cwd, ".tmp")}\n`);
  });

  test("lets project chats read the artefacts, but not change them", async () => {
    const app = await setup({ sandbox: sandbox! });
    const client = await app.connect();
    const projectId = await createProject(app.api, "Pirates");
    await app.api(
      `/api/projects/${projectId}/artefacts/map.txt`,
      put("X marks the spot"),
    );

    const chatId = await runTools(
      app,
      client,
      [
        fauxToolCall("bash", { command: "cat artefacts/map.txt" }),
        fauxToolCall("read", { path: "artefacts/map.txt" }),
        fauxToolCall("bash", { command: "echo forged > artefacts/forged.txt" }),
        fauxToolCall("bash", { command: "rm -f artefacts/map.txt" }),
        fauxToolCall("write", { path: "artefacts/map.txt", content: "Nope" }),
      ],
      projectId,
    );

    expect(
      toolResults(client, chatId).map(([tool, isError]) => [tool, isError]),
    ).toEqual([
      ["bash", false],
      ["read", false],
      ["bash", true],
      ["bash", true],
      ["write", true],
    ]);
    const artefacts = join(app.dataDir, "artefacts", app.userId, projectId);
    expect(readdirSync(artefacts)).toEqual(["map.txt"]);
    expect(readFileSync(join(artefacts, "map.txt"), "utf8")).toBe(
      "X marks the spot",
    );
  });

  test("kills commands that run out of time", async () => {
    const app = await setup({ sandbox: sandbox! });
    const client = await app.connect();
    const chatId = await runTools(app, client, [
      fauxToolCall("bash", { command: "echo $$ > pid; sleep 30", timeout: 1 }),
    ]);

    const [[, isError, text]] = toolResults(client, chatId);
    expect(isError).toBe(true);
    expect(text).toContain("timed out");
    const pid = Number(
      readFileSync(
        join(app.dataDir, "workspaces", app.userId, chatId, "pid"),
        "utf8",
      ),
    );
    // Its whole process group is gone.
    expect(() => process.kill(-pid, 0)).toThrow();
  });

  test("defaultTools can turn off the sandboxed bash", async () => {
    const app = await setup({ sandbox: sandbox! });
    mkdirSync(app.agentDir, { recursive: true });
    writeFileSync(
      join(app.agentDir, "settings.json"),
      JSON.stringify({ defaultTools: ["-bash"] }),
    );
    const client = await app.connect();
    const chatId = await runTools(app, client, [
      fauxToolCall("bash", { command: "echo hi" }),
    ]);

    const [[, isError, text]] = toolResults(client, chatId);
    expect(isError).toBe(true);
    expect(text).toContain("Tool bash not found");
  });
});
