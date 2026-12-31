import { useCallback, useRef, useState } from "react";
import {
  LuArchive,
  LuArchiveRestore,
  LuCalendarClock,
  LuPanelRight,
} from "react-icons/lu";
import type {
  ChatSummary,
  ModelInfo,
  ProjectSummary,
} from "../../shared/protocol";
import type { BackendClient } from "../lib/client";
import { routeHref, useTranscript } from "../lib/hooks";
import { modelKey } from "../lib/models";
import { usePanel } from "../lib/panel";
import { IconButton, LinkButton } from "./Button";
import { ChatBackground } from "./ChatBackground";
import styles from "./ChatView.module.css";
import { Composer } from "./Composer";
import { ContextMeter } from "./ContextMeter";
import { Dialog } from "./Dialog";
import { ErrorMessage } from "./ErrorMessage";
import { Header } from "./Header";
import { IconPickerButton } from "./IconPicker";
import { ModelLabel, ModelSelect } from "./ModelSelect";
import { Schedules, type SchedulesProps } from "./Schedules";
import { SidePanel } from "./SidePanel";
import { Spinner } from "./Spinner";
import { SubagentPanel } from "./SubagentPanel";
import { Subagents } from "./Subagents";
import { Transcript } from "./Transcript";
import { ViewPanel } from "./ViewPanel";

interface ChatViewProps {
  client: BackendClient;
  chatId: string;
  /** Undefined while the chat list is loading or if the chat doesn't exist. */
  chat: ChatSummary | undefined;
  /** The chat's project, if it's in one. */
  project: ProjectSummary | undefined;
  chatsLoaded: boolean;
  models: ModelInfo[];
  /** What the chat's schedules need. */
  schedules: Omit<SchedulesProps, "client" | "chatId">;
  onMenu: () => void;
}

export function ChatView({
  client,
  chatId,
  chat,
  project,
  chatsLoaded,
  models,
  schedules,
  onMenu,
}: ChatViewProps) {
  const transcript = useTranscript(client, chatId);
  const [actionError, setActionError] = useState<string | null>(null);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const scheduled = schedules.schedules?.some(
    (schedule) =>
      schedule.target.kind === "chat" &&
      schedule.target.chatId === chatId &&
      schedule.nextRuns.length > 0,
  );
  const panel = usePanel(chatId, transcript);
  const shown = panel.open ? panel.active : undefined;
  /** What's behind the panel's button. */
  const panelLabel = panel.active?.label ?? panel.lastView?.title;
  const chatRef = useRef<HTMLDivElement>(null);
  const running = chat?.status === "running";
  const archived = chat?.archived ?? false;
  const projectArchived = project?.archived ?? false;

  const rewind = useCallback(
    (timestamp: number, message?: string) =>
      client.rewind(chatId, { timestamp, message }).then(() => {}),
    [client, chatId],
  );
  const attachmentUrl = useCallback(
    (name: string) => client.attachmentUrl(chatId, name),
    [client, chatId],
  );
  const imageUrl = useCallback(
    (path: string) => client.imageUrl(chatId, path),
    [client, chatId],
  );
  const model =
    chat && models.find((m) => modelKey(m) === modelKey(chat.model));

  function act(action: () => Promise<unknown>) {
    setActionError(null);
    action().catch((err: Error) => setActionError(err.message));
  }
  const setArchived = (value: boolean) =>
    act(() => client.updateChat(chatId, { archived: value }));
  const unarchiveProject = () =>
    project && act(() => client.updateProject(project.id, { archived: false }));

  if (chatsLoaded && !chat) {
    return (
      <>
        <Header title="Chat not found" onMenu={onMenu} />
        <div className={styles.empty}>
          This chat doesn't exist on this backend.
        </div>
      </>
    );
  }

  return (
    <div ref={chatRef} className={styles.chat}>
      <Header
        title={chat?.title ?? ""}
        parent={
          project && {
            label: project.name,
            href: routeHref({ name: "project", projectId: project.id }),
          }
        }
        running={running}
        onMenu={onMenu}
      >
        {chat && (
          <IconButton
            aria-label={scheduled ? "Schedules, some coming up" : "Schedules"}
            title={scheduled ? "Schedules, some coming up" : "Schedules"}
            onClick={() => setSchedulesOpen(true)}
          >
            <span className={styles.icon}>
              <LuCalendarClock size={16} aria-hidden />
              {scheduled && <span className={styles.dot} />}
            </span>
          </IconButton>
        )}
        {chat && (
          <IconPickerButton
            icon={chat.icon}
            label="Set chat icon"
            onPick={(icon) => act(() => client.updateChat(chatId, { icon }))}
          />
        )}
        {chat && (
          <IconButton
            aria-label={archived ? "Unarchive chat" : "Archive chat"}
            title={archived ? "Unarchive chat" : "Archive chat"}
            onClick={() => setArchived(!archived)}
          >
            {archived ? (
              <LuArchiveRestore size={16} aria-hidden />
            ) : (
              <LuArchive size={16} aria-hidden />
            )}
          </IconButton>
        )}
        {chat && (
          <IconButton
            aria-label={panelLabel ? `Side panel: ${panelLabel}` : "Side panel"}
            aria-expanded={panel.open}
            title={panel.open ? "Hide side panel" : "Show side panel"}
            onClick={panel.toggle}
          >
            <span className={styles.icon}>
              <LuPanelRight size={16} aria-hidden />
              {panelLabel && !panel.open && <span className={styles.dot} />}
            </span>
          </IconButton>
        )}
      </Header>
      <Dialog
        open={schedulesOpen}
        onClose={() => setSchedulesOpen(false)}
        title="Schedules for this chat"
        closeButton
      >
        <div className={styles.schedules}>
          {schedulesOpen && (
            <Schedules client={client} chatId={chatId} {...schedules} />
          )}
        </div>
      </Dialog>
      <div className={styles.body}>
        <div className={styles.conversation} inert={panel.open && panel.covers}>
          <ChatBackground>
            {transcript.loaded ? (
              <Transcript
                transcript={transcript}
                running={running}
                attachmentUrl={attachmentUrl}
                imageUrl={imageUrl}
                onRewind={
                  running || archived || projectArchived ? undefined : rewind
                }
                shownView={shown?.type === "view" ? shown.view.id : undefined}
                onOpenView={panel.openView}
              />
            ) : (
              <div className={styles.empty}>
                <Spinner />
              </div>
            )}
            {transcript.error && (
              <ErrorMessage variant="banner">{transcript.error}</ErrorMessage>
            )}
            {actionError && (
              <ErrorMessage variant="banner">{actionError}</ErrorMessage>
            )}
            <Subagents
              subagents={transcript.subagents}
              shownId={
                shown?.type === "subagent" ? shown.subagent.id : undefined
              }
              onOpen={panel.openSubagent}
            />
            {projectArchived ? (
              <div className={styles.archivedNotice}>
                This chat's project is archived.{" "}
                <LinkButton inline onClick={unarchiveProject}>
                  Unarchive the project
                </LinkButton>{" "}
                to continue.
              </div>
            ) : archived ? (
              <div className={styles.archivedNotice}>
                This chat is archived.{" "}
                <LinkButton inline onClick={() => setArchived(false)}>
                  Unarchive it
                </LinkButton>{" "}
                to continue.
              </div>
            ) : (
              <Composer
                key={chatId}
                running={running}
                autoFocus
                seesImages={model?.images}
                dropArea={chatRef}
                shareTarget={{ name: "chat", chatId }}
                onSend={(text, files) =>
                  client.sendMessage(chatId, text, files).then(() => {})
                }
                onStop={() => client.abort(chatId).then(({ queued }) => queued)}
              >
                {chat &&
                  (models.length > 0 ? (
                    <ModelSelect
                      models={models}
                      value={chat.model}
                      onChange={(model) =>
                        act(() => client.updateChat(chatId, { model }))
                      }
                    />
                  ) : (
                    <ModelLabel model={chat.model} />
                  ))}
                <ContextMeter context={chat?.context ?? null} />
              </Composer>
            )}
          </ChatBackground>
        </div>
        {panel.open && (
          <SidePanel
            covers={panel.covers}
            tabs={panel.tabs}
            activeId={panel.active?.id}
            onSelect={panel.select}
            onClose={panel.close}
          >
            {(tab) =>
              tab.type === "subagent" ? (
                <SubagentPanel
                  client={client}
                  chatId={chatId}
                  subagent={tab.subagent}
                  imageUrl={imageUrl}
                  attachmentUrl={attachmentUrl}
                />
              ) : (
                <ViewPanel
                  view={tab.view}
                  fileUrl={client.viewUrl(chatId, tab.view)}
                  onShowLatest={
                    tab.latest ? undefined : () => panel.showLatest(tab.id)
                  }
                />
              )
            }
          </SidePanel>
        )}
      </div>
    </div>
  );
}
