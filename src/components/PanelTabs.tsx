import { type KeyboardEvent, useEffect } from "react";
import { LuBox, LuX } from "react-icons/lu";
import { cx } from "../lib/cx";
import type { PanelTab } from "../lib/tabs";
import { StatusDot } from "./StatusDot";
import styles from "./PanelTabs.module.css";

const ARROW_STEPS: Partial<Record<string, number>> = {
  ArrowLeft: -1,
  ArrowRight: 1,
};

interface PanelTabsProps {
  tabs: PanelTab[];
  /** Id of the tab in front. */
  activeId: string | undefined;
  /** The `id` attributes of a tab and of its content. */
  tabDomId: (id: string) => string;
  contentDomId: (id: string) => string;
  onSelect: (id: string) => void;
  onClose: (id: string) => void;
}

/** The row of tabs at the top of the side panel. */
export function PanelTabs({
  tabs,
  activeId,
  tabDomId,
  contentDomId,
  onSelect,
  onClose,
}: PanelTabsProps) {
  // Tabs scroll out of view when there are many.
  const activeDomId = activeId === undefined ? null : tabDomId(activeId);
  useEffect(() => {
    if (activeDomId)
      document.getElementById(activeDomId)?.parentElement?.scrollIntoView({
        block: "nearest",
        inline: "nearest",
      });
  }, [activeDomId, tabs.length]);

  // Arrow keys move between the tabs, which are a single stop for Tab. Delete closes the one in front, and
  // is Backspace on Macs.
  function onKeyDown(event: KeyboardEvent) {
    const index = tabs.findIndex(({ id }) => id === activeId);
    const focus = (tab: PanelTab | undefined) =>
      tab && document.getElementById(tabDomId(tab.id))?.focus();
    const step = ARROW_STEPS[event.key];
    if (step) {
      event.preventDefault();
      const next = tabs[(index + step + tabs.length) % tabs.length];
      onSelect(next.id);
      focus(next);
    } else if (
      (event.key === "Delete" || event.key === "Backspace") &&
      activeId !== undefined
    ) {
      event.preventDefault();
      // The one that takes its place.
      focus(tabs[index + 1] ?? tabs[index - 1]);
      onClose(activeId);
    }
  }

  return (
    <div
      role="tablist"
      aria-label="Side panel tabs"
      className={styles.tabs}
      onKeyDown={onKeyDown}
    >
      {tabs.map((tab) => {
        const active = tab.id === activeId;
        return (
          <div
            key={tab.id}
            role="presentation"
            className={cx(styles.tab, active && styles.active)}
            // The middle button closes tabs, and mustn't start scrolling.
            onMouseDown={(event) => {
              if (event.button === 1) event.preventDefault();
            }}
            onAuxClick={(event) => {
              if (event.button === 1) onClose(tab.id);
            }}
          >
            <button
              type="button"
              role="tab"
              id={tabDomId(tab.id)}
              aria-selected={active}
              aria-controls={active ? contentDomId(tab.id) : undefined}
              tabIndex={active ? 0 : -1}
              title={
                tab.type === "view"
                  ? `${tab.label} (${tab.view.file.name})`
                  : tab.label
              }
              className={styles.select}
              onClick={() => onSelect(tab.id)}
            >
              {tab.type === "subagent" ? (
                <StatusDot running={tab.subagent.status === "running"} />
              ) : (
                <LuBox size={14} aria-hidden />
              )}
              <span className={styles.label}>{tab.label}</span>
            </button>
            <button
              type="button"
              aria-label={`Close ${tab.label}`}
              title="Close"
              // The keyboard has Delete for it.
              tabIndex={-1}
              className={styles.close}
              onClick={() => onClose(tab.id)}
            >
              <LuX size={14} aria-hidden />
            </button>
          </div>
        );
      })}
    </div>
  );
}
