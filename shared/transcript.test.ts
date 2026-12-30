import { describe, expect, test } from "bun:test";
import type {
  AssistantMessage,
  ChatMessage,
  ChatSummary,
  ServerMessage,
  SubagentSummary,
} from "./protocol";
import {
  applyServerMessage,
  emptyTranscript,
  type TranscriptState,
} from "./transcript";

const chat: ChatSummary = {
  id: "c1",
  title: "Hi",
  icon: null,
  projectId: null,
  model: { provider: "p", id: "m" },
  status: "running",
  archived: false,
  context: null,
  scheduleId: null,
  createdAt: 0,
  updatedAt: 0,
};

const partial: AssistantMessage = {
  role: "assistant",
  content: [],
  provider: "p",
  model: "m",
  stopReason: "pending",
  timestamp: 1,
};

const snapshot: ServerMessage = {
  type: "snapshot",
  chat,
  messages: [],
  streaming: null,
  toolOutput: {},
  queued: [],
  activity: null,
  retry: null,
  subagents: [],
};

function apply(...messages: ServerMessage[]): TranscriptState {
  return messages.reduce(applyServerMessage, emptyTranscript);
}

describe("applyServerMessage", () => {
  test("a snapshot replaces the transcript", () => {
    const before = apply({ type: "run_error", chatId: "c1", error: "boom" });
    const state = applyServerMessage(before, {
      ...snapshot,
      messages: [{ role: "user", content: "hi", timestamp: 0 }],
      queued: ["steer"],
    });
    expect(state).toEqual({
      loaded: true,
      messages: [{ role: "user", content: "hi", timestamp: 0 }],
      streaming: null,
      toolOutput: {},
      queued: ["steer"],
      activity: null,
      retry: null,
      error: null,
      subagents: [],
    });
  });

  test("keeps the subagents until the backend sends them again", () => {
    const subagent: SubagentSummary = {
      id: "a1",
      name: "scout: Look around",
      status: "running",
      error: null,
      startedAt: 1,
    };
    const running: ServerMessage = {
      type: "subagents",
      chatId: "c1",
      subagents: [subagent],
    };
    expect(
      apply(snapshot, running, {
        type: "run_error",
        chatId: "c1",
        error: "boom",
      }).subagents,
    ).toEqual([subagent]);
    const idle = { ...subagent, status: "idle" as const };
    expect(
      apply(snapshot, running, { ...running, subagents: [idle] }).subagents,
    ).toEqual([idle]);
    expect(apply(snapshot, running, snapshot).subagents).toEqual([]);
  });

  test("builds the streaming message from blocks and deltas", () => {
    const state = apply(
      snapshot,
      { type: "stream_start", chatId: "c1", message: partial },
      {
        type: "stream_block",
        chatId: "c1",
        index: 0,
        block: { type: "thinking", thinking: "" },
      },
      { type: "stream_delta", chatId: "c1", index: 0, delta: "Hmm, " },
      { type: "stream_delta", chatId: "c1", index: 0, delta: "ok." },
      {
        type: "stream_block",
        chatId: "c1",
        index: 1,
        block: { type: "text", text: "" },
      },
      { type: "stream_delta", chatId: "c1", index: 1, delta: "Hello" },
      {
        type: "stream_block",
        chatId: "c1",
        index: 2,
        block: { type: "toolCall", id: "t1", name: "bash", arguments: {} },
      },
      {
        type: "stream_block",
        chatId: "c1",
        index: 2,
        block: {
          type: "toolCall",
          id: "t1",
          name: "bash",
          arguments: { command: "ls" },
        },
      },
    );
    expect(state.streaming?.content).toEqual([
      { type: "thinking", thinking: "Hmm, ok." },
      { type: "text", text: "Hello" },
      {
        type: "toolCall",
        id: "t1",
        name: "bash",
        arguments: { command: "ls" },
      },
    ]);
  });

  test("ignores deltas for blocks it doesn't have", () => {
    const state = apply(
      { type: "stream_delta", chatId: "c1", index: 0, delta: "lost" },
      { type: "stream_start", chatId: "c1", message: partial },
      { type: "stream_delta", chatId: "c1", index: 3, delta: "lost" },
    );
    expect(state.streaming?.content).toEqual([]);
  });

  test("a finished assistant message replaces the streaming one", () => {
    const final: AssistantMessage = {
      ...partial,
      content: [{ type: "text", text: "Done" }],
      stopReason: "stop",
    };
    const state = apply(
      { type: "stream_start", chatId: "c1", message: partial },
      { type: "message", chatId: "c1", message: final },
    );
    expect(state.streaming).toBeNull();
    expect(state.messages).toEqual([final]);
  });

  test("tool results keep the streaming message and a new user message clears errors", () => {
    let state = apply(
      { type: "run_error", chatId: "c1", error: "boom" },
      { type: "stream_start", chatId: "c1", message: partial },
      {
        type: "message",
        chatId: "c1",
        message: {
          role: "toolResult",
          toolCallId: "t1",
          toolName: "bash",
          content: [],
          isError: false,
          timestamp: 2,
        },
      },
    );
    expect(state.streaming).not.toBeNull();
    expect(state.error).toBe("boom");
    state = applyServerMessage(state, {
      type: "message",
      chatId: "c1",
      message: { role: "user", content: "again", timestamp: 3 },
    });
    expect(state.error).toBeNull();
  });

  test("collects the output of running tools until their result arrives", () => {
    const output = (
      text: string,
      append: boolean,
      toolCallId = "t1",
    ): ServerMessage => ({
      type: "tool_output",
      chatId: "c1",
      toolCallId,
      text,
      append,
    });
    let state = apply(
      output("one\n", true),
      output("two\n", true),
      output("x", true, "t2"),
    );
    expect(state.toolOutput).toEqual({ t1: "one\ntwo\n", t2: "x" });
    state = apply(output("three\n", false));
    expect(state.toolOutput).toEqual({ t1: "three\n" });

    state = applyServerMessage(state, {
      type: "message",
      chatId: "c1",
      message: {
        role: "toolResult",
        toolCallId: "t1",
        toolName: "bash",
        content: [{ type: "text", text: "three\n" }],
        isError: false,
        timestamp: 2,
      },
    });
    expect(state.toolOutput).toEqual({});
  });

  test("tracks queued steering messages and activity", () => {
    let state = apply(
      { type: "queue", chatId: "c1", queued: ["a", "b"] },
      { type: "activity", chatId: "c1", activity: "Compacting context…" },
    );
    expect(state.queued).toEqual(["a", "b"]);
    expect(state.activity).toBe("Compacting context…");
    state = applyServerMessage(state, {
      type: "run_error",
      chatId: "c1",
      error: "boom",
    });
    expect(state.activity).toBeNull();
  });

  test("shows a retry until the next attempt's reply starts, without the failed reply", () => {
    const user: ChatMessage = { role: "user", content: "hi", timestamp: 0 };
    const failed: AssistantMessage = {
      ...partial,
      stopReason: "error",
      errorMessage: "Connection error.",
    };
    const retry = { error: "Connection error.", at: 1000 };
    let state = apply(
      { ...snapshot, messages: [user] },
      { type: "stream_start", chatId: "c1", message: partial },
      { type: "message", chatId: "c1", message: failed },
      { type: "retry", chatId: "c1", retry },
      { type: "message_removed", chatId: "c1", timestamp: failed.timestamp },
    );
    expect(state.messages).toEqual([user]);
    expect(state.retry).toEqual(retry);

    state = applyServerMessage(state, {
      type: "stream_start",
      chatId: "c1",
      message: { ...partial, timestamp: 2 },
    });
    expect(state.retry).toBeNull();
    state = apply({ ...snapshot, retry });
    expect(state.retry).toEqual(retry);
    state = applyServerMessage(state, {
      type: "run_error",
      chatId: "c1",
      error: "boom",
    });
    expect(state.retry).toBeNull();
  });
});
