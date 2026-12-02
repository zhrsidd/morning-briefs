import { describe, expect, it } from "vitest";
import { groupTasks, renderBrief, type BriefData } from "../src/brief";
import { handleUpdate } from "../src/commands";
import { all, run } from "../src/db";
import { parseNatural } from "../src/nl";
import * as notion from "../src/notion";
import { putSnapshot } from "../src/sources/health";
import { collectStage } from "../src/stages";
import type { TgUpdate } from "../src/telegram";
import type { SourceHealth, Task } from "../src/types";
import { DS, fakeAi, fakeFetch, jsonRes, makeEnv, noSleep, notionPage, notionQuery, OWNER, PAGE_A, tgAny } from "./helpers";

const today = "2026-12-01"; // Tuesday
const now = new Date("2026-12-01T05:00:00Z"); // 08:00 Qatar

describe("schedule intent: deterministic recogniser", () => {
  it("understands the sentence that previously failed", () => {
    expect(parseNatural("I have a meeting with Mr Smith at 11:40 AM today", today)).toEqual({
      type: "schedule", title: "Meeting with Mr Smith", date: "2026-12-01", dateText: "today", start: "11:40", end: null, taskType: "Meeting",
    });
  });
  it("handles 'schedule … tomorrow at 3pm for 1 hour'", () => {
    expect(parseNatural("schedule dentist tomorrow at 3pm for 1 hour", today)).toMatchObject({ type: "schedule", title: "Dentist", date: "2026-12-02", start: "15:00", end: "16:00", taskType: "Other" });
  });
  it("handles weekday + time range", () => {
    expect(parseNatural("book a call with Dr Jones on Thursday 14:30-15:00", today)).toMatchObject({ type: "schedule", title: "Call with Dr Jones", date: "2026-12-03", start: "14:30", end: "15:00", taskType: "Meeting" });
  });
  it("handles 'put … on my calendar on 8 December at 9am'", () => {
    expect(parseNatural("put physics revision on my calendar on 8 December at 9am", today)).toMatchObject({ type: "schedule", title: "Physics revision", date: "2026-12-08", start: "09:00" });
  });
  it("gets 12-hour edge cases right (12am, 12pm, noon)", () => {
    expect(parseNatural("I have a lesson at 12am tomorrow", today)).toMatchObject({ start: "00:00" });
    expect(parseNatural("I have a lesson at 12pm tomorrow", today)).toMatchObject({ start: "12:00" });
    expect(parseNatural("I have a lesson at noon tomorrow", today)).toMatchObject({ start: "12:00" });
  });
  it("defaults to today when no day is given", () => {
    expect(parseNatural("schedule a call with Ms Brown at 4:15pm", today)).toMatchObject({ date: "2026-12-01", start: "16:15" });
  });
  it("keeps an unparseable day as text instead of guessing", () => {
    expect(parseNatural("I have a meeting at 3pm on 31 February", today)).toMatchObject({ type: "schedule", date: null, dateText: "31 February" });
  });
  it("does not hijack reminders or things without a clock time", () => {
    expect(parseNatural("remind me to call mum at 5pm", today)).toMatchObject({ type: "add" });
    expect(parseNatural("schedule physics revision tomorrow", today)).toBeNull();
    expect(parseNatural("add physics homework by Friday", today)).toBeNull();
    expect(parseNatural("I have a lot of homework", today)).toBeNull();
  });
  it("treats 'by/before/due … 5pm' as a deadline, not an event", () => {
    expect(parseNatural("add physics essay by 5pm Friday", today)).toBeNull();
    expect(parseNatural("I have homework due at 5pm tomorrow", today)).toBeNull();
    expect(parseNatural("I have a meeting before 5pm tomorrow", today)).toBeNull();
  });
});

describe("Notion write shape and read-back", () => {
  it("writes a timed Scheduled Date (Qatar offset), the task type, and no Due Date", () => {
    const p = notion.newTaskProperties({ title: "Meeting with Mr Smith", due: null, priority: "Medium", status: "To Do", taskType: "Meeting", scheduled: { start: "2026-12-01T11:40:00+03:00", end: "2026-12-01T12:30:00+03:00" } });
    expect(p["Scheduled Date"]).toEqual({ date: { start: "2026-12-01T11:40:00+03:00", end: "2026-12-01T12:30:00+03:00" } });
    expect(p["Task Type"]).toEqual({ select: { name: "Meeting" } });
    expect(p["Due Date"]).toBeUndefined();
  });
  it("reads the time and end back from a timed Scheduled Date, and none from a date-only one", () => {
    const timed = notionPage(PAGE_A, "Meeting") as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    timed.properties["Scheduled Date"] = { date: { start: "2026-12-01T11:40:00.000+03:00", end: "2026-12-01T12:30:00.000+03:00" } };
    expect(notion.pageToTask(timed)).toMatchObject({ scheduled: "2026-12-01", scheduledTime: "11:40", scheduledEnd: "12:30" });
    const dated = notionPage(PAGE_A, "Essay", { scheduled: "2026-12-03" });
    expect(notion.pageToTask(dated)).toMatchObject({ scheduled: "2026-12-03", scheduledTime: null, scheduledEnd: null });
  });
});

let uid = 700;
const msg = (text: string): TgUpdate => ({ update_id: ++uid, message: { message_id: 1, text, chat: { id: Number(OWNER), type: "private" }, from: { id: Number(OWNER) } } });
const cb = (data: string): TgUpdate => ({ update_id: ++uid, callback_query: { id: "cq" + uid, data, from: { id: Number(OWNER) }, message: { message_id: 7, chat: { id: Number(OWNER), type: "private" } } } });
const createPage = (u: URL, i: RequestInit) => (u.pathname === "/v1/pages" && i.method === "POST" ? jsonRes(notionPage(PAGE_A, "x")) : undefined);
const sent = (f: ReturnType<typeof fakeFetch>) => f.of(/sendMessage/).map((c) => c.body as { text: string; reply_markup?: { inline_keyboard: { text: string; callback_data?: string }[][] } });
const writes = (f: ReturnType<typeof fakeFetch>) => f.calls.filter((c) => /api\.notion\.com/.test(c.url) && c.method !== "GET" && !c.url.endsWith("/query"));
const deps = (f: ReturnType<typeof fakeFetch>) => ({ fetchImpl: f.fn, sleep: noSleep, now });

describe("bot: scheduling on the Notion calendar", () => {
  it("creates one Master Tasks entry with the timed Scheduled Date and confirms the exact time", async () => {
    const env = makeEnv(); const f = fakeFetch([createPage, tgAny]);
    await handleUpdate(env, msg("I have a meeting with Mr Smith at 11:40 AM today"), deps(f));
    expect(writes(f)).toHaveLength(1);
    const body = writes(f)[0]!.body as { parent: { data_source_id: string }; properties: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(body.parent.data_source_id).toBe(DS);
    expect(body.properties["Task Name"].title[0].text.content).toBe("Meeting with Mr Smith");
    expect(body.properties["Scheduled Date"].date.start).toBe("2026-12-01T11:40:00+03:00");
    expect(body.properties["Task Type"].select.name).toBe("Meeting");
    expect(body.properties["Status"].select.name).toBe("To Do");
    const reply = sent(f)[0]!.text;
    expect(reply).toContain("Meeting with Mr Smith");
    expect(reply).toContain("Tue 01 Dec");
    expect(reply).toContain("11:40");
  });
  it("warns about a clash with the school calendar but still schedules it", async () => {
    const env = makeEnv();
    await putSnapshot(env.DB, "calendar", "h", JSON.stringify([{ id: "e1", title: "Physics", start: "2026-12-01T08:00:00Z", end: "2026-12-01T09:00:00Z", allDay: false }]), now); // 11:00–12:00 Qatar
    const f = fakeFetch([createPage, tgAny]);
    await handleUpdate(env, msg("I have a meeting with Mr Smith at 11:40 AM today"), deps(f));
    expect(writes(f)).toHaveLength(1);
    expect(sent(f)[0]!.text).toMatch(/clash/i);
    expect(sent(f)[0]!.text).toContain("Physics");
  });
  it("asks first when the time has already passed today, and creates nothing until confirmed", async () => {
    const env = makeEnv(); const f = fakeFetch([createPage, tgAny]);
    await handleUpdate(env, msg("I have a meeting at 7:00 AM today"), deps(f));
    expect(writes(f)).toHaveLength(0);
    const kb = sent(f)[0]!.reply_markup!.inline_keyboard.flat();
    const confirm = kb.find((b) => b.callback_data?.startsWith("c:"))!;
    await handleUpdate(env, cb(confirm.callback_data!), deps(f));
    expect(writes(f)).toHaveLength(1);
    expect((writes(f)[0]!.body as { properties: Record<string, any> }).properties["Scheduled Date"].date.start).toBe("2026-12-01T07:00:00+03:00"); // eslint-disable-line @typescript-eslint/no-explicit-any
  });
  it("does not create anything when the day cannot be understood", async () => {
    const env = makeEnv(); const f = fakeFetch([createPage, tgAny]);
    await handleUpdate(env, msg("I have a meeting at 3pm on 31 February"), deps(f));
    expect(writes(f)).toHaveLength(0);
    expect(sent(f)[0]!.text).toMatch(/couldn.t|day|date/i);
  });
  it("falls back to AI for phrasing the recogniser does not know, then writes the same shape", async () => {
    const { ai } = fakeAi({ intent: "schedule", title: "Meet Mr Smith", date_phrase: "Wednesday", time_phrase: "11:40", duration_minutes: 30, query: null });
    const env = makeEnv({ AI: ai });
    await run(env.DB, "INSERT INTO settings (key,value,updated_at) VALUES ('ai_enabled','1','x')");
    const f = fakeFetch([createPage, tgAny]);
    await handleUpdate(env, msg("Mr Smith wants to see me Wednesday 11:40"), deps(f));
    const props = (writes(f)[0]!.body as { properties: Record<string, any> }).properties; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(props["Scheduled Date"].date).toEqual({ start: "2026-12-02T11:40:00+03:00", end: "2026-12-02T12:10:00+03:00" });
  });
  it("never deletes or edits anything while scheduling (create only)", async () => {
    const env = makeEnv(); const f = fakeFetch([createPage, tgAny]);
    await handleUpdate(env, msg("schedule dentist tomorrow at 3pm for 1 hour"), deps(f));
    expect(writes(f).every((c) => c.method === "POST" && c.url.endsWith("/v1/pages"))).toBe(true);
  });
});

const NOW = new Date("2026-12-01T03:00:00Z");
const health = (): SourceHealth[] => (["notion", "calendar", "notices", "gmail", "exams"] as const).map((s) => ({ source: s, kind: "ok", lastSuccess: NOW.toISOString() }));
const brief = (o: Partial<BriefData> = {}): BriefData => ({ now: NOW, today, tasks: [], tasksHealthy: true, events: [], notices: { fresh: [], upcoming: [], removed: 0 }, emails: [], review: [], exams: [], health: health(), late: false, noticesUrl: "https://docs/x", notionUrl: "https://notion/x", ...o });
const evt = (id: string, title: string, scheduled: string, time: string, end: string | null = null, o: Partial<Task> = {}): Task => ({ id, title, due: null, scheduled, scheduledTime: time, scheduledEnd: end, priority: "Medium", ...o });

describe("briefing: timed Notion events behave like calendar items", () => {
  it("shows today's timed event in Today's schedule, in time order with calendar events", () => {
    const events = [{ id: "e1", title: "Physics", start: "2026-12-01T06:55:00Z", end: "2026-12-01T07:45:00Z", allDay: false }]; // 09:55–10:45 Qatar
    const { text } = renderBrief(brief({ events, tasks: [evt("11111111-1111-1111-1111-111111111111", "Meeting with Mr Smith", "2026-12-01", "11:40", "12:30")] }));
    const sched = text.slice(text.indexOf("Today's schedule"));
    expect(sched).toContain("11:40–12:30");
    expect(sched).toContain("Meeting with Mr Smith");
    expect(sched.indexOf("Physics")).toBeLessThan(sched.indexOf("Meeting with Mr Smith"));
    expect(text).not.toContain("Due today");
  });
  it("flags a clash between a Notion event and a calendar event", () => {
    const events = [{ id: "e1", title: "Physics", start: "2026-12-01T08:00:00Z", end: "2026-12-01T09:00:00Z", allDay: false }]; // 11:00–12:00
    const { text } = renderBrief(brief({ events, tasks: [evt("11111111-1111-1111-1111-111111111111", "Meeting with Mr Smith", "2026-12-01", "11:40", "12:30")] }));
    expect(text).toContain("clash");
  });
  it("a timed event that has passed never shows as Overdue, but a normal late task still does", () => {
    const g = groupTasks([evt("a", "Meeting yesterday", "2026-11-30", "11:40"), { id: "b", title: "Late essay", due: "2026-11-29", scheduled: null, priority: "Medium" }, evt("c", "Dated work with a due date", "2026-11-30", "10:00", null, { due: "2026-11-30" })], today);
    expect(g.overdue.map((t) => t.id).sort()).toEqual(["b", "c"]);
  });
  it("lists an upcoming timed event under Next 7 days with its time", () => {
    const { text } = renderBrief(brief({ tasks: [evt("11111111-1111-1111-1111-111111111111", "Meeting with Mr Smith", "2026-12-03", "11:40")] }));
    expect(text).toContain("Next 7 days");
    expect(text).toContain("Thu 03 Dec 11:40");
  });
});

describe("collect stage caches event times", () => {
  it("stores scheduled_time and scheduled_end next to the Qatar date", async () => {
    const env = makeEnv();
    const pg = notionPage(PAGE_A, "Meeting with Mr Smith") as any; // eslint-disable-line @typescript-eslint/no-explicit-any
    pg.properties["Scheduled Date"] = { date: { start: "2026-12-02T11:40:00.000+03:00", end: "2026-12-02T12:30:00.000+03:00" } };
    const f = fakeFetch([notionQuery([pg])]);
    await collectStage({ env, now: new Date("2026-12-01T02:50:00Z"), fetchImpl: f.fn, sleep: noSleep });
    expect(await all(env.DB, "SELECT scheduled,scheduled_time,scheduled_end FROM task_cache")).toEqual([{ scheduled: "2026-12-02", scheduled_time: "11:40", scheduled_end: "12:30" }]);
  });
});
