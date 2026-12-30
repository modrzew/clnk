import {
  type KeyboardEvent,
  type MouseEvent,
  type PointerEvent,
  useEffect,
  useState,
} from "react";
import {
  LuArchive,
  LuArchiveRestore,
  LuCalendarClock,
  LuChevronRight,
  LuPlus,
  LuSlidersHorizontal,
  LuSmilePlus,
} from "react-icons/lu";
import type {
  ChatSummary,
  ProjectSummary,
  UserInfo,
} from "../../shared/protocol";
import type { ConnectionStatus } from "../lib/client";
import { cx } from "../lib/cx";
import { navigate, type Route, routeHref } from "../lib/hooks";
import { Disclosure, IconButton, LinkButton } from "./Button";
import { Dialog } from "./Dialog";
import { IconPicker } from "./IconPicker";
import styles from "./Sidebar.module.css";
import { Spinner } from "./Spinner";

interface SidebarProps {
  chats: ChatSummary[] | null;
  projects: ProjectSummary[] | null;
  route: Route;
  connection: ConnectionStatus;
  backendUrl: string;
  user: UserInfo | null;
  open: boolean;
  onClose: () => void;
  onChangeBackend: () => void;
  onOpenSettings: () => void;
  onNewProject: () => void;
  onArchive: (chatId: string, archived: boolean) => void;
  onSetProjectIcon: (projectId: string, icon: string | null) => void;
  /** The latest release's version when a newer one is out, else null. */
  updateVersion: string | null;
  onOpenUpdate: () => void;
}

const WIDTH_KEY = "clnk.sidebarWidth";
const WIDTH = { min: 200, max: 420, initial: 272 };

function loadWidth(): number {
  const stored = localStorage.getItem(WIDTH_KEY);
  // Number(null) is 0, which would clamp to the minimum instead of falling back to the initial.
  const saved = stored === null ? Number.NaN : Number(stored);
  return Number.isFinite(saved)
    ? Math.min(WIDTH.max, Math.max(WIDTH.min, saved))
    : WIDTH.initial;
}

const CONNECTION_LABEL: Record<ConnectionStatus, string> = {
  connecting: "Connecting…",
  open: "Connected",
  offline: "Reconnecting…",
};

const CONNECTION_CLASS: Record<ConnectionStatus, string | undefined> = {
  connecting: undefined,
  open: styles.connectionOpen,
  offline: styles.connectionOffline,
};

export function Sidebar({
  chats,
  projects,
  route,
  connection,
  backendUrl,
  user,
  open,
  onClose,
  onChangeBackend,
  onOpenSettings,
  onNewProject,
  onArchive,
  onSetProjectIcon,
  updateVersion,
  onOpenUpdate,
}: SidebarProps) {
  const [width, setWidth] = useState(loadWidth);
  useEffect(() => {
    document.documentElement.style.setProperty("--sidebar-width", `${width}px`);
    localStorage.setItem(WIDTH_KEY, String(width));
  }, [width]);
  const changeWidth = (next: number) =>
    setWidth(Math.min(WIDTH.max, Math.max(WIDTH.min, next)));

  const [showArchived, setShowArchived] = useState(false);
  const [showArchivedProjects, setShowArchivedProjects] = useState(false);
  /** The project whose icon is being picked, while the picker is open. */
  const [iconProject, setIconProject] = useState<ProjectSummary | null>(null);
  const activeChatId = route.name === "chat" ? route.chatId : null;
  const activeProjectId =
    route.name === "project"
      ? route.projectId
      : (chats?.find((chat) => chat.id === activeChatId)?.projectId ?? null);

  // Projects are collapsed until opened. The one of the open page is shown whenever it changes,
  // or moves to the archived ones.
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const activeArchived =
    projects?.find((project) => project.id === activeProjectId)?.archived ??
    false;
  const reveal = activeProjectId && `${activeProjectId}:${activeArchived}`;
  const [revealed, setRevealed] = useState<string | null>(null);
  if (reveal !== revealed) {
    setRevealed(reveal);
    if (activeProjectId && !expanded.has(activeProjectId))
      setExpanded(new Set([...expanded, activeProjectId]));
    if (activeArchived) setShowArchivedProjects(true);
  }
  const toggleProject = (projectId: string) => {
    const next = new Set(expanded);
    if (!next.delete(projectId)) next.add(projectId);
    setExpanded(next);
  };

  // Chats of projects the client doesn't know are listed with the others rather than lost.
  const known = new Set(projects?.map((project) => project.id));
  const inProject = (chat: ChatSummary) =>
    chat.projectId !== null && known.has(chat.projectId);
  const standalone = chats?.filter((chat) => !inProject(chat));
  const current = standalone?.filter((chat) => !chat.archived);
  const archived = standalone?.filter((chat) => chat.archived) ?? [];
  const currentProjects = projects?.filter((project) => !project.archived);
  const archivedProjects =
    projects?.filter((project) => project.archived) ?? [];

  const go = (target: Route) => (event: MouseEvent) => {
    event.preventDefault();
    navigate(target);
    onClose();
  };

  const chatItem = (chat: ChatSummary) => (
    <li key={chat.id}>
      <a
        href={routeHref({ name: "chat", chatId: chat.id })}
        className={chat.id === activeChatId ? styles.active : undefined}
        onClick={go({ name: "chat", chatId: chat.id })}
      >
        {chat.scheduleId && (
          <span className={styles.scheduled} title="Started by a schedule">
            <LuCalendarClock size={13} aria-label="Started by a schedule" />
          </span>
        )}
        {chat.icon && <span aria-hidden>{chat.icon}</span>}
        <span className={styles.chatTitle}>{chat.title}</span>
        {chat.status === "running" && <Spinner label="Running" />}
      </a>
      <span className={styles.chatAction}>
        <IconButton
          size="small"
          aria-label={chat.archived ? "Unarchive chat" : "Archive chat"}
          title={chat.archived ? "Unarchive" : "Archive"}
          onClick={() => onArchive(chat.id, !chat.archived)}
        >
          {chat.archived ? (
            <LuArchiveRestore size={16} aria-hidden />
          ) : (
            <LuArchive size={16} aria-hidden />
          )}
        </IconButton>
      </span>
    </li>
  );

  const projectItem = (project: ProjectSummary) => {
    const projectChats =
      chats?.filter(
        (chat) => chat.projectId === project.id && !chat.archived,
      ) ?? [];
    const isExpanded = expanded.has(project.id);
    const running =
      !isExpanded && projectChats.some((chat) => chat.status === "running");
    return (
      <li key={project.id}>
        <div className={styles.project}>
          <button
            type="button"
            className={styles.expand}
            aria-expanded={isExpanded}
            aria-label={`${isExpanded ? "Collapse" : "Expand"} ${project.name}`}
            onClick={() => toggleProject(project.id)}
          >
            <LuChevronRight size={14} aria-hidden />
          </button>
          <a
            href={routeHref({ name: "project", projectId: project.id })}
            className={cx(
              styles.projectLink,
              route.name === "project" &&
                route.projectId === project.id &&
                styles.active,
            )}
            onClick={go({ name: "project", projectId: project.id })}
          >
            {project.icon && <span aria-hidden>{project.icon}</span>}
            <span className={styles.chatTitle}>{project.name}</span>
            {running && <Spinner label="Running" />}
          </a>
          <span className={styles.chatAction}>
            <IconButton
              size="small"
              aria-label="Set project icon"
              title="Set project icon"
              onClick={() => setIconProject(project)}
            >
              <LuSmilePlus size={16} aria-hidden />
            </IconButton>
          </span>
        </div>
        {isExpanded && (
          <ul className={styles.nested}>
            {projectChats.map(chatItem)}
            {projectChats.length === 0 && (
              <li className={styles.empty}>No chats</li>
            )}
          </ul>
        )}
      </li>
    );
  };

  return (
    <>
      <div
        className={cx(styles.backdrop, open && styles.visible)}
        onClick={onClose}
      />
      <nav
        className={cx(styles.sidebar, open && styles.open)}
        aria-label="Chats and projects"
      >
        <div className={styles.top}>
          <span className={styles.brand}>clnk</span>
          <IconButton
            aria-label="Settings"
            title="Settings"
            onClick={onOpenSettings}
          >
            <LuSlidersHorizontal size={16} aria-hidden />
          </IconButton>
          <a className={styles.newChatButton} href="#/" onClick={onClose}>
            + New chat
          </a>
        </div>
        <div className={styles.lists}>
          <div className={styles.sectionHeader}>
            <h2>Projects</h2>
            <IconButton
              size="small"
              aria-label="New project"
              title="New project"
              onClick={onNewProject}
            >
              <LuPlus size={16} aria-hidden />
            </IconButton>
          </div>
          <ul className={styles.chatList}>
            {currentProjects?.map(projectItem)}
            {projects?.length === 0 && (
              <li className={styles.empty}>No projects yet</li>
            )}
            {archivedProjects.length > 0 && (
              <li className={styles.archivedToggle}>
                <Disclosure
                  expanded={showArchivedProjects}
                  onToggle={() =>
                    setShowArchivedProjects(!showArchivedProjects)
                  }
                >
                  Archived ({archivedProjects.length})
                </Disclosure>
              </li>
            )}
            {showArchivedProjects && archivedProjects.map(projectItem)}
          </ul>
          <div className={styles.sectionHeader}>
            <h2>Chats</h2>
          </div>
          <ul className={styles.chatList}>
            {current?.map(chatItem)}
            {current?.length === 0 && (
              <li className={styles.empty}>No chats yet</li>
            )}
            {archived.length > 0 && (
              <li className={styles.archivedToggle}>
                <Disclosure
                  expanded={showArchived}
                  onToggle={() => setShowArchived(!showArchived)}
                >
                  Archived ({archived.length})
                </Disclosure>
              </li>
            )}
            {showArchived && archived.map(chatItem)}
          </ul>
        </div>
        {updateVersion && (
          <div className={styles.updateBar}>
            <button
              type="button"
              className={styles.updateButton}
              onClick={onOpenUpdate}
            >
              Update to {updateVersion}
            </button>
          </div>
        )}
        <ResizeHandle width={width} onWidth={changeWidth} />
        <div className={styles.footer}>
          <span
            className={cx(styles.connection, CONNECTION_CLASS[connection])}
            title={CONNECTION_LABEL[connection]}
          />
          <span className={styles.backendUrl} title={backendUrl}>
            {user && `${user.name} @ `}
            {backendUrl.replace(/^https?:\/\//, "")}
          </span>
          <LinkButton onClick={onChangeBackend}>Change</LinkButton>
        </div>
      </nav>
      <Dialog
        open={iconProject !== null}
        onClose={() => setIconProject(null)}
        title="Project icon"
        closeButton
      >
        {iconProject && (
          <IconPicker
            value={iconProject.icon}
            onPick={(icon) => {
              setIconProject(null);
              onSetProjectIcon(iconProject.id, icon);
            }}
          />
        )}
      </Dialog>
    </>
  );
}

/** The sidebar's edge, which sets its width when dragged, or with the arrow keys. */
function ResizeHandle({
  width,
  onWidth,
}: {
  width: number;
  onWidth: (width: number) => void;
}) {
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const handle = event.currentTarget;
    if (!handle.hasPointerCapture(event.pointerId)) return;
    onWidth(event.clientX);
  }

  function onKeyDown(event: KeyboardEvent) {
    const direction = { ArrowLeft: -1, ArrowRight: 1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    onWidth(width + direction * 8);
  }

  return (
    <div
      className={styles.handle}
      role="separator"
      aria-label="Resize the sidebar"
      aria-orientation="vertical"
      aria-valuenow={Math.round(width)}
      aria-valuemin={WIDTH.min}
      aria-valuemax={WIDTH.max}
      tabIndex={0}
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        // Or dragging selects text.
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
      }}
      onPointerMove={onPointerMove}
      onKeyDown={onKeyDown}
    />
  );
}
