import { BufferAttribute, BufferGeometry } from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

/** Welding walks every vertex of every triangle, which takes seconds past this many. */
const MAX_SPLIT_TRIANGLES = 300_000;

/**
 * Parses an STL file, binary or ASCII, into a geometry. Throws an Error worded for the user when the
 * file can't be shown.
 */
export function parseStl(bytes: ArrayBuffer): BufferGeometry {
  let geometry: BufferGeometry;
  try {
    geometry = new STLLoader().parse(bytes);
  } catch {
    throw new Error("This STL file couldn't be read.");
  }
  const position = geometry.getAttribute("position");
  if (position == null || position.count < 3) {
    geometry.dispose();
    throw new Error("The file has no triangles to show.");
  }
  geometry.computeBoundingBox();
  const { min, max } = geometry.boundingBox!;
  if (![min.x, min.y, min.z, max.x, max.y, max.z].every(Number.isFinite)) {
    geometry.dispose();
    throw new Error("The file's triangles are malformed.");
  }
  // Facet normals in files are often zero or wrong, which draws the model black; the winding gives flat normals instead.
  geometry.computeVertexNormals();
  return geometry;
}

/**
 * Splits a geometry into the parts it's made of: the groups of triangles that connect to each other.
 * An STL stores every triangle on its own, so vertices are welded by position first. Returns the geometry
 * itself when there's only one part.
 */
export function splitParts(geometry: BufferGeometry): BufferGeometry[] {
  const position = geometry.getAttribute("position");
  const normal = geometry.getAttribute("normal");
  const triangles = position.count / 3;
  // shortcut: bigger models stay one part, as welding them is too slow. Split on demand if parts matter there.
  if (triangles > MAX_SPLIT_TRIANGLES) return [geometry];

  const { min, max } = geometry.boundingBox!;
  // Close enough to weld the same point written twice, far finer than any two vertices of a part.
  const cell = (max.distanceTo(min) || 1) * 1e-5;
  const seen = new Map<string, number>();
  const parent = Array.from({ length: triangles }, (_, i) => i);
  const find = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };

  for (let triangle = 0; triangle < triangles; triangle++) {
    for (let corner = 0; corner < 3; corner++) {
      const i = triangle * 3 + corner;
      const key = `${Math.round(position.getX(i) / cell)},${Math.round(
        position.getY(i) / cell,
      )},${Math.round(position.getZ(i) / cell)}`;
      const other = seen.get(key);
      if (other === undefined) seen.set(key, triangle);
      else {
        const root = find(triangle);
        const theirs = find(other);
        if (root !== theirs) parent[theirs] = root;
      }
    }
  }

  const groups = new Map<number, number[]>();
  for (let triangle = 0; triangle < triangles; triangle++) {
    const root = find(triangle);
    const group = groups.get(root);
    if (group) group.push(triangle);
    else groups.set(root, [triangle]);
  }
  if (groups.size < 2) return [geometry];

  return [...groups.values()].map((group) => {
    const part = new BufferGeometry();
    const positions = new Float32Array(group.length * 9);
    const normals = normal ? new Float32Array(group.length * 9) : null;
    group.forEach((triangle, i) => {
      for (let n = 0; n < 9; n++) {
        positions[i * 9 + n] = position.array[triangle * 9 + n];
        if (normals && normal)
          normals[i * 9 + n] = normal.array[triangle * 9 + n];
      }
    });
    part.setAttribute("position", new BufferAttribute(positions, 3));
    if (normals) part.setAttribute("normal", new BufferAttribute(normals, 3));
    part.computeBoundingBox();
    part.computeBoundingSphere();
    return part;
  });
}
