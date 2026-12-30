import { mkdirSync } from "node:fs";
import { join, normalize, sep } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import packageJson from "../package.json";
import {
  type AbortResponse,
  type ChatsResponse,
  type ClientMessage,
  type CreateChatResponse,
  type CreateProjectResponse,
  type ErrorResponse,
  type HealthResponse,
  type LoginResponse,
  MAX_REQUEST_BYTES,
  type McpServerResponse,
  type McpServersResponse,
  type ModelRef,
  type ProjectsResponse,
  type RewindRequest,
  type RunScheduleResponse,
  type ScheduleResponse,
  type SchedulesResponse,
  type ScheduleTarget,
  type ScheduleTiming,
  type ServerMessage,
  type StartMcpLoginResponse,
  UNAUTHORIZED_CLOSE_CODE,
  type UpdateChatRequest,
  type UpdateChatResponse,
  type UpdateProjectRequest,
  type UpdateProjectResponse,
  type UpdateScheduleRequest,
  type UpdateSettingsRequest,
  type UpdateSettingsResponse,
  type UploadArtefactResponse,
  type UserInfo,
} from "../shared/protocol";
import { SETTING_CHECKS, validSettings } from "../shared/settings";
import { AuthService, type Session } from "./auth";
import {
  ChatService,
  chatTopic,
  errorMessage,
  HttpError,
  userTopic,
} from "./chats";
import type { Config } from "./config";
import { Db, type UserRow } from "./db";
import { McpService } from "./mcp";
import { listModels, type PiHost } from "./pi";
import { ProjectService } from "./projects";
import { ScheduleService } from "./schedules";

interface SocketData {
  /** Null without a valid token: the socket is closed as soon as it opens. */
  session: Session | null;
  /** Transcript watches this socket started, by chat and subagent id. */
  watches: Map<string, () => void>;
}

export interface AppOptions {
  config: Config;
  pi: PiHost;
  idleTimeoutMs?: number;
  /** The database, which the app closes when it stops. Opened in the data dir by default. */
  db?: Db;
}

export interface App {
  server: Server<SocketData>;
  url: URL;
  stop(): Promise<void>;
}

// Clients can be served from anywhere (Vite dev server, desktop app). Tokens go in a header rather than a
// cookie, which browsers would send along with requests from any page, so any origin can be allowed.
const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

export function startApp({
  config,
  pi,
  idleTimeoutMs,
  db: openDb,
}: AppOptions): App {
  mkdirSync(config.dataDir, { recursive: true });
  const db = openDb ?? new Db(join(config.dataDir, "clnk.db"));
  const auth = new AuthService(db);
  let server: Server<SocketData> | undefined;
  const sockets = new Set<ServerWebSocket<SocketData>>();
  /** Closes the sockets of sessions that ended. */
  const closeSockets = (ended: (session: Session) => boolean) => {
    for (const ws of sockets)
      if (ws.data.session && ended(ws.data.session))
        ws.close(UNAUTHORIZED_CLOSE_CODE, "Logged out");
  };
  const publish = (topic: string, message: ServerMessage) =>
    server?.publish(topic, JSON.stringify(message));
  const projects = new ProjectService({
    db,
    dataDir: config.dataDir,
    publish,
  });
  const mcp = new McpService({
    db,
    agentDir: pi.agentDir,
    dataDir: config.dataDir,
    publish,
  });
  const chats: ChatService = new ChatService({
    db,
    pi,
    projects,
    mcp,
    dataDir: config.dataDir,
    idleTimeoutMs,
    publish,
    // Only called once a chat's session opens, after the schedules below are there.
    scheduleTools: (chatId) => schedules.toolsFor(chatId),
  });
  const schedules: ScheduleService = new ScheduleService({
    db,
    pi,
    chats,
    publish,
  });
  schedules.start();

  async function handleApi(
    req: Request,
    url: URL,
    srv: Server<SocketData>,
  ): Promise<Response | undefined> {
    const path = url.pathname;
    const method = req.method;

    if (method === "OPTIONS") return new Response(null, { status: 204 });
    if (path === "/api/health" && method === "GET") {
      return json({
        ok: true,
        name: "clnk",
        version: packageJson.version,
      } satisfies HealthResponse);
    }
    if (path === "/api/auth/login" && method === "POST") {
      const body = await readJson(req);
      const { token, user } = await auth.login(
        parseString(body.name, "name"),
        parseString(body.password, "password"),
      );
      return json({ token, user: userInfo(user) } satisfies LoginResponse);
    }

    // Links, images and WebSockets can't send headers. GETs don't change anything, so they can take
    // the token in the URL.
    const token =
      bearerToken(req) ??
      (method === "GET" ? url.searchParams.get("token") : null);
    const session = token ? auth.authenticate(token) : null;
    if (path === "/api/ws" && method === "GET") {
      // Upgraded without a session too, to be closed with a code that tells the client why. Browsers
      // don't show why an upgrade failed.
      if (srv.upgrade(req, { data: { session, watches: new Map() } }))
        return undefined;
      throw new HttpError(400, "Expected a WebSocket upgrade");
    }
    if (!session) throw new HttpError(401, "Log in first");
    const userId = session.user.id;

    if (path === "/api/auth/logout" && method === "POST") {
      auth.logout(session);
      closeSockets((s) => s.tokenHash === session.tokenHash);
      return json({ ok: true });
    }
    if (path === "/api/auth/password" && method === "POST") {
      const body = await readJson(req);
      await auth.changePassword(
        session,
        parseString(body.current, "current"),
        parseString(body.password, "password"),
      );
      closeSockets(
        (s) => s.user.id === userId && s.tokenHash !== session.tokenHash,
      );
      return json({ ok: true });
    }
    if (path === "/api/settings" && method === "PATCH") {
      const changes = parseSettings(await readJson(req));
      // Nothing to wait for from here on, so that changes sent at the same time all count.
      const settings = { ...db.getSettings(userId), ...changes };
      db.setSettings(userId, settings);
      publish(userTopic(userId), { type: "settings", settings });
      return json({ settings } satisfies UpdateSettingsResponse);
    }
    if (path === "/api/models" && method === "GET")
      return json(await listModels(pi));
    if (path === "/api/chats" && method === "GET")
      return json({ chats: chats.listChats(userId) } satisfies ChatsResponse);
    if (path === "/api/chats" && method === "POST") {
      const { body, files } = await readRequest(req);
      const chat = await chats.createChat(
        userId,
        parseModel(body.model),
        parseString(body.message, "message"),
        body.projectId === undefined
          ? undefined
          : parseString(body.projectId, "projectId"),
        files,
      );
      return json({ chat } satisfies CreateChatResponse, 201);
    }
    const attachmentMatch = path.match(
      /^\/api\/chats\/([^/]+)\/attachments\/([^/]+)$/,
    );
    if (attachmentMatch && method === "GET") {
      const name = decodeSegment(attachmentMatch[2]);
      const file = Bun.file(
        chats.attachmentPath(userId, decodeSegment(attachmentMatch[1]), name),
      );
      return new Response(file, {
        headers: { "Content-Disposition": attachment(name) },
      });
    }
    // The path is one segment, slashes and all, so `..` in it isn't resolved before the server checks it.
    const imageMatch = path.match(/^\/api\/chats\/([^/]+)\/images\/([^/]+)$/);
    if (imageMatch && method === "GET") {
      const image = await chats.imageFile(
        userId,
        decodeSegment(imageMatch[1]),
        decodeSegment(imageMatch[2]),
      );
      return new Response(Bun.file(image.path), {
        headers: {
          "Content-Type": image.type,
          // Pi may draw the image again under the same name.
          "Cache-Control": "private, no-cache",
        },
      });
    }
    const viewMatch = path.match(
      /^\/api\/chats\/([^/]+)\/views\/([^/]+)\/([^/]+)$/,
    );
    if (viewMatch && method === "GET") {
      const name = decodeSegment(viewMatch[3]);
      const file = Bun.file(
        chats.viewPath(
          userId,
          decodeSegment(viewMatch[1]),
          decodeSegment(viewMatch[2]),
          name,
        ),
      );
      return new Response(file, {
        headers: {
          "Content-Disposition": attachment(name),
          "Cache-Control": "private, max-age=31536000, immutable",
        },
      });
    }
    const chatMatch = path.match(/^\/api\/chats\/([^/]+)(\/[a-z]+)?$/);
    if (chatMatch) {
      const chatId = decodeSegment(chatMatch[1]);
      const route = `${method} ${chatMatch[2] ?? ""}`;
      if (route === "PATCH ") {
        const chat = await chats.updateChat(
          userId,
          chatId,
          parseUpdate(await readJson(req)),
        );
        return json({ chat } satisfies UpdateChatResponse);
      }
      if (route === "POST /messages") {
        const { body, files } = await readRequest(req);
        await chats.sendMessage(
          userId,
          chatId,
          parseString(body.message, "message"),
          files,
        );
        return json({ ok: true }, 202);
      }
      if (route === "POST /abort") {
        const queued = await chats.abort(userId, chatId);
        return json({ queued } satisfies AbortResponse);
      }
      if (route === "POST /rewind") {
        await chats.rewind(userId, chatId, parseRewind(await readJson(req)));
        return json({ ok: true }, 202);
      }
    }
    if (path === "/api/schedules" && method === "GET")
      return json({
        schedules: schedules.list(userId),
      } satisfies SchedulesResponse);
    if (path === "/api/schedules" && method === "POST") {
      const body = parseScheduleRequest(await readJson(req));
      if (body.message === undefined)
        throw new HttpError(400, "message must be a string");
      if (!body.timing) throw new HttpError(400, "timing is missing");
      if (!body.target) throw new HttpError(400, "target is missing");
      const schedule = schedules.create(userId, {
        ...body,
        message: body.message,
        timing: body.timing,
        target: body.target,
      });
      return json({ schedule } satisfies ScheduleResponse, 201);
    }
    const scheduleMatch = path.match(/^\/api\/schedules\/([^/]+)(\/[a-z]+)?$/);
    if (scheduleMatch) {
      const scheduleId = decodeSegment(scheduleMatch[1]);
      const route = `${method} ${scheduleMatch[2] ?? ""}`;
      if (route === "PATCH ") {
        const schedule = schedules.update(
          userId,
          scheduleId,
          parseScheduleRequest(await readJson(req)),
        );
        return json({ schedule } satisfies ScheduleResponse);
      }
      if (route === "DELETE ") {
        schedules.delete(userId, scheduleId);
        return json({ ok: true });
      }
      if (route === "POST /run") {
        const run = await schedules.runNow(userId, scheduleId);
        return json({ run } satisfies RunScheduleResponse);
      }
    }
    if (path === "/api/projects" && method === "GET") {
      return json({
        projects: projects.listProjects(userId),
      } satisfies ProjectsResponse);
    }
    if (path === "/api/projects" && method === "POST") {
      const body = await readJson(req);
      const project = projects.createProject(
        userId,
        parseString(body.name, "name"),
        body.instructions === undefined
          ? ""
          : parseString(body.instructions, "instructions"),
        parseIcon(body.icon),
      );
      return json({ project } satisfies CreateProjectResponse, 201);
    }
    const projectMatch = path.match(
      /^\/api\/projects\/([^/]+)(?:\/artefacts\/([^/]+))?$/,
    );
    if (projectMatch) {
      const projectId = decodeSegment(projectMatch[1]);
      const name =
        projectMatch[2] === undefined
          ? undefined
          : decodeSegment(projectMatch[2]);
      if (name === undefined && method === "PATCH") {
        const project = projects.updateProject(
          userId,
          projectId,
          parseProjectUpdate(await readJson(req)),
        );
        return json({ project } satisfies UpdateProjectResponse);
      }
      if (name !== undefined && method === "GET") {
        const file = Bun.file(projects.artefactPath(userId, projectId, name));
        return new Response(file, {
          headers: { "Content-Disposition": attachment(name) },
        });
      }
      if (name !== undefined && method === "PUT") {
        const artefact = await projects.uploadArtefact(
          userId,
          projectId,
          name,
          req.body,
        );
        return json({ artefact } satisfies UploadArtefactResponse);
      }
      if (name !== undefined && method === "DELETE") {
        projects.deleteArtefact(userId, projectId, name);
        return json({ ok: true });
      }
    }
    if (path === "/api/mcp" && method === "GET") {
      return json({
        servers: await mcp.listServers(userId),
      } satisfies McpServersResponse);
    }
    if (path === "/api/mcp/servers" && method === "POST") {
      const body = await readJson(req);
      const server = await mcp.createServer(
        userId,
        parseString(body.name, "name"),
        body.config,
      );
      return json({ server } satisfies McpServerResponse, 201);
    }
    const mcpMatch = path.match(/^\/api\/mcp\/servers\/([^/]+)(\/[a-z]+)?$/);
    if (mcpMatch) {
      const name = decodeSegment(mcpMatch[1]);
      const route = `${method} ${mcpMatch[2] ?? ""}`;
      if (route === "PUT ") {
        const body = await readJson(req);
        const server = await mcp.updateServer(userId, name, body.config);
        return json({ server } satisfies McpServerResponse);
      }
      if (route === "DELETE ") {
        await mcp.deleteServer(userId, name);
        return json({ ok: true });
      }
      if (route === "POST /login") {
        return json({
          authorizationUrl: await mcp.startSignIn(userId, name),
        } satisfies StartMcpLoginResponse);
      }
      if (route === "POST /redirect") {
        const body = await readJson(req);
        await mcp.finishSignIn(userId, name, parseString(body.url, "url"));
        return json({ ok: true });
      }
      if (route === "POST /logout") {
        await mcp.signOut(userId, name);
        return json({ ok: true });
      }
    }
    throw new HttpError(404, "Not found");
  }

  server = Bun.serve<SocketData>({
    hostname: config.host,
    port: config.port,
    maxRequestBodySize: MAX_REQUEST_BYTES,
    async fetch(req, srv) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith("/api/"))
        return serveWeb(config.webDir, url);
      let response: Response | undefined;
      try {
        response = await handleApi(req, url, srv);
        if (!response) return undefined;
      } catch (error) {
        const status = error instanceof HttpError ? error.status : 500;
        if (status === 500) console.error(error);
        response = json(
          { error: errorMessage(error) } satisfies ErrorResponse,
          status,
        );
      }
      for (const [name, value] of Object.entries(CORS_HEADERS))
        response.headers.set(name, value);
      return response;
    },
    websocket: {
      open(ws) {
        const { session } = ws.data;
        if (!session) return ws.close(UNAUTHORIZED_CLOSE_CODE, "Log in first");
        sockets.add(ws);
        const userId = session.user.id;
        send(ws, { type: "user", user: userInfo(session.user) });
        send(ws, { type: "settings", settings: db.getSettings(userId) });
        send(ws, { type: "projects", projects: projects.listProjects(userId) });
        send(ws, { type: "chats", chats: chats.listChats(userId) });
        send(ws, { type: "schedules", schedules: schedules.list(userId) });
        ws.subscribe(userTopic(userId));
      },
      close(ws) {
        sockets.delete(ws);
        for (const stop of ws.data.watches.values()) stop();
        ws.data.watches.clear();
      },
      message(ws, raw) {
        const { session } = ws.data;
        if (!session) return;
        let msg: ClientMessage;
        try {
          msg = JSON.parse(String(raw)) as ClientMessage;
        } catch {
          return send(ws, { type: "error", error: "Invalid JSON" });
        }
        if (msg.type === "subscribe") {
          const snapshot = chats.snapshot(session.user.id, msg.chatId);
          if (!snapshot)
            return send(ws, { type: "error", error: "Chat not found" });
          // Snapshot first, then live events: both happen in this tick, so nothing falls in between.
          send(ws, snapshot);
          ws.subscribe(chatTopic(msg.chatId));
        } else if (msg.type === "unsubscribe") {
          ws.unsubscribe(chatTopic(msg.chatId));
        } else if (
          msg.type === "subscribe_subagent" ||
          msg.type === "unsubscribe_subagent"
        ) {
          const key = `${msg.chatId} ${msg.subagentId}`;
          ws.data.watches.get(key)?.();
          ws.data.watches.delete(key);
          if (msg.type === "unsubscribe_subagent") return;
          const stop = chats.watchSubagent(
            session.user.id,
            msg.chatId,
            msg.subagentId,
            (message) => send(ws, message),
          );
          if (!stop)
            return send(ws, { type: "error", error: "Subagent not found" });
          ws.data.watches.set(key, stop);
        }
      },
    },
  });

  return {
    server,
    url: server.url,
    async stop() {
      // First, so that no schedule starts a run while the chats shut down.
      const schedulesStopped = schedules.stop();
      await chats.shutdown();
      await schedulesStopped;
      await server?.stop(true);
      db.close();
    },
  };
}

function send(ws: ServerWebSocket<SocketData>, message: ServerMessage) {
  ws.send(JSON.stringify(message));
}

function userInfo(user: UserRow): UserInfo {
  return { id: user.id, name: user.name };
}

function bearerToken(req: Request): string | null {
  return (
    req.headers.get("Authorization")?.match(/^Bearer\s+(\S+)$/i)?.[1] ?? null
  );
}

function json(body: unknown, status = 200): Response {
  return Response.json(body, { status });
}

async function readJson(req: Request): Promise<Record<string, unknown>> {
  return jsonObject(await req.text().catch(() => ""));
}

/** A JSON body, or a multipart one with files: the JSON in a `request` field, the files in `files`. */
async function readRequest(
  req: Request,
): Promise<{ body: Record<string, unknown>; files: File[] }> {
  if (!req.headers.get("Content-Type")?.startsWith("multipart/form-data"))
    return { body: await readJson(req), files: [] };
  const form = await req.formData().catch(() => null);
  if (!form) throw new HttpError(400, "Malformed form data");
  const request = form.get("request");
  const files = form.getAll("files");
  if (typeof request !== "string")
    throw new HttpError(400, "Expected the JSON request in a request field");
  if (files.some((file) => typeof file === "string"))
    throw new HttpError(400, "files must be files");
  return { body: jsonObject(request), files: files as File[] };
}

function jsonObject(text: string): Record<string, unknown> {
  try {
    const body: unknown = JSON.parse(text);
    if (body && typeof body === "object" && !Array.isArray(body))
      return body as Record<string, unknown>;
  } catch {}
  throw new HttpError(400, "Expected a JSON object body");
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    throw new HttpError(400, "Malformed URL");
  }
}

function parseString(value: unknown, field: string): string {
  if (typeof value !== "string")
    throw new HttpError(400, `${field} must be a string`);
  return value;
}

function parseModel(value: unknown): ModelRef {
  const model = value as Record<string, unknown> | null;
  if (typeof model?.provider !== "string" || typeof model?.id !== "string") {
    throw new HttpError(400, "model must be { provider, id }");
  }
  return { provider: model.provider, id: model.id };
}

function parseUpdate(body: Record<string, unknown>): UpdateChatRequest {
  const update: UpdateChatRequest = {};
  if (body.model !== undefined) update.model = parseModel(body.model);
  if (body.archived !== undefined) {
    if (typeof body.archived !== "boolean")
      throw new HttpError(400, "archived must be a boolean");
    update.archived = body.archived;
  }
  if (body.icon !== undefined) update.icon = parseIcon(body.icon);
  return update;
}

/** An icon is an emoji, or null for none. */
function parseIcon(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== "string" || value.length === 0 || value.length > 64)
    throw new HttpError(400, "icon must be a string of at most 64 characters");
  return value;
}

function parseProjectUpdate(
  body: Record<string, unknown>,
): UpdateProjectRequest {
  const update: UpdateProjectRequest = {};
  if (body.name !== undefined) update.name = parseString(body.name, "name");
  if (body.icon !== undefined) update.icon = parseIcon(body.icon);
  if (body.instructions !== undefined)
    update.instructions = parseString(body.instructions, "instructions");
  if (body.archived !== undefined) {
    if (typeof body.archived !== "boolean")
      throw new HttpError(400, "archived must be a boolean");
    update.archived = body.archived;
  }
  return update;
}

function parseSettings(body: Record<string, unknown>): UpdateSettingsRequest {
  for (const [key, valid] of Object.entries(SETTING_CHECKS)) {
    if (body[key] !== undefined && !valid(body[key]))
      throw new HttpError(400, `${key} isn't a valid value`);
  }
  return validSettings(body);
}

/** The fields of a schedule that are there, checked for their types. */
function parseScheduleRequest(
  body: Record<string, unknown>,
): UpdateScheduleRequest {
  const request: UpdateScheduleRequest = {};
  if (body.name !== undefined) request.name = parseString(body.name, "name");
  if (body.message !== undefined)
    request.message = parseString(body.message, "message");
  if (body.timing !== undefined) request.timing = parseTiming(body.timing);
  if (body.target !== undefined) request.target = parseTarget(body.target);
  if (body.paused !== undefined) {
    if (typeof body.paused !== "boolean")
      throw new HttpError(400, "paused must be a boolean");
    request.paused = body.paused;
  }
  return request;
}

function parseTiming(value: unknown): ScheduleTiming {
  const timing = value as Record<string, unknown> | null;
  if (timing?.kind === "once") {
    if (typeof timing.at !== "number" || !Number.isFinite(timing.at))
      throw new HttpError(400, "timing.at must be a number");
    return { kind: "once", at: timing.at };
  }
  if (timing?.kind === "cron")
    return {
      kind: "cron",
      cron: parseString(timing.cron, "timing.cron"),
      timeZone: parseString(timing.timeZone, "timing.timeZone"),
    };
  throw new HttpError(400, 'timing.kind must be "once" or "cron"');
}

function parseTarget(value: unknown): ScheduleTarget {
  const target = value as Record<string, unknown> | null;
  if (target?.kind === "chat")
    return {
      kind: "chat",
      chatId: parseString(target.chatId, "target.chatId"),
    };
  if (target?.kind === "new_chat") {
    if (target.projectId !== null && typeof target.projectId !== "string")
      throw new HttpError(400, "target.projectId must be a string or null");
    return {
      kind: "new_chat",
      projectId: target.projectId,
      model: parseModel(target.model),
    };
  }
  throw new HttpError(400, 'target.kind must be "chat" or "new_chat"');
}

function parseRewind(body: Record<string, unknown>): RewindRequest {
  if (typeof body.timestamp !== "number")
    throw new HttpError(400, "timestamp must be a number");
  return {
    timestamp: body.timestamp,
    message:
      body.message === undefined
        ? undefined
        : parseString(body.message, "message"),
  };
}

/** Content-Disposition that downloads the file under its own name, whatever characters it has. */
function attachment(name: string): string {
  const fallback = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  const encoded = encodeURIComponent(name).replace(
    /['()*]/g,
    (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`,
  );
  return `attachment; filename="${fallback}"; filename*=UTF-8''${encoded}`;
}

async function serveWeb(webDir: string | null, url: URL): Promise<Response> {
  if (!webDir) {
    return new Response(
      "Web UI is not built. Run `bun run build`, or use the Vite dev server (`bun run dev`).",
      {
        status: 404,
      },
    );
  }
  const path = normalize(join(webDir, decodeURIComponent(url.pathname)));
  if (path.startsWith(webDir + sep)) {
    const file = Bun.file(path);
    if (await file.exists()) return new Response(file);
  }
  // Single-page app: unknown paths get the shell.
  return new Response(Bun.file(join(webDir, "index.html")));
}
