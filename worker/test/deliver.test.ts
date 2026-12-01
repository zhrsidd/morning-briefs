import { describe, expect, it } from "vitest";
import { all, one, run } from "../src/db";
import { deliverBriefing, resolveStuckSending } from "../src/deliver";
import { tick } from "../src/orchestrator";
import { qatarInstant } from "../src/time";
import { fakeFetch, jsonRes, makeEnv, noSleep, notionPage, notionQuery, tgOk, PAGE_A } from "./helpers";
import type { StageResult } from "../src/stages";

const D = "2026-12-01";
const at = (hm: string, add = 0) => qatarInstant(D, hm, add);
const noStages = { collect: async () => ({ status: "done", retry: false }) as StageResult, analyse: async () => ({ status: "done", retry: false }) as StageResult, sync: async () => ({ status: "done", retry: false }) as StageResult };

async function seedParts(env: ReturnType<typeof makeEnv>, n: number) {
  const parts = Array.from({ length: n }, (_, i) => `part ${i} ` + "x".repeat(3000));
  await run(env.DB, "UPDATE briefing_runs SET rendered_json=? WHERE run_date=?", JSON.stringify({ parts, keyboard: [[{ text: "🔄 Refresh", callback_data: "r" }]] }), D);
}

async function seed(env: ReturnType<typeof makeEnv>, big = false) {
  await run(env.DB, "INSERT INTO briefing_runs (run_date,scheduled_for,created_at) VALUES (?,?,?)", D, at("06:00").toISOString(), "x");
  await run(env.DB, "INSERT INTO source_state (source,status,last_success_at,last_attempt_at) VALUES ('notion','ok',?,?)", at("05:41").toISOString(), at("05:41").toISOString());
  const n = big ? 60 : 2;
  for (let i = 0; i < n; i++) await run(env.DB, "INSERT INTO task_cache (page_id,title,due,scheduled,priority,url,updated_at) VALUES (?,?,?,NULL,'Medium',NULL,'x')", `${i}`.padStart(8, "0") + "-1111-1111-1111-111111111111", `Task number ${i} ${"lorem ".repeat(10)}`, i % 3 === 0 ? "2026-11-29" : "2026-12-03");
}

describe("delivery guarantees", () => {
  it("shadow mode renders and stores the briefing but sends nothing", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" }); await seed(env);
    const f = fakeFetch([]);
    expect(await deliverBriefing(env, at("06:00"), D, { fetchImpl: f.fn })).toBe("shadow");
    expect(f.calls).toHaveLength(0);
    expect((await one<{ rendered_json: string }>(env.DB, "SELECT rendered_json FROM briefing_runs"))!.rendered_json).toContain("Morning briefing");
  });
  it("sends exactly once; a repeat call (duplicate trigger) does nothing", async () => {
    const env = makeEnv(); await seed(env);
    const f = fakeFetch([() => tgOk(10)]);
    expect(await deliverBriefing(env, at("06:00"), D, { fetchImpl: f.fn, sleep: noSleep })).toBe("sent");
    expect(await deliverBriefing(env, at("06:01"), D, { fetchImpl: f.fn, sleep: noSleep })).toBe("sent");
    expect(f.calls).toHaveLength(1);
  });
  it("concurrent delivery attempts produce a single message", async () => {
    const env = makeEnv(); await seed(env);
    const f = fakeFetch([async () => { await new Promise((r) => setTimeout(r, 15)); return tgOk(1); }]);
    await Promise.all([deliverBriefing(env, at("06:00"), D, { fetchImpl: f.fn }), deliverBriefing(env, at("06:00"), D, { fetchImpl: f.fn }), deliverBriefing(env, at("06:00"), D, { fetchImpl: f.fn })]);
    expect(f.calls).toHaveLength(1);
  });
  it("long briefings are split into several messages with the keyboard only on the last", async () => {
    const env = makeEnv(); await seed(env); await seedParts(env, 3);
    const f = fakeFetch([() => tgOk(1)]);
    await deliverBriefing(env, at("06:00"), D, { fetchImpl: f.fn });
    const bodies = f.calls.map((c) => c.body as { text: string; reply_markup?: unknown });
    expect(bodies).toHaveLength(3);
    expect(bodies.every((b) => b.text.length <= 4096)).toBe(true);
    expect(bodies.slice(0, -1).every((b) => !b.reply_markup)).toBe(true);
    expect(bodies.at(-1)!.reply_markup).toBeTruthy();
  });
  it("confirmed failure (429) is recoverable and resends the SAME stored text", async () => {
    const env = makeEnv(); await seed(env);
    const bad = fakeFetch([() => jsonRes({ ok: false, parameters: { retry_after: 1 } }, 429)]);
    expect(await deliverBriefing(env, at("06:00"), D, { fetchImpl: bad.fn, sleep: noSleep })).toBe("failed");
    const stored = (await one<{ rendered_json: string }>(env.DB, "SELECT rendered_json FROM briefing_runs"))!.rendered_json;
    const good = fakeFetch([() => tgOk(3)]);
    expect(await deliverBriefing(env, at("06:07"), D, { fetchImpl: good.fn })).toBe("sent");
    expect((good.calls[0]!.body as { text: string }).text).toBe(JSON.parse(stored).parts[0]);
  });
  it("multi-part recovery resumes after the last CONFIRMED part (no duplicates of delivered parts)", async () => {
    const env = makeEnv(); await seed(env); await seedParts(env, 3);
    let n = 0;
    const flaky = fakeFetch([() => (++n === 2 ? jsonRes({ ok: false, description: "chat not found" }, 400) : tgOk(n))]);
    expect(await deliverBriefing(env, at("06:00"), D, { fetchImpl: flaky.fn, sleep: noSleep })).toBe("partial_sent");
    const total = JSON.parse((await one<{ rendered_json: string }>(env.DB, "SELECT rendered_json FROM briefing_runs"))!.rendered_json).parts.length;
    const good = fakeFetch([() => tgOk(50)]);
    expect(await deliverBriefing(env, at("06:07"), D, { fetchImpl: good.fn })).toBe("sent");
    expect(good.calls.length).toBe(total - 1); // part 0 was already confirmed
  });
  it("ambiguous outcome (timeout/5xx) is NEVER blindly resent; verify warns once without resending", async () => {
    const env = makeEnv(); await seed(env);
    const amb = fakeFetch([() => new Response("gateway", { status: 504 })]);
    expect(await deliverBriefing(env, at("06:00"), D, { fetchImpl: amb.fn, sleep: noSleep })).toBe("unknown");
    // recovery pass and verify stage:
    const f = fakeFetch([() => tgOk(9)]);
    expect(await deliverBriefing(env, at("06:07"), D, { fetchImpl: f.fn })).toBe("unknown");
    expect(f.calls).toHaveLength(0);
    await tick(env, at("06:05"), { stageFns: noStages as never, fetchImpl: f.fn, sleep: noSleep });
    await tick(env, at("06:20"), { stageFns: noStages as never, fetchImpl: f.fn, sleep: noSleep });
    expect(f.calls).toHaveLength(1); // exactly one short “couldn't confirm” notice
    expect((f.calls[0]!.body as { text: string }).text).toMatch(/couldn't confirm/);
    expect((await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs"))!.delivery_state).toBe("unknown");
  });
  it("an invocation that died mid-send is treated as unknown, not retried", async () => {
    const env = makeEnv(); await seed(env);
    await run(env.DB, "UPDATE briefing_runs SET delivery_state='sending' WHERE run_date=?", D);
    await run(env.DB, "INSERT INTO delivery_attempts (run_date,part_index,state,attempted_at) VALUES (?,0,'sending',?)", D, at("06:00").toISOString());
    expect(await resolveStuckSending(env, at("06:02"), D)).toBe(false); // still plausibly in flight
    expect(await resolveStuckSending(env, at("06:08"), D)).toBe(true);
    expect((await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs"))!.delivery_state).toBe("unknown");
  });
  it("verify recovers a confirmed non-delivery that the deliver stage could not fix", async () => {
    const env = makeEnv(); await seed(env);
    const down = fakeFetch([() => jsonRes({ ok: false, description: "Too Many Requests", parameters: { retry_after: 1 } }, 429)]);
    await tick(env, at("06:00"), { stageFns: noStages as never, fetchImpl: down.fn, sleep: noSleep });
    expect((await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs"))!.delivery_state).toBe("failed");
    const up = fakeFetch([() => tgOk(1)]);
    await tick(env, at("06:05"), { stageFns: noStages as never, fetchImpl: up.fn, sleep: noSleep });
    expect((await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs"))!.delivery_state).toBe("sent");
    expect(up.calls).toHaveLength(1);
  });
  it("late-delivery policy: past the cutoff the scheduled briefing is skipped with one short notice", async () => {
    const env = makeEnv(); await seed(env);
    const f = fakeFetch([() => tgOk(1)]);
    await tick(env, at("12:05"), { stageFns: noStages as never, fetchImpl: f.fn, sleep: noSleep });
    expect((await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs"))!.delivery_state).toBe("skipped_late");
    expect(f.calls).toHaveLength(1);
    expect((f.calls[0]!.body as { text: string }).text).toMatch(/\/brief/);
  });
  it("late but inside the cutoff still delivers, flagged as late", async () => {
    const env = makeEnv(); await seed(env);
    const f = fakeFetch([() => tgOk(1)]);
    await tick(env, at("08:00"), { stageFns: noStages as never, fetchImpl: f.fn, sleep: noSleep });
    expect((f.calls[0]!.body as { text: string }).text).toMatch(/Delivered late/);
  });
  it("records message ids and marks notices announced only after confirmed delivery", async () => {
    const env = makeEnv(); await seed(env);
    await run(env.DB, "INSERT INTO notices (signature,notice_key,date_text,staff,topic,summary,status,first_seen,last_seen) VALUES ('s','k','2026-12-01','a','Topic','sum','active','x','x')");
    const f = fakeFetch([() => tgOk(321)]);
    await deliverBriefing(env, at("06:00"), D, { fetchImpl: f.fn });
    expect((await all<{ message_id: number }>(env.DB, "SELECT message_id FROM delivery_attempts"))[0]!.message_id).toBe(321);
    expect((await one<{ announced_on: string }>(env.DB, "SELECT announced_on FROM notices"))!.announced_on).toBe(D);
  });
});
void notionPage; void notionQuery; void PAGE_A;
