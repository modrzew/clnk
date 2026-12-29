import { describe, expect, test } from "bun:test";
import type { Element, ElementContent } from "hast";
import { svgBlockSource } from "./svg";

/** A `pre` with one `code` child, as react-markdown renders a fenced block. */
function fenced(className: string[] | undefined, ...texts: string[]): Element {
  const children: ElementContent[] = texts.map((value) => ({
    type: "text",
    value,
  }));
  return {
    type: "element",
    tagName: "pre",
    properties: {},
    children: [
      {
        type: "element",
        tagName: "code",
        properties: className === undefined ? {} : { className },
        children,
      },
    ],
  };
}

describe("svgBlockSource", () => {
  test("a fence tagged svg", () => {
    expect(svgBlockSource(fenced(["language-svg"], "<svg/>"))).toBe("<svg/>");
    expect(svgBlockSource(fenced(["language-SVG"], "<svg/>"))).toBe("<svg/>");
  });

  test("a bare fence whose code starts with <svg", () => {
    expect(svgBlockSource(fenced(undefined, "\n  <svg/>"))).toBe("\n  <svg/>");
  });

  test("other fences are left alone", () => {
    expect(svgBlockSource(fenced(["language-js"], "<svg/>"))).toBeNull();
    expect(svgBlockSource(fenced(["language-html"], "<svg/>"))).toBeNull();
    expect(svgBlockSource(fenced(undefined, "svg stuff"))).toBeNull();
    expect(svgBlockSource(fenced(undefined, "<svgical drawings>"))).toBeNull();
  });

  test("gathers text split into several nodes, as the fade plugin leaves it", () => {
    expect(svgBlockSource(fenced(["language-svg"], "<svg", "a/>"))).toBe(
      "<svga/>",
    );
  });

  test("nothing to read", () => {
    expect(svgBlockSource(undefined)).toBeNull();
    expect(
      svgBlockSource({
        type: "element",
        tagName: "pre",
        properties: {},
        children: [{ type: "text", value: "x" }],
      }),
    ).toBeNull();
  });
});
