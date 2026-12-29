import { useCallback, useState, useSyncExternalStore } from "react";

/*
 * The panel next to a chat. Each device has its own width for it, and remembers in which chats the user
 * opened or closed it.
 */

const STORAGE_KEY = "clnk.panel";
/** Where the conversation and the panel fit next to each other. On anything narrower, the panel covers the chat. */
const wide = matchMedia("(min-width: 1000px)");

/** Share of the chat's width the panel takes, in percent. */
export const PANEL_WIDTH = { min: 25, max: 75, initial: 45 };

interface PanelState {
  width: number;
  /** By chat id, where it differs from what the panel does by itself. */
  open: Record<string, boolean>;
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

/**
 * Whether a chat's panel is open. Next to the chat, it is once there's something in it, until the user says
 * otherwise. Where it covers the chat, only the user opens it, and it's closed again the next time.
 */
export function usePanel(chatId: string, hasViews: boolean) {
  const covers = !useSyncExternalStore(onWideChange, () => wide.matches);
  const chosen = useSyncExternalStore(subscribe, () => state.open[chatId]) as
    boolean | undefined;
  const [covering, setCovering] = useState(false);
  const setOpen = useCallback(
    (open: boolean) => {
      if (covers) return setCovering(open);
      const { [chatId]: _, ...others } = state.open;
      update({
        open: open === hasViews ? others : { ...others, [chatId]: open },
      });
    },
    [covers, chatId, hasViews],
  );
  return { open: covers ? covering : (chosen ?? hasViews), covers, setOpen };
}
