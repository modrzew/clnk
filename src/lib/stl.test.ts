import { describe, expect, test } from "bun:test";
import type { BufferGeometry } from "three";
import { parseStl, splitParts } from "./stl";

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
      [0, 1, 1],
      [0, 1, 0],
    ],
  ],
  [
    [-1, 0, 0],
    [
      [0, 0, 0],
      [0, 0, 1],
      [0, 1, 1],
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

/** The same triangles with the facet normals zeroed, as some exporters write them. */
function zeroed(triangles: Triangle[]): Triangle[] {
  return triangles.map(([, vertices]) => [[0, 0, 0], vertices] as Triangle);
}

/** Every normal has length 1 and points the way the triangle's winding says, one per triangle. */
function expectNormals(geometry: BufferGeometry): void {
  const normal = geometry.getAttribute("normal");
  for (let face = 0; face < CUBE.length; face++) {
    const [nx, ny, nz] = CUBE[face][0];
    for (let corner = 0; corner < 3; corner++) {
      const i = face * 3 + corner;
      const [x, y, z] = [normal.getX(i), normal.getY(i), normal.getZ(i)];
      const length = Math.hypot(x, y, z);
      expect(length).toBeCloseTo(1, 5);
      expect(x / length).toBeCloseTo(nx, 5);
      expect(y / length).toBeCloseTo(ny, 5);
      expect(z / length).toBeCloseTo(nz, 5);
    }
  }
}

/** The same triangles, moved so they don't touch the originals. */
function moved(triangles: Triangle[], dx: number): Triangle[] {
  return triangles.map(
    ([normal, vertices]) =>
      [normal, vertices.map(([x, y, z]) => [x + dx, y, z])] as Triangle,
  );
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

  test("replaces zero normals in a binary STL with flat ones from the winding", () => {
    expectNormals(parseStl(binary(zeroed(CUBE))));
  });

  test("replaces zero normals in an ASCII STL with flat ones from the winding", () => {
    expectNormals(parseStl(ascii(zeroed(CUBE))));
  });

  test("keeps a model whose triangles share vertices in one part", () => {
    expect(splitParts(parseStl(binary(CUBE)))).toHaveLength(1);
  });

  test("splits a model into the parts that don't touch", () => {
    const parts = splitParts(parseStl(binary([...CUBE, ...moved(CUBE, 2)])));
    expect(parts).toHaveLength(2);
    expect(parts.map((part) => part.boundingBox!.min.x)).toEqual([0, 2]);
    expect(
      parts.every((part) => part.getAttribute("position").count === 36),
    ).toBe(true);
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
