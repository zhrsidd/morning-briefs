import { describe, expect, it } from "vitest";
import { classify } from "../src/sources/health";
import { findConflicts, groupTasks, renderBrief, type BriefData } from "../src/brief";
import type { CalEvent, SourceHealth, Task } from "../src/types";
import { splitMessage } from "../src/telegram";

const now = new Date("2026-12-01T03:00:00Z");
const task = (id: string, title: string, due: string | null, priority: Task["priority"] = "Medium"): Task => ({ id, title, due, scheduled: null, priority });
const okHealth = (over: Partial<Record<string, SourceHealth["kind"]>> = {}): SourceHealth[] =>
  (["notion", "calendar", "notices", "gmail", "exams"] as const).map((s) => ({ source: s, kind: over[s] ?? "ok", lastSuccess: now.toISOString() }));
const base = (o: Partial<BriefData> = {}): BriefData => ({ now, today: "2026-12-01", tasks: [], tasksHealthy: true, events: [], notices: { fresh: [], upcoming: [], removed: 0 }, emails: [], review: [], exams: [], health: okHealth(), late: false, noticesUrl: "https://docs/x", notionUrl: "https://notion/x", ...o });

describe("task grouping (Qatar dates)", () => {
  it("buckets overdue / today / week / later / undated-high", () => {
    const g = groupTasks([task("a", "A", "2026-11-30"), task("b", "B", "2026-12-01"), task("c", "C", "2026-12-08"), task("d", "D", "2026-12-15"), task("e", "E", "2026-12-16"), task("f", "F", null, "High"), task("g", "G", null)], "2026-12-01");
    expect([g.overdue, g.today, g.week, g.later, g.undatedHigh].map((x) => x.map((t) => t.id).join(""))).toEqual(["a", "b", "c", "d", "f"]);
  });
});

describe("briefing content and honesty", () => {
  it("renders the key sections and escapes HTML in untrusted titles", () => {
    const { text, keyboard } = renderBrief(base({ tasks: [task("11111111-1111-1111-1111-111111111111", "<b>Physics</b> & co", "2026-12-01", "High"), task("22222222-2222-2222-2222-222222222222", "Late thing", "2026-11-29")] }));
    expect(text).toContain("&lt;b&gt;Physics&lt;/b&gt; &amp; co");
    expect(text).toContain("Overdue"); expect(text).toContain("Due today"); expect(text).toContain("Focus first");
    expect(keyboard[0]![0]!.callback_data).toBe("d:11111111-1111-1111-1111-111111111111");
  });
  it("never claims 'checked' for a failed, stale, unauthorised or rate-limited source", () => {
    const health = okHealth({ gmail: "auth", calendar: "failed", notices: "stale", notion: "rate_limit" });
    const { text } = renderBrief(base({ health }));
    const heads = text.split("Heads-up")[1]!.split("\n\n")[0]!;
    expect(heads).toMatch(/Email: 🔑 sign-in needed/); expect(heads).toMatch(/Calendar: ❌ check failed/);
    expect(heads).toMatch(/Notices: ⚠️ stale/); expect(heads).toMatch(/Notion tasks: ⏳ rate-limited/);
    expect(text).not.toMatch(/Email: ✅/);
  });
  it("distinguishes 'checked, no changes' from not connected", () => {
    const { text } = renderBrief(base({ health: okHealth({ notices: "no_change", calendar: "not_configured" }) }));
    expect(text).toContain("Notices: ✅ checked, no changes");
    expect(text).toContain("Calendar: ⚪ not connected");
    expect(text).not.toContain("Nothing scheduled"); // unknown schedule must not be reported as empty
  });
  it("says 'nothing scheduled' only when the calendar was really checked", () => {
    expect(renderBrief(base()).text).toContain("Nothing scheduled");
    expect(renderBrief(base({ health: okHealth({ calendar: "failed" }) })).text).not.toContain("Nothing scheduled");
  });
  it("does not say tasks are fine when the task source never worked", () => {
    const { text } = renderBrief(base({ tasksHealthy: false, health: okHealth({ notion: "failed" }) }));
    expect(text).not.toContain("No overdue or dated tasks");
    expect(text).toContain("Task list unavailable");
  });
  it("flags timetable clashes and shows times in Qatar time", () => {
    const events: CalEvent[] = [
      { id: "1", title: "Maths", start: "2026-12-01T05:00:00Z", end: "2026-12-01T06:00:00Z", allDay: false },
      { id: "2", title: "Physics", start: "2026-12-01T05:30:00Z", end: "2026-12-01T06:30:00Z", allDay: false, location: "Lab 2" },
      { id: "3", title: "Chess", start: "2026-12-01T07:00:00Z", end: "2026-12-01T08:00:00Z", allDay: false },
    ];
    expect([...findConflicts(events)].sort()).toEqual(["1", "2"]);
    const { text } = renderBrief(base({ events }));
    expect(text).toContain("08:00–09:00 Maths ⚠️ clash");    expect(text).toContain("@ Lab 2");
  });
  it("reports amended and removed notices and upcoming dated events", () => {
    const { text } = renderBrief(base({ notices: { fresh: [{ topic: "Library", date: "x", summary: "moved to 4th December", amended: true }], upcoming: [{ date: "2026-12-04", topic: "Library" }], removed: 1 } }));
    expect(text).toContain("✏️ updated"); expect(text).toContain("removed from the document"); expect(text).toContain("Fri 04 Dec");
  });
  it("a huge workspace still splits into valid parts with no content lost", () => {
    const tasks = Array.from({ length: 200 }, (_, i) => task(`${String(i).padStart(8, "0")}-1111-1111-1111-111111111111`, "T".repeat(80) + i, i % 2 ? "2026-11-20" : "2026-12-03"));
    const emails = Array.from({ length: 20 }, (_, i) => ({ subject: "S".repeat(100) + i, domain: "d.example", link: "https://m/" + i, needsResponse: i % 2 === 0 }));
    const { text } = renderBrief(base({ tasks, emails }));
    const parts = splitMessage(text);
    expect(parts.every((p) => p.length <= 3600)).toBe(true);
    expect(parts.join("\n\n").replace(/\s+/g, "")).toBe(text.replace(/\s+/g, ""));
  });
  it("marks late deliveries", () => expect(renderBrief(base({ late: true })).text).toContain("Delivered late"));
});

describe("source health classification", () => {
  const row = (o: Record<string, unknown>) => ({ source: "gmail" as const, status: "ok", error_class: null, last_success_at: now.toISOString(), last_attempt_at: now.toISOString(), detail: null, ...o });
  it("fresh ok / no_change", () => { expect(classify(row({}), now).kind).toBe("ok"); expect(classify(row({ status: "no_change" }), now).kind).toBe("no_change"); });
  it("stale after 36h", () => expect(classify(row({ last_success_at: new Date(now.getTime() - 40 * 3600_000).toISOString() }), now).kind).toBe("stale"));
  it("latest failure wins over an older success", () => {
    expect(classify(row({ status: "failed", error_class: "auth" }), now).kind).toBe("auth");
    expect(classify(row({ status: "failed", error_class: "rate_limit" }), now).kind).toBe("rate_limit");
    expect(classify(row({ status: "failed", error_class: "server" }), now).kind).toBe("failed");
  });
  it("unknown/never is not_configured", () => { expect(classify(undefined, now).kind).toBe("not_configured"); expect(classify(row({ status: "never" }), now).kind).toBe("not_configured"); });
});
