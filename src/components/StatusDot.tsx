import { cx } from "../lib/cx";
import styles from "./StatusDot.module.css";

/** A small status dot: pulses in the accent colour while running, still and muted otherwise. */
export function StatusDot({ running }: { running: boolean }) {
  return (
    <span
      className={cx(styles.dot, running && styles.running)}
      aria-hidden="true"
    />
  );
}
