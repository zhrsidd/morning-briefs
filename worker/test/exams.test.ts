import { describe, expect, it } from "vitest";
import { renderBrief, type BriefData } from "../src/brief";
import { handleUpdate } from "../src/commands";
import { all, one } from "../src/db";
import * as notion from "../src/notion";
import { collectStage } from "../src/stages";
import { putSnapshot } from "../src/sources/health";
import type { ExamItem, SourceHealth } from "../src/types";
import type { TgUpdate } from "../src/telegram";
import { EXAMS_DS, examPage, examsQuery, fakeFetch, jsonRes, makeEnv, noSleep, notionPage, notionQuery, OWNER, tgAny } from "./helpers";

const now = new Date("2026-12-01T02:50:00Z"); // 05:50 Qatar, Tue 01 Dec
const P1 = "aaaaaaaa-0000-4000-8000-000000000001";
const P2 = "aaaaaaaa-0000-4000-8000-000000000002";
const P3 = "aaaaaaaa-0000-4000-8000-000000000003";
const envWithExams = () => makeEnv({ NOTION_EXAMS_DATA_SOURCE_ID: EXAMS_DS });
const ctx = (env: ReturnType<typeof makeEnv>, f: ReturnType<typeof fakeFetch>) => ({ env, fetchImpl: f.fn, sleep: noSleep });

describe("queryExams (read-only Exams & Assessments source)", () => {
  it("asks Notion only for open, upcoming items in the next 30 days, soonest first, and only reads", async () => {
    const f = fakeFetch([examsQuery([])]);
    await notion.queryExams(ctx(envWithExams(), f), "2026-12-01");
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.method).toBe("POST");
    expect(f.calls[0]!.url).toContain(`/data_sources/${EXAMS_DS}/query`);
    expect(f.calls[0]!.body).toMatchObject({
      filter: { and: [
        { property: "Completed", checkbox: { equals: false } },
        { property: "Status", select: { does_not_equal: "Cancelled" } },
        { property: "Status", select: { does_not_equal: "Completed" } },
        { property: "Date", date: { on_or_after: "2026-12-01" } },
        { property: "Date", date: { on_or_before: "2026-12-31" } },
      ] },
      sorts: [{ property: "Date", direction: "ascending" }],
    });
  });
  it("parses date-only and timed exams into Qatar dates/times and keeps type, priority, classroom and link", async () => {
    const f = fakeFetch([examsQuery([
      examPage(P1, "Physics Unit 1 Assessment", { date: "2026-12-08", type: "Exam", priority: "High", classroom: "https://classroom.example/c/1" }),
      examPage(P2, "Maths P1", { date: "2026-12-09T06:00:00.000Z", type: "Mock" }), // 09:00 Qatar
    ])]);
    const items = await notion.queryExams(ctx(envWithExams(), f), "2026-12-01");
    expect(items).toEqual<ExamItem[]>([
      { id: P1, title: "Physics Unit 1 Assessment", type: "Exam", date: "2026-12-08", time: null, priority: "High", classroom: "https://classroom.example/c/1", url: `https://notion.so/${P1}` },
      { id: P2, title: "Maths P1", type: "Mock", date: "2026-12-09", time: "09:00", priority: "Medium", classroom: undefined, url: `https://notion.so/${P2}` },
    ]);
  });
  it("drops undated, archived, completed and cancelled pages even if the API returns them", async () => {
    const f = fakeFetch([examsQuery([
      examPage(P1, "Keep", { date: "2026-12-05" }),
      examPage(P2, "No date", { date: null }),
      examPage(P3, "Archived", { archived: true }),
      examPage("aaaaaaaa-0000-4000-8000-000000000004", "Done", { done: true }),
      examPage("aaaaaaaa-0000-4000-8000-000000000005", "Cancelled", { status: "Cancelled" }),
      examPage("aaaaaaaa-0000-4000-8000-000000000006", "Marked completed", { status: "Completed" }),
    ])]);
    expect((await notion.queryExams(ctx(envWithExams(), f), "2026-12-01")).map((e) => e.title)).toEqual(["Keep"]);
  });
  it("refuses a partial list rather than silently hiding exams", async () => {
    const f = fakeFetch([(u) => (u.pathname.endsWith("/query") ? jsonRes({ results: [], has_more: true, next_cursor: "c" }) : undefined)]);
    await expect(notion.queryExams(ctx(envWithExams(), f), "2026-12-01")).rejects.toThrow(/partial|too many/i);
    expect(f.calls.length).toBeLessThanOrEqual(3);
  });
});

describe("collect stage: exams source", () => {
  it("stores a snapshot and reports healthy; an unchanged second run reports no_change", async () => {
    const env = envWithExams();
    const f = fakeFetch([examsQuery([examPage(P1, "Physics Unit 1 Assessment", { date: "2026-12-08", type: "Exam" })]), notionQuery([notionPage(P3, "Task", { due: "2026-12-03" })])]);
    await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    const snap = await one<{ payload: string }>(env.DB, "SELECT payload FROM snapshots WHERE source='exams'");
    expect(JSON.parse(snap!.payload)).toHaveLength(1);
    expect(await one(env.DB, "SELECT 1 FROM source_state WHERE source='exams' AND status='ok'")).toBeTruthy();
    await collectStage({ env, now: new Date(now.getTime() + 3600_000), fetchImpl: f.fn, sleep: noSleep });
    expect(await one(env.DB, "SELECT 1 FROM source_state WHERE source='exams' AND status='no_change'")).toBeTruthy();
  });
  it("without the exams data source configured it is 'not connected' and makes no exams request", async () => {
    const env = makeEnv();
    const f = fakeFetch([notionQuery([])]);
    await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls.some((c) => c.url.includes("data_sources/") && c.url.includes(EXAMS_DS))).toBe(false);
    expect(await one(env.DB, "SELECT 1 FROM source_state WHERE source='exams' AND status='never'")).toBeTruthy();
  });
  it("an exams outage is reported as failed but does not stop tasks, and the last good exams stay available", async () => {
    const env = envWithExams();
    await putSnapshot(env.DB, "exams", "h", JSON.stringify([{ id: P1, title: "Old", type: null, date: "2026-12-08", time: null, priority: "Medium" }]), new Date(now.getTime() - 86400_000));
    const f = fakeFetch([(u) => (u.pathname === `/v1/data_sources/${EXAMS_DS}/query` ? new Response("{}", { status: 404 }) : undefined), notionQuery([notionPage(P3, "Task", { due: "2026-12-03" })])]);
    const r = await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(r.status).toBe("partial");
    const rows = await all<{ source: string; status: string }>(env.DB, "SELECT source,status FROM source_state");
    expect(rows.find((x) => x.source === "exams")!.status).toBe("failed");
    expect(rows.find((x) => x.source === "notion")!.status).toBe("ok");
    expect((await one<{ payload: string }>(env.DB, "SELECT payload FROM snapshots WHERE source='exams'"))!.payload).toContain("Old");
  });
  it("stays inside the free-tier subrequest budget with the extra source", async () => {
    const env = envWithExams();
    const f = fakeFetch([(u) => (u.pathname.endsWith("/query") ? jsonRes({ results: [], has_more: true, next_cursor: "c" }) : undefined)]);
    await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls.length).toBeLessThanOrEqual(50);
  });
});

const NOW = new Date("2026-12-01T03:00:00Z");
const exam = (o: Partial<ExamItem> = {}): ExamItem => ({ id: P1, title: "Physics Unit 1 Assessment", type: "Exam", date: "2026-12-08", time: null, priority: "Medium", url: "https://notion.so/p1", ...o });
const health = (over: Partial<Record<string, SourceHealth["kind"]>> = {}): SourceHealth[] =>
  (["notion", "calendar", "notices", "gmail", "exams"] as const).map((s) => ({ source: s, kind: over[s] ?? "ok", lastSuccess: NOW.toISOString() }));
const brief = (o: Partial<BriefData> = {}): BriefData => ({ now: NOW, today: "2026-12-01", tasks: [], tasksHealthy: true, events: [], notices: { fresh: [], upcoming: [], removed: 0 }, emails: [], review: [], exams: [], health: health(), late: false, noticesUrl: "https://docs/x", notionUrl: "https://notion/x", ...o });

describe("briefing: exams & assessments section", () => {
  it("lists upcoming exams with link, type, date/time and countdown; high priority is flagged", () => {
    const { text } = renderBrief(brief({ exams: [exam({ priority: "High" }), exam({ id: P2, title: "Maths P1", type: "Mock", date: "2026-12-09", time: "09:00", url: undefined })] }));
    expect(text).toContain("📝 <b>Exams &amp; assessments</b>");
    expect(text).toContain('🔴 <a href="https://notion.so/p1">Physics Unit 1 Assessment</a>');
    expect(text).toContain("Exam");
    expect(text).toContain("Tue 08 Dec");
    expect(text).toContain("in 7d");
    expect(text).toContain("Wed 09 Dec 09:00");
    expect(text).toContain("Mock");
  });
  it("says today / tomorrow instead of a day count", () => {
    const { text } = renderBrief(brief({ exams: [exam({ date: "2026-12-01", title: "Today exam" }), exam({ id: P2, date: "2026-12-02", title: "Tomorrow exam" })] }));
    expect(text).toMatch(/Today exam[\s\S]*today/);
    expect(text).toMatch(/Tomorrow exam[\s\S]*tomorrow/);
  });
  it("shows only the next 14 days, caps the list and points to Notion for the rest", () => {
    const many = Array.from({ length: 9 }, (_, i) => exam({ id: `aaaaaaaa-0000-4000-8000-0000000001${i}`, title: `Exam ${i}`, date: "2026-12-05" }));
    const { text } = renderBrief(brief({ exams: [...many, exam({ id: P3, title: "Far away", date: "2026-12-28" })] }));
    expect(text).not.toContain("Far away");
    expect(text).toContain("Exam 0");
    expect(text).toContain("…and 3 more in Notion");
  });
  it("escapes HTML in titles", () => {
    expect(renderBrief(brief({ exams: [exam({ title: "<b>Core</b> & co", url: undefined })] })).text).toContain("&lt;b&gt;Core&lt;/b&gt; &amp; co");
  });
  it("is hidden when there is nothing upcoming, and the sources line includes Exams", () => {
    const { text } = renderBrief(brief());
    expect(text).not.toContain("Exams &amp; assessments</b>");
    expect(text).toContain("Exams: ✅ checked");
  });
  it("flags an unreachable exams database under Heads-up instead of implying there are none", () => {
    const { text } = renderBrief(brief({ health: health({ exams: "failed" }) }));
    expect(text).toContain("Heads-up");
    expect(text).toContain("Exams: ❌ check failed");
  });
});

describe("bot: assessments question also reads the exams database", () => {
  it("lists exams from the exams snapshot for next week alongside task deadlines", async () => {
    const env = envWithExams();
    await putSnapshot(env.DB, "exams", "h", JSON.stringify([exam({ title: "Physics Unit 1 Assessment", date: "2026-12-08" }), exam({ id: P2, title: "Too far", date: "2026-12-20" })]), now);
    const f = fakeFetch([tgAny, notionQuery([notionPage(P3, "Chemistry unit test", { due: "2026-12-09" })])]);
    const u: TgUpdate = { update_id: 901, message: { message_id: 1, text: "what assessments do I have next week?", chat: { id: Number(OWNER), type: "private" }, from: { id: Number(OWNER) } } };
    await handleUpdate(env, u, { fetchImpl: f.fn, sleep: noSleep, now: new Date("2026-12-01T05:00:00Z") });
    const text = (f.of(/sendMessage/)[0]!.body as { text: string }).text;
    expect(text).toContain("Physics Unit 1 Assessment");
    expect(text).toContain("Chemistry unit test");
    expect(text).not.toContain("Too far");
  });
});

