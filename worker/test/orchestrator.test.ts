import { describe, expect, it } from "vitest";
import { all, one, run } from "../src/db";
import { MAX_ATTEMPTS, tick, type Stage } from "../src/orchestrator";
import type { StageResult } from "../src/stages";
import { fakeFetch, makeEnv, noSleep, tgAny } from "./helpers";
import { qatarInstant } from "../src/time";

const D = "2026-12-01";
const at = (hm: string, addMin = 0) => qatarInstant(D, hm, addMin);
const ok = async (): Promise<StageResult> => ({ status: "done", retry: false });

function stub(over: Partial<Record<Stage, () => Promise<StageResult | void>>> = {}, log: Stage[] = []) {
  const wrap = (s: Stage) => async () => { log.push(s); return (over[s] ?? ok)(); };
  return { collect: wrap("collect"), analyse: wrap("analyse"), sync: wrap("sync"), ...(over.deliver ? { deliver: over.deliver } : {}), ...(over.verify ? { verify: over.verify } : {}) } as never;
}
const stages = (env: ReturnType<typeof makeEnv>) => all<{ stage: string; status: string; attempts: number }>(env.DB, "SELECT stage,status,attempts FROM stage_runs WHERE run_date=? ORDER BY rowid", D);

describe("scheduling (Asia/Qatar)", () => {
  it("does nothing, and writes nothing, before 05:40 Qatar", async () => {
    const env = makeEnv();
    const r = await tick(env, at("05:39"), { stageFns: stub() });
    expect(r.ran).toEqual([]);
    expect(await all(env.DB, "SELECT 1 FROM briefing_runs")).toHaveLength(0);
  });
  it("runs stages at 05:40 / 05:45 / 05:50 / 06:00 / 06:05 in order, one scheduled run per Qatar day", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" });
    const log: Stage[] = [];
    const deps = { stageFns: stub({}, log), fetchImpl: fakeFetch([tgAny]).fn, sleep: noSleep };
    expect((await tick(env, at("05:40"), deps)).ran).toEqual(["collect"]);
    expect((await tick(env, at("05:45"), deps)).ran).toEqual(["analyse"]);
    expect((await tick(env, at("05:50"), deps)).ran).toEqual(["sync"]);
    expect((await tick(env, at("06:00"), deps)).ran).toEqual(["deliver"]);
    expect((await tick(env, at("06:05"), deps)).ran).toEqual(["verify"]);
    expect((await tick(env, at("06:10"), deps)).ran).toEqual([]);
    expect(log).toEqual(["collect", "analyse", "sync"]);
    expect(await all(env.DB, "SELECT run_date FROM briefing_runs")).toEqual([{ run_date: D }]);
  });
  it("is configurable: a 06:30 briefing shifts every stage", async () => {
    const env = makeEnv();
    await run(env.DB, "INSERT INTO settings (key,value,updated_at) VALUES ('brief_time','06:30','x')");
    expect((await tick(env, at("06:00"), { stageFns: stub() })).ran).toEqual([]); // collect is due 06:10
    expect((await tick(env, at("06:10"), { stageFns: stub() })).ran).toEqual(["collect"]);
  });
  it("catches up in dependency order after a long outage (cron missed several ticks)", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" });
    const log: Stage[] = [];
    const r = await tick(env, at("06:02"), { stageFns: stub({}, log), fetchImpl: fakeFetch([tgAny]).fn, sleep: noSleep });
    expect(r.ran).toEqual(["collect", "analyse", "sync", "deliver"]);
    expect(log).toEqual(["collect", "analyse", "sync"]);
  });
});

describe("dependencies, retries and recovery", () => {
  it("retries a stage with exponential backoff, bounded, then gives up without blocking delivery", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" });
    let n = 0;
    const deps = { stageFns: stub({ collect: async () => { n++; return { status: "partial", retry: true } as StageResult; } }), fetchImpl: fakeFetch([tgAny]).fn, sleep: noSleep };
    await tick(env, at("05:40"), deps);
    expect((await stages(env))[0]).toMatchObject({ stage: "collect", status: "retry", attempts: 1 });
    await tick(env, at("05:41"), deps); // backoff 2 min not elapsed
    expect(n).toBe(1);
    await tick(env, at("05:42"), deps);
    expect(n).toBe(2);
    const r = await tick(env, at("05:47"), deps);
    expect(n).toBe(MAX_ATTEMPTS);
    expect((await stages(env))[0]).toMatchObject({ status: "partial", attempts: MAX_ATTEMPTS });
    expect(r.ran).toContain("analyse"); // proceeds with partial source data once retries are exhausted
  });
  it("a crashing stage is recorded, retried, and finally failed — never an unhandled exception", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" });
    const deps = { stageFns: stub({ analyse: async () => { throw new Error("boom"); } }), fetchImpl: fakeFetch([tgAny]).fn, sleep: noSleep };
    for (const m of [40, 45, 47, 52, 60]) await tick(env, at("05:00", m), deps);
    const s = await stages(env);
    expect(s.find((x) => x.stage === "analyse")).toMatchObject({ status: "failed", attempts: MAX_ATTEMPTS });
    expect(s.find((x) => x.stage === "sync")!.status).not.toBe("pending");
  });
  it("recovers an interrupted run: an expired lease is re-claimed, a live lease is not (no concurrent duplicate)", async () => {
    const env = makeEnv();
    let calls = 0;
    const deps = { stageFns: stub({ collect: async () => { calls++; } }) };
    await tick(env, at("05:40"), { stageFns: stub() }); // creates the run
    await run(env.DB, "UPDATE stage_runs SET status='running', attempts=1, lease_until=? WHERE stage='collect'", at("05:44").toISOString());
    await tick(env, at("05:41"), deps); // another invocation holds the lease
    expect(calls).toBe(0);
    await tick(env, at("05:46"), deps); // lease expired: invocation died → recover
    expect(calls).toBe(1);
  });
  it("two simultaneous ticks cannot both run the same stage", async () => {
    const env = makeEnv();
    let calls = 0;
    const slow = stub({ collect: async () => { calls++; await new Promise((r) => setTimeout(r, 20)); } });
    await Promise.all([tick(env, at("05:40"), { stageFns: slow }), tick(env, at("05:40"), { stageFns: slow })]);
    expect(calls).toBe(1);
  });
  it("delivery does not wait forever on a stuck predecessor (partial briefing beats none)", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" });
    await tick(env, at("05:40"), { stageFns: stub() });
    await run(env.DB, "UPDATE stage_runs SET status='running', attempts=1, lease_until=? WHERE stage='sync'", at("23:00").toISOString()); // sync wedged
    await run(env.DB, "UPDATE stage_runs SET status='done' WHERE stage IN ('collect','analyse')");
    expect((await tick(env, at("06:02"), { stageFns: stub(), fetchImpl: fakeFetch([tgAny]).fn })).ran).not.toContain("deliver");
    expect((await tick(env, at("06:10"), { stageFns: stub(), fetchImpl: fakeFetch([tgAny]).fn, sleep: noSleep })).ran).toContain("deliver");
  });
  it("uses the Qatar date at the day boundary (21:00 UTC starts a new run)", async () => {
    const env = makeEnv();
    await tick(env, new Date("2026-12-01T02:41:00Z"), { stageFns: stub() });
    await tick(env, new Date("2026-12-02T02:41:00Z"), { stageFns: stub() });
    expect((await all<{ run_date: string }>(env.DB, "SELECT run_date FROM briefing_runs ORDER BY run_date")).map((r) => r.run_date)).toEqual(["2026-12-01", "2026-12-02"]);
  });
  it("is cheap when finished: a completed day performs no stage work", async () => {
    const env = makeEnv({ DELIVERY_MODE: "shadow" });
    const deps = { stageFns: stub(), fetchImpl: fakeFetch([tgAny]).fn, sleep: noSleep };
    await tick(env, at("06:10"), deps); await tick(env, at("06:10"), deps); await tick(env, at("06:10"), deps);
    const done = await one<{ n: number }>(env.DB, "SELECT COUNT(*) n FROM stage_runs WHERE status NOT IN ('done','partial','failed','skipped')");
    expect(done!.n).toBe(0);
    expect((await tick(env, at("07:00"), deps)).ran).toEqual([]);
  });
});
