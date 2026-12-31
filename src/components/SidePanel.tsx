import { type KeyboardEvent, type PointerEvent, type ReactNode } from "react";
import { cx } from "../lib/cx";
import { PANEL_WIDTH, setPanelWidth, usePanelWidth } from "../lib/panel";
import styles from "./SidePanel.module.css";

interface SidePanelProps {
  /** It's over the conversation rather than next to it. */
  covers: boolean;
  /** Shown in the header, which only renders with one. */
  title?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
}

/** The panel next to a chat: its width, its resize handle, and an optional header. */
export function SidePanel({
  covers,
  title,
  actions,
  children,
}: SidePanelProps) {
  const width = usePanelWidth();
  return (
    <aside
      className={cx(styles.panel, covers && styles.covers)}
      style={covers ? undefined : { width: `${width}%` }}
      aria-label="Side panel"
    >
      {!covers && <ResizeHandle width={width} />}
      {title && (
        <div className={styles.header}>
          <h2 className={styles.title}>{title}</h2>
          {actions}
        </div>
      )}
      {children}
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
