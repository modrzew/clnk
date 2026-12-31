import {
  type KeyboardEvent,
  type PointerEvent,
  type ReactNode,
  useId,
  useState,
} from "react";
import { cx } from "../lib/cx";
import { PANEL_WIDTH, setPanelWidth, usePanelWidth } from "../lib/panel";
import type { PanelTab } from "../lib/tabs";
import { PanelTabs } from "./PanelTabs";
import styles from "./SidePanel.module.css";

/**
 * How many tabs stay mounted: those that were last in front. They keep, e.g., where the user looks from or
 * scrolled to. The others start over, since each model needs a WebGL context, and browsers only allow a few.
 */
const MOUNTED_TABS = 4;

interface SidePanelProps {
  /** It's over the conversation rather than next to it. */
  covers: boolean;
  tabs: PanelTab[];
  /** Id of the tab in front. Undefined without tabs. */
  activeId: string | undefined;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
  /** Renders what's in a tab. */
  children: (tab: PanelTab) => ReactNode;
}

/** The panel next to a chat: its width, its resize handle, and its tabs. */
export function SidePanel({
  covers,
  tabs,
  activeId,
  onSelect,
  onClose,
  children,
}: SidePanelProps) {
  const width = usePanelWidth();
  const baseId = useId();
  // Encoded, since file names can have spaces, and ids can't.
  const tabDomId = (id: string) => `${baseId}-tab-${encodeURIComponent(id)}`;
  const contentDomId = (id: string) => `${baseId}-${encodeURIComponent(id)}`;
  /** Ids of the mounted tabs, the one in front first. */
  const [mounted, setMounted] = useState<string[]>([]);
  if (activeId !== undefined && mounted[0] !== activeId)
    setMounted(
      [activeId, ...mounted.filter((id) => id !== activeId)].slice(
        0,
        MOUNTED_TABS,
      ),
    );
  return (
    <aside
      className={cx(styles.panel, covers && styles.covers)}
      style={covers ? undefined : { width: `${width}%` }}
      aria-label="Side panel"
    >
      {!covers && <ResizeHandle width={width} />}
      {tabs.length > 0 ? (
        <>
          <PanelTabs
            tabs={tabs}
            activeId={activeId}
            tabDomId={tabDomId}
            contentDomId={contentDomId}
            onSelect={onSelect}
            onClose={onClose}
          />
          <div className={styles.contents}>
            {tabs
              .filter(({ id }) => mounted.includes(id))
              .map((tab) => (
                <div
                  key={tab.id}
                  role="tabpanel"
                  id={contentDomId(tab.id)}
                  aria-labelledby={tabDomId(tab.id)}
                  className={cx(
                    styles.content,
                    tab.id !== activeId && styles.behind,
                  )}
                >
                  {children(tab)}
                </div>
              ))}
          </div>
        </>
      ) : (
        <div className={styles.note}>Nothing to show yet.</div>
      )}
    </aside>
  );
}

const KEY_STEP = 2;

/** The panel's edge, which sets its width when dragged, or with the arrow keys. */
function ResizeHandle({ width }: { width: number }) {
  function onPointerMove(event: PointerEvent<HTMLDivElement>) {
    const handle = event.currentTarget;
    if (!handle.hasPointerCapture(event.pointerId)) return;
    const chat = handle.parentElement?.parentElement?.getBoundingClientRect();
    if (chat) setPanelWidth(((chat.right - event.clientX) / chat.width) * 100);
  }

  function onKeyDown(event: KeyboardEvent) {
    const direction = { ArrowLeft: 1, ArrowRight: -1 }[event.key];
    if (!direction) return;
    event.preventDefault();
    setPanelWidth(width + direction * KEY_STEP);
  }

  return (
    <div
      className={styles.handle}
      role="separator"
      aria-label="Resize the side panel"
      aria-orientation="vertical"
      aria-valuenow={Math.round(width)}
      aria-valuemin={PANEL_WIDTH.min}
      aria-valuemax={PANEL_WIDTH.max}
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
