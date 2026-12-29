import type { Element, ElementContent } from "hast";

/**
 * The SVG a fenced code block holds, or null when it isn't one to show inline: the fence is tagged
 * `svg`, or carries no tag and the code starts with `<svg`. Text is gathered across all text nodes,
 * because the fade plugin splits a code block's text while it streams.
 */
export function svgBlockSource(node: Element | undefined): string | null {
  const code = node?.children.find(
    (child): child is Element =>
      child.type === "element" && child.tagName === "code",
  );
  if (!code) return null;
  const classes = code.properties.className ?? [];
  const text = textOf(code.children);
  if (classes.some((name) => /^language-(svg|svg\+xml)$/i.test(name)))
    return text;
  return classes.length === 0 && /^<svg[\s/>]/.test(text.trimStart())
    ? text
    : null;
}

function textOf(children: ElementContent[]): string {
  return children
    .map((child) =>
      child.type === "text"
        ? child.value
        : child.type === "element"
          ? textOf(child.children)
          : "",
    )
    .join("");
}
