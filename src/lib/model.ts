import {
  type BufferGeometry,
  Group,
  Mesh,
  type Material,
  type Object3D,
} from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
import { ThreeMFLoader } from "three/examples/jsm/loaders/3MFLoader.js";
import { parseStl, splitParts } from "./stl";

/** One piece of a model, as the viewer draws it. */
export interface ModelPart {
  /** What the file calls it, for the parts menu. */
  name: string;
  geometry: BufferGeometry;
  /** The file's own material, or null when the viewer should pick a colour. */
  material: Material | null;
}

/**
 * Reads a model file into the parts the viewer draws, in the order the file lists them. Throws an Error
 * worded for the user when the file can't be shown.
 */
export async function parseModel(
  bytes: ArrayBuffer,
  name: string,
): Promise<ModelPart[]> {
  if (/\.glb$/i.test(name)) return parseGlb(bytes);
  if (/\.3mf$/i.test(name)) return parse3mf(bytes);
  const geometry = parseStl(bytes);
  const parts = splitParts(geometry);
  // Splitting hands back the whole geometry only when there's a single part.
  if (!parts.includes(geometry)) geometry.dispose();
  return parts.map((part, index) => ({
    name: `Part ${index + 1}`,
    geometry: part,
    material: null,
  }));
}

/** glTF measures in metres and points up in Y; the viewer draws millimetres, Z up. */
const GLB_TO_MM = 1000;

async function parseGlb(bytes: ArrayBuffer): Promise<ModelPart[]> {
  let gltf: GLTF;
  try {
    gltf = await new GLTFLoader().parseAsync(bytes, "");
  } catch {
    throw new Error("This GLB file couldn't be read.");
  }
  const coloured = hasMaterials(gltf);
  return partsOf(gltf.scene, GLB_TO_MM, (mesh) =>
    coloured
      ? Array.isArray(mesh.material)
        ? (mesh.material[0] ?? null)
        : mesh.material
      : null,
  );
}

/**
 * 3MF is a ZIP of XML. The loader reads the file's `unit` and then ignores it, writing coordinates as
 * they are — and 3MF defaults to millimetres, which is what the viewer draws — so nothing is rescaled.
 * shortcut: a file declaring another unit comes out the wrong size. Read `unit` and scale if that bites.
 */
function parse3mf(bytes: ArrayBuffer): ModelPart[] {
  let group: Group;
  try {
    group = new ThreeMFLoader().parse(bytes);
  } catch {
    throw new Error("This 3MF file couldn't be read.");
  }
  // The file's own colours are left to the viewer's palette, as its materials aren't the ones the rest of the scene uses.
  return partsOf(group, 1, () => null);
}

/**
 * Flattens a loaded scene into the parts the viewer draws: every Mesh becomes one, named after the node
 * it hangs from. Each part gets its own copy of the geometry, as one mesh can hang from several nodes
 * and each node places it differently.
 */
function partsOf(
  root: Object3D,
  millimetres: number,
  materialOf: (mesh: Mesh) => Material | null,
): ModelPart[] {
  const parts: ModelPart[] = [];
  const used = new Map<string, number>();
  root.updateWorldMatrix(true, true);
  root.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    // instanceof narrows generic classes to `any` members, so cast instead.
    const mesh = node as Mesh;
    const geometry = mesh.geometry.clone();
    // A node's transform is in the file's own space, so it goes on before the turn and the rescale.
    geometry.applyMatrix4(mesh.matrixWorld);
    geometry.rotateX(-Math.PI / 2);
    if (millimetres !== 1)
      geometry.scale(millimetres, millimetres, millimetres);
    const label = labelOf(mesh);
    const count = (used.get(label) ?? 0) + 1;
    used.set(label, count);
    parts.push({
      // Several meshes under one name read as "Bracket", "Bracket 2", …
      name: count > 1 ? `${label} ${count}` : label,
      geometry,
      material: materialOf(mesh),
    });
  });
  if (parts.length === 0) throw new Error("The file has no triangles to show.");
  return parts;
}

/**
 * Whether the file gives its parts colours of their own. GLTFLoader hands back a shared white material
 * for a primitive the file left plain, which isn't a colour anyone chose, so a file without materials
 * of its own gets the viewer's instead.
 */
function hasMaterials(gltf: GLTF): boolean {
  const { meshes } = gltf.parser.json as {
    meshes?: { primitives: { material?: number }[] }[];
  };
  return (
    meshes?.some((mesh) =>
      mesh.primitives.some((primitive) => primitive.material !== undefined),
    ) ?? false
  );
}

/** What the file calls the part: the node it hangs from, or the mesh itself when nothing above is named. */
function labelOf(mesh: Mesh): string {
  for (let above: Object3D | null = mesh.parent; above; above = above.parent)
    if (above.name) return above.name;
  // GLTFLoader calls an unnamed mesh "mesh_0", which isn't a name the file chose.
  return /^mesh_\d+$/.test(mesh.name) ? "Part" : mesh.name || "Part";
}
