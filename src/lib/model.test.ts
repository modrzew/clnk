import { describe, expect, test } from "bun:test";
import { MeshStandardMaterial } from "three";
import { parseModel } from "./model";

interface GlbPart {
  name?: string;
  /** Triangle corners in metres, the way glTF writes them: Y up. */
  triangles: number[][][];
  /** The file's base colour, as RGBA from 0 to 1, when it has one. */
  color?: [number, number, number, number];
  /** Where the node placing the part sits, in metres. */
  translate?: [number, number, number];
}

/** Packs a JSON chunk and a binary chunk into a GLB, the smallest container glTF allows. */
function glb(json: unknown, bin: Uint8Array): ArrayBuffer {
  const pad = (data: Uint8Array, fill: number) => {
    const padded = new Uint8Array(
      data.byteLength + ((4 - (data.byteLength % 4)) % 4),
    );
    padded.set(data);
    padded.fill(fill, data.byteLength);
    return padded;
  };
  const text = pad(new TextEncoder().encode(JSON.stringify(json)), 0x20);
  const binary = pad(bin, 0);
  const total = 12 + 8 + text.byteLength + 8 + binary.byteLength;
  const out = new ArrayBuffer(total);
  const view = new DataView(out);
  const bytes = new Uint8Array(out);
  view.setUint32(0, 0x46546c67, true); // "glTF"
  view.setUint32(4, 2, true);
  view.setUint32(8, total, true);
  view.setUint32(12, text.byteLength, true);
  bytes.set([0x4a, 0x53, 0x4f, 0x4e], 16);
  bytes.set(text, 20);
  const binAt = 20 + text.byteLength;
  view.setUint32(binAt, binary.byteLength, true);
  bytes.set([0x42, 0x49, 0x4e, 0x00], binAt + 4);
  bytes.set(binary, binAt + 8);
  return out;
}

/** One untextured, unindexed mesh per part, each in its own node. */
function glbOf(parts: GlbPart[]): ArrayBuffer {
  const positions: number[] = [];
  const bufferViews: unknown[] = [];
  const accessors: unknown[] = [];
  const meshes: unknown[] = [];
  const materials: unknown[] = [];
  parts.forEach((part, index) => {
    const flat = part.triangles.flatMap((triangle) => triangle.flat());
    const axis = (n: number) => flat.filter((_, i) => i % 3 === n);
    const primitive: Record<string, unknown> = {
      attributes: { POSITION: index },
    };
    if (part.color) {
      materials.push({ pbrMetallicRoughness: { baseColorFactor: part.color } });
      primitive.material = materials.length - 1;
    }
    meshes.push({ primitives: [primitive] });
    bufferViews.push({
      buffer: 0,
      byteOffset: positions.length * 4,
      byteLength: flat.length * 4,
    });
    accessors.push({
      bufferView: index,
      componentType: 5126,
      count: flat.length / 3,
      type: "VEC3",
      min: [0, 1, 2].map((n) => Math.min(...axis(n))),
      max: [0, 1, 2].map((n) => Math.max(...axis(n))),
    });
    positions.push(...flat);
  });
  return glb(
    {
      asset: { version: "2.0" },
      scene: 0,
      scenes: [{ nodes: parts.map((_, index) => index) }],
      nodes: parts.map((part, index) => ({
        name: part.name,
        mesh: index,
        ...(part.translate ? { translation: part.translate } : {}),
      })),
      meshes,
      materials,
      accessors,
      bufferViews,
      buffers: [{ byteLength: positions.length * 4 }],
    },
    new Uint8Array(new Float32Array(positions).buffer),
  );
}

const TRIANGLE = [
  [
    [0, 0, 0],
    [1, 0, 0],
    [0, 1, 0],
  ],
];

describe("parseModel", () => {
  test("reads the parts of a GLB, named as the file names them", async () => {
    const parts = await parseModel(
      glbOf([
        { name: "Base", triangles: TRIANGLE },
        { name: "Lid", triangles: TRIANGLE },
      ]),
      "assembly.glb",
    );
    expect(parts.map((part) => part.name)).toEqual(["Base", "Lid"]);
    expect(
      parts.every((part) => part.geometry.getAttribute("position").count === 3),
    ).toBe(true);
  });

  test("names the parts a file doesn't name", async () => {
    const parts = await parseModel(
      glbOf([{ triangles: TRIANGLE }, { triangles: TRIANGLE }]),
      "assembly.glb",
    );
    expect(parts.map((part) => part.name)).toEqual(["Part", "Part 2"]);
  });

  test("turns a GLB from Y up to Z up, and from metres to millimetres", async () => {
    const [part] = await parseModel(
      glbOf([
        {
          name: "Base",
          triangles: [
            [
              [0.001, 0.002, 0.003],
              [0, 0, 0],
              [0, 0, 0],
            ],
          ],
        },
      ]),
      "assembly.glb",
    );
    const position = part.geometry.getAttribute("position");
    expect([position.getX(0), position.getY(0), position.getZ(0)]).toEqual([
      1, 3, -2,
    ]);
  });

  test("places a part where its node puts it, before turning and rescaling", async () => {
    const [part] = await parseModel(
      glbOf([
        {
          name: "Base",
          translate: [0, 0.01, 0],
          triangles: [
            [
              [0.001, 0.002, 0.003],
              [0, 0, 0],
              [0, 0, 0],
            ],
          ],
        },
      ]),
      "assembly.glb",
    );
    const position = part.geometry.getAttribute("position");
    // The 10 mm lift is along the file's Y, so it lands on the viewer's Z, not its Y.
    expect([position.getX(0), position.getY(0), position.getZ(0)]).toEqual([
      1, 3, -12,
    ]);
  });

  test("keeps the colour a GLB gives a part", async () => {
    const [part] = await parseModel(
      glbOf([{ name: "Base", triangles: TRIANGLE, color: [1, 0, 0, 1] }]),
      "assembly.glb",
    );
    expect(part.material).toBeInstanceOf(MeshStandardMaterial);
    const { r, g, b } = (part.material as MeshStandardMaterial).color;
    expect([r, g, b]).toEqual([
      expect.closeTo(1),
      expect.closeTo(0),
      expect.closeTo(0),
    ]);
  });

  test("leaves the parts of a colourless GLB for the viewer to colour", async () => {
    const parts = await parseModel(
      glbOf([
        { name: "Base", triangles: TRIANGLE },
        { name: "Lid", triangles: TRIANGLE },
      ]),
      "assembly.glb",
    );
    expect(parts.map((part) => part.material)).toEqual([null, null]);
  });

  test("rejects a file that isn't a GLB", async () => {
    await expect(
      parseModel(new TextEncoder().encode("nope").buffer, "x.glb"),
    ).rejects.toThrow("couldn't be read");
  });
});
