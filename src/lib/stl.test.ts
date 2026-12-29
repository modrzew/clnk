import { describe, expect, test } from "bun:test";
import { parseStl } from "./stl";

type Triangle = [normal: number[], vertices: number[][]];

/** A cube from (0,0,0) to (1,1,1) as twelve triangles. */
const CUBE: Triangle[] = [
  [
    [0, 0, -1],
    [
      [0, 0, 0],
      [1, 1, 0],
      [1, 0, 0],
    ],
  ],
  [
    [0, 0, -1],
    [
      [0, 0, 0],
      [0, 1, 0],
      [1, 1, 0],
    ],
  ],
  [
    [0, 0, 1],
    [
      [0, 0, 1],
      [1, 0, 1],
      [1, 1, 1],
    ],
  ],
  [
    [0, 0, 1],
    [
      [0, 0, 1],
      [1, 1, 1],
      [0, 1, 1],
    ],
  ],
  [
    [0, -1, 0],
    [
      [0, 0, 0],
      [1, 0, 0],
      [1, 0, 1],
    ],
  ],
  [
    [0, -1, 0],
    [
      [0, 0, 0],
      [1, 0, 1],
      [0, 0, 1],
    ],
  ],
  [
    [0, 1, 0],
    [
      [0, 1, 0],
      [0, 1, 1],
      [1, 1, 1],
    ],
  ],
  [
    [0, 1, 0],
    [
      [0, 1, 0],
      [1, 1, 1],
      [1, 1, 0],
    ],
  ],
  [
    [-1, 0, 0],
    [
      [0, 0, 0],
      [0, 1, 0],
      [0, 1, 1],
    ],
  ],
  [
    [-1, 0, 0],
    [
      [0, 0, 0],
      [0, 1, 1],
      [0, 0, 1],
    ],
  ],
  [
    [1, 0, 0],
    [
      [1, 0, 0],
      [1, 1, 0],
      [1, 1, 1],
    ],
  ],
  [
    [1, 0, 0],
    [
      [1, 0, 0],
      [1, 1, 1],
      [1, 0, 1],
    ],
  ],
];

function binary(triangles: Triangle[]): ArrayBuffer {
  const buffer = new ArrayBuffer(84 + triangles.length * 50);
  const view = new DataView(buffer);
  view.setUint32(80, triangles.length, true);
  let offset = 84;
  for (const [normal, vertices] of triangles) {
    for (const value of [...normal, ...vertices.flat()]) {
      view.setFloat32(offset, value, true);
      offset += 4;
    }
    view.setUint16(offset, 0, true);
    offset += 2;
  }
  return buffer;
}

function ascii(triangles: Triangle[]): ArrayBuffer {
  // Long enough that STLLoader's binary check doesn't read past the end.
  const name = "x".repeat(90);
  const lines = [`solid ${name}`];
  for (const [normal, vertices] of triangles) {
    lines.push(`facet normal ${normal.join(" ")}`, "outer loop");
    for (const vertex of vertices) lines.push(`vertex ${vertex.join(" ")}`);
    lines.push("endloop", "endfacet");
  }
  lines.push(`endsolid ${name}`);
  return new TextEncoder().encode(lines.join("\n")).buffer;
}

describe("parseStl", () => {
  test("reads a binary STL", () => {
    const geometry = parseStl(binary(CUBE));
    expect(geometry.getAttribute("position").count).toBe(36);
    expect(geometry.getAttribute("normal").count).toBe(36);
    expect(geometry.boundingBox!.min.toArray()).toEqual([0, 0, 0]);
    expect(geometry.boundingBox!.max.toArray()).toEqual([1, 1, 1]);
  });

  test("reads an ASCII STL", () => {
    const geometry = parseStl(ascii(CUBE));
    expect(geometry.getAttribute("position").count).toBe(36);
    expect(geometry.boundingBox!.min.toArray()).toEqual([0, 0, 0]);
    expect(geometry.boundingBox!.max.toArray()).toEqual([1, 1, 1]);
  });

  test("rejects a file with no triangles", () => {
    expect(() => parseStl(ascii([]))).toThrow("no triangles");
  });

  test("rejects text that isn't an STL", () => {
    const bytes = new TextEncoder().encode(
      "just some text, not a model",
    ).buffer;
    expect(() => parseStl(bytes)).toThrow(Error);
  });

  test("rejects a truncated binary STL", () => {
    expect(() => parseStl(binary(CUBE).slice(0, 100))).toThrow(Error);
  });

  test("rejects triangles with no coordinates", () => {
    const broken: Triangle[] = [
      [
        [0, 0, 1],
        [
          [0, 0, 0],
          [NaN, 0, 0],
          [1, 1, 1],
        ],
      ],
    ];
    expect(() => parseStl(binary(broken))).toThrow("malformed");
  });
});
