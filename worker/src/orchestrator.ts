import { deliverBriefing, resolveStuckSending, sendLateNotice, sendUnknownNotice, type DeliverDeps } from "./deliver";
import { all, logError, one, run } from "./db";
import { loadSettings } from "./settings";
import { analyseStage, collectStage, syncStage, type StageCtx, type StageResult } from "./stages";
import { qatarDate, qatarInstant } from "./time";
import type { Env } from "./types";

export const STAGES = ["collect", "analyse", "sync", "deliver", "verify"] as const;
export type Stage = (typeof STAGES)[number];
/** Minutes relative to the configured briefing time (Qatar). Targets, not independent blind jobs. */
export const OFFSETS: Record<Stage, number> = { collect: -20, analyse: -15, sync: -10, deliver: 0, verify: 5 };
export const MAX_ATTEMPTS = 3;
export const LEASE_MS = 4 * 60_000;
/** Deliver proceeds without waiting on earlier stages once this long past its target. */
export const DELIVER_DEPENDENCY_GRACE_MIN = 10;
const TERMINAL = new Set(["done", "partial", "failed", "skipped"]);

export interface TickDeps extends DeliverDeps { stageFns?: Partial<Record<Stage, (ctx: StageCtx) => Promise<StageResult | void>>> }

export async function ensureRun(env: Env, runDate: string, briefTime: string) {
  const sched = qatarInstant(runDate, briefTime).toISOString();
  await run(env.DB, "INSERT OR IGNORE INTO briefing_runs (run_date,scheduled_for,created_at) VALUES (?,?,?)", runDate, sched, new Date().toISOString());
  for (const s of STAGES) await run(env.DB, "INSERT OR IGNORE INTO stage_runs (run_date,stage) VALUES (?,?)", runDate, s);
}

const backoffMin = (attempts: number) => 2 ** attempts; // 2, 4, 8 minutes

/** Atomic lease: only one invocation may run a stage; an expired lease means the previous invocation died. */
async function claim(env: Env, runDate: string, stage: Stage, now: Date): Promise<boolean> {
  const n = await run(env.DB, `UPDATE stage_runs SET status='running', attempts=attempts+1, started_at=?, lease_until=?
    WHERE run_date=? AND stage=? AND attempts < ? AND (
      (status IN ('pending','retry') AND (next_attempt_at IS NULL OR next_attempt_at <= ?))
      OR (status='running' AND lease_until < ?))`,
    now.toISOString(), new Date(now.getTime() + LEASE_MS).toISOString(), runDate, stage, MAX_ATTEMPTS, now.toISOString(), now.toISOString());
  return n === 1;
}

async function finish(env: Env, runDate: string, stage: Stage, now: Date, status: string, note?: string, retryAt?: Date) {
  await run(env.DB, "UPDATE stage_runs SET status=?, last_error=?, finished_at=?, next_attempt_at=?, lease_until=NULL WHERE run_date=? AND stage=?",
    status, note ?? null, now.toISOString(), retryAt?.toISOString() ?? null, runDate, stage);
}

async function exhaust(env: Env, runDate: string, now: Date) {
  // attempts used up while still pending/retry/running-with-expired-lease → mark failed so dependents do not wait forever
  await run(env.DB, `UPDATE stage_runs SET status='failed', last_error=COALESCE(last_error,'attempts exhausted'), finished_at=?, lease_until=NULL
    WHERE run_date=? AND attempts >= ? AND (status IN ('pending','retry') OR (status='running' AND lease_until < ?))`,
    now.toISOString(), runDate, MAX_ATTEMPTS, now.toISOString());
}

/**
 * One cron tick (every 5 min). Cheap when nothing is due. Runs at most the due stages in order, each guarded
 * by a lease, a bounded retry budget and its predecessor's terminal state.
 */
export async function tick(env: Env, now: Date, deps: TickDeps = {}): Promise<{ ran: Stage[]; runDate: string }> {
  const settings = await loadSettings(env);
  const runDate = qatarDate(now);
  const at = (s: Stage) => qatarInstant(runDate, settings.briefTime, OFFSETS[s]);
  const ran: Stage[] = [];
  if (now < at("collect")) return { ran, runDate };

  await ensureRun(env, runDate, settings.briefTime);
  await exhaust(env, runDate, now);
  const rows = await all<{ stage: Stage; status: string }>(env.DB, "SELECT stage,status FROM stage_runs WHERE run_date=?", runDate);
  if (rows.every((r) => TERMINAL.has(r.status))) return { ran, runDate };
  const st = new Map(rows.map((r) => [r.stage, r.status]));

  const ctx: StageCtx = { env, now, fetchImpl: deps.fetchImpl, sleep: deps.sleep };
  const fns: Record<Stage, (c: StageCtx) => Promise<StageResult | void>> = {
    collect: collectStage, analyse: analyseStage, sync: syncStage,
    deliver: (c) => deliverStage(c, runDate, settings.lateCutoff, deps),
    verify: (c) => verifyStage(c, runDate, deps),
    ...deps.stageFns,
  };

  for (const [i, stage] of STAGES.entries()) {
    if (now < at(stage)) break;
    if (TERMINAL.has(st.get(stage) ?? "")) continue;
    const prev = i > 0 ? st.get(STAGES[i - 1]!) ?? "pending" : "done";
    const graceOver = now.getTime() >= at(stage).getTime() + DELIVER_DEPENDENCY_GRACE_MIN * 60_000;
    // Dependency: predecessor must be terminal. Only deliver/verify may proceed on a stuck predecessor (partial briefing > none).
    if (!TERMINAL.has(prev) && !(stage === "deliver" && graceOver) && !(stage === "verify")) break;
    if (!(await claim(env, runDate, stage, now))) continue;
    try {
      const r = (await fns[stage](ctx)) ?? { status: "done" as const, retry: false };
      const attempts = (await one<{ attempts: number }>(env.DB, "SELECT attempts FROM stage_runs WHERE run_date=? AND stage=?", runDate, stage))?.attempts ?? MAX_ATTEMPTS;
      if (r.retry && attempts < MAX_ATTEMPTS) await finish(env, runDate, stage, now, "retry", r.note, new Date(now.getTime() + backoffMin(attempts) * 60_000));
      else await finish(env, runDate, stage, now, r.status, r.note);
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      await logError(env.DB, `stage:${stage}`, "exception", msg);
      const attempts = (await one<{ attempts: number }>(env.DB, "SELECT attempts FROM stage_runs WHERE run_date=? AND stage=?", runDate, stage))?.attempts ?? MAX_ATTEMPTS;
      if (attempts < MAX_ATTEMPTS) await finish(env, runDate, stage, now, "retry", msg.slice(0, 200), new Date(now.getTime() + backoffMin(attempts) * 60_000));
      else await finish(env, runDate, stage, now, "failed", msg.slice(0, 200));
    }
    ran.push(stage);
    st.set(stage, (await one<{ status: string }>(env.DB, "SELECT status FROM stage_runs WHERE run_date=? AND stage=?", runDate, stage))?.status ?? "failed");
  }
  return { ran, runDate };
}

async function deliverStage(ctx: StageCtx, runDate: string, lateCutoff: string, deps: DeliverDeps): Promise<StageResult> {
  const { env, now } = ctx;
  const cutoff = qatarInstant(runDate, lateCutoff);
  if (now >= cutoff) {
    // Too late to be a "morning" briefing: say so once instead of sending stale-feeling content.
    const r = await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs WHERE run_date=?", runDate);
    if (r?.delivery_state === "pending") {
      const settings = await loadSettings(env);
      await run(env.DB, "UPDATE briefing_runs SET delivery_state='skipped_late' WHERE run_date=? AND delivery_state='pending'", runDate);
      if (settings.deliveryMode === "live") await sendLateNotice(env, deps);
    }
    return { status: "partial", retry: false, note: "past late cutoff; not delivered" };
  }
  const scheduled = qatarInstant(runDate, (await loadSettings(env)).briefTime);
  if (now.getTime() - scheduled.getTime() > 15 * 60_000) await run(env.DB, "UPDATE briefing_runs SET late=1 WHERE run_date=? AND rendered_json IS NULL", runDate);
  const state = await deliverBriefing(env, now, runDate, deps);
  if (state === "failed" || state === "partial_sent") return { status: "partial", retry: true, note: `delivery ${state}` };
  return { status: "done", retry: false, note: `delivery ${state}` };
}

/** T+5: confirm what really happened and recover only what is safe to recover. */
async function verifyStage(ctx: StageCtx, runDate: string, deps: DeliverDeps): Promise<StageResult> {
  const { env, now } = ctx;
  await resolveStuckSending(env, now, runDate);
  let state = (await one<{ delivery_state: string }>(env.DB, "SELECT delivery_state FROM briefing_runs WHERE run_date=?", runDate))?.delivery_state;
  if (state === "pending" || state === "failed" || state === "partial_sent") {
    // Confirmed non-delivery (never sent, or Telegram rejected / rate-limited): safe to retry.
    state = await deliverBriefing(env, now, runDate, deps);
  }
  if (state === "unknown") {
    const row = await one<{ n: number }>(env.DB, "SELECT COUNT(*) n FROM error_log WHERE scope='verify:unknown' AND at >= ?", new Date(now.getTime() - 3600_000).toISOString());
    if (!row?.n) {
      await logError(env.DB, "verify:unknown", "unknown_delivery", `briefing ${runDate} delivery unconfirmed`);
      if ((await loadSettings(env)).deliveryMode === "live") await sendUnknownNotice(env, deps);
    }
    return { status: "partial", retry: false, note: "delivery unknown — not resent" };
  }
  if (state === "failed" || state === "partial_sent") return { status: "partial", retry: true, note: `delivery still ${state}` };
  return { status: "done", retry: false, note: `delivery ${state}` };
}

/** Manual refresh: rebuild from the latest caches and send a NEW message (never counted as the scheduled briefing). */
export { deliverBriefing };
