import type {
  ChatSummary,
  ProjectSummary,
  ScheduleSummary,
  ScheduleTiming,
} from "../../shared/protocol";
import { formatTime } from "./format";

/** How a schedule repeats, as the form edits it. Anything else is a custom cron expression. */
export type Repeat =
  | { kind: "once" }
  | { kind: "hourly"; minute: number }
  /** `time` as HH:MM, like a time input has it. */
  | { kind: "daily"; time: string }
  | { kind: "weekdays"; time: string }
  /** `day` from 0 (Sunday) to 6. */
  | { kind: "weekly"; day: number; time: string }
  | { kind: "custom"; cron: string };

export const WEEKDAYS = [
  "Sunday",
  "Monday",
  "Tuesday",
  "Wednesday",
  "Thursday",
  "Friday",
  "Saturday",
];

const NUMBER = "(\\d{1,2})";

/** The preset a cron expression is, or a custom one. */
export function repeatOf(cron: string): Repeat {
  const fields = cron.trim().split(/\s+/);
  const custom: Repeat = { kind: "custom", cron: cron.trim() };
  if (fields.length !== 5) return custom;
  const [minute, hour, dayOfMonth, month, dayOfWeek] = fields;
  if (!new RegExp(`^${NUMBER}$`).test(minute) || Number(minute) > 59)
    return custom;
  if (dayOfMonth !== "*" || month !== "*") return custom;
  if (hour === "*")
    return dayOfWeek === "*"
      ? { kind: "hourly", minute: Number(minute) }
      : custom;
  if (!new RegExp(`^${NUMBER}$`).test(hour) || Number(hour) > 23) return custom;
  const time = `${pad(Number(hour))}:${pad(Number(minute))}`;
  if (dayOfWeek === "*") return { kind: "daily", time };
  if (/^(1-5|mon-fri)$/i.test(dayOfWeek)) return { kind: "weekdays", time };
  if (/^[0-7]$/.test(dayOfWeek))
    return { kind: "weekly", day: Number(dayOfWeek) % 7, time };
  return custom;
}

/** The cron expression of a repeating preset. */
export function cronOf(repeat: Exclude<Repeat, { kind: "once" }>): string {
  if (repeat.kind === "custom") return repeat.cron.trim();
  if (repeat.kind === "hourly") return `${repeat.minute} * * * *`;
  const [hour, minute] = repeat.time.split(":").map(Number);
  const days =
    repeat.kind === "daily"
      ? "*"
      : repeat.kind === "weekdays"
        ? "1-5"
        : String(repeat.day);
  return `${minute} ${hour} * * ${days}`;
}

/** When a schedule runs, in words, e.g. "Weekdays at 9:00 AM". Time zones other than `timeZone` are named. */
export function describeTiming(
  timing: ScheduleTiming,
  timeZone: string,
): string {
  if (timing.kind === "once") return `Once, ${formatTime(timing.at)}`;
  const repeat = repeatOf(timing.cron);
  let text: string;
  switch (repeat.kind) {
    case "hourly":
      text = `Every hour at :${pad(repeat.minute)}`;
      break;
    case "daily":
      text = `Every day at ${clockTime(repeat.time)}`;
      break;
    case "weekdays":
      text = `Weekdays at ${clockTime(repeat.time)}`;
      break;
    case "weekly":
      text = `Every ${WEEKDAYS[repeat.day]} at ${clockTime(repeat.time)}`;
      break;
    default:
      text = `Cron ${timing.cron}`;
  }
  return timing.timeZone === timeZone ? text : `${text} (${timing.timeZone})`;
}

/** Where a schedule sends its message, in words. */
export function describeTarget(
  schedule: ScheduleSummary,
  chats: ChatSummary[] | null,
  projects: ProjectSummary[] | null,
): string {
  const { target } = schedule;
  if (target.kind === "chat") {
    const chat = chats?.find((chat) => chat.id === target.chatId);
    return chat ? `Into “${chat.title}”` : "Into a chat";
  }
  const project = projects?.find((project) => project.id === target.projectId);
  return project ? `New chat in ${project.name}` : "New chat";
}

/** What's next for a schedule, or why it isn't running. */
export function describeState(schedule: ScheduleSummary): string {
  const { lastRun, nextRuns } = schedule;
  if (schedule.paused) return "Paused";
  const failed =
    lastRun && lastRun.outcome !== "sent" && lastRun.detail
      ? `Last run ${lastRun.outcome}: ${lastRun.detail}`
      : null;
  if (!nextRuns.length) return failed ?? "Won't run again";
  return [`Next ${formatTime(nextRuns[0])}`, failed]
    .filter(Boolean)
    .join(" · ");
}

/** A time of day as HH:MM, in this device's way of writing it. */
function clockTime(time: string): string {
  const [hour, minute] = time.split(":").map(Number);
  return new Date(2000, 0, 1, hour, minute).toLocaleTimeString(undefined, {
    hour: "numeric",
    minute: "2-digit",
  });
}

function pad(n: number): string {
  return String(n).padStart(2, "0");
}

/** A time as a datetime-local input has it, in this device's time zone. */
export function localInputValue(ms: number): string {
  const date = new Date(ms);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

/** The time zones to pick from, with `current` among them whatever this device knows. */
export function timeZones(current: string): string[] {
  let zones: string[] = [];
  try {
    zones = Intl.supportedValuesOf("timeZone");
  } catch {}
  return zones.includes(current) ? zones : [current, ...zones];
}
