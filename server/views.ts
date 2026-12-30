import { randomUUID } from "node:crypto";
import { constants, mkdirSync, rmSync, statSync } from "node:fs";
import { copyFile } from "node:fs/promises";
import { basename, extname, join, resolve } from "node:path";
import type { TSchema } from "@earendil-works/pi-ai";
import type { ViewMessage } from "../shared/protocol";
import { fileInside, isFile, isFileName } from "./files";

/*
 * What Pi shows in the panel next to a chat. Each view is an entry in the chat's Pi session, so views are
 * part of the transcript: they come back with it, and go when it's cut back to before them. The files they
 * show are copied out of the chat folder, which can be pruned, and where Pi may change them again.
 */

/** Something the panel can show. Pi has a tool for it, and the client needs a viewer, in src/lib/viewers.ts. */
export interface ViewKind {
  /** For Pi, what the tool shows, e.g. "Shows the user a table, from a CSV file". */
  description: string;
  /** Extensions of the files it can show, in lower case, e.g. `.txt`. */
  extensions: string[];
  /**
   * What Pi can choose about how it's shown: more parameters of the tool, besides `path` and `title`. The
   * viewer gets them as the view's `options`.
   */
  options?: Record<string, TSchema>;
}

/** By name. Pi's tool for a kind is `show_<name>`. */
export type ViewKinds = Record<string, ViewKind>;

export const VIEW_KINDS: ViewKinds = {
  model: {
    description:
      "Shows the user a 3D model, from an STL, GLB or 3MF file. A GLB or 3MF keeps the model's parts separate; only a GLB keeps its colours.",
    extensions: [".stl", ".glb", ".3mf"],
  },
};

/** What Pi asks to show. */
export interface ViewRequest {
  title: string;
  /** As Pi gave it. */
  path: string;
  options: Record<string, unknown>;
}

/** What the session entry of a view has. */
export type ViewData = Omit<ViewMessage, "role" | "timestamp">;

/** Copies the file to show from a chat's folder, or another of `dirs`, to `viewsDir`. Throws errors worded for Pi. */
export async function saveView(
  kind: string,
  { extensions }: ViewKind,
  { title, path, options }: ViewRequest,
  { cwd, dirs, viewsDir }: { cwd: string; dirs: string[]; viewsDir: string },
): Promise<ViewData> {
  const source = fileInside(resolve(cwd, path), dirs);
  if (!source)
    throw new Error(`There is no file at ${path} in your working directory.`);
  const name = basename(source);
  if (!extensions.includes(extname(name).toLowerCase()))
    throw new Error(
      `${name} can't be shown. This tool takes ${extensions.join(", ")} files.`,
    );
  const id = randomUUID();
  const dir = join(viewsDir, id);
  const copy = join(dir, name);
  mkdirSync(dir, { recursive: true });
  try {
    await copyFile(source, copy, constants.COPYFILE_FICLONE);
    const { size } = statSync(copy);
    return { id, kind, title, file: { name, size }, options };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
}

/** Path of a view's file to download, or null if there is none. `id` and `name` are as the client gave them. */
export function viewPath(
  viewsDir: string,
  id: string,
  name: string,
): string | null {
  if (!isFileName(id) || !isFileName(name)) return null;
  const path = join(viewsDir, id, name);
  return isFile(path) ? path : null;
}
