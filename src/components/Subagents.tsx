import { useEffect, useRef, useState } from "react";
import type { SubagentSummary } from "../../shared/protocol";
import { cx } from "../lib/cx";
import { StatusDot } from "./StatusDot";
import styles from "./Subagents.module.css";

interface SubagentsProps {
  subagents: SubagentSummary[];
  /** Id of the subagent shown in the side panel, if any. */
  shownId: string | undefined;
  onOpen: (id: string) => void;
}

/** The badge above the message input: how many agents the chat has started, and a flyout listing them. */
export function Subagents({ subagents, shownId, onOpen }: SubagentsProps) {
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!wrap.current?.contains(event.target as Node)) setOpen(false);
    };
    // Capture, so Escape closes only the flyout: the message input stops the run on it.
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown, true);
    };
  }, [open]);

  if (!subagents.length) return null;

  const runningCount = subagents.filter((s) => s.status === "running").length;
  const label = `${subagents.length} ${subagents.length === 1 ? "agent" : "agents"}`;
  const sorted = [...subagents].sort(
    (a, b) =>
      Number(b.status === "running") - Number(a.status === "running") ||
      b.startedAt - a.startedAt,
  );

  return (
    <div className={styles.row} ref={wrap}>
      <button
        type="button"
        className={styles.badge}
        aria-expanded={open}
        aria-label={runningCount ? `${label}, ${runningCount} running` : label}
        onClick={() => setOpen(!open)}
      >
        <StatusDot running={runningCount > 0} />
        {label}
      </button>
      {open && (
        <div className={styles.flyout}>
          <ul className={styles.list}>
            {sorted.map((subagent) => (
              <li key={subagent.id}>
                <button
                  type="button"
                  className={cx(
                    styles.item,
                    subagent.id === shownId && styles.shown,
                  )}
                  aria-current={subagent.id === shownId ? "true" : undefined}
                  aria-label={`${subagent.name}, ${subagent.status === "running" ? "Running" : "Idle"}`}
                  onClick={() => {
                    setOpen(false);
                    onOpen(subagent.id);
                  }}
                >
                  <StatusDot running={subagent.status === "running"} />
                  <span className={styles.name}>{subagent.name}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
