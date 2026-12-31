import { readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type {
  InlineExtension,
  SessionEntry,
} from "@earendil-works/pi-coding-agent";
import type { SubagentSummary } from "../shared/protocol";

/** A subagent with what the server needs to read its transcript. */
export interface Subagent extends SubagentSummary {
  sessionFile: string | null;
}

/** What a subagent leaves in the session, so clients still know it after the session is unloaded. */
type SubagentEntryData = Omit<Subagent, "status">;

/** The session entry type clnk persists subagents as. */
const ENTRY_TYPE = "clnk-subagent";

/** States of a background run that will not change again. */
const TERMINAL_STATES = new Set([
  "complete",
  "failed",
  "partial",
  "stopped",
  "rejected",
]);

/** How long a background run's process may be gone before the run counts as stopped. */
const GONE_TIMEOUT_MS = 5000;

/** How often a background run's status.json is read. */
const POLL_MS = 500;

/**
 * Follows the subagents of one chat: the ones nicobailon's pi-subagents starts in the foreground and
 * in the background. Loaded even when other extensions aren't, like the view extension.
 */
export function subagentExtension(
  onSubagent: (subagent: Subagent) => void,
): InlineExtension {
  return {
    name: "clnk-subagents",
    factory: (pi) => {
      /** What is known, by id. */
      const known = new Map<string, Subagent>();
      /** The last version persisted per id, to know when an entry is due. */
      const persisted = new Map<string, SubagentEntryData>();
      /** Run ids of foreground children, which the parent's settling ends. */
      const foreground = new Set<string>();
      /** How to poll and stop each background run, by run id. */
      const polling = new Map<string, { poll: () => void; stop: () => void }>();
      const unsubscribers: (() => void)[] = [];
      let parentSessionFile: string | null = null;
      let stopped = false;

      /** Runs a handler without ever throwing into Pi. */
      const guard = (fn: () => void) => {
        try {
          fn();
        } catch (error) {
          console.warn(`clnk-subagents: ${String(error)}`);
        }
      };

      const update = (id: string, changes: Partial<Subagent>) => {
        if (stopped) return;
        const current = known.get(id);
        const next: Subagent = {
          id,
          name: "",
          status: "idle",
          error: null,
          startedAt: Date.now(),
          sessionFile: null,
          ...current,
          ...changes,
        };
        if (current && sameSubagent(current, next)) return;
        known.set(id, next);
        onSubagent({ ...next });
        persist(next);
      };

      /** Saves what clients don't need live, so the subagent outlives the session. */
      const persist = (subagent: Subagent) => {
        const data: SubagentEntryData = {
          id: subagent.id,
          name: subagent.name,
          error: subagent.error,
          startedAt: subagent.startedAt,
          sessionFile: subagent.sessionFile,
        };
        if (JSON.stringify(persisted.get(data.id)) === JSON.stringify(data))
          return;
        try {
          pi.appendEntry(ENTRY_TYPE, data);
          persisted.set(data.id, data);
        } catch (error) {
          console.warn(
            `clnk-subagents: failed to save ${data.id}: ${String(error)}`,
          );
        }
      };

      // The parent's session file names where its children's sessions live. bindExtensions emits
      // session_start when the session opens, before any run.
      pi.on("session_start", (_event, ctx) =>
        guard(() => {
          const file = ctx.sessionManager.getSessionFile();
          parentSessionFile = typeof file === "string" ? file : null;
        }),
      );
      /** Where a child's session file lives, next to the parent's, as the extension lays them out. */
      const childSessionFile = (runId: string): string | null =>
        parentSessionFile
          ? join(
              dirname(parentSessionFile),
              basename(parentSessionFile, ".jsonl"),
              runId,
              "run-0",
              "session.jsonl",
            )
          : null;

      const onBus = (
        channel: string,
        handler: (data: Record<string, unknown>) => void,
      ) => {
        unsubscribers.push(
          pi.events.on(channel, (data) => guard(() => handler(asRecord(data)))),
        );
      };

      // A foreground child runs inside this process: the bus says when it starts and ends, and the
      // parent's tool call refines what it is while it runs.
      onBus("task:subagent:lifecycle", (data) => {
        if (data.mode !== "foreground") return;
        const { id, status } = data;
        if (typeof id !== "string" || typeof status !== "string") return;
        const childId = `${id}:0`;
        if (status === "started") {
          foreground.add(id);
          const changes: Partial<Subagent> = {
            status: "running",
            startedAt: Date.now(),
            sessionFile: childSessionFile(id),
          };
          const name = label(data.agent, data.description);
          if (name) changes.name = name;
          update(childId, changes);
          return;
        }
        const current = known.get(childId);
        if (!current) return;
        update(childId, {
          status: "idle",
          error:
            status === "failed" ? (current.error ?? "The agent failed") : null,
        });
      });

      // The tool's updates and result only say more about children already known; they never start
      // one or settle it, whatever tool sent them.
      const refine = (details: unknown) => {
        const record = asRecord(details);
        const { runId } = record;
        if (typeof runId !== "string") return;
        for (const list of [record.progress, record.results]) {
          if (!Array.isArray(list)) continue;
          for (const item of list) {
            const row = asRecord(item);
            if (typeof row.index !== "number") continue;
            const id = `${runId}:${row.index}`;
            if (!known.has(id)) continue;
            const changes: Partial<Subagent> = {};
            const name = text(row.sessionName);
            if (name) changes.name = name;
            if (typeof row.sessionFile === "string")
              changes.sessionFile = row.sessionFile;
            if (typeof row.error === "string") changes.error = row.error;
            if (Object.keys(changes).length) update(id, changes);
          }
        }
      };
      pi.on("tool_execution_update", (event) =>
        guard(() => refine(detailsOf(event.partialResult))),
      );
      pi.on("tool_execution_end", (event) =>
        guard(() => refine(detailsOf(event.result))),
      );

      // A background child runs in its own process: the bus says it started, and its status.json
      // says how far it got until the bus says it ended.
      onBus("subagent:async-started", (data) => {
        const { id, mode } = data;
        if (typeof id !== "string" || mode === "workflow") return;
        const changes: Partial<Subagent> = {
          status: "running",
          startedAt: Date.now(),
          sessionFile: null,
        };
        const name = label(data.agent, data.description);
        if (name) changes.name = name;
        const sessionRoot =
          typeof data.sessionRoot === "string" ? data.sessionRoot : null;
        if (sessionRoot)
          changes.sessionFile = join(sessionRoot, "run-0", "session.jsonl");
        update(`${id}:0`, changes);
        if (typeof data.asyncDir === "string")
          watchRun(
            id,
            data.asyncDir,
            typeof data.pid === "number" ? data.pid : null,
          );
      });
      onBus("subagent:async-complete", (data) => {
        if (typeof data.id !== "string") return;
        polling.get(data.id)?.poll();
      });

      /** Reads a background run's status.json until it ends or its process is gone. */
      const watchRun = (
        runId: string,
        asyncDir: string,
        pid: number | null,
      ) => {
        if (polling.has(runId)) return;
        const statusFile = join(asyncDir, "status.json");
        let goneSince: number | null = null;
        let timer: ReturnType<typeof setInterval> | undefined;
        const stop = () => {
          if (timer) clearInterval(timer);
          timer = undefined;
          polling.delete(runId);
        };
        /** Stops polling, and ends what the status didn't say ended: nobody would do it later. */
        const settle = (error: string | null) => {
          for (const [id, subagent] of known)
            if (id.startsWith(`${runId}:`) && subagent.status === "running")
              update(id, { status: "idle", error });
          stop();
        };
        const poll = () =>
          guard(() => {
            if (stopped) return stop();
            // Not written yet, or half-written by the other process: try again next time.
            let status: Record<string, unknown> | null = null;
            try {
              status = asRecord(JSON.parse(readFileSync(statusFile, "utf8")));
            } catch {}
            const state =
              status && typeof status.state === "string" ? status.state : "";
            const terminal = TERMINAL_STATES.has(state);
            const failed = state === "failed" || state === "rejected";
            if (status) {
              const steps = Array.isArray(status.steps) ? status.steps : [];
              steps.forEach((step, position) => {
                const row = asRecord(step);
                if (row.status === "pending") return;
                const index =
                  typeof row.index === "number" ? row.index : position;
                const changes: Partial<Subagent> = {};
                const name = text(row.sessionName);
                if (name) changes.name = name;
                if (typeof row.sessionFile === "string")
                  changes.sessionFile = row.sessionFile;
                if (terminal) {
                  changes.status = "idle";
                  changes.error = failed
                    ? (text(row.error) ??
                      text(status.error) ??
                      "The agent failed")
                    : null;
                } else {
                  const running =
                    (state === "queued" || state === "running") &&
                    (row.status === "running" || row.status === "queued");
                  changes.status = running ? "running" : "idle";
                }
                update(`${runId}:${index}`, changes);
              });
            }
            // The runner may have died before writing anything: its process being gone ends the
            // run just like a terminal state does.
            const runnerPid =
              status && typeof status.pid === "number" ? status.pid : pid;
            if (!terminal && runnerPid !== null && !alive(runnerPid)) {
              goneSince ??= Date.now();
              if (Date.now() - goneSince >= GONE_TIMEOUT_MS)
                settle("The agent stopped unexpectedly");
              return;
            }
            goneSince = null;
            if (terminal)
              settle(
                failed ? (text(status?.error) ?? "The agent failed") : null,
              );
          });
        polling.set(runId, { poll, stop });
        timer = setInterval(poll, POLL_MS);
        timer.unref();
        poll();
      };

      // A foreground child that never reported its end would keep the chat loaded forever.
      pi.on("agent_settled", () =>
        guard(() => {
          for (const runId of foreground) {
            const id = `${runId}:0`;
            if (known.get(id)?.status === "running")
              update(id, { status: "idle" });
          }
        }),
      );

      pi.on("session_shutdown", () => {
        stopped = true;
        for (const { stop } of polling.values()) stop();
        for (const unsubscribe of unsubscribers) unsubscribe();
        unsubscribers.length = 0;
        polling.clear();
      });
    },
  };
}

function sameSubagent(a: Subagent, b: Subagent): boolean {
  return (
    a.name === b.name &&
    a.status === b.status &&
    a.error === b.error &&
    a.startedAt === b.startedAt &&
    a.sessionFile === b.sessionFile
  );
}

/** "agent: description", the name the extension gives a child's session. */
function label(agent: unknown, description: unknown): string | undefined {
  if (typeof agent !== "string" || typeof description !== "string")
    return undefined;
  return `${agent}: ${description}`;
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null
    ? (value as Record<string, unknown>)
    : {};
}

/** The `details` of a tool's partial result or result, whatever shape it has. */
function detailsOf(value: unknown): unknown {
  return asRecord(value).details;
}

/** Whether a process exists: ESRCH says it's gone, anything else (like EPERM) says it isn't. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
}

/** The subagents a branch's saved entries describe, oldest first and all idle. */
export function subagentsFromEntries(entries: SessionEntry[]): Subagent[] {
  const byId = new Map<string, Subagent>();
  for (const entry of entries) {
    if (entry.type !== "custom" || entry.customType !== ENTRY_TYPE) continue;
    const subagent = entryToSubagent(entry.data);
    if (subagent) byId.set(subagent.id, subagent);
  }
  return [...byId.values()];
}

function entryToSubagent(data: unknown): Subagent | null {
  const record = asRecord(data);
  const { id, startedAt } = record;
  if (typeof id !== "string" || typeof startedAt !== "number") return null;
  return {
    id,
    name: text(record.name) ?? id,
    status: "idle",
    error: text(record.error),
    startedAt,
    sessionFile: text(record.sessionFile),
  };
}

/** The summaries clients get: everything but the session file. */
export function subagentSummaries(
  subagents: Iterable<Subagent>,
): SubagentSummary[] {
  return [...subagents].map((subagent) => ({
    id: subagent.id,
    name: subagent.name,
    status: subagent.status,
    error: subagent.error,
    startedAt: subagent.startedAt,
  }));
}
