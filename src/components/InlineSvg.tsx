import { memo, useMemo } from "react";
import DOMPurify from "dompurify";
import styles from "./InlineSvg.module.css";

/**
 * SVG from a ```svg code block, inlined into the page so its text is selectable like the rest of the
 * chat. DOMPurify's SVG profile strips scripts, event handlers and javascript: URIs.
 *
 * shortcut: a <style> block's url() or an external href can still make the browser send a request.
 * Same class as a remote image, and the SVG is the agent's own; move to a sandboxed iframe if that
 * ever matters.
 */
export const InlineSvg = memo(function InlineSvg({
  source,
}: {
  source: string;
}) {
  const html = useMemo(
    () =>
      DOMPurify.sanitize(source, {
        USE_PROFILES: { svg: true, svgFilters: true },
      }),
    [source],
  );
  return (
    <div className={styles.svg} dangerouslySetInnerHTML={{ __html: html }} />
  );
});
