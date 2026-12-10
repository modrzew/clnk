import { useState } from "react";
import type {
  ChatSummary,
  ModelsResponse,
  ProjectSummary,
  ScheduleSummary,
} from "../../shared/protocol";
import type { BackendClient } from "../lib/client";
import {
  describeState,
  describeTarget,
  describeTiming,
} from "../lib/schedules";
import { useSetting } from "../lib/settings";
import { Button, LinkButton } from "./Button";
import { ErrorMessage } from "./ErrorMessage";
import { ScheduleDialog } from "./ScheduleDialog";
import styles from "./Schedules.module.css";
import { Spinner } from "./Spinner";

export interface SchedulesProps {
  client: BackendClient;
  /** Null while they're loading. */
  schedules: ScheduleSummary[] | null;
  chats: ChatSummary[] | null;
  projects: ProjectSummary[] | null;
  models: ModelsResponse | null;
  /** Only shows the schedules that send into this chat, and adds new ones to it. */
  chatId?: string;
}

/** The user's schedules, to add, edit, pause and run right away. */
export function Schedules({
  client,
  schedules,
  chats,
  projects,
  models,
  chatId,
}: SchedulesProps) {
  const timeZone = useSetting("timeZone");
  /** The schedule being edited, or "new" while adding one. */
  const [editing, setEditing] = useState<ScheduleSummary | "new" | null>(null);
  /** Schedule whose run or pause is under way. */
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const shown = chatId
    ? schedules?.filter(
        (schedule) =>
          schedule.target.kind === "chat" && schedule.target.chatId === chatId,
      )
    : schedules;

  async function act(schedule: ScheduleSummary, action: () => Promise<void>) {
    setBusy(schedule.id);
    setError(null);
    try {
      await action();
    } catch (err) {
      setError(`${schedule.name}: ${(err as Error).message}`);
    }
    setBusy(null);
  }

  const runNow = (schedule: ScheduleSummary) =>
    act(schedule, async () => {
      const { run } = await client.runSchedule(schedule.id);
      if (run.outcome !== "sent")
        throw new Error(run.detail ?? `The run ${run.outcome}`);
    });
  const setPaused = (schedule: ScheduleSummary, paused: boolean) =>
    act(schedule, async () => {
      await client.updateSchedule(schedule.id, { paused });
    });

  if (!shown) return <Spinner label="Loading" />;
  return (
    <>
      {shown.length > 0 ? (
        <ul className={styles.schedules}>
          {shown.map((schedule) => (
            <li key={schedule.id} className={styles.schedule}>
              <span className={styles.text}>
                <span className={styles.name}>
                  {schedule.name}
                  {schedule.createdInChatId && (
                    <span className={styles.badge} title="Pi made it">
                      Pi
                    </span>
                  )}
                </span>
                <span className={styles.hint}>
                  {[
                    describeTiming(schedule.timing, timeZone),
                    !chatId && describeTarget(schedule, chats, projects),
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
                <span className={styles.hint}>{describeState(schedule)}</span>
              </span>
              <span className={styles.actions}>
                <LinkButton
                  disabled={busy === schedule.id}
                  title="Send its message now"
                  onClick={() => void runNow(schedule)}
                >
                  Run now
                </LinkButton>
                {(schedule.paused || schedule.nextRuns.length > 0) && (
                  <LinkButton
                    disabled={busy === schedule.id}
                    onClick={() => void setPaused(schedule, !schedule.paused)}
                  >
                    {schedule.paused ? "Resume" : "Pause"}
                  </LinkButton>
                )}
                <LinkButton onClick={() => setEditing(schedule)}>
                  Edit
                </LinkButton>
              </span>
            </li>
          ))}
        </ul>
      ) : (
        <p className={styles.empty}>
          {chatId
            ? "Nothing is scheduled for this chat."
            : "No schedules yet. You can also ask Pi to set one up."}
        </p>
      )}
      {error && <ErrorMessage>{error}</ErrorMessage>}
      <div>
        <Button variant="secondary" onClick={() => setEditing("new")}>
          {chatId ? "Schedule a message" : "Add schedule"}
        </Button>
      </div>
      {editing && (
        <ScheduleDialog
          client={client}
          schedule={editing === "new" ? undefined : editing}
          chatId={chatId}
          chats={chats}
          projects={projects}
          models={models}
          onClose={() => setEditing(null)}
        />
      )}
    </>
  );
}
