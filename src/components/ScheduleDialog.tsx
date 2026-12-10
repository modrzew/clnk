import { type FormEvent, useState } from "react";
import type {
  ChatSummary,
  ModelRef,
  ModelsResponse,
  ProjectSummary,
  ScheduleSummary,
  ScheduleTarget,
  ScheduleTiming,
  UpdateScheduleRequest,
} from "../../shared/protocol";
import type { BackendClient } from "../lib/client";
import {
  cronOf,
  localInputValue,
  type Repeat,
  repeatOf,
  timeZones,
  WEEKDAYS,
} from "../lib/schedules";
import { useSetting } from "../lib/settings";
import { Button } from "./Button";
import { Dialog } from "./Dialog";
import { ErrorMessage } from "./ErrorMessage";
import { ModelSelect } from "./ModelSelect";
import styles from "./ScheduleDialog.module.css";

type When = Repeat["kind"];

const WHEN_OPTIONS: { when: When; label: string }[] = [
  { when: "once", label: "Once" },
  { when: "hourly", label: "Every hour" },
  { when: "daily", label: "Every day" },
  { when: "weekdays", label: "Every weekday" },
  { when: "weekly", label: "Every week" },
  { when: "custom", label: "Custom (cron)" },
];

interface ScheduleDialogProps {
  client: BackendClient;
  /** The schedule to edit. Without one, the dialog adds a schedule. */
  schedule?: ScheduleSummary;
  /** The chat a new schedule sends into, unless changed. */
  chatId?: string;
  chats: ChatSummary[] | null;
  projects: ProjectSummary[] | null;
  models: ModelsResponse | null;
  onClose: () => void;
}

/** A schedule's message, when it's sent, and where to. Open while mounted. */
export function ScheduleDialog({
  client,
  schedule,
  chatId,
  chats,
  projects,
  models,
  onClose,
}: ScheduleDialogProps) {
  const userTimeZone = useSetting("timeZone");
  const timing = schedule?.timing;
  const target = schedule?.target;
  const initial: Repeat =
    timing?.kind === "cron" ? repeatOf(timing.cron) : { kind: "once" };

  const [name, setName] = useState(schedule?.name ?? "");
  const [message, setMessage] = useState(schedule?.message ?? "");
  const [when, setWhen] = useState<When>(initial.kind);
  const [at, setAt] = useState(() =>
    localInputValue(timing?.kind === "once" ? timing.at : nextHour()),
  );
  const [minute, setMinute] = useState(
    initial.kind === "hourly" ? initial.minute : 0,
  );
  const [time, setTime] = useState("time" in initial ? initial.time : "09:00");
  const [day, setDay] = useState(initial.kind === "weekly" ? initial.day : 1);
  const [cron, setCron] = useState(
    timing?.kind === "cron" ? timing.cron : "0 9 * * 1-5",
  );
  const [timeZone, setTimeZone] = useState(
    timing?.kind === "cron" ? timing.timeZone : userTimeZone,
  );
  const [targetKind, setTargetKind] = useState<ScheduleTarget["kind"]>(
    target?.kind ?? (chatId ? "chat" : "new_chat"),
  );
  const openChats =
    chats?.filter(
      (chat) =>
        !chat.archived ||
        (target?.kind === "chat" && target.chatId === chat.id),
    ) ?? [];
  const [targetChatId, setTargetChatId] = useState(
    target?.kind === "chat"
      ? target.chatId
      : (chatId ?? openChats[0]?.id ?? ""),
  );
  const openProjects =
    projects?.filter(
      (project) =>
        !project.archived ||
        (target?.kind === "new_chat" && target.projectId === project.id),
    ) ?? [];
  const [projectId, setProjectId] = useState(
    target?.kind === "new_chat" ? (target.projectId ?? "") : "",
  );
  const [model, setModel] = useState<ModelRef | undefined>(
    target?.kind === "new_chat"
      ? target.model
      : (models?.defaultModel ?? undefined),
  );
  const [paused, setPaused] = useState(schedule?.paused ?? false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function repeat(): Exclude<Repeat, { kind: "once" }> {
    switch (when) {
      case "hourly":
        return { kind: "hourly", minute };
      case "daily":
      case "weekdays":
        return { kind: when, time };
      case "weekly":
        return { kind: "weekly", day, time };
      default:
        return { kind: "custom", cron };
    }
  }

  function changeWhen(next: When) {
    // A custom expression starts from what was picked.
    if (next === "custom" && when !== "once" && when !== "custom")
      setCron(cronOf(repeat()));
    setWhen(next);
  }

  function edited(): { timing: ScheduleTiming; target: ScheduleTarget } {
    return {
      timing:
        when === "once"
          ? { kind: "once", at: new Date(at).getTime() }
          : { kind: "cron", cron: cronOf(repeat()), timeZone },
      target:
        targetKind === "chat"
          ? { kind: "chat", chatId: targetChatId }
          : { kind: "new_chat", projectId: projectId || null, model: model! },
    };
  }

  const complete =
    message.trim() &&
    (when !== "once" || at) &&
    (when !== "custom" || cron.trim()) &&
    (when === "once" || time || when === "hourly") &&
    (targetKind === "chat" ? targetChatId : model);

  async function save(action: () => Promise<unknown>) {
    setSaving(true);
    setError(null);
    try {
      await action();
      onClose();
    } catch (err) {
      setError((err as Error).message);
      setSaving(false);
    }
  }

  function submit(event: FormEvent) {
    event.preventDefault();
    if (!complete || saving) return;
    const fields = edited();
    if (!schedule)
      return void save(() =>
        client.createSchedule({ name, message, ...fields }),
      );
    // Unchanged times and targets aren't sent: a one-off's time may have passed, or its chat been archived.
    const changes: UpdateScheduleRequest = { name, message, paused };
    if (JSON.stringify(fields.timing) !== JSON.stringify(schedule.timing))
      changes.timing = fields.timing;
    if (JSON.stringify(fields.target) !== JSON.stringify(schedule.target))
      changes.target = fields.target;
    void save(() => client.updateSchedule(schedule.id, changes));
  }

  return (
    <Dialog
      open
      onClose={onClose}
      title={schedule ? "Edit schedule" : "Schedule a message"}
    >
      <form className={styles.form} onSubmit={submit}>
        <label className={styles.field}>
          <span className={styles.label}>Message</span>
          <span className={styles.hint}>
            What Pi gets, as if you sent it. Pi knows it came from a schedule
            and that you may not be watching.
          </span>
          <textarea
            value={message}
            rows={4}
            autoFocus={!schedule}
            onChange={(event) => setMessage(event.target.value)}
          />
        </label>
        <label className={styles.field}>
          <span className={styles.label}>Name</span>
          <input
            type="text"
            value={name}
            maxLength={80}
            placeholder="The start of the message"
            onChange={(event) => setName(event.target.value)}
          />
        </label>
        <div className={styles.field}>
          <span className={styles.label}>When</span>
          <div className={styles.row}>
            <select
              aria-label="Repeat"
              value={when}
              onChange={(event) => changeWhen(event.target.value as When)}
            >
              {WHEN_OPTIONS.map((option) => (
                <option key={option.when} value={option.when}>
                  {option.label}
                </option>
              ))}
            </select>
            {when === "once" && (
              <input
                type="datetime-local"
                aria-label="Date and time"
                value={at}
                onChange={(event) => setAt(event.target.value)}
              />
            )}
            {when === "hourly" && (
              <label className={styles.inline}>
                at minute
                <input
                  type="number"
                  min={0}
                  max={59}
                  value={minute}
                  onChange={(event) =>
                    setMinute(
                      Math.min(59, Math.max(0, Number(event.target.value))),
                    )
                  }
                />
              </label>
            )}
            {when === "weekly" && (
              <select
                aria-label="Day"
                value={day}
                onChange={(event) => setDay(Number(event.target.value))}
              >
                {WEEKDAYS.map((label, index) => (
                  <option key={label} value={index}>
                    {label}
                  </option>
                ))}
              </select>
            )}
            {(when === "daily" || when === "weekdays" || when === "weekly") && (
              <input
                type="time"
                aria-label="Time"
                value={time}
                onChange={(event) => setTime(event.target.value)}
              />
            )}
          </div>
          {when === "custom" && (
            <>
              <input
                type="text"
                aria-label="Cron expression"
                value={cron}
                spellCheck={false}
                onChange={(event) => setCron(event.target.value)}
              />
              <span className={styles.hint}>
                Minute, hour, day of the month, month and day of the week, e.g.
                “30 8 * * 1-5” for weekdays at 8:30.
              </span>
            </>
          )}
          {when === "once" ? (
            <span className={styles.hint}>In this device's time zone.</span>
          ) : (
            <label className={styles.inline}>
              Time zone
              <select
                value={timeZone}
                onChange={(event) => setTimeZone(event.target.value)}
              >
                {timeZones(timeZone).map((zone) => (
                  <option key={zone} value={zone}>
                    {zone}
                  </option>
                ))}
              </select>
            </label>
          )}
        </div>
        <div className={styles.field}>
          <span className={styles.label}>Send it to</span>
          <select
            aria-label="Send it to"
            value={targetKind}
            onChange={(event) =>
              setTargetKind(event.target.value as ScheduleTarget["kind"])
            }
          >
            <option value="chat">
              {chatId && targetChatId === chatId ? "This chat" : "A chat"}
            </option>
            <option value="new_chat">
              {when === "once" ? "A new chat" : "A new chat each time"}
            </option>
          </select>
          {targetKind === "chat" && !(chatId && targetChatId === chatId) && (
            <select
              aria-label="Chat"
              value={targetChatId}
              onChange={(event) => setTargetChatId(event.target.value)}
            >
              {openChats.map((chat) => (
                <option key={chat.id} value={chat.id}>
                  {chat.title}
                </option>
              ))}
            </select>
          )}
          {targetKind === "new_chat" && (
            <>
              <select
                aria-label="Project"
                value={projectId}
                onChange={(event) => setProjectId(event.target.value)}
              >
                <option value="">No project</option>
                {openProjects.map((project) => (
                  <option key={project.id} value={project.id}>
                    {project.name}
                  </option>
                ))}
              </select>
              <ModelSelect
                variant="field"
                models={models?.models ?? []}
                value={model}
                onChange={setModel}
              />
            </>
          )}
        </div>
        {schedule && (
          <label className={styles.checkbox}>
            <input
              type="checkbox"
              checked={paused}
              onChange={(event) => setPaused(event.target.checked)}
            />
            Paused
          </label>
        )}
        {error && <ErrorMessage>{error}</ErrorMessage>}
        <div className={styles.actions}>
          {schedule && (
            <span className={styles.delete}>
              <Button
                variant="secondary"
                danger
                disabled={saving}
                onClick={() =>
                  void save(() => client.deleteSchedule(schedule.id))
                }
              >
                Delete
              </Button>
            </span>
          )}
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button type="submit" disabled={!complete || saving}>
            {schedule ? "Save" : "Schedule"}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The start of the next hour, as a default time. */
function nextHour(): number {
  const date = new Date();
  date.setHours(date.getHours() + 1, 0, 0, 0);
  return date.getTime();
}
