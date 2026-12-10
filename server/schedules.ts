import { randomUUID } from "node:crypto";
import type {
  CreateScheduleRequest,
  ModelRef,
  ScheduleRun,
  ScheduleSummary,
  ScheduleTarget,
  ScheduleTiming,
  UpdateScheduleRequest,
} from "../shared/protocol";
import { isTimeZone } from "../shared/settings";
import { withScheduled } from "./attachments";
import {
  type ChatService,
  errorMessage,
  HttpError,
  type Publish,
  UnavailableError,
  userTopic,
} from "./chats";
import type { ChatRow, Db, ScheduleRow } from "./db";
import { hasModel, listModels, type PiHost, type ScheduleTools } from "./pi";

/** Timers wake up at least this often, so that long waits don't overflow setTimeout. */
const MAX_TIMER_MS = 24 * 60 * 60_000;
/** How often a schedule Pi sets up may run at most. Pi can chain one-off schedules to run more often. */
export const PI_MIN_INTERVAL_MS = 60 * 60_000;
const NAME_LENGTH = 80;
const NEXT_RUNS = 3;
/** Runs that start later than this after they were due tell Pi when they were sent. */
const LATE_MS = 60_000;
/** How many runs of a cron expression are checked for ones closer together than Pi may set up. */
const INTERVAL_CHECKS = 50;
const MESSAGE_PREVIEW = 500;

export interface ScheduleServiceOptions {
  db: Db;
  pi: PiHost;
  chats: ChatService;
  publish: Publish;
}

/** Where a change to a schedule comes from: the user, or Pi in one of their chats. */
type Actor = { kind: "user" } | { kind: "pi"; chatId: string };
const USER: Actor = { kind: "user" };

/** What Pi gives the schedule tools. Times are read in `timeZone`, or the user's time zone. */
export interface PiScheduleInput {
  name?: string;
  message?: string;
  /** Once, at a local time like 2026-12-07T09:00, or one with an offset. */
  at?: string;
  /** Once, this many minutes from now. */
  inMinutes?: number;
  cron?: string;
  timeZone?: string;
  target?: "this_chat" | "new_chat";
  paused?: boolean;
}

/**
 * Sends messages on schedules: into a chat, or into a new chat each time. Schedules are kept in the
 * database with the time they're due next, and one timer waits for the soonest. A schedule is moved on to
 * its next time before its message is sent, so a crash can't send it twice. Runs missed while the server
 * was down happen once when it's back.
 */
export class ScheduleService {
  private timer?: ReturnType<typeof setTimeout>;
  private sending = new Set<Promise<unknown>>();
  private stopped = false;

  constructor(private options: ScheduleServiceOptions) {}

  start() {
    this.arm();
  }

  /** Stops the timer and waits for messages being sent. */
  async stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    await Promise.allSettled(this.sending);
  }

  list(userId: string): ScheduleSummary[] {
    return this.options.db
      .listSchedules(userId)
      .map((row) => this.summary(row));
  }

  create(
    userId: string,
    request: CreateScheduleRequest,
    actor: Actor = USER,
  ): ScheduleSummary {
    const now = Date.now();
    const message = this.checkMessage(request.message);
    const timing = this.checkTiming(request.timing, actor, now);
    const target = this.checkTarget(userId, request.target);
    const paused = request.paused ?? false;
    const row: ScheduleRow = {
      id: randomUUID(),
      userId,
      name: this.checkName(request.name, message),
      message,
      timing,
      target,
      paused,
      nextRunAt: firstRun(timing, now),
      lastRun: null,
      createdInChatId: actor.kind === "pi" ? actor.chatId : null,
      createdAt: now,
      updatedAt: now,
    };
    this.options.db.insertSchedule(row);
    this.changed(row);
    return this.summary(row);
  }

  update(
    userId: string,
    scheduleId: string,
    request: UpdateScheduleRequest,
    actor: Actor = USER,
  ): ScheduleSummary {
    const old = this.getSchedule(userId, scheduleId);
    const now = Date.now();
    const message =
      request.message === undefined
        ? old.message
        : this.checkMessage(request.message);
    const timing = request.timing
      ? this.checkTiming(request.timing, actor, now)
      : old.timing;
    const target = request.target
      ? this.checkTarget(userId, request.target)
      : old.target;
    const paused = request.paused ?? old.paused;
    let { nextRunAt } = old;
    if (request.timing) nextRunAt = firstRun(timing, now);
    else if (old.paused && !paused) {
      // Runs missed while paused are skipped.
      if (timing.kind === "cron") nextRunAt = nextCron(timing, now);
      else if (timing.at <= now)
        throw new HttpError(400, "Its time has passed. Pick a new one.");
      else nextRunAt = timing.at;
    }
    const row: ScheduleRow = {
      ...old,
      name:
        request.name === undefined
          ? old.name
          : this.checkName(request.name, message),
      message,
      timing,
      target,
      paused,
      nextRunAt,
      updatedAt: now,
    };
    this.options.db.updateSchedule(row);
    this.changed(row);
    return this.summary(row);
  }

  delete(userId: string, scheduleId: string) {
    this.getSchedule(userId, scheduleId);
    this.options.db.deleteSchedule(scheduleId);
    this.options.publish(userTopic(userId), {
      type: "schedule_deleted",
      scheduleId,
    });
    this.arm();
  }

  /** Sends the schedule's message now, without changing when it's due next. */
  runNow(userId: string, scheduleId: string): Promise<ScheduleRun> {
    const row = this.getSchedule(userId, scheduleId);
    return this.track(this.send(row, Date.now(), false));
  }

  /** The user's time zone, or the server's while the user has none. */
  timeZone(userId: string): string {
    const { timeZone } = this.options.db.getSettings(userId);
    return timeZone && isTimeZone(timeZone) ? timeZone : serverTimeZone();
  }

  /** The schedule tools of Pi in a chat. Pi can see and change all of the user's schedules. */
  toolsFor(chatId: string): ScheduleTools {
    const chat = () => {
      const row = this.options.db.getChatById(chatId);
      if (!row) throw new Error("This chat no longer exists");
      return row;
    };
    const actor: Actor = { kind: "pi", chatId };
    return {
      list: () => this.describeAll(chat()),
      create: (input) => {
        const current = chat();
        const { userId } = current;
        if (!input.message?.trim())
          throw new HttpError(400, "message can't be empty");
        const timing = this.piTiming(userId, input, null);
        if (!timing)
          throw new HttpError(400, "Give one of at, in_minutes and cron");
        const target: ScheduleTarget =
          input.target === "new_chat"
            ? {
                kind: "new_chat",
                projectId: current.projectId,
                model: current.model,
              }
            : { kind: "chat", chatId };
        const schedule = this.create(
          userId,
          { name: input.name, message: input.message, timing, target },
          actor,
        );
        return `Scheduled.\n\n${this.describe(schedule, current)}`;
      },
      update: (id, input) => {
        const current = chat();
        const old = this.getSchedule(current.userId, id);
        const schedule = this.update(
          current.userId,
          id,
          {
            name: input.name,
            message: input.message,
            timing: this.piTiming(current.userId, input, old.timing),
            paused: input.paused,
          },
          actor,
        );
        return `Updated.\n\n${this.describe(schedule, current)}`;
      },
      delete: (id) => {
        const { userId } = chat();
        const { name } = this.getSchedule(userId, id);
        this.delete(userId, id);
        return `Deleted the schedule "${name}".`;
      },
    };
  }

  /** Waits for the soonest schedule that's due, if any. Called whenever schedules change. */
  private arm() {
    clearTimeout(this.timer);
    if (this.stopped) return;
    const next = this.options.db.nextScheduleRun();
    if (next === null) return;
    const delay = Math.min(Math.max(next - Date.now(), 0), MAX_TIMER_MS);
    this.timer = setTimeout(() => this.tick(), delay);
  }

  private tick() {
    if (this.stopped) return;
    for (const row of this.options.db.dueSchedules(Date.now()))
      this.track(this.send(row, row.nextRunAt ?? Date.now(), true)).catch(
        (error: unknown) =>
          console.error(`Schedule ${row.id} failed to run:`, error),
      );
    this.arm();
  }

  private track<T>(promise: Promise<T>): Promise<T> {
    this.sending.add(promise);
    return promise.finally(() => this.sending.delete(promise));
  }

  /**
   * Sends the schedule's message, due at `scheduledFor`, and records how it went. With `advance`, the
   * schedule moves on to its next time first.
   */
  private async send(
    row: ScheduleRow,
    scheduledFor: number,
    advance: boolean,
  ): Promise<ScheduleRun> {
    const { db } = this.options;
    const ranAt = Date.now();
    if (advance)
      db.setScheduleNextRun(
        row.id,
        row.timing.kind === "cron" ? nextCron(row.timing, ranAt) : null,
      );
    let run: ScheduleRun;
    try {
      const sent = await this.deliver(row, scheduledFor, ranAt);
      run = { scheduledFor, ranAt, outcome: "sent", ...sent };
    } catch (error) {
      run = {
        scheduledFor,
        ranAt,
        // Busy or archived targets may take the next one.
        outcome: error instanceof UnavailableError ? "skipped" : "failed",
        chatId: null,
        detail: errorMessage(error),
      };
      if (this.stopped && advance) {
        // The server is stopping. It's sent once the server is back.
        db.setScheduleNextRun(row.id, scheduledFor);
        return run;
      }
    }
    const current = db.getScheduleById(row.id);
    if (!current) return run;
    // A one-off schedule is done, unless it was changed while it was being sent.
    if (
      current.timing.kind === "once" &&
      run.outcome === "sent" &&
      current.updatedAt === row.updatedAt
    ) {
      db.deleteSchedule(row.id);
      this.options.publish(userTopic(row.userId), {
        type: "schedule_deleted",
        scheduleId: row.id,
      });
      return run;
    }
    db.setScheduleLastRun(row.id, run);
    this.changed({ ...current, lastRun: run });
    return run;
  }

  private async deliver(
    row: ScheduleRow,
    scheduledFor: number,
    ranAt: number,
  ): Promise<{ chatId: string; detail: string | null }> {
    const { chats, pi } = this.options;
    const zone =
      row.timing.kind === "cron"
        ? row.timing.timeZone
        : this.timeZone(row.userId);
    const text = withScheduled(
      row.message,
      { scheduleId: row.id, name: row.name },
      {
        due: localTime(scheduledFor, zone, true),
        ...(ranAt - scheduledFor > LATE_MS && {
          sent: localTime(ranAt, zone, true),
        }),
      },
    );
    const { target } = row;
    if (target.kind === "chat") {
      await chats.sendScheduled(row.userId, target.chatId, text, row.id);
      return { chatId: target.chatId, detail: null };
    }
    const last = row.lastRun?.chatId;
    if (last && chats.isRunning(last))
      throw new UnavailableError(
        "The chat it started last time is still running",
      );
    const project =
      target.projectId && this.options.db.getProjectById(target.projectId);
    if (project && project.archivedAt !== null)
      throw new UnavailableError("Unarchive the project to start chats in it");
    let model: ModelRef = target.model;
    let detail: string | null = null;
    if (!hasModel(pi, model)) {
      const fallback = (await listModels(pi)).defaultModel;
      if (!fallback)
        throw new HttpError(400, `Model ${modelName(model)} is not available`);
      detail = `Used ${modelName(fallback)}, as ${modelName(model)} is not available`;
      model = fallback;
    }
    const chat = await chats.createChat(
      row.userId,
      model,
      text,
      target.projectId ?? undefined,
      [],
      {
        scheduleId: row.id,
        title: `${row.name} · ${shortDate(scheduledFor, zone)}`,
      },
    );
    return { chatId: chat.id, detail };
  }

  private changed(row: ScheduleRow) {
    this.options.publish(userTopic(row.userId), {
      type: "schedule_updated",
      schedule: this.summary(row),
    });
    this.arm();
  }

  private getSchedule(userId: string, scheduleId: string): ScheduleRow {
    const row = this.options.db.getSchedule(userId, scheduleId);
    if (!row) throw new HttpError(404, "Schedule not found");
    return row;
  }

  private checkMessage(message: string): string {
    if (!message.trim()) throw new HttpError(400, "The message is empty");
    return message;
  }

  /** On one line, as it's part of the mark on the messages the schedule sends. */
  private checkName(name: string | undefined, message: string): string {
    const line = (text: string) => text.replace(/\s+/g, " ").trim();
    const named = name === undefined ? "" : line(name);
    const result = named || line(message.trim().split("\n")[0]);
    return result.length > NAME_LENGTH
      ? `${result.slice(0, NAME_LENGTH - 1)}…`
      : result;
  }

  private checkTiming(
    timing: ScheduleTiming,
    actor: Actor,
    now: number,
  ): ScheduleTiming {
    if (timing.kind === "once") {
      if (timing.at <= now)
        throw new HttpError(400, "That time has passed. Pick a later one.");
      return { kind: "once", at: timing.at };
    }
    const cron = timing.cron.trim().replace(/\s+/g, " ");
    if (!isTimeZone(timing.timeZone))
      throw new HttpError(400, `Unknown time zone ${timing.timeZone}`);
    const checked = { kind: "cron" as const, cron, timeZone: timing.timeZone };
    let next: number | null;
    try {
      next = nextCron(checked, now);
    } catch (error) {
      throw new HttpError(400, errorMessage(error));
    }
    if (next === null)
      throw new HttpError(400, `The cron expression ${cron} never matches`);
    if (actor.kind === "pi") {
      const gap = shortestGap(checked, now);
      if (gap < PI_MIN_INTERVAL_MS)
        throw new HttpError(
          400,
          `The cron expression ${cron} runs more often than once an hour, which is the most you can schedule. To run more often, schedule a one-off message and schedule the next one when it runs.`,
        );
    }
    return checked;
  }

  private checkTarget(userId: string, target: ScheduleTarget): ScheduleTarget {
    const { db, pi } = this.options;
    if (target.kind === "chat") {
      const chat = db.getChat(userId, target.chatId);
      if (!chat) throw new HttpError(404, "Chat not found");
      if (chat.archivedAt !== null)
        throw new HttpError(409, "Unarchive the chat first");
      const project = chat.projectId && db.getProjectById(chat.projectId);
      if (project && project.archivedAt !== null)
        throw new HttpError(409, "Unarchive the chat's project first");
      return { kind: "chat", chatId: chat.id };
    }
    if (target.projectId !== null) {
      const project = db.getProject(userId, target.projectId);
      if (!project) throw new HttpError(404, "Project not found");
      if (project.archivedAt !== null)
        throw new HttpError(409, "Unarchive the project first");
    }
    if (!hasModel(pi, target.model))
      throw new HttpError(
        400,
        `Model ${modelName(target.model)} is not available`,
      );
    return {
      kind: "new_chat",
      projectId: target.projectId,
      model: { provider: target.model.provider, id: target.model.id },
    };
  }

  /** The timing Pi asked for, or undefined if it didn't ask for a new one. */
  private piTiming(
    userId: string,
    input: PiScheduleInput,
    current: ScheduleTiming | null,
  ): ScheduleTiming | undefined {
    const given = [input.at, input.inMinutes, input.cron].filter(
      (value) => value !== undefined,
    ).length;
    if (given > 1)
      throw new HttpError(400, "Give only one of at, in_minutes and cron");
    const zone =
      input.timeZone ??
      (current?.kind === "cron" ? current.timeZone : this.timeZone(userId));
    if (!isTimeZone(zone))
      throw new HttpError(400, `Unknown time zone ${zone}`);
    if (input.cron !== undefined)
      return { kind: "cron", cron: input.cron, timeZone: zone };
    if (input.at !== undefined)
      return { kind: "once", at: parseLocalTime(input.at, zone) };
    if (input.inMinutes !== undefined) {
      if (!(input.inMinutes > 0))
        throw new HttpError(400, "in_minutes has to be more than 0");
      return { kind: "once", at: Date.now() + input.inMinutes * 60_000 };
    }
    if (input.timeZone !== undefined && current?.kind === "cron")
      return { ...current, timeZone: zone };
    return undefined;
  }

  private describeAll(chat: ChatRow): string {
    const zone = this.timeZone(chat.userId);
    const schedules = this.list(chat.userId);
    const now = `Now: ${localTime(Date.now(), zone, true)}. The user's time zone is ${zone}.`;
    if (!schedules.length) return `${now}\n\nThe user has no schedules.`;
    return [now, ...schedules.map((s) => this.describe(s, chat))].join("\n\n");
  }

  /** A schedule as Pi is told about it, from a chat's point of view. */
  private describe(schedule: ScheduleSummary, chat: ChatRow): string {
    const { db } = this.options;
    const { timing, target, lastRun } = schedule;
    const zone =
      timing.kind === "cron" ? timing.timeZone : this.timeZone(chat.userId);
    const time = (ms: number) => localTime(ms, zone, true);
    const chatName = (chatId: string) =>
      chatId === chat.id
        ? "this chat"
        : `the chat "${db.getChatById(chatId)?.title ?? chatId}"`;
    let sendsTo: string;
    if (target.kind === "chat") sendsTo = chatName(target.chatId);
    else {
      const project =
        target.projectId && db.getProjectById(target.projectId)?.name;
      sendsTo = `a new chat each time${project ? ` in the project "${project}"` : ""}, with the model ${modelName(target.model)}`;
    }
    const when =
      timing.kind === "once"
        ? `once, at ${time(timing.at)}`
        : `on the cron schedule "${timing.cron}" in ${timing.timeZone}`;
    const next = schedule.paused
      ? "paused"
      : schedule.nextRuns.length
        ? schedule.nextRuns.map(time).join("; ")
        : "none";
    const lines = [
      `- id: ${schedule.id}`,
      `  name: ${schedule.name}`,
      `  sends to: ${sendsTo}`,
      `  when: ${when}`,
      `  next runs: ${next}`,
    ];
    if (lastRun)
      lines.push(
        `  last run: ${lastRun.outcome} at ${time(lastRun.ranAt)}${lastRun.detail ? ` (${lastRun.detail})` : ""}`,
      );
    lines.push(
      `  made by: ${schedule.createdInChatId ? `you, in ${chatName(schedule.createdInChatId)}` : "the user"}`,
    );
    const message =
      schedule.message.length > MESSAGE_PREVIEW
        ? `${schedule.message.slice(0, MESSAGE_PREVIEW)}…`
        : schedule.message;
    lines.push(`  message: ${message.replaceAll("\n", "\n    ")}`);
    return lines.join("\n");
  }

  private summary(row: ScheduleRow): ScheduleSummary {
    return {
      id: row.id,
      name: row.name,
      message: row.message,
      timing: row.timing,
      target: row.target,
      paused: row.paused,
      nextRuns: row.paused ? [] : nextRuns(row),
      lastRun: row.lastRun,
      createdInChatId: row.createdInChatId,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
    };
  }
}

function firstRun(timing: ScheduleTiming, now: number): number | null {
  return timing.kind === "once" ? timing.at : nextCron(timing, now);
}

/** The first time after `after` the cron expression matches, or null if it never does. Throws if it's invalid. */
export function nextCron(
  timing: Extract<ScheduleTiming, { kind: "cron" }>,
  after: number,
): number | null {
  return (
    Bun.cron.parse(timing.cron, after, { tz: timing.timeZone })?.getTime() ??
    null
  );
}

function nextRuns(row: ScheduleRow): number[] {
  if (row.nextRunAt === null) return [];
  const runs = [row.nextRunAt];
  if (row.timing.kind === "cron")
    while (runs.length < NEXT_RUNS) {
      const next = nextCron(row.timing, runs[runs.length - 1]);
      if (next === null) break;
      runs.push(next);
    }
  return runs;
}

/**
 * The shortest time between two runs of a cron expression. Every day it matches, it matches at the same
 * times, so the first few dozen runs show it.
 */
export function shortestGap(
  timing: Extract<ScheduleTiming, { kind: "cron" }>,
  from: number,
): number {
  let shortest = Infinity;
  let previous = nextCron(timing, from);
  for (let i = 0; previous !== null && i < INTERVAL_CHECKS; i++) {
    const next = nextCron(timing, previous);
    if (next === null) break;
    shortest = Math.min(shortest, next - previous);
    previous = next;
  }
  return shortest;
}

export function serverTimeZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

const LOCAL_TIME =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?$/i;

/**
 * Reads a time like 2026-12-07T09:00 in a time zone. Times with an offset or Z are taken as they are. A
 * local time that doesn't exist (as the clocks go forward) moves on by the gap.
 */
export function parseLocalTime(text: string, timeZone: string): number {
  const match = LOCAL_TIME.exec(text.trim());
  if (!match)
    throw new HttpError(
      400,
      `Can't read the time "${text}". Write it like 2026-12-07T09:00.`,
    );
  const [, year, month, day, hour, minute, second, offset] = match;
  if (offset) {
    const ms = Date.parse(text.trim().replace(" ", "T"));
    if (Number.isNaN(ms))
      throw new HttpError(400, `Can't read the time "${text}"`);
    return ms;
  }
  const local = Date.UTC(
    Number(year),
    Number(month) - 1,
    Number(day),
    Number(hour),
    Number(minute),
    Number(second ?? 0),
  );
  const check = new Date(local);
  if (
    check.getUTCMonth() !== Number(month) - 1 ||
    check.getUTCDate() !== Number(day) ||
    Number(hour) > 23 ||
    Number(minute) > 59
  )
    throw new HttpError(400, `There's no such time as "${text}"`);
  // The offset at the local time read as UTC is off by at most a DST change, which the second pass fixes.
  const guess = local - zoneOffset(local, timeZone);
  return local - zoneOffset(guess, timeZone);
}

/** How far ahead of UTC a time zone is at a moment, in ms. */
function zoneOffset(ms: number, timeZone: string): number {
  const parts = zoneParts(ms, timeZone);
  const asUtc = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second,
  );
  return asUtc - Math.floor(ms / 1000) * 1000;
}

function zoneParts(ms: number, timeZone: string) {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
  }).formatToParts(ms);
  const part = (type: Intl.DateTimeFormatPartTypes) =>
    parts.find((p) => p.type === type)?.value ?? "";
  return {
    year: Number(part("year")),
    month: Number(part("month")),
    day: Number(part("day")),
    hour: Number(part("hour")),
    minute: Number(part("minute")),
    second: Number(part("second")),
    weekday: part("weekday"),
  };
}

/** A time as Pi is told it, e.g. "Mon 2026-12-07 09:00", with the time zone if asked. */
export function localTime(ms: number, timeZone: string, withZone = false) {
  const p = zoneParts(ms, timeZone);
  const pad = (n: number) => String(n).padStart(2, "0");
  const text = `${p.weekday} ${p.year}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
  return withZone ? `${text} (${timeZone})` : text;
}

/** E.g. "Mon, Dec 7", for the titles of chats a schedule starts. */
function shortDate(ms: number, timeZone: string): string {
  return new Intl.DateTimeFormat("en-US", {
    timeZone,
    weekday: "short",
    month: "short",
    day: "numeric",
  }).format(ms);
}

function modelName(model: ModelRef): string {
  return `${model.provider}/${model.id}`;
}
