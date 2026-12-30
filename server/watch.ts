import { closeSync, openSync, readSync, statSync } from "node:fs";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import type { ChatMessage } from "../shared/protocol";
import { transcriptFromEntries } from "./pi";

/** How often a watched transcript is checked for new lines. */
const POLL_MS = 500;

/**
 * Sends a subagent's transcript to `send`: the whole list right away, then only what was appended
 * while the previous messages are still their start. The file is written by another process, so it
 * is read as bytes and only complete lines are parsed, and never through SessionManager, which
 * would rewrite it.
 */
export function watchTranscript(
  sessionFile: string | null,
  send: (messages: ChatMessage[], append: boolean) => void,
): () => void {
  /** Every complete line parsed so far, in file order. */
  let entries: SessionEntry[] = [];
  /** Bytes of the file already read. */
  let offset = 0;
  /** The part of the last line that isn't finished yet. */
  let tail = Buffer.alloc(0);
  /** Everything sent so far, whole: appends are matched against it. */
  let sent: ChatMessage[] = [];

  /** Reads what's new since the last tick and parses the complete lines in it. */
  const readMore = (): boolean => {
    if (!sessionFile) return false;
    let size: number;
    try {
      size = statSync(sessionFile).size;
    } catch {
      return false;
    }
    // Truncated or replaced: start over from the beginning.
    if (size < offset) {
      offset = 0;
      tail = Buffer.alloc(0);
      entries = [];
    }
    if (size === offset) return false;
    const buffer = Buffer.alloc(size - offset);
    let fd: number | undefined;
    let read: number;
    try {
      fd = openSync(sessionFile, "r");
      read = readSync(fd, buffer, 0, buffer.length, offset);
      if (read <= 0) return false;
      offset += read;
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
    const chunk = Buffer.concat([tail, buffer.subarray(0, read)]);
    const lastNewline = chunk.lastIndexOf(0x0a);
    if (lastNewline === -1) {
      tail = chunk;
      return false;
    }
    tail = chunk.subarray(lastNewline + 1);
    let parsed = false;
    for (const line of chunk
      .subarray(0, lastNewline)
      .toString("utf8")
      .split("\n")) {
      if (!line.trim()) continue;
      try {
        entries.push(JSON.parse(line) as SessionEntry);
        parsed = true;
      } catch {
        // A line that isn't JSON isn't a message; skip it.
      }
    }
    return parsed;
  };

  const deliver = () => {
    const messages = transcriptFromEntries(branchOf(entries));
    if (isPrefix(sent, messages)) {
      if (messages.length > sent.length) {
        const added = messages.slice(sent.length);
        sent = messages;
        send(added, true);
      }
      return;
    }
    sent = messages;
    send(messages, false);
  };

  readMore();
  sent = transcriptFromEntries(branchOf(entries));
  send(sent, false);
  const timer = setInterval(() => {
    try {
      if (readMore()) deliver();
    } catch (error) {
      console.warn(
        `clnk: failed to watch a subagent transcript: ${String(error)}`,
      );
    }
  }, POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}

/** The entries of the branch the last one is on, oldest first. */
function branchOf(entries: SessionEntry[]): SessionEntry[] {
  const byId = new Map(entries.map((entry) => [entry.id, entry]));
  const branch: SessionEntry[] = [];
  let current: SessionEntry | undefined = entries[entries.length - 1];
  while (current && branch.length <= entries.length) {
    branch.unshift(current);
    current = current.parentId ? byId.get(current.parentId) : undefined;
  }
  return branch;
}

/** Whether `before` is the start of `after`, message for message. */
function isPrefix(before: ChatMessage[], after: ChatMessage[]): boolean {
  return (
    before.length <= after.length &&
    before.every(
      (message, index) =>
        message.role === after[index].role &&
        message.timestamp === after[index].timestamp,
    )
  );
}
