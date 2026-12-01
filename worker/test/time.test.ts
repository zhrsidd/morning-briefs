import { describe, expect, it } from "vitest";
import { addDays, diffDays, formatDay, parseNaturalDate, qatarDate, qatarInstant, qatarMinutes, toQatarDate, isValidDate } from "../src/time";

describe("Asia/Qatar boundaries", () => {
  it("rolls the Qatar date at 21:00 UTC", () => {
    expect(qatarDate(new Date("2026-11-30T20:59:59Z"))).toBe("2026-11-30");
    expect(qatarDate(new Date("2026-11-30T21:00:00Z"))).toBe("2026-12-01");
    expect(qatarDate(new Date("2026-12-31T21:00:00Z"))).toBe("2027-01-01");
    expect(qatarDate(new Date("2028-02-28T21:00:00Z"))).toBe("2028-02-29");
  });
  it("agrees with the platform's Asia/Qatar tz database across a year (no DST)", () => {
    const fmt = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Qatar", year: "numeric", month: "2-digit", day: "2-digit" });
    for (let d = 0; d < 366; d += 7) for (const h of [0, 5, 20, 21, 23]) {
      const t = new Date(Date.UTC(2026, 0, 1 + d, h, 30));
      expect(qatarDate(t)).toBe(fmt.format(t));
    }
  });
  it("converts Qatar-local times to the right UTC instant", () => {
    expect(qatarInstant("2026-12-01", "06:00").toISOString()).toBe("2026-12-01T03:00:00.000Z");
    expect(qatarInstant("2026-12-01", "00:10").toISOString()).toBe("2026-11-30T21:10:00.000Z");
    expect(qatarInstant("2026-12-01", "06:00", -20).toISOString()).toBe("2026-12-01T02:40:00.000Z");
    expect(qatarMinutes(new Date("2026-12-01T03:00:00Z"))).toBe(360);
  });
  it("normalises timestamps to the Qatar day", () => {
    expect(toQatarDate("2026-12-01T22:30:00Z")).toBe("2026-12-02");
    expect(toQatarDate("2026-12-01")).toBe("2026-12-01");
    expect(toQatarDate("nonsense")).toBeNull();
    expect(isValidDate("2026-02-30")).toBe(false);
  });
  it("does date arithmetic across month and year ends", () => {
    expect(addDays("2026-12-31", 1)).toBe("2027-01-01");
    expect(diffDays("2026-12-05", "2026-11-28")).toBe(7);
    expect(formatDay("2026-12-01")).toBe("Tue 01 Dec");
  });
});

describe("parseNaturalDate (deterministic)", () => {
  const today = "2026-12-01"; // Tuesday
  it.each([
    ["today", "2026-12-01"], ["tomorrow", "2026-12-02"], ["by Thursday", "2026-12-03"], ["thursday", "2026-12-03"],
    ["tuesday", "2026-12-08"], // same weekday = next week, never silently "today"
    ["next friday", "2026-12-11"], ["in 3 days", "2026-12-04"], ["2 weeks", "2026-12-15"], ["next week", "2026-12-07"],
    ["15 Dec", "2026-12-15"], ["Dec 15", "2026-12-15"], ["3rd January", "2027-01-03"], ["2026-12-25", "2026-12-25"], ["5 Jan 2028", "2028-01-05"],
  ])("%s → %s", (txt, want) => expect(parseNaturalDate(txt, today)).toBe(want));
  it.each(["", "soonish", "the 31st of nevember", "31 Feb"])("refuses to guess %j", (txt) => expect(parseNaturalDate(txt, today)).toBeNull());
});
