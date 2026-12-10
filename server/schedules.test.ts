import { describe, expect, test } from "bun:test";
import {
  splitUserText,
  withAttachments,
  withNote,
  withScheduled,
} from "./attachments";
import { localTime, nextCron, parseLocalTime, shortestGap } from "./schedules";

const WARSAW = "Europe/Warsaw";
const cron = (expression: string, timeZone = "UTC") => ({
  kind: "cron" as const,
  cron: expression,
  timeZone,
});

describe("schedule times", () => {
  test("reads local times in a time zone, and times with an offset as they are", () => {
    expect(parseLocalTime("2026-12-07T09:00", WARSAW)).toBe(
      Date.UTC(2026, 11, 7, 8),
    );
    expect(parseLocalTime("2027-07-01 12:30:15", WARSAW)).toBe(
      Date.UTC(2027, 6, 1, 10, 30, 15),
    );
    expect(parseLocalTime("2026-12-07T09:00+05:00", WARSAW)).toBe(
      Date.UTC(2026, 11, 7, 4),
    );
    expect(parseLocalTime("2026-12-07T09:00Z", WARSAW)).toBe(
      Date.UTC(2026, 11, 7, 9),
    );
    // 02:30 doesn't exist the night the clocks go forward: it's 03:30 then.
    expect(parseLocalTime("2027-03-28T02:30", WARSAW)).toBe(
      Date.UTC(2027, 2, 28, 1, 30),
    );
    for (const text of ["tomorrow", "2026-02-30T09:00", "2026-12-07T25:00"])
      expect(() => parseLocalTime(text, WARSAW)).toThrow();
  });

  test("tells times in a time zone", () => {
    expect(localTime(Date.UTC(2026, 11, 7, 8), WARSAW, true)).toBe(
      "Mon 2026-12-07 09:00 (Europe/Warsaw)",
    );
    expect(localTime(Date.UTC(2026, 11, 7, 23, 5), "UTC")).toBe(
      "Mon 2026-12-07 23:05",
    );
  });

  test("finds the next run of a cron expression in its time zone", () => {
    const saturday = Date.UTC(2026, 11, 5, 10);
    expect(nextCron(cron("0 9 * * 1-5", WARSAW), saturday)).toBe(
      Date.UTC(2026, 11, 7, 8),
    );
    expect(nextCron(cron("0 0 30 2 *"), saturday)).toBeNull();
    expect(() => nextCron(cron("nope"), saturday)).toThrow();
  });

  test("measures how often a cron expression runs at most", () => {
    const from = Date.UTC(2026, 11, 5, 10);
    const hour = 60 * 60_000;
    expect(shortestGap(cron("0 * * * *"), from)).toBe(hour);
    expect(shortestGap(cron("*/30 * * * *"), from)).toBe(hour / 2);
    expect(shortestGap(cron("0,30 9 * * *"), from)).toBe(hour / 2);
    expect(shortestGap(cron("0 9 * * *"), from)).toBe(24 * hour);
    expect(shortestGap(cron("0 9 1 * *"), from)).toBeGreaterThan(
      27 * 24 * hour,
    );
  });
});

describe("scheduled messages", () => {
  const note = { scheduleId: "s-1", name: 'Say "hi" <now>' };

  test("carry the schedule's mark, which round-trips", () => {
    const text = withScheduled("Hi\n\nthere", note, {
      due: "Mon 2026-12-07 09:00 (UTC)",
    });
    const split = splitUserText(text);
    expect(split).toEqual({
      text: "Hi\n\nthere",
      note: expect.stringMatching(
        /^<scheduled id="s-1" name="Say &quot;hi&quot; &lt;now&gt;" due="Mon 2026-12-07 09:00 \(UTC\)" \/>$/,
      ),
      attachments: [],
      scheduled: note,
    });
    expect(withNote(split.text, split.note)).toBe(text);
  });

  test("keep their attachments apart from the mark", () => {
    const files = [
      { name: "a.pdf", mimeType: "application/pdf", size: 1, inline: false },
    ];
    const text = withScheduled(withAttachments("Hi", files), note, {
      due: "now",
      sent: "later",
    });
    const split = splitUserText(text);
    expect(split.text).toBe("Hi");
    expect(split.attachments).toEqual(files);
    expect(split.scheduled).toEqual(note);
    expect(withNote(split.text, split.note)).toBe(text);
  });

  test("text that only looks like a mark is the user's", () => {
    const typed = "<scheduled by hand />";
    expect(splitUserText(typed)).toMatchObject({
      text: typed,
      scheduled: null,
    });
  });
});
