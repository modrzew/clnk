import { describe, expect, test } from "bun:test";
import type { SubagentSummary, ViewMessage } from "../../shared/protocol";
import {
  closeTab,
  openTab,
  resolveTabs,
  type SavedTabs,
  subagentTabId,
  syncTabs,
  viewTabId,
} from "./tabs";

function view(id: string, name: string, timestamp: number): ViewMessage {
  return {
    role: "view",
    id,
    kind: "model",
    title: `Title of ${id}`,
    file: { name, size: 1 },
    options: {},
    timestamp,
  };
}

function subagent(id: string): SubagentSummary {
  return {
    id,
    name: `Agent ${id}`,
    status: "running",
    error: null,
    startedAt: 1,
  };
}

const bracket1 = view("bracket-1", "bracket.stl", 10);
const lid = view("lid-1", "lid.stl", 20);
const bracket2 = view("bracket-2", "bracket.stl", 30);
const BRACKET = viewTabId(bracket1);
const LID = viewTabId(lid);
const SCOUT = subagentTabId("scout");
const scout = subagent("scout");

const ids = ({ tabs }: SavedTabs) => tabs.map(({ id }) => id);
const nothing = syncTabs(undefined, [], [], true);

describe("syncTabs", () => {
  test("starts a chat that's new to the device with its last view", () => {
    const tabs = syncTabs(undefined, [bracket1, lid], [], true);
    expect(ids(tabs)).toEqual([LID]);
    expect(tabs.active).toBe(LID);
    // The earlier view stays closed.
    expect(syncTabs(tabs, [bracket1, lid], [], true)).toBe(tabs);
  });

  test("opens a tab for every file shown since", () => {
    const tabs = syncTabs(nothing, [bracket1, lid], [], true);
    expect(ids(tabs)).toEqual([BRACKET, LID]);
    expect(tabs.active).toBe(LID);
  });

  test("puts a new version in the file's tab, in place of an earlier one", () => {
    let tabs = syncTabs(nothing, [bracket1, lid], [], true);
    tabs = openTab(tabs, BRACKET, bracket1.id);
    tabs = openTab(tabs, LID);
    const views = [bracket1, lid, bracket2];
    tabs = syncTabs(tabs, views, [], true);
    expect(ids(tabs)).toEqual([BRACKET, LID]);
    expect(tabs.active).toBe(BRACKET);
    expect(resolveTabs(tabs.tabs, views, [])[0]).toMatchObject({
      view: bracket2,
      latest: true,
    });
  });

  test("keeps the subagent the user is reading in front", () => {
    const tabs = openTab(nothing, SCOUT);
    const reading = syncTabs(tabs, [lid], [scout], true);
    expect(ids(reading)).toEqual([SCOUT, LID]);
    expect(reading.active).toBe(SCOUT);
    expect(syncTabs(tabs, [lid], [scout], false).active).toBe(LID);
  });

  test("doesn't reopen a closed tab until its file is shown again", () => {
    let tabs = syncTabs(nothing, [bracket1], [], true);
    tabs = closeTab(tabs, BRACKET);
    expect(syncTabs(tabs, [bracket1], [], true)).toBe(tabs);
    expect(ids(syncTabs(tabs, [bracket1, bracket2], [], true))).toEqual([
      BRACKET,
    ]);
  });

  test("drops tabs whose content was cut off, and opens what's shown after", () => {
    let tabs = syncTabs(nothing, [bracket1, lid, bracket2], [scout], true);
    tabs = openTab(tabs, SCOUT);
    const cut = syncTabs(tabs, [bracket1], [], true);
    expect(ids(cut)).toEqual([BRACKET]);
    expect(cut.active).toBe(BRACKET);
    expect(resolveTabs(cut.tabs, [bracket1], [])[0]).toMatchObject({
      view: bracket1,
      latest: true,
    });
    const next = view("lid-2", "lid.stl", 40);
    expect(ids(syncTabs(cut, [bracket1, next], [], true))).toEqual([
      BRACKET,
      LID,
    ]);
  });
});

test("resolveTabs shows the earlier version that was opened", () => {
  const tabs = openTab(nothing, BRACKET, bracket1.id);
  expect(resolveTabs(tabs.tabs, [bracket1, bracket2], [])).toEqual([
    {
      type: "view",
      id: BRACKET,
      label: bracket1.title,
      view: bracket1,
      latest: false,
    },
  ]);
});

test("openTab goes to a tab that's open already", () => {
  let tabs = openTab(openTab(nothing, BRACKET), SCOUT);
  tabs = openTab(tabs, BRACKET);
  expect(ids(tabs)).toEqual([BRACKET, SCOUT]);
  expect(tabs.active).toBe(BRACKET);
});

test("closeTab puts a neighbour in front", () => {
  const tabs = [BRACKET, LID, SCOUT].reduce(
    (all, id) => openTab(all, id),
    nothing,
  );
  expect(closeTab(tabs, LID).active).toBe(SCOUT);
  expect(closeTab(openTab(tabs, LID), LID).active).toBe(SCOUT);
  expect(closeTab(tabs, SCOUT).active).toBe(LID);
  expect(closeTab(openTab(nothing, SCOUT), SCOUT)).toMatchObject({
    tabs: [],
    active: null,
  });
});
