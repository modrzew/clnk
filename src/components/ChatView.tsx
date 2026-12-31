import { useCallback, useMemo, useRef, useState } from "react";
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
  ViewMessage,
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
  const views = useMemo(
    () => transcript.messages.filter((message) => message.role === "view"),
    [transcript.messages],
  );
  const latestView: ViewMessage | undefined = views[views.length - 1];
  const panel = usePanel(chatId, latestView !== undefined);
  const setPanelOpen = panel.setOpen;
  /** An earlier view the user opened, until Pi shows another one. */
  const [pickedView, setPickedView] = useState<{
    id: string;
    latestId: string | undefined;
  } | null>(null);
  const view =
    (pickedView?.latestId === latestView?.id &&
      views.find(({ id }) => id === pickedView?.id)) ||
    latestView;
  /** The subagent shown in the side panel, if the user opened one. */
  const [openedSubagentId, setOpenedSubagentId] = useState<string | null>(null);
  const subagent = transcript.subagents.find(
    (candidate) => candidate.id === openedSubagentId,
  );
  const openView = useCallback(
    (id: string) => {
      setPickedView({ id, latestId: latestView?.id });
      setOpenedSubagentId(null);
      setPanelOpen(true);
    },
    [latestView?.id, setPanelOpen],
  );
  // The panel is open for a view or for a subagent; opening a subagent doesn't touch the remembered state.
  const panelOpen = panel.open || subagent !== undefined;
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
            aria-label={
              latestView ? `Side panel: ${latestView.title}` : "Side panel"
            }
            aria-expanded={panelOpen}
            title={panelOpen ? "Hide side panel" : "Show side panel"}
            onClick={() => {
              if (panelOpen) {
                setOpenedSubagentId(null);
                setPanelOpen(false);
              } else setPanelOpen(true);
            }}
          >
            <span className={styles.icon}>
              <LuPanelRight size={16} aria-hidden />
              {latestView && !panelOpen && <span className={styles.dot} />}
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
        <div className={styles.conversation} inert={panelOpen && panel.covers}>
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
                shownView={panelOpen && !subagent ? view?.id : undefined}
                onOpenView={openView}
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
              shownId={subagent?.id}
              onOpen={setOpenedSubagentId}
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
        {panelOpen &&
          (subagent ? (
            <SubagentPanel
              key={subagent.id}
              client={client}
              chatId={chatId}
              subagent={subagent}
              covers={panel.covers}
              imageUrl={imageUrl}
              attachmentUrl={attachmentUrl}
              onClose={() => setOpenedSubagentId(null)}
            />
          ) : (
            <ViewPanel
              view={view}
              fileUrl={view && client.viewUrl(chatId, view)}
              covers={panel.covers}
              onShowLatest={
                view === latestView ? undefined : () => setPickedView(null)
              }
            />
          ))}
      </div>
    </div>
  );
}
