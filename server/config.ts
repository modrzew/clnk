import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import type { SandboxConfig } from "./sandbox";

export interface Config {
  host: string;
  port: number;
  /** Database, transcripts and chat folders. */
  dataDir: string;
  /** Built web UI to serve at /, if it exists. */
  webDir: string | null;
  /** Keeps each chat's tools to its own folder. */
  sandbox: SandboxConfig;
}

export function loadConfig(
  env: Record<string, string | undefined> = process.env,
): Config {
  const dataHome = env.XDG_DATA_HOME || join(homedir(), ".local", "share");
  const webDir = resolve(
    env.CLNK_WEB_DIR || join(import.meta.dir, "..", "dist"),
  );
  return {
    // Pi can run commands, so only listen on loopback unless told otherwise.
    host: env.HOST || "127.0.0.1",
    port: Number(env.PORT || 8787),
    dataDir: resolve(env.DATA_DIR || join(dataHome, "clnk")),
    webDir: existsSync(join(webDir, "index.html")) ? webDir : null,
    sandbox: {
      // auto (the default), on or off.
      mode: sandboxMode(env.CLNK_SANDBOX),
      // More folders commands can read, separated by ":".
      readOnly: list(env.CLNK_SANDBOX_READ, ":"),
      // Environment variables passed on to commands, separated by ",".
      env: list(env.CLNK_SANDBOX_ENV, ","),
    },
  };
}

function sandboxMode(value: string | undefined): SandboxConfig["mode"] {
  const mode = value || "auto";
  if (mode === "auto" || mode === "on" || mode === "off") return mode;
  throw new Error(`CLNK_SANDBOX must be auto, on or off, not ${value}`);
}

function list(value: string | undefined, separator: string): string[] {
  return (value ?? "")
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);
}
