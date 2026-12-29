import { BufferGeometry } from "three";
import { STLLoader } from "three/examples/jsm/loaders/STLLoader.js";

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
  // Some exporters leave the normals out; without them the model draws unlit.
  if (geometry.getAttribute("normal") == null) geometry.computeVertexNormals();
  return geometry;
}
