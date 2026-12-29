import { Mesh, type BufferGeometry, type Material, type Object3D } from "three";
import {
  GLTFLoader,
  type GLTF,
} from "three/examples/jsm/loaders/GLTFLoader.js";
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
  const parts: ModelPart[] = [];
  const turned = new Set<BufferGeometry>();
  const used = new Map<string, number>();
  gltf.scene.traverse((node) => {
    if (!(node instanceof Mesh)) return;
    // instanceof narrows generic classes to `any` members, so cast instead.
    const mesh = node as Mesh;
    const { geometry } = mesh;
    // Meshes can share a geometry, and turning it twice would turn it twice as far.
    if (!turned.has(geometry)) {
      turned.add(geometry);
      geometry.rotateX(-Math.PI / 2);
      geometry.scale(GLB_TO_MM, GLB_TO_MM, GLB_TO_MM);
    }
    const label = labelOf(mesh);
    const count = (used.get(label) ?? 0) + 1;
    used.set(label, count);
    parts.push({
      // Several meshes under one name read as "Bracket", "Bracket 2", …
      name: count > 1 ? `${label} ${count}` : label,
      geometry,
      material: coloured
        ? Array.isArray(mesh.material)
          ? (mesh.material[0] ?? null)
          : mesh.material
        : null,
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
