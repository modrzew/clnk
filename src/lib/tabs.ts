import type { SubagentSummary, ViewMessage } from "../../shared/protocol";

/*
 * The tabs of the panel next to a chat: one for each file Pi shows, with the last version of it, and one for
 * each subagent the user opens. Only which ones are open is kept. What's in them is in the transcript, and a
 * tab goes when that does, e.g. when the chat is cut back to before it.
 */

/** A chat's open tabs, as a device keeps them. */
export interface SavedTabs {
  tabs: SavedTab[];
  /** Id of the tab in front. Null without tabs. */
  active: string | null;
  /** When the last view that got its tab was shown. Later ones are new to this device. */
  seen: number;
}

export interface SavedTab {
  id: string;
  /** Id of the view to show, for an earlier version of the file, until Pi shows a new one. */
  viewId?: string;
}

/** An open tab, and what's in it. */
export type PanelTab =
  | {
      type: "view";
      id: string;
      label: string;
      view: ViewMessage;
      /** Whether it's the last version of the file. */
      latest: boolean;
    }
  | {
      type: "subagent";
      id: string;
      label: string;
      subagent: SubagentSummary;
    };

const SUBAGENT_PREFIX = "subagent:";

/** The tab a view goes in. Views of the same file share one, being versions of it. */
export function viewTabId({ kind, file }: ViewMessage): string {
  return `view:${kind}:${file.name}`;
}

export function subagentTabId(subagentId: string): string {
  return SUBAGENT_PREFIX + subagentId;
}

/** The tabs with what's in them, without those whose content is gone. `views` are oldest first. */
export function resolveTabs(
  tabs: SavedTab[],
  views: ViewMessage[],
  subagents: SubagentSummary[],
): PanelTab[] {
  return tabs.flatMap(({ id, viewId }): PanelTab[] => {
    const subagent = subagents.find((each) => subagentTabId(each.id) === id);
    if (subagent)
      return [{ type: "subagent", id, label: subagent.name, subagent }];
    const versions = views.filter((view) => viewTabId(view) === id);
    const last: ViewMessage | undefined = versions[versions.length - 1];
    if (!last) return [];
    const view = versions.find((version) => version.id === viewId) ?? last;
    return [
      { type: "view", id, label: view.title, view, latest: view === last },
    ];
  });
}

/**
 * Catches the tabs up with the transcript: opens new views, and drops tabs whose content is gone. A chat this
 * device has no tabs of yet starts with the last view. Returns the same object when there's nothing to do.
 */
export function syncTabs(
  saved: SavedTabs | undefined,
  views: ViewMessage[],
  subagents: SubagentSummary[],
  /** Whether the user is looking at the tab in front. New views don't push away a subagent then. */
  watching: boolean,
): SavedTabs {
  const added = saved
    ? views.filter(({ timestamp }) => timestamp > saved.seen)
    : views.slice(-1);
  let next = saved ?? { tabs: [], active: null, seen: 0 };
  const reading = watching && next.active?.startsWith(SUBAGENT_PREFIX);
  for (const view of added) {
    const { active } = next;
    next = openTab(next, viewTabId(view));
    if (reading) next = { ...next, active };
    next = { ...next, seen: Math.max(next.seen, view.timestamp) };
  }
  const left = new Set(
    resolveTabs(next.tabs, views, subagents).map(({ id }) => id),
  );
  for (const { id } of next.tabs) if (!left.has(id)) next = closeTab(next, id);
  return next;
}

/** Opens a tab, or goes to it if it's open already. */
export function openTab(
  saved: SavedTabs,
  id: string,
  /** An earlier version to show. Without one, it's the last. */
  viewId?: string,
): SavedTabs {
  const tab: SavedTab = viewId === undefined ? { id } : { id, viewId };
  const isOpen = saved.tabs.some((each) => each.id === id);
  return {
    ...saved,
    tabs: isOpen
      ? saved.tabs.map((each) => (each.id === id ? tab : each))
      : [...saved.tabs, tab],
    active: id,
  };
}

/** Closes a tab. If it was in front, the one after it takes its place, or the one before the last. */
export function closeTab(saved: SavedTabs, id: string): SavedTabs {
  const index = saved.tabs.findIndex((tab) => tab.id === id);
  if (index === -1) return saved;
  const tabs = saved.tabs.filter((tab) => tab.id !== id);
  const active =
    saved.active === id
      ? ((tabs[index] ?? tabs[index - 1])?.id ?? null)
      : saved.active;
  return { ...saved, tabs, active };
}
