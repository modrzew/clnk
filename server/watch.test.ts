import { afterEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  closeSync,
  mkdtempSync,
  openSync,
  readFileSync,
  rmSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ChatMessage } from "../shared/protocol";
import { watchTranscript } from "./watch";

const cleanup: string[] = [];
afterEach(() => {
  for (const dir of cleanup.splice(0))
    rmSync(dir, { recursive: true, force: true });
});

function tempFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "clnk-watch-"));
  cleanup.push(dir);
  return join(dir, "session.jsonl");
}

async function waitUntil(predicate: () => boolean, timeoutMs = 5000) {
  const start = Date.now();
  while (!predicate()) {
    if (Date.now() - start > timeoutMs) throw new Error("Timed out");
    await Bun.sleep(10);
  }
}

let counter = 0;

/** One finished assistant message, as Pi appends it, chained onto `parentId`. */
function messageLine(text: string, parentId: string | null): string {
  const id = `entry-${counter++}`;
  return (
    JSON.stringify({
      type: "message",
      id,
      parentId,
      timestamp: new Date().toISOString(),
      message: {
        role: "assistant",
        content: [{ type: "text", text }],
        timestamp: Date.now(),
      },
    }) + "\n"
  );
}

function idOf(line: string): string {
  return (JSON.parse(line) as { id: string }).id;
}

function texts(messages: ChatMessage[]): string[] {
  return messages.flatMap((message) =>
    message.role === "assistant"
      ? message.content.flatMap((block) =>
          block.type === "text" ? [block.text] : [],
        )
      : [],
  );
}

function readFirstLine(file: string): string {
  return readFileSync(file, "utf8").split("\n")[0];
}

describe("watchTranscript", () => {
  test("sends what is there, then only appended messages", async () => {
    const file = tempFile();
    appendFileSync(file, messageLine("one", null));
    const sent: { messages: ChatMessage[]; append: boolean }[] = [];
    const stop = watchTranscript(file, (messages, append) =>
      sent.push({ messages, append }),
    );
    expect(sent).toEqual([
      {
        messages: [expect.objectContaining({ role: "assistant" })],
        append: false,
      },
    ]);

    const first = idOf(readFirstLine(file));
    appendFileSync(file, messageLine("two", first));
    await waitUntil(() => sent.length === 2);
    expect(texts(sent[1].messages)).toEqual(["two"]);
    expect(sent[1].append).toBe(true);
    stop();
  });

  test("sends only the new message for each of two appends in a row", async () => {
    const file = tempFile();
    appendFileSync(file, messageLine("one", null));
    const sent: { messages: ChatMessage[]; append: boolean }[] = [];
    const stop = watchTranscript(file, (messages, append) =>
      sent.push({ messages, append }),
    );
    expect(texts(sent[0].messages)).toEqual(["one"]);

    const first = idOf(readFirstLine(file));
    const second = messageLine("two", first);
    appendFileSync(file, second);
    await waitUntil(() => sent.length === 2);
    expect(texts(sent[1].messages)).toEqual(["two"]);
    expect(sent[1].append).toBe(true);

    appendFileSync(file, messageLine("three", idOf(second)));
    await waitUntil(() => sent.length === 3);
    expect(texts(sent[2].messages)).toEqual(["three"]);
    expect(sent[2].append).toBe(true);
    stop();
  });

  test("sends an empty list for a missing file, then the file once it appears", async () => {
    const file = tempFile();
    const sent: { messages: ChatMessage[]; append: boolean }[] = [];
    const stop = watchTranscript(file, (messages, append) =>
      sent.push({ messages, append }),
    );
    expect(sent).toEqual([{ messages: [], append: false }]);

    appendFileSync(file, messageLine("late", null));
    await waitUntil(() => sent.length === 2);
    expect(texts(sent[1].messages)).toEqual(["late"]);
    stop();
  });

  test("waits for the last line to be finished", async () => {
    const file = tempFile();
    const first = messageLine("one", null);
    const second = messageLine("two", idOf(first));
    // The second line stops half way through, as a writer mid-append would.
    appendFileSync(file, first);
    appendFileSync(file, second.slice(0, second.length - 20));
    const sent: ChatMessage[][] = [];
    const stop = watchTranscript(file, (messages) => sent.push(messages));
    expect(texts(sent[0])).toEqual(["one"]);

    appendFileSync(file, second.slice(second.length - 20));
    await waitUntil(() => sent.length === 2);
    expect(texts(sent[1])).toEqual(["two"]);
    stop();
  });

  test("keeps multi-byte characters split across writes", async () => {
    const file = tempFile();
    const line = Buffer.from(messageLine("héllo wörld", null), "utf8");
    // Cut inside the first "é", so no write ends on a character boundary.
    const cut = line.indexOf(0xc3) + 1;
    const fd = openSync(file, "w");
    writeSync(fd, line.subarray(0, cut));
    closeSync(fd);
    const sent: ChatMessage[][] = [];
    const stop = watchTranscript(file, (messages) => sent.push(messages));
    expect(sent).toEqual([[]]);

    const fd2 = openSync(file, "a");
    writeSync(fd2, line.subarray(cut));
    closeSync(fd2);
    await waitUntil(() => sent.length === 2);
    expect(texts(sent[1])).toEqual(["héllo wörld"]);
    stop();
  });

  test("sends the whole list again when the file shrinks", async () => {
    const file = tempFile();
    const first = messageLine("one", null);
    appendFileSync(file, first);
    appendFileSync(file, messageLine("two", idOf(first)));
    const sent: { messages: ChatMessage[]; append: boolean }[] = [];
    const stop = watchTranscript(file, (messages, append) =>
      sent.push({ messages, append }),
    );
    expect(texts(sent[0].messages)).toEqual(["one", "two"]);

    const fd = openSync(file, "w");
    writeSync(fd, Buffer.from(messageLine("replaced", null), "utf8"));
    closeSync(fd);
    await waitUntil(() => sent.length === 2);
    expect(sent[1].append).toBe(false);
    expect(texts(sent[1].messages)).toEqual(["replaced"]);
    stop();
  });
});
