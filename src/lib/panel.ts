import {
  useCallback,
  useEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import type { ViewMessage } from "../../shared/protocol";
import type { TranscriptState } from "../../shared/transcript";
import {
  closeTab,
  openTab,
  resolveTabs,
  type SavedTabs,
  subagentTabId,
  syncTabs,
  viewTabId,
} from "./tabs";

/*
 * The panel next to a chat. Each device has its own width for it, and remembers in which chats the user
 * opened or closed it, and the tabs each chat has in it.
 */

const STORAGE_KEY = "clnk.panel";
/** Where the conversation and the panel fit next to each other. On anything narrower, the panel covers the chat. */
const wide = matchMedia("(min-width: 1000px)");

/** Share of the chat's width the panel takes, in percent. */
export const PANEL_WIDTH = { min: 25, max: 75, initial: 45 };

/** How many chats' tabs are kept: those that changed last. */
const KEPT_CHATS = 100;

interface PanelState {
  width: number;
  /** By chat id, where it differs from what the panel does by itself. */
  open: Record<string, boolean>;
  /** By chat id, the ones that changed last at the end. */
  tabs: Record<string, SavedTabs>;
}

const listeners = new Set<() => void>();
let state = load();

function load(): PanelState {
  let saved: Partial<PanelState> | null = null;
  try {
    saved = JSON.parse(
      localStorage.getItem(STORAGE_KEY) ?? "null",
    ) as Partial<PanelState> | null;
  } catch {}
  return {
    width: clampWidth(Number(saved?.width ?? PANEL_WIDTH.initial)),
    open: { ...saved?.open },
    tabs: { ...saved?.tabs },
  };
}

function update(changes: Partial<PanelState>) {
  state = { ...state, ...changes };
  localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

function onWideChange(listener: () => void) {
  wide.addEventListener("change", listener);
  return () => wide.removeEventListener("change", listener);
}

function clampWidth(width: number): number {
  return Number.isFinite(width)
    ? Math.min(PANEL_WIDTH.max, Math.max(PANEL_WIDTH.min, width))
    : PANEL_WIDTH.initial;
}

export function setPanelWidth(width: number) {
  update({ width: clampWidth(width) });
}

export function usePanelWidth(): number {
  return useSyncExternalStore(subscribe, () => state.width);
}

function saveTabs(chatId: string, tabs: SavedTabs) {
  const { [chatId]: _, ...others } = state.tabs;
  update({
    tabs: Object.fromEntries(
      [...Object.entries(others), [chatId, tabs] as const].slice(-KEPT_CHATS),
    ),
  });
}

/**
 * A chat's panel: whether it's open, and its tabs. Next to the chat, it's open once it has a tab, until the
 * user says otherwise. Where it covers the chat, only the user opens it, and it's closed again the next time.
 */
export function usePanel(
  chatId: string,
  { loaded, messages, subagents }: TranscriptState,
) {
  const covers = !useSyncExternalStore(onWideChange, () => wide.matches);
  const chosen = useSyncExternalStore(subscribe, () => state.open[chatId]) as
    boolean | undefined;
  const saved = useSyncExternalStore(subscribe, () => state.tabs[chatId]) as
    SavedTabs | undefined;
  const [covering, setCovering] = useState(false);

  const views = useMemo(
    () => messages.filter((message) => message.role === "view"),
    [messages],
  );
  const watching = covers ? covering : (chosen ?? true);
  const current = useMemo(
    () => (loaded ? syncTabs(saved, views, subagents, watching) : undefined),
    [loaded, saved, views, subagents, watching],
  );
  useEffect(() => {
    if (current && current !== saved) saveTabs(chatId, current);
  }, [chatId, current, saved]);
  const tabs = useMemo(
    () => (current ? resolveTabs(current.tabs, views, subagents) : []),
    [current, views, subagents],
  );
  const hasTabs = tabs.length > 0;
  const open = covers ? covering : (chosen ?? hasTabs);

  const setOpen = useCallback(
    (open: boolean, hasTabs: boolean) => {
      if (covers) return setCovering(open);
      const { [chatId]: _, ...others } = state.open;
      update({
        open: open === hasTabs ? others : { ...others, [chatId]: open },
      });
    },
    [covers, chatId],
  );
  /** Applies a change of the user's to the tabs. The panel is open as long as that leaves any. */
  const change = useCallback(
    (apply: (tabs: SavedTabs) => SavedTabs) => {
      const before = state.tabs[chatId] as SavedTabs | undefined;
      // Only before the transcript is there, when there's nothing to open or close either.
      if (!before) return;
      const after = apply(before);
      saveTabs(chatId, after);
      const hasTabs = after.tabs.length > 0;
      setOpen(hasTabs, hasTabs);
    },
    [chatId, setOpen],
  );
  const openView = useCallback(
    (view: ViewMessage) =>
      change((tabs) => openTab(tabs, viewTabId(view), view.id)),
    [change],
  );
  const openSubagent = useCallback(
    (id: string) => change((tabs) => openTab(tabs, subagentTabId(id))),
    [change],
  );
  /** Goes to an open tab, without changing what's in it. */
  const select = useCallback(
    (id: string) => change((tabs) => ({ ...tabs, active: id })),
    [change],
  );
  /** Goes back to the last version of a tab's file. */
  const showLatest = useCallback(
    (id: string) => change((tabs) => openTab(tabs, id)),
    [change],
  );
  const close = useCallback(
    (id: string) => change((tabs) => closeTab(tabs, id)),
    [change],
  );

  const lastView: ViewMessage | undefined = views[views.length - 1];
  return {
    open,
    covers,
    tabs,
    active: tabs.find(({ id }) => id === current?.active),
    /** What Pi showed last, whether or not it has a tab. */
    lastView,
    openView,
    openSubagent,
    select,
    showLatest,
    close,
    /** Shows or hides the panel, which keeps its tabs. If they're all closed, it opens with the last view. */
    toggle: () => {
      if (!open && !hasTabs && lastView) openView(lastView);
      else setOpen(!open, hasTabs);
    },
  };
}
