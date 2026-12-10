import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { constants as osConstants, tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import {
  type BashOperations,
  createBashToolDefinition,
  createEditToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  defineTool,
  type EditOperations,
  type ReadOperations,
  type ToolDefinition,
  type WriteOperations,
} from "@earendil-works/pi-coding-agent";
import { imageType, isInside } from "./files";
import type { LandlockSpec } from "./landlock";

/*
 * Keeps each chat's tools to the chat's own folder, so that a chat can't read or change other chats' files,
 * the database, or Pi's credentials. Every tool call runs as its own process, which landlock.ts locks in with
 * Linux's Landlock before it starts: bash commands, and the reads and writes of Pi's file tools. The kernel
 * then refuses anything outside the folders a chat is given, symlinks and all.
 */

export interface SandboxConfig {
  /** auto: on where Landlock works. on: the server won't start without it. off: tools reach what the server can. */
  mode: "auto" | "on" | "off";
  /** More folders commands can read and run programs from, e.g. where tools are installed outside /usr. */
  readOnly: string[];
  /** Environment variables commands get from the server's. They get none of the others, like API keys. */
  env: string[];
}

export interface ChatFolders {
  /** The chat's folder, where Pi works. The only place its tools can change anything. */
  cwd: string;
  /** Folders outside it that its tools can read, like the project's artefacts. */
  readOnly: string[];
}

export type SandboxCheck =
  { sandbox: Sandbox; reason?: undefined } | { sandbox: null; reason: string };

const LAUNCHER = join(import.meta.dir, "landlock.ts");
/** What every chat can read: the system, but not the server's data, home folder or Pi's config. */
const SYSTEM_DIRS = [
  "/usr",
  "/bin",
  "/sbin",
  "/lib",
  "/lib32",
  "/lib64",
  "/libx32",
  "/etc",
  "/proc",
  "/sys",
  // Where /etc/resolv.conf points with systemd-resolved, for DNS.
  "/run/systemd/resolve",
];
/** Environment variables every command gets from the server's, besides those in the config. */
const PASSED_ENV = ["LANG", "LANGUAGE", "LC_ALL", "LC_CTYPE", "TERM", "TZ"];
/** What Pi tells commands about the session. */
const SESSION_ENV = [
  "PI_SESSION_ID",
  "PI_SESSION_FILE",
  "PI_PROVIDER",
  "PI_MODEL",
  "PI_REASONING_LEVEL",
];
/** A chat's own temp folder, inside its folder. /tmp is shared by all chats, so commands can't write there. */
export const TMP_DIR = ".tmp";
/** Built-in tools that would still run outside the sandbox. Commands can do what they do. */
export const UNSANDBOXED_TOOLS = ["grep", "find", "ls", "powershell"];
/** How long a finished command's output may keep coming from what it left running in the background. */
const EXIT_GRACE_MS = 100;

/** Checks whether the sandbox works here, unless it's off. Throws if it's required and doesn't. */
export function checkSandbox(config: SandboxConfig): SandboxCheck {
  if (config.mode === "off")
    return { sandbox: null, reason: "CLNK_SANDBOX=off" };
  const probe = spawnSync(process.execPath, [LAUNCHER], {
    cwd: import.meta.dir,
    encoding: "utf8",
    timeout: 10_000,
  });
  if (probe.status === 0)
    return { sandbox: new Sandbox(Number(probe.stdout.trim()), config) };
  const reason =
    probe.stderr?.trim().replace(/^clnk sandbox: /, "") ||
    probe.error?.message ||
    `the check exited with ${probe.status}`;
  if (config.mode === "on")
    throw new Error(`The sandbox is required (CLNK_SANDBOX=on): ${reason}`);
  return { sandbox: null, reason };
}

export class Sandbox {
  private readOnly: string[];
  /** The server's PATH, without the folders commands can't read. */
  private path: string;

  constructor(
    /** Landlock's ABI version: newer kernels restrict more. */
    readonly abi: number,
    private config: SandboxConfig,
  ) {
    this.readOnly = [...SYSTEM_DIRS, ...config.readOnly];
    const readable = this.readOnly.flatMap((dir) => realpath(dir) ?? []);
    this.path = (process.env.PATH ?? "")
      .split(delimiter)
      .filter((dir) => {
        const real = realpath(dir);
        return real && readable.some((root) => within(root, real));
      })
      .join(delimiter);
  }

  /** Pi's file and shell tools for a chat, in its sandbox. They replace Pi's own. */
  tools(
    folders: ChatFolders,
    options: { autoResizeImages: boolean; commandPrefix?: string },
  ): ToolDefinition[] {
    const file = (script: string, path: string, input?: string) =>
      this.runFile(folders, script, path, input);
    const read: ReadOperations = {
      // The shell opens the file, so this fails where reading it would.
      access: async (path) => void (await file(': < "$1"', path)),
      readFile: (path) => file('exec cat -- "$1"', path),
      detectImageMimeType: async (path) =>
        imageType(await file('exec head -c 12 -- "$1"', path)),
    };
    const write: WriteOperations = {
      writeFile: async (path, content) =>
        void (await file('cat > "$1"', path, content)),
      mkdir: async (dir) => void (await file('exec mkdir -p -- "$1"', dir)),
    };
    const edit: EditOperations = {
      access: read.access,
      readFile: read.readFile,
      writeFile: write.writeFile,
    };
    const bash: BashOperations = {
      exec: (command, cwd, execOptions) =>
        this.exec(folders, command, cwd, execOptions),
    };
    return [
      defineTool(
        createReadToolDefinition(folders.cwd, {
          operations: read,
          autoResizeImages: options.autoResizeImages,
        }),
      ),
      defineTool(createWriteToolDefinition(folders.cwd, { operations: write })),
      defineTool(createEditToolDefinition(folders.cwd, { operations: edit })),
      defineTool(
        createBashToolDefinition(folders.cwd, {
          operations: bash,
          commandPrefix: options.commandPrefix,
        }),
      ),
    ];
  }

  /** Runs a bash command like Pi's own bash tool does, in the sandbox. */
  private exec(
    folders: ChatFolders,
    command: string,
    cwd: string,
    { onData, signal, timeout, env }: Parameters<BashOperations["exec"]>[2],
  ): Promise<{ exitCode: number | null }> {
    return new Promise((resolve, reject) => {
      if (signal?.aborted) return reject(new Error("aborted"));
      if (!existsSync(cwd))
        return reject(
          new Error(
            `Working directory does not exist: ${cwd}\nCannot execute bash commands.`,
          ),
        );
      try {
        mkdirSync(join(cwd, TMP_DIR), { recursive: true });
      } catch {
        // Pi may have put something else there. Commands then do without.
      }

      const child = this.start(
        folders,
        cwd,
        ["bash", "-c", command],
        this.commandEnv(cwd, env),
      );
      let timedOut = false;
      let exit: { code: number | null; signal: string | null } | undefined;
      let settled = false;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      // A command's processes share its process group, unless one starts its own.
      const kill = () => {
        try {
          if (child.pid) process.kill(-child.pid, "SIGKILL");
        } catch {
          // Already gone.
        }
      };
      const timeoutTimer =
        timeout && timeout > 0
          ? setTimeout(() => {
              timedOut = true;
              kill();
            }, timeout * 1000)
          : undefined;
      signal?.addEventListener("abort", kill, { once: true });

      const settle = (error?: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearTimeout(graceTimer);
        signal?.removeEventListener("abort", kill);
        child.stdout?.destroy();
        child.stderr?.destroy();
        if (error) return reject(error);
        if (signal?.aborted) return reject(new Error("aborted"));
        if (timedOut) return reject(new Error(`timeout:${timeout}`));
        const signalNumber = exit?.signal
          ? (osConstants.signals as Record<string, number>)[exit.signal]
          : undefined;
        resolve({
          exitCode:
            exit?.code ?? (signalNumber !== undefined ? 128 + signalNumber : 1),
        });
      };
      // Something the command left running may hold on to its output. Don't wait for that.
      const waitForOutput = () => {
        clearTimeout(graceTimer);
        graceTimer = setTimeout(() => settle(), EXIT_GRACE_MS);
      };
      const onOutput = (data: Buffer) => {
        onData(data);
        if (exit) waitForOutput();
      };
      child.stdout?.on("data", onOutput);
      child.stderr?.on("data", onOutput);
      child.on("error", (error) => settle(error));
      child.on("exit", (code, exitSignal) => {
        exit = { code, signal: exitSignal };
        waitForOutput();
      });
      child.on("close", () => settle());
    });
  }

  /** Runs a shell script with `path` as $1, for a file tool. Returns its output, or throws like Node's fs. */
  private async runFile(
    folders: ChatFolders,
    script: string,
    path: string,
    input?: string,
  ): Promise<Buffer> {
    const child = this.start(
      folders,
      folders.cwd,
      ["sh", "-c", script, "sh", path],
      // In English, to tell errors apart.
      { PATH: this.path, LC_ALL: "C" },
      input !== undefined,
    );
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout?.on("data", (data: Buffer) => stdout.push(data));
    child.stderr?.on("data", (data: Buffer) => stderr.push(data));
    if (input !== undefined) {
      child.stdin?.on("error", () => {});
      child.stdin?.end(input);
    }
    const code = await new Promise<number | null>((resolve, reject) => {
      child.on("error", reject);
      child.on("close", resolve);
    });
    if (code !== 0) throw fileError(Buffer.concat(stderr).toString(), path);
    return Buffer.concat(stdout);
  }

  private start(
    folders: ChatFolders,
    cwd: string,
    argv: string[],
    env: Record<string, string>,
    stdin = false,
  ): ChildProcess {
    const spec: LandlockSpec = {
      readWrite: [folders.cwd],
      readOnly: [...this.readOnly, ...folders.readOnly],
      readFilesOnly: piOutputDirs(folders),
      devices: ["/dev"],
      cwd,
      env,
    };
    return spawn(
      process.execPath,
      [LAUNCHER, JSON.stringify(spec), "--", ...argv],
      {
        // Not the chat's folder: Bun reads config files where it starts, and isn't locked in yet then.
        cwd: import.meta.dir,
        detached: true,
        stdio: [stdin ? "pipe" : "ignore", "pipe", "pipe"],
      },
    );
  }

  /** A command's whole environment. `given` is what Pi would have passed. */
  private commandEnv(
    cwd: string,
    given: NodeJS.ProcessEnv | undefined,
  ): Record<string, string> {
    const env: Record<string, string> = {};
    for (const name of [...PASSED_ENV, ...this.config.env]) {
      const value = process.env[name];
      if (value !== undefined) env[name] = value;
    }
    for (const name of SESSION_ENV) {
      const value = given?.[name];
      if (value !== undefined) env[name] = value;
    }
    env.PATH = this.path;
    env.HOME = cwd;
    env.TMPDIR = join(cwd, TMP_DIR);
    return env;
  }
}

/**
 * Pi saves output too long to show in the temp folder, under random names, for the model to read in full.
 * Commands can open files there by name, but can't list them, so they can't find other chats' files. Not
 * when the chat's own folder is in there too, as in tests: then that would let it read other chats' files.
 */
function piOutputDirs(folders: ChatFolders): string[] {
  const tmp = realpath(tmpdir());
  if (!tmp) return [];
  const folderInTmp = [folders.cwd, ...folders.readOnly].some((dir) => {
    const real = realpath(dir);
    return real !== null && within(tmp, real);
  });
  return folderInTmp ? [] : [tmp];
}

/** Common errors of sh and coreutils, as Node's fs would throw them. */
const FILE_ERRORS: [text: string, code: string, message: string][] = [
  ["No such file", "ENOENT", "no such file or directory"],
  ["Directory nonexistent", "ENOENT", "no such file or directory"],
  ["Permission denied", "EACCES", "permission denied"],
  ["Operation not permitted", "EPERM", "operation not permitted"],
  ["Is a directory", "EISDIR", "illegal operation on a directory"],
  ["Not a directory", "ENOTDIR", "not a directory"],
  ["No space left", "ENOSPC", "no space left on device"],
  ["Read-only file system", "EROFS", "read-only file system"],
];

function fileError(stderr: string, path: string): Error {
  const known = FILE_ERRORS.find(([text]) => stderr.includes(text));
  const [code, message] = known
    ? [known[1], known[2]]
    : ["EIO", stderr.trim() || "the sandbox failed"];
  return Object.assign(new Error(`${code}: ${message}, '${path}'`), { code });
}

function realpath(path: string): string | null {
  try {
    return realpathSync(path);
  } catch {
    return null;
  }
}

function within(dir: string, path: string): boolean {
  return path === dir || isInside(dir, path);
}
