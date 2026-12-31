import { describe, expect, test } from "bun:test";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { subagentSummaries, subagentsFromEntries } from "./subagents";

describe("subagentsFromEntries", () => {
  const entry = (data: Record<string, unknown>): SessionEntry => ({
    type: "custom",
    customType: "clnk-subagent",
    id: `id-${Math.random()}`,
    parentId: null,
    timestamp: new Date().toISOString(),
    data,
  });

  test("the last entry per id wins, in the order of the first, all idle", () => {
    const subagents = subagentsFromEntries([
      entry({ id: "a", name: "first", startedAt: 1, sessionFile: "/a" }),
      entry({ id: "b", name: "bee", startedAt: 2, sessionFile: "/b" }),
      entry({ id: "a", name: "last", startedAt: 3, sessionFile: null }),
      {
        type: "session_info",
        id: "info-1",
        parentId: null,
        timestamp: new Date().toISOString(),
        name: "not a subagent",
      },
      entry({ id: "broken", startedAt: "no" }),
    ]);
    expect(subagents).toEqual([
      {
        id: "a",
        name: "last",
        status: "idle",
        error: null,
        startedAt: 3,
        sessionFile: null,
      },
      {
        id: "b",
        name: "bee",
        status: "idle",
        error: null,
        startedAt: 2,
        sessionFile: "/b",
      },
    ]);
  });

  test("summaries leave the session file out", () => {
    const [subagent] = subagentsFromEntries([
      entry({ id: "a", name: "one", startedAt: 1, sessionFile: "/a" }),
    ]);
    expect(subagentSummaries([subagent])).toEqual([
      { id: "a", name: "one", status: "idle", error: null, startedAt: 1 },
    ]);
  });
});
