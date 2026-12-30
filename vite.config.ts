import { defineConfig, type Plugin } from "vite";
import react from "@vitejs/plugin-react";
import process from "node:process";
import { readFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

const host = process.env.TAURI_DEV_HOST;

/** Keeps the CSS module types in generated/ current while the dev server runs. */
function cssModuleTypes(): Plugin {
  let cmk: ChildProcess | undefined;
  return {
    name: "clnk:css-module-types",
    apply: "serve",
    configureServer(server) {
      const { root } = server.config;
      // Its errors go to stderr; stdout only has a status line after every change.
      cmk = spawn(
        join(root, "node_modules/.bin/cmk"),
        ["--watch", "--preserveWatchOutput"],
        { cwd: root, stdio: ["ignore", "ignore", "inherit"] },
      );
    },
    closeBundle() {
      cmk?.kill();
    },
  };
}

/**
 * Serves the Lucide icons of react-icons/lu as a module of its own, which the icon picker and the
 * icons stored on chats and projects load lazily. react-icons/lu is one big generated file the
 * app's own icons import from, so importing it directly would put all 1500+ icons in the main
 * bundle; this parses its icon data instead.
 */
function lucideIcons(): Plugin {
  const virtual = "\0virtual:lucide-icons";
  return {
    name: "clnk:lucide-icons",
    resolveId(id) {
      if (id === "virtual:lucide-icons") return virtual;
    },
    load(id) {
      if (id !== virtual) return;
      const source = readFileSync(
        join(process.cwd(), "node_modules/react-icons/lu/index.mjs"),
        "utf8",
      );
      const icons: Record<string, unknown> = {};
      for (const match of source.matchAll(
        /export function (Lu\w+) \(props\) \{\s*return GenIcon\((\{[^\n]+\})\)\(props\);\s*\};/g,
      ))
        icons[match[1]] = JSON.parse(match[2]);
      if (Object.keys(icons).length < 1000)
        throw new Error(
          "Could not parse the Lucide icons out of react-icons/lu; its format must have changed",
        );
      return `export default ${JSON.stringify(icons)};`;
    },
  };
}

// https://vite.dev/config/
export default defineConfig(() => ({
  plugins: [react(), cssModuleTypes(), lucideIcons()],

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri` and the backend
      ignored: ["**/src-tauri/**", "**/server/**"],
    },
    // Forward API calls to the backend so the dev server can be used as the backend URL.
    proxy: {
      "/api": {
        target: process.env.CLNK_BACKEND || "http://127.0.0.1:8787",
        ws: true,
      },
    },
  },
}));
