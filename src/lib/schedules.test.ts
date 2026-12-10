import { describe, expect, test } from "bun:test";
import { cronOf, describeTiming, type Repeat, repeatOf } from "./schedules";

describe("repeating schedules", () => {
  test("read the presets out of cron expressions, and back", () => {
    const presets: [string, Repeat][] = [
      ["15 * * * *", { kind: "hourly", minute: 15 }],
      ["0 9 * * *", { kind: "daily", time: "09:00" }],
      ["30 8 * * 1-5", { kind: "weekdays", time: "08:30" }],
      ["5 18 * * 0", { kind: "weekly", day: 0, time: "18:05" }],
    ];
    for (const [cron, repeat] of presets) {
      expect(repeatOf(cron)).toEqual(repeat);
      expect(cronOf(repeat as Exclude<Repeat, { kind: "once" }>)).toBe(cron);
    }
    expect(repeatOf(" 0  9 * *  MON-FRI ")).toEqual({
      kind: "weekdays",
      time: "09:00",
    });
    // Sunday is 7 too.
    expect(repeatOf("0 9 * * 7")).toEqual({
      kind: "weekly",
      day: 0,
      time: "09:00",
    });
  });

  test("anything else is a custom expression", () => {
    for (const cron of [
      "*/15 * * * *",
      "0 9 1 * *",
      "0 9 * * 1,3",
      "0 */2 * * *",
      "0 * * * 1",
      "60 9 * * *",
      "@daily",
    ])
      expect(repeatOf(cron)).toEqual({ kind: "custom", cron });
  });

  test("are described in words, naming time zones other than the user's", () => {
    const timing = (cron: string, timeZone = "Europe/Warsaw") => ({
      kind: "cron" as const,
      cron,
      timeZone,
    });
    expect(describeTiming(timing("15 * * * *"), "Europe/Warsaw")).toBe(
      "Every hour at :15",
    );
    expect(describeTiming(timing("0 9 * * 1-5"), "Europe/Warsaw")).toMatch(
      /^Weekdays at 9:00/,
    );
    expect(describeTiming(timing("0 9 * * 1", "UTC"), "Europe/Warsaw")).toMatch(
      /^Every Monday at 9:00.* \(UTC\)$/,
    );
    expect(describeTiming(timing("0 9 1 * *"), "Europe/Warsaw")).toBe(
      "Cron 0 9 1 * *",
    );
  });
});
