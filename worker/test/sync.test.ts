import { describe, expect, it } from "vitest";
import { all, one, run } from "../src/db";
import { flagPossibleCancellation, upsertObligation } from "../src/obligations";
import { collectStage, syncStage } from "../src/stages";
import * as notion from "../src/notion";
import type { Obligation } from "../src/types";
import { DS, fakeFetch, jsonRes, makeEnv, noSleep, notionPage, notionQuery, PAGE_A, PAGE_B } from "./helpers";

const now = new Date("2026-12-01T02:50:00Z");
const ob = (o: Partial<Obligation> = {}): Obligation => ({ sourceKey: "gmail:t1:assessment", sourceType: "gmail", title: "Chemistry unit test", due: "2026-12-10", kind: "assessment", priority: "High", confidence: 0.9, evidence: "test on 10 December", link: "https://mail/x", ...o });

describe("obligation lifecycle (dedupe, amendment, cancellation)", () => {
  it("creates once per source key; identical re-processing is a no-op", async () => {
    const { DB } = makeEnv();
    expect(await upsertObligation(DB, ob(), false, now)).toBe("created");
    expect(await upsertObligation(DB, ob(), false, now)).toBe("unchanged");
    expect(await all(DB, "SELECT 1 FROM obligations")).toHaveLength(1);
  });
  it("detects an amended deadline in the same thread and updates in place", async () => {
    const { DB } = makeEnv();
    await upsertObligation(DB, ob(), false, now);
    expect(await upsertObligation(DB, ob({ due: "2026-12-12" }), false, now)).toBe("amended");
    const r = (await one<{ due_date: string; note: string }>(DB, "SELECT due_date,note FROM obligations"))!;
    expect(r.due_date).toBe("2026-12-12");
    expect(r.note).toContain("2026-12-10 → 2026-12-12");
    expect(await all(DB, "SELECT 1 FROM obligations")).toHaveLength(1);
  });
  it("low-confidence or untrusted-sender items wait for review; only trusted+confident+dated auto-approve", async () => {
    const { DB } = makeEnv();
    await upsertObligation(DB, ob({ sourceKey: "a" }), false, now);
    await upsertObligation(DB, ob({ sourceKey: "b", confidence: 0.5 }), true, now);
    await upsertObligation(DB, ob({ sourceKey: "c", due: null }), true, now);
    await upsertObligation(DB, ob({ sourceKey: "d" }), true, now);
    const s = Object.fromEntries((await all<{ source_key: string; status: string }>(DB, "SELECT source_key,status FROM obligations")).map((r) => [r.source_key, r.status]));
    expect(s).toEqual({ a: "pending_review", b: "pending_review", c: "pending_review", d: "approved" });
  });
  it("does not re-nag about dismissed items", async () => {
    const { DB } = makeEnv();
    await upsertObligation(DB, ob(), false, now);
    await run(DB, "UPDATE obligations SET status='dismissed'");
    expect(await upsertObligation(DB, ob({ due: "2026-12-11" }), false, now)).toBe("ignored");
  });
  it("a cancellation email flags for review but never completes or deletes anything", async () => {
    const { DB } = makeEnv();
    await upsertObligation(DB, ob(), true, now);
    await run(DB, "UPDATE obligations SET status='synced', notion_page_id=?", PAGE_A);
    expect(await flagPossibleCancellation(DB, "t1", now)).toBe(1);
    const r = (await one<{ status: string; notion_page_id: string }>(DB, "SELECT status,notion_page_id FROM obligations"))!;
    expect(r).toEqual({ status: "needs_attention", notion_page_id: PAGE_A });
  });
});

describe("Notion sync (idempotent, non-destructive)", () => {
  const seedApproved = async (env: ReturnType<typeof makeEnv>, extra = "") => {
    await upsertObligation(env.DB, ob(), true, now);
    await run(env.DB, `UPDATE obligations SET status='approved'${extra}`);
  };
  it("creates one Inbox task with source link and attribution, then never again", async () => {
    const env = makeEnv(); await seedApproved(env);
    const f = fakeFetch([notionQuery([]), (u, i) => (u.pathname === "/v1/pages" && i.method === "POST" ? jsonRes(notionPage(PAGE_A, "Chemistry unit test")) : undefined)]);
    await syncStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    const create = f.calls.find((c) => c.url.endsWith("/v1/pages"))!.body as { parent: unknown; properties: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(create.parent).toEqual({ type: "data_source_id", data_source_id: DS });
    expect(create.properties["Status"].select.name).toBe("Inbox");
    expect(create.properties["Document"].url).toBe("https://mail/x");
    expect(create.properties["Notes"].rich_text[0].text.content).toContain("Auto-added from email");
    await syncStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls.filter((c) => c.method === "POST" && c.url.endsWith("/v1/pages"))).toHaveLength(1);
    expect((await one<{ status: string; notion_page_id: string }>(env.DB, "SELECT status,notion_page_id FROM obligations"))).toEqual({ status: "synced", notion_page_id: PAGE_A });
  });
  it("adopts an identically titled open task instead of creating a duplicate (crash recovery)", async () => {
    const env = makeEnv(); await seedApproved(env);
    const f = fakeFetch([notionQuery([notionPage(PAGE_B, "Chemistry unit test")])]);
    await syncStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls.some((c) => c.url.endsWith("/v1/pages"))).toBe(false);
    expect((await one<{ notion_page_id: string }>(env.DB, "SELECT notion_page_id FROM obligations"))!.notion_page_id).toBe(PAGE_B);
  });
  it("applies an amended deadline when the task was not hand-edited", async () => {
    const env = makeEnv(); await seedApproved(env, `, notion_page_id='${PAGE_A}', synced_due='2026-12-10', synced_priority='High'`);
    await run(env.DB, "UPDATE obligations SET due_date='2026-12-12'");
    const f = fakeFetch([(u, i) => (u.pathname === `/v1/pages/${PAGE_A}` && i.method === "GET" ? jsonRes(notionPage(PAGE_A, "Chemistry unit test", { due: "2026-12-10", priority: "High" })) : undefined),
      (u, i) => (u.pathname === `/v1/pages/${PAGE_A}` && i.method === "PATCH" ? jsonRes({}) : undefined)]);
    await syncStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    const patch = f.calls.find((c) => c.method === "PATCH")!.body as { properties: Record<string, any> }; // eslint-disable-line @typescript-eslint/no-explicit-any
    expect(patch.properties["Due Date"].date.start).toBe("2026-12-12");
    expect(Object.keys(patch.properties).sort()).toEqual(["Due Date", "Priority"]); // nothing else is touched
  });
  it("never overwrites manual edits: flags for review instead", async () => {
    const env = makeEnv(); await seedApproved(env, `, notion_page_id='${PAGE_A}', synced_due='2026-12-10', synced_priority='High'`);
    await run(env.DB, "UPDATE obligations SET due_date='2026-12-12'");
    const f = fakeFetch([(u, i) => (u.pathname === `/v1/pages/${PAGE_A}` && i.method === "GET" ? jsonRes(notionPage(PAGE_A, "Chemistry unit test", { due: "2026-12-15", priority: "High" })) : undefined)]);
    await syncStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls.some((c) => c.method === "PATCH")).toBe(false);
    expect((await one<{ status: string }>(env.DB, "SELECT status FROM obligations"))!.status).toBe("needs_attention");
  });
  it("leaves completed tasks alone and never deletes anything", async () => {
    const env = makeEnv(); await seedApproved(env, `, notion_page_id='${PAGE_A}', synced_due='2026-12-10', synced_priority='High'`);
    const f = fakeFetch([(u) => (u.pathname === `/v1/pages/${PAGE_A}` ? jsonRes(notionPage(PAGE_A, "x", { done: true })) : undefined)]);
    await syncStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls.every((c) => c.method === "GET")).toBe(true);
  });
  it("create is never auto-retried (a retry after a timeout could duplicate)", async () => {
    const env = makeEnv();
    const f = fakeFetch([() => new Response("{}", { status: 503 })]);
    await expect(notion.createTask({ env, fetchImpl: f.fn, sleep: noSleep }, { title: "x", due: null, priority: "Low" })).rejects.toBeTruthy();
    expect(f.calls).toHaveLength(1);
  });
  it("refuses pages outside Master Tasks", async () => {
    const env = makeEnv();
    const f = fakeFetch([() => jsonRes(notionPage(PAGE_A, "other db", { parent: "some-other-source" }))]);
    expect(await notion.completeTask({ env, fetchImpl: f.fn, sleep: noSleep }, PAGE_A)).toBe("not_found");
    expect(f.calls.some((c) => c.method === "PATCH")).toBe(false);
  });
});

describe("collect stage: failure isolation and honest health", () => {
  it("a Notion outage does not stop other sources, and is reported as failed, not 'checked'", async () => {
    const env = makeEnv();
    await run(env.DB, "INSERT INTO task_cache (page_id,title,due,scheduled,priority,url,updated_at) VALUES (?,?,?,NULL,'High',NULL,'x')", PAGE_A, "Cached task", "2026-12-02");
    const f = fakeFetch([() => new Response("{}", { status: 503 })]);
    const r = await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(r).toMatchObject({ status: "partial", retry: true });
    const rows = await all<{ source: string; status: string; error_class: string | null }>(env.DB, "SELECT source,status,error_class FROM source_state ORDER BY source");
    expect(rows.find((x) => x.source === "notion")).toMatchObject({ status: "failed", error_class: "server" });
    expect(rows.find((x) => x.source === "calendar")!.status).toBe("never"); // not configured ≠ checked
    expect(await all(env.DB, "SELECT 1 FROM task_cache")).toHaveLength(1); // last good copy retained for degraded operation
  });
  it("auth failures are classed as auth (credential expiry detection) and are not retried", async () => {
    const env = makeEnv();
    const f = fakeFetch([() => new Response("{}", { status: 401 })]);
    const r = await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect((await one<{ error_class: string }>(env.DB, "SELECT error_class FROM source_state WHERE source='notion'"))!.error_class).toBe("auth");
    expect(r.retry).toBe(false);
    expect(f.calls).toHaveLength(1);
  });
  it("unchanged Notion data is a no-op for the cache (no needless writes) and reports no_change", async () => {
    const env = makeEnv();
    const f = fakeFetch([notionQuery([notionPage(PAGE_A, "Task", { due: "2026-12-03" })])]);
    await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    const t1 = (await one<{ updated_at: string }>(env.DB, "SELECT updated_at FROM task_cache"))!.updated_at;
    await collectStage({ env, now: new Date(now.getTime() + 3600_000), fetchImpl: f.fn, sleep: noSleep });
    expect((await one<{ updated_at: string }>(env.DB, "SELECT updated_at FROM task_cache"))!.updated_at).toBe(t1);
    expect((await one<{ status: string }>(env.DB, "SELECT status FROM source_state WHERE source='notion'"))!.status).toBe("no_change");
  });
  it("stays inside the free-tier subrequest budget even with a huge workspace", async () => {
    const env = makeEnv();
    const f = fakeFetch([(u) => (u.pathname.endsWith("/query") ? jsonRes({ results: [], has_more: true, next_cursor: "c" }) : undefined)]);
    await collectStage({ env, now, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls.length).toBeLessThanOrEqual(50);
    expect((await one<{ detail: string }>(env.DB, "SELECT detail FROM source_state WHERE source='notion'"))!.detail).toMatch(/partial list|too many/i);
  });
});
